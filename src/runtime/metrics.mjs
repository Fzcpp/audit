export const FALLBACK_REASON_CODES = Object.freeze({
  OK: 0,
  L1_ADMISSION_FAIL: 1,
  EXTRA_KEY_CHANGE: 2,
  CONTEXT_FINGERPRINT_MISS: 3,
  FONT_NOT_VERIFIED_OR_CHAR_MISS: 4,
  BOX_TOLERANCE_EXCEEDED: 5,
  SELF_HEAL_FULL_FAILED: 6,
  BRIDGE_REJECT: 7,
  UNSUPPORTED_CSS_OR_TREE: 8,
  GLOBAL_EPOCH_CHANGED: 9,
  CIRCUIT_OPEN: 10,
  OTHER: 11,
});

export const FALLBACK_REASON_COUNT = 12;

export const FALLBACK_REASON_KEYS = Object.freeze(Object.keys(FALLBACK_REASON_CODES));

function describeValue(value) {
  try {
    return String(value);
  } catch {
    try {
      return Object.prototype.toString.call(value);
    } catch {
      return '[unprintable]';
    }
  }
}

function assertReasonCode(code) {
  if (!Number.isInteger(code) || code < 0 || code >= FALLBACK_REASON_COUNT) {
    throw new RangeError(`metrics: fallback reason code must be an integer in [0, ${FALLBACK_REASON_COUNT - 1}], got ${describeValue(code)}`);
  }
}

function assertCount(method, count) {
  if (!Number.isInteger(count) || count < 0) {
    throw new RangeError(`metrics.${method}: count must be a non-negative integer, got ${describeValue(count)}`);
  }
}

export function createMetrics() {
  const tierCounts = {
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
    fullTreeScans: 0,
    kernelSteps: 0,
    measureTextCalls: 0,
    patchSlots: 0,
    deepReads: 0,
  };
  const fallbackCounts = new Uint32Array(FALLBACK_REASON_COUNT);
  let slotWrites = 0;

  const metrics = {
    tierCounts,
    fallbackCounts,
    get slotWrites() {
      return slotWrites;
    },
    get kernelStepCalls() {
      return tierCounts.kernelSteps;
    },
    get measureTextCalls() {
      return tierCounts.measureTextCalls;
    },
    recordSlotWrite(count = 1) {
      assertCount('recordSlotWrite', count);
      slotWrites += count;
      tierCounts.patchSlots += count;
    },
    recordKernelStep(count = 1) {
      assertCount('recordKernelStep', count);
      tierCounts.kernelSteps += count;
    },
    recordMeasureText(count = 1) {
      assertCount('recordMeasureText', count);
      tierCounts.measureTextCalls += count;
    },
    recordFallback(code, count = 1) {
      assertReasonCode(code);
      assertCount('recordFallback', count);
      if (code === FALLBACK_REASON_CODES.OK) return;
      fallbackCounts[code] += count;
    },
    snapshot() {
      const fallbackCopy = Array.from(fallbackCounts);
      return {
        tierCounts: { ...tierCounts },
        slotWrites,
        kernelStepCalls: tierCounts.kernelSteps,
        measureTextCalls: tierCounts.measureTextCalls,
        fallbackCounts: fallbackCopy,
        fallbackReasonCounts: fallbackCopy.slice(),
      };
    },
    reset() {
      for (const key of Object.keys(tierCounts)) tierCounts[key] = 0;
      fallbackCounts.fill(0);
      slotWrites = 0;
      return metrics;
    },
  };
  return metrics;
}
