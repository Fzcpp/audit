import {
  FALLBACK_REASON_CODES,
  FALLBACK_REASON_COUNT,
  FALLBACK_REASON_KEYS,
} from '../runtime/metrics.mjs';
import {
  L3_WINDOW_MS,
  L3_PIN_THRESHOLD,
  defaultClock,
} from '../runtime/fallback.mjs';

export { FALLBACK_REASON_CODES, L3_WINDOW_MS, L3_PIN_THRESHOLD };

export const DEFAULT_WINDOW_MS = L3_WINDOW_MS;
export const DEFAULT_MAX_L3_PER_WINDOW = L3_PIN_THRESHOLD;
export const DEFAULT_PIN_DURATION_MS = 5000;
export const DEFAULT_RECOVERY_COOLDOWN_MS = DEFAULT_PIN_DURATION_MS;
export const DEFAULT_MAX_BACKOFF_MS = 60000;
export const DEFAULT_RECOVERY_SUCCESS_THRESHOLD = 3;

export const POLICY_STATE = Object.freeze({
  CLOSED: 'closed',
  OPEN: 'open',
  HALF_OPEN: 'half-open',
});

const { CLOSED, OPEN, HALF_OPEN } = POLICY_STATE;

function safeGet(obj, key) {
  try {
    if (obj === null || obj === undefined) return undefined;
    return obj[key];
  } catch {
    return undefined;
  }
}

function safeDescribe(value) {
  try {
    if (typeof value === 'string') return JSON.stringify(value);
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

function reasonCodeRangeError(value) {
  return new RangeError(`FallbackPolicy: reasonCode must be an integer in [0, ${FALLBACK_REASON_COUNT - 1}], got ${safeDescribe(value)}`);
}

function assertMetricsSink(sink) {
  const fail = () => {
    throw new TypeError('FallbackPolicy: metricsSink must be a function or an object sink');
  };
  let tag;
  try {
    tag = Object.prototype.toString.call(sink);
  } catch {
    fail();
  }
  if (tag !== '[object Object]') fail();
  let proto;
  try {
    proto = Object.getPrototypeOf(sink);
  } catch {
    fail();
  }
  const isPlain = proto === null || proto === Object.prototype;
  const hasMethod = ['record', 'push', 'increment', 'recordFallback']
    .some((name) => typeof safeGet(sink, name) === 'function');
  const hasCoreMethod = ['record', 'increment', 'recordFallback']
    .some((name) => typeof safeGet(sink, name) === 'function');
  const isMetricsShaped = safeGet(sink, 'tierCounts') !== undefined
    || safeGet(sink, 'fallbackCounts') !== undefined
    || typeof safeGet(sink, 'snapshot') === 'function';
  if (isPlain) {
    if (!hasMethod && !isMetricsShaped) fail();
  } else if (!hasCoreMethod && !isMetricsShaped) {
    fail();
  }
}

const REASON_CODE_BY_ALIAS = (() => {
  const map = new Map();
  for (const key of FALLBACK_REASON_KEYS) {
    const code = FALLBACK_REASON_CODES[key];
    map.set(key, code);
    map.set(key.toLowerCase(), code);
    const parts = key.toLowerCase().split('_');
    const camel = parts[0] + parts.slice(1).map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('');
    map.set(camel, code);
  }
  return map;
})();

const TARGET_TIER_BY_REASON = (() => {
  const tiers = new Array(FALLBACK_REASON_COUNT).fill(3);
  tiers[FALLBACK_REASON_CODES.OK] = 1;
  tiers[FALLBACK_REASON_CODES.L1_ADMISSION_FAIL] = 2;
  tiers[FALLBACK_REASON_CODES.CONTEXT_FINGERPRINT_MISS] = 2;
  tiers[FALLBACK_REASON_CODES.FONT_NOT_VERIFIED_OR_CHAR_MISS] = 2;
  tiers[FALLBACK_REASON_CODES.GLOBAL_EPOCH_CHANGED] = 2;
  return tiers;
})();

function assertInstanceId(instanceId) {
  if (instanceId === undefined || instanceId === null) {
    throw new TypeError('FallbackPolicy: instanceId must not be null or undefined');
  }
  const type = typeof instanceId;
  if (type !== 'string' && type !== 'number' && type !== 'symbol' && type !== 'object') {
    throw new TypeError(`FallbackPolicy: unsupported instanceId type ${type}`);
  }
  if (type === 'number' && !Number.isFinite(instanceId)) {
    throw new TypeError('FallbackPolicy: numeric instanceId must be finite');
  }
}

function normalizeTier(value) {
  if (value === 1 || value === 2 || value === 3) return value;
  if (typeof value === 'string') {
    const upper = value.trim().toUpperCase();
    if (upper === '1' || upper === 'L1') return 1;
    if (upper === '2' || upper === 'L2') return 2;
    if (upper === '3' || upper === 'L3') return 3;
  }
  return null;
}

function lookupReasonCode(value) {
  if (typeof value === 'number') {
    if (Number.isInteger(value) && value >= 0 && value < FALLBACK_REASON_COUNT) return value === 0 ? 0 : value;
    return null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '' && /^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      if (Number.isSafeInteger(num) && num >= 0 && num < FALLBACK_REASON_COUNT) return num;
      return null;
    }
    if (REASON_CODE_BY_ALIAS.has(trimmed)) return REASON_CODE_BY_ALIAS.get(trimmed);
    if (REASON_CODE_BY_ALIAS.has(trimmed.toLowerCase())) return REASON_CODE_BY_ALIAS.get(trimmed.toLowerCase());
  }
  return null;
}

function resolveExplicitReasonCode(result) {
  const rawReasonCode = safeGet(result, 'reasonCode');
  if (rawReasonCode !== undefined && rawReasonCode !== null) {
    if (typeof rawReasonCode === 'number') {
      const code = lookupReasonCode(rawReasonCode);
      if (code !== null) return code;
      throw reasonCodeRangeError(rawReasonCode);
    }
    if (typeof rawReasonCode === 'string') {
      const trimmed = rawReasonCode.trim();
      if (/^\d+$/.test(trimmed)) {
        const num = Number(trimmed);
        if (Number.isSafeInteger(num) && num >= 0 && num < FALLBACK_REASON_COUNT) return num;
        throw reasonCodeRangeError(rawReasonCode);
      }
      if (/^[+-]?\d/.test(trimmed)
        || /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)
        || trimmed === 'Infinity' || trimmed === '-Infinity' || trimmed === '+Infinity') {
        throw reasonCodeRangeError(rawReasonCode);
      }
      const named = lookupReasonCode(rawReasonCode);
      if (named !== null) return named;
    } else {
      throw reasonCodeRangeError(rawReasonCode);
    }
  }
  const fromReason = lookupReasonCode(safeGet(result, 'reason'));
  if (fromReason !== null) return fromReason;
  return null;
}

