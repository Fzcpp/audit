import { FALLBACK_REASON_CODES, FALLBACK_REASON_COUNT } from './metrics.mjs';

export { FALLBACK_REASON_CODES };

export const L3_WINDOW_MS = 1000;
export const L3_PIN_THRESHOLD = 5;
export const L3_RING_SIZE = 6;

function defaultClock() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

function createTierState() {
  return {
    currentTier: 1,
    pinned: false,
    pinnedAt: 0,
    ringPtr: 0,
    timestamps: new Float64Array(L3_RING_SIZE).fill(NaN),
    l3FallbackCount: 0,
    l3ReasonCounts: new Uint32Array(FALLBACK_REASON_COUNT),
    blockedAttempts: 0,
  };
}

function countInWindow(state, now) {
  let count = 0;
  const timestamps = state.timestamps;
  for (let i = 0; i < timestamps.length; i += 1) {
    const ts = timestamps[i];
    if (Number.isNaN(ts)) continue;
    const delta = now - ts;
    if (delta >= 0 && delta < L3_WINDOW_MS) count += 1;
  }
  return count;
}

function countProspectiveInWindow(state, now) {
  let count = 1;
  const timestamps = state.timestamps;
  for (let i = 0; i < timestamps.length; i += 1) {
    if (i === state.ringPtr) continue;
    const ts = timestamps[i];
    if (Number.isNaN(ts)) continue;
    const delta = now - ts;
    if (delta >= 0 && delta < L3_WINDOW_MS) count += 1;
  }
  return count;
}

function describeValue(value) {
  try {
    const type = typeof value;
    if (type === 'number') return Number.isFinite(value) ? String(value) : String(value);
    if (type === 'bigint') return `${value}n`;
    if (type === 'symbol') return value.toString();
    if (value === null) return 'null';
    if (type === 'string') return JSON.stringify(value);
    if (type === 'boolean' || type === 'undefined') return String(value);
    if (Array.isArray(value)) return 'array';
    return type;
  } catch {
    return 'unknown';
  }
}

function describeError(err) {
  try {
    if (err && typeof err.message === 'string') return err.message;
    return String(err);
  } catch {
    return 'unknown error';
  }
}

const REQUIRED_TIER_COUNTERS = ['l1', 'l2', 'l3', 'pinnedComponents', 'circuitOpened'];

function nextCounterValue(current) {
  return (Number.isSafeInteger(current) && current >= 0 ? current : 0) + 1;
}

function readOptionsField(options, field) {
  try {
    return options[field];
  } catch (err) {
    throw new TypeError(`TierController: options.${field} could not be read: ${describeError(err)}`);
  }
}

function validateMetrics(metrics) {
  if (!metrics || (typeof metrics !== 'object' && typeof metrics !== 'function')) {
    throw new TypeError('TierController: metrics from createMetrics() is required');
  }
  let recordFallback;
  try {
    recordFallback = metrics.recordFallback;
  } catch (err) {
    throw new TypeError(`TierController: metrics.recordFallback could not be read: ${describeError(err)}`);
  }
  if (typeof recordFallback !== 'function') {
    throw new TypeError('TierController: metrics from createMetrics() is required');
  }
  let tierCounts;
  try {
    tierCounts = metrics.tierCounts;
  } catch (err) {
    throw new TypeError(`TierController: metrics.tierCounts could not be read: ${describeError(err)}`);
  }
  if (!tierCounts || typeof tierCounts !== 'object') {
    throw new TypeError('TierController: metrics from createMetrics() is required');
  }
  for (const key of REQUIRED_TIER_COUNTERS) {
    let value;
    try {
      value = tierCounts[key];
    } catch (err) {
      throw new TypeError(`TierController: metrics.tierCounts.${key} could not be read: ${describeError(err)}`);
    }
    if (!Number.isInteger(value) || value < 0) {
      throw new TypeError(
        `TierController: metrics.tierCounts.${key} must be a non-negative integer, got ${describeValue(value)}`,
      );
    }
    // Frozen / accessor-only counters cannot be incremented later; reject
    // them now instead of failing obscurely on the first recordTier call.
    let descriptor;
    try {
      descriptor = Object.getOwnPropertyDescriptor(tierCounts, key);
    } catch (err) {
      throw new TypeError(`TierController: metrics.tierCounts.${key} could not be inspected: ${describeError(err)}`);
    }
    if (!descriptor || descriptor.writable !== true) {
      throw new TypeError(`TierController: metrics.tierCounts.${key} must be writable`);
    }
  }
}

