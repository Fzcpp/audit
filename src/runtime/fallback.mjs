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

function assertTier(tier) {
  if (tier !== 1 && tier !== 2 && tier !== 3) {
    throw new RangeError(`TierController: tier must be 1, 2 or 3, got ${tier}`);
  }
}

function assertReasonCode(code) {
  if (!Number.isInteger(code) || code < 0 || code >= FALLBACK_REASON_COUNT) {
    throw new RangeError(`TierController: reasonCode must be an integer in [0, ${FALLBACK_REASON_COUNT - 1}], got ${code}`);
  }
}

export class TierController {
  constructor(options = {}) {
    const { clock = defaultClock, metrics } = options;
    if (typeof clock !== 'function') throw new TypeError('TierController: clock must be a function');
    if (!metrics || typeof metrics.recordFallback !== 'function' || !metrics.tierCounts) {
      throw new TypeError('TierController: metrics from createMetrics() is required');
    }
    this.clock = clock;
    this.metrics = metrics;
    this._states = new Map();
  }

  _key(handleOrId) {
    let slotId;
    if (handleOrId && typeof handleOrId === 'object') slotId = handleOrId.slotId;
    else slotId = handleOrId;
    if (!Number.isInteger(slotId) || slotId <= 0) {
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
    const now = this.clock();
    return {
      currentTier: state.currentTier,
      pinned: state.pinned,
      pinnedL3: state.pinned,
      pinnedAt: state.pinnedAt,
      l3FallbackCount: state.l3FallbackCount,
      l3ReasonCounts: Array.from(state.l3ReasonCounts),
      l3EventsInWindow: countInWindow(state, now),
      blockedAttempts: state.blockedAttempts,
    };
  }

  recordTier(handle, tier, reasonCode = 0) {
    assertTier(tier);
    assertReasonCode(reasonCode);
    const state = this._ensure(handle);
    const previous = state.currentTier;
    if (tier === 1) this.metrics.tierCounts.l1 += 1;
    else if (tier === 2) this.metrics.tierCounts.l2 += 1;
    else this.metrics.tierCounts.l3 += 1;
    if (previous !== tier) {
      const transitionKey = `l${previous}ToL${tier}`;
      if (this.metrics.tierCounts[transitionKey] !== undefined) {
        this.metrics.tierCounts[transitionKey] += 1;
      }
      state.currentTier = tier;
    }
    if (tier === 2) {
      if (reasonCode > 0) this.metrics.recordFallback(reasonCode);
      return { tier: 2, reasonCode, pinnedL3: state.pinned, circuitOpened: false };
    }
    if (tier === 3) {
      const effectiveReason = reasonCode === 0 ? FALLBACK_REASON_CODES.OTHER : reasonCode;
      this.metrics.recordFallback(effectiveReason);
      state.l3FallbackCount += 1;
      state.l3ReasonCounts[effectiveReason] += 1;
      const now = this.clock();
      if (typeof now !== 'number' || !Number.isFinite(now)) {
        throw new TypeError(`TierController: clock must return a finite number, got ${String(now)}`);
      }
      state.timestamps[state.ringPtr] = now;
      state.ringPtr = (state.ringPtr + 1) % L3_RING_SIZE;
      const eventsInWindow = countInWindow(state, now);
      let circuitOpened = false;
      if (eventsInWindow > L3_PIN_THRESHOLD && !state.pinned) {
        state.pinned = true;
        state.pinnedAt = now;
        this.metrics.tierCounts.circuitOpened += 1;
        this.metrics.tierCounts.pinnedComponents += 1;
        circuitOpened = true;
      }
      return {
        tier: 3,
        reasonCode: effectiveReason,
        pinnedL3: state.pinned,
        circuitOpened,
        l3EventsInWindow: eventsInWindow,
      };
    }
    return { tier: 1, reasonCode, pinnedL3: state.pinned, circuitOpened: false };
  }

  recordBlocked(handle) {
    const state = this._ensure(handle);
    this.metrics.tierCounts.l3 += 1;
    this.metrics.recordFallback(FALLBACK_REASON_CODES.CIRCUIT_OPEN);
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
      this.metrics.tierCounts.pinnedComponents = Math.max(0, this.metrics.tierCounts.pinnedComponents - 1);
      this.metrics.tierCounts.circuitResets += 1;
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