function isThenable(value) {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  try {
    return typeof value.then === 'function';
  } catch {
    return false;
  }
}

function createInstanceState(instanceId, baseCooldownMs) {
  return {
    instanceId,
    phase: CLOSED,
    currentTier: 1,
    hasTier: false,
    windowEvents: [],
    pinnedAt: null,
    nextProbeAt: null,
    cooldownMs: baseCooldownMs,
    consecutiveSuccesses: 0,
    halfOpenEnteredAt: null,
    reasonCounts: new Array(FALLBACK_REASON_COUNT).fill(0),
    l3ReasonCounts: new Array(FALLBACK_REASON_COUNT).fill(0),
    l2FailureCount: 0,
    l2RetryCount: 0,
    bypassedCount: 0,
    tripCount: 0,
    reopenCount: 0,
    recoveryCount: 0,
    tripReason: 'circuit-open',
    tripReasonCode: FALLBACK_REASON_CODES.OTHER,
    lastReason: 'ok',
    lastReasonCode: FALLBACK_REASON_CODES.OK,
    lastUpdateAt: null,
    lastOutcomeWasFallback: false,
    probeInFlight: false,
    probeToken: null,
  };
}

function createTierTotals() {
  return {
    l1: 0,
    l2: 0,
    l3: 0,
    l1ToL2: 0,
    l1ToL3: 0,
    l2ToL1: 0,
    l2ToL3: 0,
    l3ToL1: 0,
    l3ToL2: 0,
    circuitOpened: 0,
    pinnedComponents: 0,
    circuitResets: 0,
  };
}

export class FallbackPolicy {
  constructor(options = {}) {
    if (options === null || typeof options !== 'object') {
      throw new TypeError('createFallbackPolicy: options must be an object');
    }
    const clock = options.clock !== undefined ? options.clock : defaultClock;
    if (typeof clock !== 'function') throw new TypeError('FallbackPolicy: clock must be a function');
    this.clock = clock;

    const windowMs = options.windowMs !== undefined ? options.windowMs : DEFAULT_WINDOW_MS;
    if (typeof windowMs !== 'number' || !Number.isFinite(windowMs) || windowMs <= 0) {
      throw new RangeError(`FallbackPolicy: windowMs must be a positive finite number, got ${String(windowMs)}`);
    }
    this.windowMs = windowMs;

    const maxL3PerWindow = options.maxL3PerWindow !== undefined ? options.maxL3PerWindow : DEFAULT_MAX_L3_PER_WINDOW;
    if (!Number.isInteger(maxL3PerWindow) || maxL3PerWindow < 0) {
      throw new RangeError(`FallbackPolicy: maxL3PerWindow must be a non-negative integer, got ${String(maxL3PerWindow)}`);
    }
    this.maxL3PerWindow = maxL3PerWindow;

    let baseCooldownMs = DEFAULT_PIN_DURATION_MS;
    if (options.pinDurationMs !== undefined) baseCooldownMs = options.pinDurationMs;
    else if (options.recoveryCooldownMs !== undefined) baseCooldownMs = options.recoveryCooldownMs;
    if (typeof baseCooldownMs !== 'number' || !Number.isFinite(baseCooldownMs) || baseCooldownMs <= 0) {
      throw new RangeError(`FallbackPolicy: pinDurationMs/recoveryCooldownMs must be a positive finite number, got ${String(baseCooldownMs)}`);
    }
    this.baseCooldownMs = baseCooldownMs;
    this.pinDurationMs = baseCooldownMs;
    this.recoveryCooldownMs = baseCooldownMs;

    const maxBackoffMs = options.maxBackoffMs !== undefined ? options.maxBackoffMs : Math.max(DEFAULT_MAX_BACKOFF_MS, baseCooldownMs);
    if (typeof maxBackoffMs !== 'number' || !Number.isFinite(maxBackoffMs) || maxBackoffMs < baseCooldownMs) {
      throw new RangeError(`FallbackPolicy: maxBackoffMs must be a finite number >= base cooldown (${baseCooldownMs}), got ${String(maxBackoffMs)}`);
    }
    this.maxBackoffMs = maxBackoffMs;

    let recoverySuccessThreshold = DEFAULT_RECOVERY_SUCCESS_THRESHOLD;
    if (options.recoverySuccessThreshold !== undefined) recoverySuccessThreshold = options.recoverySuccessThreshold;
    else if (options.successThreshold !== undefined) recoverySuccessThreshold = options.successThreshold;
    if (!Number.isInteger(recoverySuccessThreshold) || recoverySuccessThreshold < 1) {
      throw new RangeError(`FallbackPolicy: recoverySuccessThreshold must be an integer >= 1, got ${String(recoverySuccessThreshold)}`);
    }
    this.recoverySuccessThreshold = recoverySuccessThreshold;

    if (options.onTransition !== undefined && typeof options.onTransition !== 'function') {
      throw new TypeError('FallbackPolicy: onTransition must be a function');
    }
    this.onTransition = options.onTransition || null;

    const metricsSink = options.metricsSink !== undefined ? options.metricsSink : null;
    if (metricsSink !== null && typeof metricsSink !== 'function' && (typeof metricsSink !== 'object' || metricsSink === null)) {
      throw new TypeError('FallbackPolicy: metricsSink must be a function or an object sink');
    }
    if (metricsSink !== null && typeof metricsSink !== 'function') {
      assertMetricsSink(metricsSink);
    }
    this.metricsSink = metricsSink;

    this._instances = new Map();
    this._nextProbeToken = 0;
    this._tierCounts = createTierTotals();
    this._reasonCounts = new Array(FALLBACK_REASON_COUNT).fill(0);
    this._totals = {
      l2Failures: 0,
      l2Retries: 0,
      bypassedL3: 0,
      circuitReopens: 0,
      circuitClosed: 0,
      halfOpenRounds: 0,
      halfOpenTrials: 0,
      halfOpenSuccesses: 0,
      halfOpenFailures: 0,
    };
  }