function assertTier(tier) {
  if (tier !== 1 && tier !== 2 && tier !== 3) {
    throw new RangeError(`TierController: tier must be 1, 2 or 3, got ${describeValue(tier)}`);
  }
}

function assertReasonCode(code) {
  if (!Number.isInteger(code) || code < 0 || code >= FALLBACK_REASON_COUNT) {
    throw new RangeError(`TierController: reasonCode must be an integer in [0, ${FALLBACK_REASON_COUNT - 1}], got ${describeValue(code)}`);
  }
}

function assertL3State(state, effectiveReason) {
  try {
    if (!Number.isSafeInteger(state.l3FallbackCount) || state.l3FallbackCount < 0) {
      throw new TypeError('TierController: tier-3 state l3FallbackCount must be a non-negative integer');
    }
    if (!Number.isInteger(state.ringPtr) || state.ringPtr < 0 || state.ringPtr >= L3_RING_SIZE) {
      throw new TypeError(`TierController: tier-3 state ringPtr must be an integer in [0, ${L3_RING_SIZE - 1}]`);
    }
    const reasonCounts = state.l3ReasonCounts;
    if (!reasonCounts || typeof reasonCounts !== 'object') {
      throw new TypeError('TierController: tier-3 state l3ReasonCounts must be an object');
    }
    const reasonCount = reasonCounts[effectiveReason];
    if (!Number.isSafeInteger(reasonCount) || reasonCount < 0) {
      throw new TypeError('TierController: tier-3 state l3ReasonCounts entry must be a non-negative integer');
    }
    const timestamps = state.timestamps;
    if (!timestamps || typeof timestamps !== 'object' || timestamps.length !== L3_RING_SIZE) {
      throw new TypeError(`TierController: tier-3 state timestamps must hold ${L3_RING_SIZE} entries`);
    }
  } catch (err) {
    if (err instanceof TypeError) throw err;
    throw new TypeError(`TierController: tier-3 state could not be validated: ${describeError(err)}`);
  }
}

function readStateNow(clock) {
  try {
    const now = clock();
    if (typeof now !== 'number' || !Number.isFinite(now)) return NaN;
    return now;
  } catch {
    return NaN;
  }
}

function metricsError(err) {
  return new TypeError(`TierController: metrics recording failed: ${describeError(err)}`);
}

export class TierController {
  constructor(options = {}) {
    if (options === null || (typeof options !== 'object' && typeof options !== 'function')) {
      throw new TypeError('TierController: options must be an object');
    }
    const clockValue = readOptionsField(options, 'clock');
    const clock = clockValue === undefined ? defaultClock : clockValue;
    const metrics = readOptionsField(options, 'metrics');
    if (typeof clock !== 'function') throw new TypeError('TierController: clock must be a function');
    validateMetrics(metrics);
    this.clock = clock;
    this.metrics = metrics;
    this._states = new Map();
  }

  _key(handleOrId) {
    let slotId;
    let readOk = true;
    try {
      slotId = (handleOrId && typeof handleOrId === 'object') ? handleOrId.slotId : handleOrId;
    } catch {
      readOk = false;
    }
    if (!readOk || !Number.isInteger(slotId) || slotId <= 0) {
      throw new TypeError('TierController: expected an instance handle with a positive slotId');
    }
    return slotId;
  }

  attach(handle) {
    const key = this._key(handle);
    let state = this._states.get(key);
    if (!state) {
      state = createTierState();
      this._states.set(key, state);
    }
    return state;
  }

  _ensure(handle) {
    const key = this._key(handle);
    let state = this._states.get(key);
    if (!state) {
      state = createTierState();
      this._states.set(key, state);
    }
    return state;
  }

  isPinned(handle) {
    const state = this._states.get(this._key(handle));
    return Boolean(state && state.pinned);
  }

  getState(handle) {
    const state = this._states.get(this._key(handle));
    if (!state) return null;
    const now = readStateNow(this.clock);
    return {
      currentTier: state.currentTier,
      pinned: state.pinned,
      pinnedL3: state.pinned,
      pinnedAt: state.pinnedAt,
      l3FallbackCount: state.l3FallbackCount,
      l3ReasonCounts: Array.from(state.l3ReasonCounts),
      l3EventsInWindow: Number.isFinite(now) ? countInWindow(state, now) : 0,
      blockedAttempts: state.blockedAttempts,
    };
  }