  _now() {
    let now;
    try {
      now = this.clock();
    } catch {
      throw new TypeError('FallbackPolicy: clock must return a finite number, got a throwing clock');
    }
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError(`FallbackPolicy: clock must return a finite number, got ${safeDescribe(now)}`);
    }
    return now;
  }

  _ensureState(instanceId) {
    assertInstanceId(instanceId);
    let state = this._instances.get(instanceId);
    if (!state) {
      state = createInstanceState(instanceId, this.baseCooldownMs);
      this._instances.set(instanceId, state);
    }
    return state;
  }

  _pruneWindow(state, now) {
    const events = state.windowEvents;
    let write = 0;
    for (let read = 0; read < events.length; read += 1) {
      const ev = events[read];
      const delta = now - ev.t;
      if (delta < 0 || delta < this.windowMs) {
        events[write] = ev;
        write += 1;
      }
    }
    if (write < events.length) events.length = write;
  }

  _countWindowL3(state, now) {
    let count = 0;
    const events = state.windowEvents;
    for (let i = 0; i < events.length; i += 1) {
      if (!events[i].l3New) continue;
      const delta = now - events[i].t;
      if (!(delta >= 0 && delta < this.windowMs)) continue;
      count += 1;
    }
    return count;
  }

  _windowReasonCounts(state, now = null) {
    const counts = new Array(FALLBACK_REASON_COUNT).fill(0);
    const events = state.windowEvents;
    for (let i = 0; i < events.length; i += 1) {
      if (now !== null) {
        const delta = now - events[i].t;
        if (!(delta >= 0 && delta < this.windowMs)) continue;
      }
      const code = events[i].reasonCode;
      if (code > 0) counts[code] += 1;
    }
    return counts;
  }

  _emitMetric(event) {
    const sink = this.metricsSink;
    if (!sink) return;
    try {
      if (typeof sink === 'function') sink(event);
      else if (typeof sink.record === 'function') sink.record(event);
      else if (typeof sink.push === 'function') sink.push(event);
      else if (typeof sink.increment === 'function') sink.increment(event.type || event.kind);
      else if (typeof sink.recordFallback === 'function' && event.type === 'bypass-l3') {
        sink.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
      }
    } catch {
      // Metric sinks must never break circuit-breaker state transitions.
    }
  }

  _emitTransition(event) {
    const full = {
      instanceId: event.instanceId,
      type: event.type,
      action: event.action || event.type,
      from: event.from,
      to: event.to,
      state: event.to,
      pinned: event.to === OPEN,
      reason: event.reason,
      reasonCode: event.reasonCode,
      timestamp: event.timestamp,
      cooldownMs: event.cooldownMs,
      nextProbeAt: event.nextProbeAt,
      l3EventsInWindow: event.l3EventsInWindow,
      consecutiveSuccesses: event.consecutiveSuccesses,
    };
    if (this.onTransition) {
      try {
        this.onTransition(full);
      } catch {
        // Observer errors are isolated from runtime updates.
      }
    }
    this._emitMetric({ kind: 'transition', ...full });
  }

  _refresh(state, now) {
    this._pruneWindow(state, now);
    if (state.phase === OPEN && state.nextProbeAt !== null && now >= state.nextProbeAt) {
      state.phase = HALF_OPEN;
      state.halfOpenEnteredAt = now;
      state.consecutiveSuccesses = 0;
      this._totals.halfOpenRounds += 1;
      this._emitTransition({
        instanceId: state.instanceId,
        type: 'half-open',
        action: 'probe-l1',
        from: OPEN,
        to: HALF_OPEN,
        reason: 'cooldown-expired',
        reasonCode: FALLBACK_REASON_CODES.OK,
        timestamp: now,
        cooldownMs: state.cooldownMs,
        nextProbeAt: null,
        l3EventsInWindow: this._countWindowL3(state, now),
        consecutiveSuccesses: state.consecutiveSuccesses,
      });
    }
  }

  _enterOpen(state, now, reason, reasonCode, isReopen) {
    const from = state.phase;
    state.phase = OPEN;
    state.pinnedAt = now;
    state.cooldownMs = isReopen
      ? Math.min(state.cooldownMs * 2, this.maxBackoffMs)
      : this.baseCooldownMs;
    const probeAt = now + state.cooldownMs;
    state.nextProbeAt = Number.isFinite(probeAt) ? probeAt : Number.MAX_VALUE;
    state.consecutiveSuccesses = 0;
    state.halfOpenEnteredAt = null;
    state.tripReason = reason || 'circuit-open';
    state.tripReasonCode = reasonCode;
    state.lastReason = state.tripReason;
    state.lastReasonCode = reasonCode;
    state.probeInFlight = false;
    state.probeToken = null;
    this._tierCounts.circuitOpened += 1;
    if (isReopen) {
      state.reopenCount += 1;
      this._totals.circuitReopens += 1;
      this._totals.halfOpenFailures += 1;
    } else {
      state.tripCount += 1;
    }
    this._emitTransition({
      instanceId: state.instanceId,
      type: isReopen ? 'circuit-reopen' : 'circuit-open',
      action: 'pin-l3',
      from,
      to: OPEN,
      reason: state.lastReason,
      reasonCode,
      timestamp: now,
      cooldownMs: state.cooldownMs,
      nextProbeAt: state.nextProbeAt,
      l3EventsInWindow: this._countWindowL3(state, now),
      consecutiveSuccesses: state.consecutiveSuccesses,
    });
  }

  _enterClosed(state, now, reason, type = 'circuit-close', action = 'unpin-l3') {
    const from = state.phase;
    state.phase = CLOSED;
    state.pinnedAt = null;
    state.nextProbeAt = null;
    state.halfOpenEnteredAt = null;
    state.cooldownMs = this.baseCooldownMs;
    state.consecutiveSuccesses = 0;
    state.windowEvents.length = 0;
    state.recoveryCount += 1;
    state.lastOutcomeWasFallback = false;
    state.probeInFlight = false;
    state.probeToken = null;
    state.lastReason = reason || 'recovered';
    state.lastReasonCode = FALLBACK_REASON_CODES.OK;
    this._totals.circuitClosed += 1;
    this._tierCounts.circuitResets += 1;
    this._emitTransition({
      instanceId: state.instanceId,
      type,
      action,
      from,
      to: CLOSED,
      reason: reason || 'recovered',
      reasonCode: FALLBACK_REASON_CODES.OK,
      timestamp: now,
      cooldownMs: state.cooldownMs,
      nextProbeAt: null,
      l3EventsInWindow: 0,
      consecutiveSuccesses: state.consecutiveSuccesses,
    });
  }

  _normalizeOutcome(result, bypassed, state) {
    const src = result !== null && typeof result === 'object' ? result : {};
    const rawTier = safeGet(src, 'tier');
    const action = safeGet(src, 'action');
    const pinnedL3 = safeGet(src, 'pinnedL3');
    const blocked = safeGet(src, 'blocked');
    const ok = safeGet(src, 'ok');
    const success = safeGet(src, 'success');
    const failed = safeGet(src, 'failed');
    const degraded = safeGet(src, 'degraded');
    const reason = safeGet(src, 'reason');
    const changedFlag = safeGet(src, 'changed');

    const explicitReason = resolveExplicitReasonCode(src);
    let tier = normalizeTier(rawTier);
    if (tier === null) {
      if (action === 'bypass-l3' || pinnedL3 === true || blocked === true) tier = 3;
      else if (explicitReason !== null) tier = TARGET_TIER_BY_REASON[explicitReason];
      else if (ok === false || success === false || failed === true || degraded === true) tier = 2;
      else tier = 1;
    }
    let reasonCode;
    if (tier === 3) {
      reasonCode = explicitReason !== null && explicitReason !== FALLBACK_REASON_CODES.OK
        ? explicitReason
        : FALLBACK_REASON_CODES.OTHER;
      if (bypassed && explicitReason === null) reasonCode = FALLBACK_REASON_CODES.CIRCUIT_OPEN;
    } else if (explicitReason !== null) {
      reasonCode = explicitReason;
    } else {
      reasonCode = tier === 2 ? FALLBACK_REASON_CODES.L1_ADMISSION_FAIL : FALLBACK_REASON_CODES.OK;
    }
    const reasonText = typeof reason === 'string' && reason.length > 0
      ? reason
      : (tier === 1 ? 'ok' : FALLBACK_REASON_KEYS[reasonCode]);
    const isBlockedBypass = Boolean(
      bypassed
      || blocked === true
      || action === 'bypass-l3'
      || (reasonCode === FALLBACK_REASON_CODES.CIRCUIT_OPEN && pinnedL3 === true)
      || (reasonCode === FALLBACK_REASON_CODES.CIRCUIT_OPEN && Boolean(state && state.phase === OPEN)),
    );
    const isL2Failure = tier === 2 && (
      reasonCode !== FALLBACK_REASON_CODES.OK
      || degraded === true
      || ok === false
      || success === false
      || failed === true
    );
    const isFailure = Boolean(
      tier === 3
      || isL2Failure
      || ok === false
      || success === false
      || failed === true
    );
    return { tier, reasonCode, reason: reasonText, isBlockedBypass, isL2Failure, isFailure, changed: Boolean(changedFlag) };
  }

  classifyResult(instanceId, result) {
    if (result === null || typeof result !== 'object') {
      throw new TypeError('FallbackPolicy.classifyResult: result must be an object');
    }
    return this._classify(instanceId, result, false);
  }

  _classify(instanceId, result, bypassed, probeInfo = null) {
    const existed = this._instances.has(instanceId);
    if (!existed && (bypassed || (probeInfo && probeInfo.isProbe))) {
      const outcome = this._normalizeOutcome(result, bypassed, null);
      return {
        instanceId,
        tier: outcome.tier,
        reason: outcome.reason,
        reasonCode: outcome.reasonCode,
        changed: outcome.changed,
        action: bypassed ? 'bypass-l3' : 'allow',
        pinned: bypassed,
        pinnedL3: bypassed,
        state: bypassed ? OPEN : CLOSED,
        phase: bypassed ? OPEN : CLOSED,
        circuitOpened: false,
        circuitClosed: false,
        l3EventsInWindow: 0,
        consecutiveSuccesses: 0,
        cooldownMs: this.baseCooldownMs,
        nextProbeAt: null,
      };
    }
    const state = this._ensureState(instanceId);
    const now = this._now();
    this._refresh(state, now);

    const outcome = this._normalizeOutcome(result, bypassed, state);
    const { tier, reasonCode, reason, isBlockedBypass, isL2Failure, isFailure } = outcome;

    if (bypassed) {
      return this._classifyObservationOnly(state, outcome, now, true);
    }

    if (probeInfo && probeInfo.isProbe) {
      if (state.probeToken === null || state.probeToken !== probeInfo.token) {
        return this._classifyObservationOnly(state, outcome, now, false);
      }
      state.probeInFlight = false;
      state.probeToken = null;
    } else if (state.phase === HALF_OPEN && !isBlockedBypass) {
      state.probeInFlight = false;
      state.probeToken = null;
    }

    const prevTier = state.hasTier ? state.currentTier : null;
    if (tier === 1) {
      this._tierCounts.l1 += 1;
    } else if (tier === 2) {
      this._tierCounts.l2 += 1;
    } else {
      this._tierCounts.l3 += 1;
    }
    if (prevTier !== null && prevTier !== tier) {
      this._tierCounts[`l${prevTier}ToL${tier}`] += 1;
    }
    state.currentTier = tier;
    state.hasTier = true;
    state.lastUpdateAt = now;

    let isL2Retry = false;
    if (tier === 2 && isL2Failure) {
      state.l2FailureCount += 1;
      this._totals.l2Failures += 1;
      if (state.lastOutcomeWasFallback) {
        isL2Retry = true;
        state.l2RetryCount += 1;
        this._totals.l2Retries += 1;
      }
      state.lastOutcomeWasFallback = true;
    } else if (tier === 1 || !isFailure) {
      state.lastOutcomeWasFallback = false;
    } else if (tier === 3 && !isBlockedBypass) {
      state.lastOutcomeWasFallback = true;
    }

    if (state.phase !== OPEN) {
      state.lastReason = reason;
      state.lastReasonCode = reasonCode;
    }

    if (tier === 2 || tier === 3) {
      if (tier === 3 || reasonCode > 0) {
        state.reasonCounts[reasonCode] += 1;
        this._reasonCounts[reasonCode] += 1;
      }
      if (tier === 3) state.l3ReasonCounts[reasonCode] += 1;
      if (!isBlockedBypass) {
        state.windowEvents.push({
          t: now,
          tier,
          reasonCode,
          l3New: tier === 3,
          l2Failure: tier === 2 && isL2Failure,
          l2Retry: isL2Retry,
        });
      }
    }

    if (isBlockedBypass) state.bypassedCount += 1;
    if (bypassed) {
      this._totals.bypassedL3 += 1;
      this._emitMetric({
        kind: 'bypass-l3',
        type: 'bypass-l3',
        instanceId,
        tier: 3,
        reason: state.tripReason,
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        timestamp: now,
      });
    }

    let circuitOpened = false;
    let circuitClosed = false;

    if (state.phase === CLOSED) {
      const l3InWindow = this._countWindowL3(state, now);
      const externalCircuit = reasonCode === FALLBACK_REASON_CODES.CIRCUIT_OPEN && (
        safeGet(result, 'blocked') === true || safeGet(result, 'pinnedL3') === true || safeGet(result, 'tier') === 3 || safeGet(result, 'tier') === '3'
      );
      if (externalCircuit || (!isBlockedBypass && tier === 3 && l3InWindow > this.maxL3PerWindow)) {
        this._enterOpen(state, now, reason, reasonCode, false);
        circuitOpened = true;
      }
    } else if (state.phase === HALF_OPEN) {
      this._totals.halfOpenTrials += 1;
      if (!isFailure) {
        state.consecutiveSuccesses += 1;
        this._totals.halfOpenSuccesses += 1;
        if (state.consecutiveSuccesses >= this.recoverySuccessThreshold) {
          this._enterClosed(state, now, 'recovered');
          circuitClosed = true;
        }
      } else {
        this._enterOpen(state, now, reason, reasonCode, true);
        circuitOpened = true;
      }
    }

    const phase = state.phase;
    return {
      instanceId,
      tier,
      reason,
      reasonCode,
      changed: Boolean(safeGet(result, 'changed')),
      action: phase === OPEN ? 'bypass-l3' : 'allow',
      pinned: phase === OPEN,
      pinnedL3: phase === OPEN,
      state: phase,
      phase,
      circuitOpened,
      circuitClosed,
      l3EventsInWindow: this._countWindowL3(state, now),
      consecutiveSuccesses: state.consecutiveSuccesses,
      cooldownMs: state.cooldownMs,
      nextProbeAt: state.nextProbeAt,
    };
  }

  _classifyObservationOnly(state, outcome, now, bypassed) {
    const { tier, reasonCode, reason, isBlockedBypass, changed } = outcome;
    const prevTier = state.hasTier ? state.currentTier : null;
    if (tier === 1) {
      this._tierCounts.l1 += 1;
    } else if (tier === 2) {
      this._tierCounts.l2 += 1;
    } else {
      this._tierCounts.l3 += 1;
      state.l3ReasonCounts[reasonCode] += 1;
    }
    if (prevTier !== null && prevTier !== tier) {
      this._tierCounts[`l${prevTier}ToL${tier}`] += 1;
    }
    state.currentTier = tier;
    state.hasTier = true;
    state.lastUpdateAt = now;
    if (state.phase !== OPEN) {
      state.lastReason = reason;
      state.lastReasonCode = reasonCode;
    }
    if (tier === 3 || (tier === 2 && reasonCode > 0)) {
      state.reasonCounts[reasonCode] += 1;
      this._reasonCounts[reasonCode] += 1;
    }
    if (bypassed || isBlockedBypass) {
      state.bypassedCount += 1;
    }
    if (bypassed) {
      this._totals.bypassedL3 += 1;
      this._emitMetric({
        kind: 'bypass-l3',
        type: 'bypass-l3',
        instanceId: state.instanceId,
        tier: 3,
        reason: state.tripReason,
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        timestamp: now,
      });
    }
    const phase = state.phase;
    return {
      instanceId: state.instanceId,
      tier,
      reason,
      reasonCode,
      changed: Boolean(changed),
      action: bypassed || phase === OPEN ? 'bypass-l3' : 'allow',
      pinned: bypassed || phase === OPEN,
      pinnedL3: bypassed || phase === OPEN,
      state: phase,
      phase,
      circuitOpened: false,
      circuitClosed: false,
      l3EventsInWindow: this._countWindowL3(state, now),
      consecutiveSuccesses: state.consecutiveSuccesses,
      cooldownMs: state.cooldownMs,
      nextProbeAt: state.nextProbeAt,
    };
  }

  beforeUpdate(instanceId) {
    const state = this._instances.get(instanceId);
    if (!state) {
      return {
        instanceId,
        action: 'allow',
        pinned: false,
        pinnedL3: false,
        reason: 'closed',
        reasonCode: FALLBACK_REASON_CODES.OK,
        state: CLOSED,
        phase: CLOSED,
        halfOpen: false,
      };
    }
    const now = this._now();
    this._refresh(state, now);
    if (state.phase === OPEN || state.probeInFlight) {
      const reason = state.probeInFlight ? 'probe-in-flight' : (state.tripReason || state.lastReason || 'circuit-open');
      return {
        instanceId,
        action: 'bypass-l3',
        pinned: true,
        pinnedL3: true,
        reason,
        reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        state: state.phase,
        phase: state.phase,
        halfOpen: state.phase === HALF_OPEN,
        probeInFlight: state.probeInFlight,
        retryAfterMs: state.nextProbeAt !== null ? Math.max(0, state.nextProbeAt - now) : 0,
        cooldownMs: state.cooldownMs,
      };
    }
    if (state.phase === HALF_OPEN) {
      this._nextProbeToken += 1;
      state.probeToken = this._nextProbeToken;
      state.probeInFlight = true;
      return {
        instanceId,
        action: 'allow',
        pinned: false,
        pinnedL3: false,
        reason: 'half-open-probe',
        reasonCode: FALLBACK_REASON_CODES.OK,
        state: HALF_OPEN,
        phase: HALF_OPEN,
        halfOpen: true,
        probeInFlight: true,
        probeToken: state.probeToken,
        consecutiveSuccesses: state.consecutiveSuccesses,
      };
    }
    return {
      instanceId,
      action: 'allow',
      pinned: false,
      pinnedL3: false,
      reason: 'closed',
      reasonCode: FALLBACK_REASON_CODES.OK,
      state: CLOSED,
      phase: CLOSED,
      halfOpen: false,
    };
  }

  decide(instanceId) {
    return this.beforeUpdate(instanceId);
  }

  isPinned(instanceId) {
    const state = this._instances.get(instanceId);
    if (!state) return false;
    const now = this._now();
    this._refresh(state, now);
    return state.phase === OPEN;
  }

  routeUpdate(instanceId, attemptFn, l3Fn) {
    assertInstanceId(instanceId);
    if (typeof attemptFn !== 'function') throw new TypeError('FallbackPolicy.routeUpdate: attemptFn must be a function');
    if (typeof l3Fn !== 'function') throw new TypeError('FallbackPolicy.routeUpdate: l3Fn must be a function');

    const directive = this.beforeUpdate(instanceId);
    if (directive.action === 'bypass-l3') {
      let l3Out;
      try {
        l3Out = l3Fn({
          instanceId,
          action: 'bypass-l3',
          pinned: true,
          reason: directive.reason,
          reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
        });
      } catch (err) {
        throw err;
      }
      if (isThenable(l3Out)) {
        return Promise.resolve(l3Out).then((value) => this._finishBypassL3(instanceId, value, directive));
      }
      return this._finishBypassL3(instanceId, l3Out, directive);
    }

    const isProbe = directive.halfOpen === true && directive.probeToken != null;
    const probeInfo = isProbe ? { isProbe: true, token: directive.probeToken } : null;
    const attemptCtx = {
      instanceId,
      state: directive.state,
      phase: directive.phase,
      halfOpen: directive.halfOpen === true,
      pinned: false,
    };
    try {
      const out = attemptFn(attemptCtx);
      if (isThenable(out)) {
        return Promise.resolve(out).then(
          (value) => {
            this._classifyAttemptReturn(instanceId, value, probeInfo);
            return value;
          },
          (err) => this._recoverAttemptError(instanceId, err, l3Fn, probeInfo),
        );
      }
      this._classifyAttemptReturn(instanceId, out, probeInfo);
      return out;
    } catch (err) {
      return this._recoverAttemptError(instanceId, err, l3Fn, probeInfo);
    }
  }

  _abortProbeIfOwned(instanceId, probeInfo) {
    if (!probeInfo || !probeInfo.isProbe) return;
    const state = this._instances.get(instanceId);
    if (!state || state.probeToken !== probeInfo.token) return;
    state.probeInFlight = false;
    state.probeToken = null;
  }

  _classifyAttemptReturn(instanceId, value, probeInfo = null) {
    if (value !== null && typeof value === 'object') {
      this._classify(instanceId, value, false, probeInfo);
    } else {
      this._classify(instanceId, { tier: 1, reason: 'ok', reasonCode: 0 }, false, probeInfo);
    }
  }

  _finishBypassL3(instanceId, value, directive) {
    const input = value !== null && typeof value === 'object'
      ? value
      : { tier: 3, reason: directive.reason, reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN };
    this._classify(instanceId, input, true);
    if (value !== null && typeof value === 'object') {
      const effectivePolicyState = this._instances.get(instanceId)?.phase || OPEN;
      let frozen = false;
      try {
        frozen = Object.isFrozen(value);
      } catch {
        frozen = false;
      }
      if (frozen) {
        try {
          return {
            ...value,
            action: 'bypass-l3',
            pinned: true,
            pinnedL3: true,
            policyState: effectivePolicyState,
          };
        } catch {
        }
      } else {
        try {
          const view = Array.isArray(value) ? value.slice() : { ...value };
          Object.defineProperties(view, {
            action: { value: 'bypass-l3', enumerable: false, configurable: true, writable: true },
            pinned: { value: true, enumerable: false, configurable: true, writable: true },
            pinnedL3: { value: true, enumerable: false, configurable: true, writable: true },
            policyState: { value: effectivePolicyState, enumerable: false, configurable: true, writable: true },
          });
          return view;
        } catch {
        }
      }
    }
    return {
      action: 'bypass-l3',
      pinned: true,
      pinnedL3: true,
      tier: 3,
      reason: directive.reason,
      reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
      value,
    };
  }

  _recoverAttemptError(instanceId, err, l3Fn, probeInfo = null) {
    const isErrObj = err !== null && (typeof err === 'object' || typeof err === 'function');
    const rawMessage = isErrObj ? safeGet(err, 'message') : undefined;
    let message;
    try {
      message = rawMessage ? String(rawMessage) : String(err);
    } catch {
      message = '[unprintable error]';
    }
    const explicit = isErrObj ? lookupReasonCode(safeGet(err, 'reasonCode')) : null;
    const reasonCode = explicit !== null && explicit !== 0 ? explicit : FALLBACK_REASON_CODES.OTHER;

    if (isErrObj && (safeGet(err, 'tier') === 3 || safeGet(err, 'l3Executed') === true || safeGet(err, 'l3FallbackExecuted') === true)) {
      const errResult = safeGet(err, 'result');
      const already = errResult && typeof errResult === 'object'
        ? errResult
        : { tier: 3, reason: 'attempt-error', reasonCode, error: message };
      this._classify(instanceId, already, false, probeInfo);
      return errResult !== undefined ? errResult : already;
    }

    const ctx = { instanceId, action: 'fallback-l3', reason: 'attempt-error', reasonCode, error: message, pinned: false };
    const accountL3 = (value) => {
      const base = value !== null && typeof value === 'object' ? value : {};
      const baseReasonCode = safeGet(base, 'reasonCode');
      const baseReason = safeGet(base, 'reason');
      const l3Code = lookupReasonCode(baseReasonCode);
      const synth = {
        tier: 3,
        reason: typeof baseReason === 'string' && baseReason ? baseReason : 'attempt-error',
        reasonCode: l3Code !== null && l3Code !== 0 ? l3Code : reasonCode,
        error: message,
      };
      if (value !== null && typeof value === 'object') {
        try {
          Object.assign(synth, base);
          synth.tier = 3;
          synth.reasonCode = l3Code !== null && l3Code !== 0 ? l3Code : reasonCode;
          synth.error = message;
        } catch {
        }
      }
      if (typeof baseReason === 'string' && baseReason) synth.reason = baseReason;
      this._classify(instanceId, synth, false, probeInfo);
      return value !== undefined ? value : synth;
    };
    const onL3Error = (l3Err) => {
      this._abortProbeIfOwned(instanceId, probeInfo);
      throw l3Err;
    };

    let l3Out;
    try {
      l3Out = l3Fn(ctx);
    } catch (l3Err) {
      return onL3Error(l3Err);
    }
    if (isThenable(l3Out)) return Promise.resolve(l3Out).then(accountL3, onL3Error);
    return accountL3(l3Out);
  }

  _snapshotInstance(state, now) {
    this._pruneWindow(state, now);
    const windowReasonCounts = this._windowReasonCounts(state, now);
    let l2EventsInWindow = 0;
    let l2FailuresInWindow = 0;
    let l2RetriesInWindow = 0;
    for (let i = 0; i < state.windowEvents.length; i += 1) {
      const ev = state.windowEvents[i];
      const delta = now - ev.t;
      if (!(delta >= 0 && delta < this.windowMs)) continue;
      if (ev.tier === 2) l2EventsInWindow += 1;
      if (ev.l2Failure) l2FailuresInWindow += 1;
      if (ev.l2Retry) l2RetriesInWindow += 1;
    }
    const windowReasonsByKey = {};
    for (const key of FALLBACK_REASON_KEYS) {
      windowReasonsByKey[key] = windowReasonCounts[FALLBACK_REASON_CODES[key]];
    }
    const reasonCountsByKey = {};
    for (const key of FALLBACK_REASON_KEYS) {
      reasonCountsByKey[key] = state.reasonCounts[FALLBACK_REASON_CODES[key]];
    }
    return {
      instanceId: state.instanceId,
      state: state.phase,
      phase: state.phase,
      currentTier: state.currentTier,
      pinned: state.phase === OPEN,
      pinnedL3: state.phase === OPEN,
      halfOpen: state.phase === HALF_OPEN,
      pinnedAt: state.pinnedAt,
      nextProbeAt: state.nextProbeAt,
      retryAfterMs: state.phase === OPEN && state.nextProbeAt !== null ? Math.max(0, state.nextProbeAt - now) : 0,
      cooldownMs: state.cooldownMs,
      consecutiveSuccesses: state.consecutiveSuccesses,
      l3EventsInWindow: this._countWindowL3(state, now),
      l2EventsInWindow,
      l2FailuresInWindow,
      l2RetriesInWindow,
      reasonCountsInWindow: windowReasonCounts,
      windowReasonCounts: windowReasonsByKey,
      reasonCounts: state.reasonCounts.slice(),
      reasonCountsByKey,
      l3ReasonCounts: state.l3ReasonCounts.slice(),
      l2FailureCount: state.l2FailureCount,
      l2RetryCount: state.l2RetryCount,
      bypassedCount: state.bypassedCount,
      tripCount: state.tripCount,
      reopenCount: state.reopenCount,
      recoveryCount: state.recoveryCount,
      reason: state.phase === OPEN ? state.tripReason : state.lastReason,
      reasonCode: state.phase === OPEN ? state.tripReasonCode : state.lastReasonCode,
      lastReason: state.lastReason,
      lastReasonCode: state.lastReasonCode,
      lastUpdateAt: state.lastUpdateAt,
    };
  }

  getState(instanceId) {
    const state = this._instances.get(instanceId);
    if (!state) return null;
    const now = this._now();
    this._refresh(state, now);
    return this._snapshotInstance(state, now);
  }

  snapshot() {
    const now = this._now();
    const instances = [];
    for (const state of this._instances.values()) {
      this._refresh(state, now);
      instances.push(this._snapshotInstance(state, now));
    }
    const circuits = instances.filter((item) => item.state !== CLOSED || item.pinned);
    const pinnedList = instances.filter((item) => item.pinned);
    let closedCount = 0;
    let halfOpenCount = 0;
    for (const item of instances) {
      if (item.state === CLOSED) closedCount += 1;
      else if (item.state === HALF_OPEN) halfOpenCount += 1;
    }
    this._tierCounts.pinnedComponents = pinnedList.length;

    const halfOpenSuccessRate = this._totals.halfOpenTrials > 0
      ? this._totals.halfOpenSuccesses / this._totals.halfOpenTrials
      : 0;

    return {
      timestamp: now,
      windowMs: this.windowMs,
      maxL3PerWindow: this.maxL3PerWindow,
      pinDurationMs: this.pinDurationMs,
      recoveryCooldownMs: this.recoveryCooldownMs,
      baseCooldownMs: this.baseCooldownMs,
      maxBackoffMs: this.maxBackoffMs,
      recoverySuccessThreshold: this.recoverySuccessThreshold,
      tierCounts: { ...this._tierCounts },
      fallbackCounts: this._reasonCounts.slice(),
      fallbackReasonCounts: this._reasonCounts.slice(),
      reasonCounts: this._reasonCounts.slice(),
      l2Failures: this._totals.l2Failures,
      l2Retries: this._totals.l2Retries,
      bypassedL3: this._totals.bypassedL3,
      circuitReopens: this._totals.circuitReopens,
      circuitClosed: this._totals.circuitClosed,
      pinnedCount: pinnedList.length,
      pinnedInstanceCount: pinnedList.length,
      pinnedInstances: pinnedList.map((item) => item.instanceId),
      halfOpenCount,
      openCount: pinnedList.length,
      closedCount,
      trackedInstances: instances.length,
      halfOpen: {
        rounds: this._totals.halfOpenRounds,
        trials: this._totals.halfOpenTrials,
        successes: this._totals.halfOpenSuccesses,
        failures: this._totals.halfOpenFailures,
        recovered: this._totals.circuitClosed,
        successRate: halfOpenSuccessRate,
      },
      halfOpenTrials: this._totals.halfOpenTrials,
      halfOpenSuccesses: this._totals.halfOpenSuccesses,
      halfOpenFailures: this._totals.halfOpenFailures,
      halfOpenSuccessRate,
      circuits,
      circuitList: circuits.slice(),
      instances,
    };
  }

  getSnapshot() {
    return this.snapshot();
  }

  getMetrics() {
    return this.snapshot();
  }

  resetInstance(instanceId) {
    const state = this._instances.get(instanceId);
    if (!state) return false;
    const now = this._now();
    this._refresh(state, now);
    if (state.phase !== CLOSED) {
      this._enterClosed(state, now, 'manual-reset', 'circuit-reset', 'reset-instance');
    } else {
      state.windowEvents.length = 0;
      state.consecutiveSuccesses = 0;
      state.cooldownMs = this.baseCooldownMs;
      state.lastOutcomeWasFallback = false;
    }
    return true;
  }

  unpinInstance(instanceId) {
    return this.resetInstance(instanceId);
  }

  detach(instanceId) {
    const state = this._instances.get(instanceId);
    if (!state) return false;
    const now = this._now();
    this._refresh(state, now);
    if (state.phase !== CLOSED) {
      this._enterClosed(state, now, 'offscreen-detach', 'circuit-reset', 'detach');
    }
    this._instances.delete(instanceId);
    return true;
  }

  reset() {
    const now = this._now();
    for (const state of this._instances.values()) {
      if (state.phase !== CLOSED) {
        this._enterClosed(state, now, 'policy-reset', 'circuit-reset', 'reset');
      }
    }
    this._instances.clear();
    this._tierCounts = createTierTotals();
    this._reasonCounts.fill(0);
    for (const key of Object.keys(this._totals)) this._totals[key] = 0;
    return this;
  }
}

export function createFallbackPolicy(options = {}) {
  return new FallbackPolicy(options);
}

export default createFallbackPolicy;