  recordTier(handle, tier, reasonCode = 0) {
    assertTier(tier);
    assertReasonCode(reasonCode);
    const key = this._key(handle);
    let now;
    try {
      now = this.clock();
    } catch (err) {
      throw new TypeError(`TierController: clock must return a finite number, got ${describeValue(now)} (${describeError(err)})`);
    }
    if (typeof now !== 'number' || !Number.isFinite(now)) {
      throw new TypeError(`TierController: clock must return a finite number, got ${describeValue(now)}`);
    }
    let state = this._states.get(key);
    const created = !state;
    if (created) {
      state = createTierState();
    }
    const previous = state.currentTier;
    const tierCounts = this.metrics.tierCounts;
    const tierKey = tier === 1 ? 'l1' : tier === 2 ? 'l2' : 'l3';
    const transitionKey = previous !== tier ? `l${previous}ToL${tier}` : null;
    let tierCountBefore;
    let transitionBefore;
    let hasTransitionBefore = false;
    try {
      if (tierCounts === null || typeof tierCounts !== 'object') throw new Error('metrics.tierCounts is missing');
      tierCountBefore = tierCounts[tierKey];
      if (transitionKey !== null) {
        const existing = tierCounts[transitionKey];
        if (existing !== undefined) {
          hasTransitionBefore = true;
          transitionBefore = existing;
          tierCounts[transitionKey] = nextCounterValue(existing);
        }
      }
      tierCounts[tierKey] = nextCounterValue(tierCountBefore);
    } catch (err) {
      try {
        if (tierCounts && typeof tierCounts === 'object') {
          if (tierCountBefore !== undefined) tierCounts[tierKey] = tierCountBefore;
          if (hasTransitionBefore && transitionKey !== null) tierCounts[transitionKey] = transitionBefore;
        }
      } catch { /* best-effort rollback */ }
      if (created) {
        // State was never stored, so nothing to roll back.
      }
      throw metricsError(err);
    }
    if (tier === 3) {
      const effectiveReason = reasonCode === 0 ? FALLBACK_REASON_CODES.OTHER : reasonCode;
      try {
        assertL3State(state, effectiveReason);
      } catch (err) {
        try {
          if (tierCounts && typeof tierCounts === 'object') {
            if (tierCountBefore !== undefined) tierCounts[tierKey] = tierCountBefore;
            if (hasTransitionBefore && transitionKey !== null) tierCounts[transitionKey] = transitionBefore;
          }
        } catch { /* best-effort rollback */ }
        throw err;
      }
      if (created) this._states.set(key, state);
      state.currentTier = tier;
      return this._recordTier3(state, key, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, effectiveReason, now);
    }
    if (created) this._states.set(key, state);
    state.currentTier = tier;
    if (tier === 2) {
      if (reasonCode > 0) {
        try {
          this.metrics.recordFallback(reasonCode);
        } catch (err) {
          this._rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, key);
          throw metricsError(err);
        }
      }
      return { tier: 2, reasonCode, pinnedL3: state.pinned, circuitOpened: false };
    }
    return { tier: 1, reasonCode, pinnedL3: state.pinned, circuitOpened: false };
  }

  _recordTier3(state, key, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, effectiveReason, now) {
    const l3Snapshot = {
      l3FallbackCount: state.l3FallbackCount,
      reasonCount: state.l3ReasonCounts[effectiveReason],
      ringPtr: state.ringPtr,
      previousTimestamp: state.timestamps[state.ringPtr],
    };
    const recordL3State = () => {
      state.l3FallbackCount += 1;
      state.l3ReasonCounts[effectiveReason] += 1;
      state.timestamps[state.ringPtr] = now;
      state.ringPtr = (state.ringPtr + 1) % L3_RING_SIZE;
    };
    const eventsInWindow = countProspectiveInWindow(state, now);
    let circuitOpened = false;
    let pinSnapshot;
    try {
      let pinBefore;
      if (eventsInWindow > L3_PIN_THRESHOLD && !state.pinned) {
        pinBefore = {
          pinned: state.pinned,
          pinnedAt: state.pinnedAt,
          circuitOpened: this.metrics.tierCounts.circuitOpened,
          pinnedComponents: this.metrics.tierCounts.pinnedComponents,
        };
        pinSnapshot = pinBefore;
        const tierCounts = this.metrics.tierCounts;
        tierCounts.circuitOpened = nextCounterValue(pinBefore.circuitOpened);
        tierCounts.pinnedComponents = nextCounterValue(pinBefore.pinnedComponents);
      }
      this.metrics.recordFallback(effectiveReason);
      recordL3State();
      if (pinBefore) {
        state.pinned = true;
        state.pinnedAt = now;
        circuitOpened = true;
      }
    } catch (err) {
      const shouldRollbackPin = pinSnapshot !== undefined;
      try {
        state.l3FallbackCount = l3Snapshot.l3FallbackCount;
        state.l3ReasonCounts[effectiveReason] = l3Snapshot.reasonCount;
        state.timestamps[l3Snapshot.ringPtr] = l3Snapshot.previousTimestamp;
        state.ringPtr = l3Snapshot.ringPtr;
        if (shouldRollbackPin) {
          state.pinned = pinSnapshot.pinned;
          state.pinnedAt = pinSnapshot.pinnedAt;
        }
      } catch { /* best-effort L3 rollback */ }
      if (shouldRollbackPin) {
        try {
          const tierCounts = this.metrics.tierCounts;
          if (tierCounts && typeof tierCounts === 'object') {
            tierCounts.circuitOpened = pinSnapshot.circuitOpened;
            tierCounts.pinnedComponents = pinSnapshot.pinnedComponents;
          }
        } catch { /* best-effort pin rollback */ }
      }
      this._rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previous, created, key);
      throw metricsError(err);
    }
    return {
      tier: 3,
      reasonCode: effectiveReason,
      pinnedL3: state.pinned,
      circuitOpened,
      l3EventsInWindow: eventsInWindow,
    };
  }

  _rollbackTierWrite(state, tierKey, tierCountBefore, transitionKey, transitionBefore, hasTransitionBefore, previousTier, created, key, pinSnapshot = null) {
    try {
      const tierCounts = this.metrics && this.metrics.tierCounts;
      if (tierCounts && typeof tierCounts === 'object') {
        if (tierCountBefore !== undefined) tierCounts[tierKey] = tierCountBefore;
        if (hasTransitionBefore && transitionKey !== null) tierCounts[transitionKey] = transitionBefore;
        if (pinSnapshot) {
          tierCounts.circuitOpened = pinSnapshot.circuitOpened;
          tierCounts.pinnedComponents = pinSnapshot.pinnedComponents;
        }
      }
    } catch { /* best-effort rollback */ }
    try {
      if (created) {
        this._states.delete(key);
      } else if (state) {
        state.currentTier = previousTier;
        if (pinSnapshot) {
          state.pinned = pinSnapshot.pinned;
          state.pinnedAt = pinSnapshot.pinnedAt;
        }
      }
    } catch { /* best-effort rollback */ }
  }

  recordBlocked(handle) {
    const key = this._key(handle);
    let state = this._states.get(key);
    const created = !state;
    if (created) {
      state = createTierState();
    }
    const tierCounts = this.metrics.tierCounts;
    let l3Before;
    try {
      if (tierCounts === null || typeof tierCounts !== 'object') throw new Error('metrics.tierCounts is missing');
      l3Before = tierCounts.l3;
      tierCounts.l3 = nextCounterValue(l3Before);
      this.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
    } catch (err) {
      try {
        if (tierCounts && typeof tierCounts === 'object' && l3Before !== undefined) {
          tierCounts.l3 = l3Before;
        }
      } catch { /* best-effort rollback */ }
      throw metricsError(err);
    }
    if (created) this._states.set(key, state);
    state.blockedAttempts += 1;
    return {
      tier: 3,
      reasonCode: FALLBACK_REASON_CODES.CIRCUIT_OPEN,
      pinnedL3: state.pinned,
      circuitOpened: false,
      blocked: true,
    };
  }

  detach(handle) {
    const key = this._key(handle);
    const state = this._states.get(key);
    if (!state) return false;
    if (state.pinned) {
      const tierCounts = this.metrics.tierCounts;
      try {
        const current = tierCounts && typeof tierCounts === 'object' ? tierCounts.pinnedComponents : undefined;
        const safeCurrent = Number.isInteger(current) && current >= 0 ? current : 0;
        tierCounts.pinnedComponents = Math.max(0, safeCurrent - 1);
        tierCounts.circuitResets += 1;
      } catch { /* pinned counter rollback is best-effort; state removal still proceeds */ }
    }
    this._states.delete(key);
    return true;
  }

  get pinnedCount() {
    let count = 0;
    for (const state of this._states.values()) {
      if (state.pinned) count += 1;
    }
    return count;
  }
}

export { defaultClock };
