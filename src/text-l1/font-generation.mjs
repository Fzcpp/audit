const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HASH2_SEED = 0x9e3779b9;
const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);
const DEFAULT_MAX_INTEGER = Number.MAX_SAFE_INTEGER;

export const DEFAULT_TOLERANCE_BITS = 0;

function safeNumber(value) {
  try {
    return Number(value);
  } catch {
    return NaN;
  }
}

function safeU32(value) {
  try {
    return Number(value) >>> 0;
  } catch {
    return 0;
  }
}

function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function assertNonNegInt(value, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > DEFAULT_MAX_INTEGER) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${String(value)}`);
  }
  return value + 0;
}

export function f32BitsOf(value) {
  F32_SCRATCH[0] = Math.fround(safeNumber(value));
  const bits = U32_SCRATCH[0] >>> 0;
  return bits === 0x80000000 ? 0 : bits;
}

function monotonicF32Key(f32Value) {
  const bits = f32BitsOf(f32Value);
  return bits >= 0x80000000 ? 0x80000000 - bits : bits;
}

export function ulpDistanceF32(a, b) {
  const fa = Math.fround(safeNumber(a));
  const fb = Math.fround(safeNumber(b));
  if (!Number.isFinite(fa) || !Number.isFinite(fb)) return Infinity;
  return Math.abs(monotonicF32Key(fa) - monotonicF32Key(fb));
}

export function nextF32After(value) {
  const f = Math.fround(safeNumber(value));
  if (!Number.isFinite(f)) return f;
  if (f === 0) return f32FromBits(1);
  const bits = f32BitsOf(f);
  const next = f > 0 ? (bits + 1) >>> 0 : (bits - 1) >>> 0;
  return f32FromBits(next);
}

export function f32FromBits(bits) {
  U32_SCRATCH[0] = safeU32(bits);
  return F32_SCRATCH[0];
}

function feedByte(state, byte) {
  const b = byte & 0xff;
  state.h1 = Math.imul(state.h1 ^ b, FNV_PRIME) >>> 0;
  state.h2 = (Math.imul(state.h2, FNV_PRIME) ^ b) >>> 0;
}

function feedU16(state, unit) {
  const u = unit & 0xffff;
  feedByte(state, u & 0xff);
  feedByte(state, (u >>> 8) & 0xff);
}

function feedU32(state, value) {
  const v = Number(value) >>> 0;
  feedByte(state, v & 0xff);
  feedByte(state, (v >>> 8) & 0xff);
  feedByte(state, (v >>> 16) & 0xff);
  feedByte(state, (v >>> 24) & 0xff);
}

function feedStringUnits(state, str) {
  const s = String(str);
  feedU32(state, s.length);
  for (let i = 0; i < s.length; i += 1) feedU16(state, s.charCodeAt(i));
}

function feedF32Quantized(state, value) {
  const bits = f32BitsOf(value);
  feedU32(state, bits);
}

function toHex32(value) {
  return (value >>> 0).toString(16).padStart(8, '0');
}

const INVALID_PROBE_STRING = Symbol('invalid-probe-string');
const INVALID_PROBE_ADVANCE = Symbol('invalid-probe-advance');

function readProbeString(item) {
  if (item == null) return undefined;
  try {
    if (Array.isArray(item)) {
      const first = item[0];
      return first != null && (typeof first === 'string' || typeof first === 'number') ? String(first) : undefined;
    }
    if (typeof item === 'object') {
      const keys = ['probeString', 'text', 'ch', 'string', 'char'];
      for (let i = 0; i < keys.length; i += 1) {
        const value = safeGet(item, keys[i]);
        if (value !== undefined) {
          return typeof value === 'string' || typeof value === 'number' ? String(value) : INVALID_PROBE_STRING;
        }
      }
    }
  } catch {
    return INVALID_PROBE_STRING;
  }
  return undefined;
}

function readProbeAdvance(item) {
  try {
    if (item == null) return undefined;
    if (Array.isArray(item)) {
      const value = safeGet(item, 1);
      if (value === undefined) return undefined;
      return typeof value === 'number' || typeof value === 'string' ? Number(value) : INVALID_PROBE_ADVANCE;
    }
    if (typeof item === 'object') {
      const advance = safeGet(item, 'advance');
      if (advance !== undefined) {
        return typeof advance === 'number' || typeof advance === 'string' ? Number(advance) : INVALID_PROBE_ADVANCE;
      }
      const width = safeGet(item, 'width');
      if (width !== undefined) {
        return typeof width === 'number' || typeof width === 'string' ? Number(width) : INVALID_PROBE_ADVANCE;
      }
    }
    if (typeof item === 'number') return item;
  } catch {
    return INVALID_PROBE_ADVANCE;
  }
  return undefined;
}

export function normalizeReferenceProbes(input) {
  if (input == null) return [];
  if (typeof input[Symbol.iterator] !== 'function') {
    throw new TypeError('referenceProbes must be an iterable of { probeString, advance } or [probeString, advance]');
  }
  const out = [];
  for (const item of input) {
    const probeString = readProbeString(item);
    const advance = readProbeAdvance(item);
    if (probeString === INVALID_PROBE_STRING) {
      throw new TypeError('each reference probe requires a probeString and a finite numeric advance');
    }
    if (probeString === undefined || typeof advance !== 'number' || !Number.isFinite(advance)) {
      throw new TypeError('each reference probe requires a probeString and a finite numeric advance');
    }
    out.push({ probeString, advance });
  }
  return out;
}

export function computeReferenceProbesHash(referenceProbes) {
  const probes = normalizeReferenceProbes(referenceProbes);
  const state = { h1: FNV_OFFSET_BASIS, h2: HASH2_SEED };
  feedU16(state, 0x46);
  feedU16(state, 0x50);
  feedU16(state, 0x48);
  feedU16(state, 0x31);
  feedU32(state, probes.length);
  for (let i = 0; i < probes.length; i += 1) {
    feedU16(state, i & 0xffff);
    feedStringUnits(state, probes[i].probeString);
    feedF32Quantized(state, probes[i].advance);
    feedByte(state, 0xff);
  }
  const h1 = state.h1 >>> 0;
  const h2 = state.h2 >>> 0;
  return { h1, h2, profileHash: toHex32(h1) + toHex32(h2) };
}

export function computeFontProfileHash(referenceProbes) {
  return computeReferenceProbesHash(referenceProbes).profileHash;
}

export function computeFontProfileHash32(referenceProbes) {
  return computeReferenceProbesHash(referenceProbes).h1;
}

export function computeFontProfileDualHash(referenceProbes) {
  const { h1, h2 } = computeReferenceProbesHash(referenceProbes);
  return { h1, h2 };
}

function hashMatches(expectedHash, computed) {
  if (expectedHash == null) return true;
  if (typeof expectedHash === 'object') {
    const profileHash = safeGet(expectedHash, 'profileHash');
    if (profileHash != null) return hashMatches(profileHash, computed);
    const hash = safeGet(expectedHash, 'hash');
    if (hash != null) return hashMatches(hash, computed);
    const h1 = safeGet(expectedHash, 'h1');
    const h2 = safeGet(expectedHash, 'h2');
    const hash1 = safeGet(expectedHash, 'hash1');
    const hash2 = safeGet(expectedHash, 'hash2');
    if (h1 !== undefined && (safeU32(h1) !== (computed.h1 >>> 0) || typeof h1 !== 'number')) return false;
    if (h2 !== undefined && (safeU32(h2) !== (computed.h2 >>> 0) || typeof h2 !== 'number')) return false;
    if (hash1 !== undefined && (safeU32(hash1) !== (computed.h1 >>> 0) || typeof hash1 !== 'number')) return false;
    if (hash2 !== undefined && (safeU32(hash2) !== (computed.h2 >>> 0) || typeof hash2 !== 'number')) return false;
    return h1 !== undefined || h2 !== undefined || hash1 !== undefined || hash2 !== undefined;
  }
  if (typeof expectedHash === 'number') {
    const n = expectedHash >>> 0;
    return n === computed.h1 || n === computed.h2;
  }
  if (typeof expectedHash === 'string') {
    let s = expectedHash.trim().toLowerCase();
    if (s.startsWith('0x')) s = s.slice(2);
    const full = computed.profileHash.toLowerCase();
    if (s.length === 16) return s === full;
    if (s.length === 8) return s === toHex32(computed.h1) || s === toHex32(computed.h2);
    return s === full;
  }
  return false;
}

export function normalizeTolerance(toleranceBitsOrEpsilon) {
  if (toleranceBitsOrEpsilon == null) {
    return { mode: 'bits', bits: DEFAULT_TOLERANCE_BITS, epsilon: 0 };
  }
  if (typeof toleranceBitsOrEpsilon === 'number') {
    const t = toleranceBitsOrEpsilon;
    if (!Number.isFinite(t) || t < 0) {
      throw new RangeError(`toleranceBitsOrEpsilon must be a non-negative finite number, got ${t}`);
    }
    if (Number.isInteger(t)) {
      if (t > DEFAULT_MAX_INTEGER) {
        throw new RangeError(`toleranceBitsOrEpsilon must be a non-negative safe integer, got ${t}`);
      }
      return { mode: 'bits', bits: t + 0, epsilon: 0 };
    }
    return { mode: 'epsilon', bits: 0, epsilon: t };
  }
  if (typeof toleranceBitsOrEpsilon === 'object') {
    const obj = toleranceBitsOrEpsilon;
    const bitsRaw = safeGet(obj, 'bits');
    if (bitsRaw !== undefined) {
      if (typeof bitsRaw !== 'number' || !Number.isInteger(bitsRaw) || bitsRaw < 0 || bitsRaw > DEFAULT_MAX_INTEGER) {
        throw new RangeError(`bits tolerance must be a non-negative safe integer, got ${String(bitsRaw)}`);
      }
      return { mode: 'bits', bits: bitsRaw + 0, epsilon: 0 };
    }
    const epsilonRaw = safeGet(obj, 'epsilon');
    const epsRaw = safeGet(obj, 'eps');
    const relativeEpsilonRaw = safeGet(obj, 'relativeEpsilon');
    if (epsilonRaw !== undefined || epsRaw !== undefined || relativeEpsilonRaw !== undefined) {
      const e = epsilonRaw !== undefined ? epsilonRaw : epsRaw !== undefined ? epsRaw : relativeEpsilonRaw;
      if (typeof e !== 'number' || !Number.isFinite(e) || e < 0) {
        throw new RangeError(`epsilon tolerance must be non-negative and finite, got ${String(e)}`);
      }
      return { mode: 'epsilon', bits: 0, epsilon: e + 0 };
    }
  }
  throw new TypeError('unsupported toleranceBitsOrEpsilon; pass an integer ULP count, a fractional epsilon, or { bits } / { epsilon }');
}

function extractReference(expected, controller) {
  if (expected == null) {
    const probes = controller && controller.referenceProbes ? controller.referenceProbes : [];
    const profileHash = controller ? controller.fontProfileHash : null;
    return { probes: normalizeReferenceProbes(probes), profileHash, sourceObject: null };
  }
  if (typeof expected === 'string' || typeof expected === 'number') {
    return { probes: [], profileHash: expected, sourceObject: null };
  }
  if (Array.isArray(expected) || typeof expected !== 'object') {
    return { probes: normalizeReferenceProbes(expected), profileHash: null, sourceObject: null };
  }
  let iterableFn;
  try {
    iterableFn = typeof expected[Symbol.iterator] === 'function' ? expected[Symbol.iterator] : undefined;
  } catch {
    return { probes: [], profileHash: null, sourceObject: expected };
  }
  const probesRaw = safeGet(expected, 'probes');
  const referenceProbesRaw = safeGet(expected, 'referenceProbes');
  const profileHashRaw = safeGet(expected, 'profileHash');
  const hashRaw = safeGet(expected, 'hash');
  if (iterableFn !== undefined && !safeGet(expected, 'probeString') && probesRaw === undefined && referenceProbesRaw === undefined && profileHashRaw === undefined && hashRaw === undefined) {
    let items;
    try {
      items = Array.from(expected);
    } catch {
      return { probes: [], profileHash: null, sourceObject: expected };
    }
    return { probes: normalizeReferenceProbes(items), profileHash: null, sourceObject: null };
  }
  const pairsRaw = safeGet(expected, 'pairs');
  const expectedRaw = safeGet(expected, 'expected');
  const rawProbes = probesRaw !== undefined
    ? probesRaw
    : referenceProbesRaw !== undefined
      ? referenceProbesRaw
      : pairsRaw !== undefined
        ? pairsRaw
        : (expectedRaw !== undefined && typeof expectedRaw !== 'string' ? expectedRaw : undefined);
  const fontProfileHashRaw = safeGet(expected, 'fontProfileHash');
  const hasPairHashes = safeGet(expected, 'h1') !== undefined || safeGet(expected, 'h2') !== undefined || safeGet(expected, 'hash1') !== undefined || safeGet(expected, 'hash2') !== undefined;
  const profileHash = profileHashRaw !== undefined
    ? profileHashRaw
    : fontProfileHashRaw !== undefined
      ? fontProfileHashRaw
      : (hashRaw !== undefined ? hashRaw : (hasPairHashes ? expected : null));
  return {
    probes: rawProbes != null ? normalizeReferenceProbes(rawProbes) : [],
    profileHash,
    sourceObject: expected,
  };
}

function extractActualProbes(refProbes, actualOrOptions, expected, controller, refHash) {
  let spec = actualOrOptions;
  if (spec == null && expected && typeof expected === 'object' && !Array.isArray(expected)) {
    const actualProbesRaw = safeGet(expected, 'actualProbes');
    const measuredProbesRaw = safeGet(expected, 'measuredProbes');
    const actualRaw = safeGet(expected, 'actual');
    const currentProbesRaw = safeGet(expected, 'currentProbes');
    spec = actualProbesRaw !== undefined
      ? actualProbesRaw
      : measuredProbesRaw !== undefined
        ? measuredProbesRaw
        : actualRaw !== undefined
          ? actualRaw
          : currentProbesRaw !== undefined
            ? currentProbesRaw
            : undefined;
  }

  if (spec != null && typeof spec === 'object' && typeof spec !== 'function' && !Array.isArray(spec)) {
    let specIterable;
    try {
      specIterable = typeof spec[Symbol.iterator] === 'function' ? spec[Symbol.iterator] : undefined;
    } catch {
      specIterable = undefined;
    }
    if (specIterable === undefined) {
      const measureFn = safeGet(spec, 'measure');
      const measureProbeFn = safeGet(spec, 'measureProbe');
      if (typeof measureFn === 'function') spec = measureFn;
      else if (typeof measureProbeFn === 'function') spec = measureProbeFn;
      else if (safeGet(spec, 'probes') !== undefined) spec = safeGet(spec, 'probes');
      else if (safeGet(spec, 'actual') !== undefined) spec = safeGet(spec, 'actual');
      else if (safeGet(spec, 'actualProbes') !== undefined) spec = safeGet(spec, 'actualProbes');
      else if (safeGet(spec, 'measured') !== undefined) spec = safeGet(spec, 'measured');
    }
  }

  if (typeof spec === 'function') {
    const out = [];
    for (let i = 0; i < refProbes.length; i += 1) {
      out.push({ probeString: refProbes[i].probeString, advance: safeNumber(spec(refProbes[i].probeString, i)) });
    }
    return out;
  }
  if (spec != null) {
    let iterFn;
    try {
      iterFn = typeof spec[Symbol.iterator] === 'function' ? spec[Symbol.iterator] : undefined;
    } catch {
      return null;
    }
    if (iterFn !== undefined) {
      let arr;
      try {
        arr = Array.from(spec);
      } catch {
        return null;
      }
      const out = [];
      for (let i = 0; i < arr.length; i += 1) {
        const item = arr[i];
        const label = readProbeString(item);
        const adv = readProbeAdvance(item);
        out.push({
          probeString: label !== undefined && label !== INVALID_PROBE_STRING ? label : (refProbes[i] ? refProbes[i].probeString : String(i)),
          advance: adv !== undefined && adv !== INVALID_PROBE_ADVANCE ? adv : NaN,
          hasExplicitLabel: label !== undefined && label !== INVALID_PROBE_STRING,
        });
      }
      return out;
    }
  }

  if (controller) {
    const preferCached = Boolean(
      (actualOrOptions && typeof actualOrOptions === 'object' && !Array.isArray(actualOrOptions) && safeGet(actualOrOptions, 'useCachedProbes') === true)
      || (expected && typeof expected === 'object' && !Array.isArray(expected) && safeGet(expected, 'useCachedProbes') === true),
    );
    if (preferCached && controller.currentProbes && controller.currentProbes.length > 0) {
      return controller.currentProbes.map((p) => ({ probeString: p.probeString, advance: p.advance, hasExplicitLabel: true }));
    }
    if (typeof controller.measureProbe === 'function' && refProbes.length > 0) {
      const out = [];
      for (let i = 0; i < refProbes.length; i += 1) {
        out.push({ probeString: refProbes[i].probeString, advance: safeNumber(controller.measureProbe(refProbes[i].probeString, i)), hasExplicitLabel: false });
      }
      return out;
    }
    if (controller.currentProbes && controller.currentProbes.length > 0) {
      return controller.currentProbes.map((p) => ({ probeString: p.probeString, advance: p.advance, hasExplicitLabel: true }));
    }
  }
  return null;
}

function runMatchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions, controller) {
  const tol = normalizeTolerance(toleranceBitsOrEpsilon);
  const ref = extractReference(expected, controller);
  let refProbes = ref.probes;
  let fallbackRefProbes = false;
  if (refProbes.length === 0 && ref.profileHash != null) {
    fallbackRefProbes = true;
    if (controller && Array.isArray(controller.referenceProbes) && controller.referenceProbes.length > 0) {
      refProbes = normalizeReferenceProbes(controller.referenceProbes);
    } else if (actualOrOptions != null && typeof actualOrOptions === 'object' && Array.isArray(actualOrOptions.referenceProbes || actualOrOptions.probeStrings)) {
      const probeList = actualOrOptions.referenceProbes || actualOrOptions.probeStrings;
      refProbes = normalizeReferenceProbes(probeList.map((item) => (typeof item === 'string' ? { probeString: item, advance: 0 } : item)));
    } else if (typeof actualOrOptions === 'function' && Array.isArray(actualOrOptions.probes)) {
      refProbes = normalizeReferenceProbes(actualOrOptions.probes.map((item) => (typeof item === 'string' ? { probeString: item, advance: 0 } : item)));
    }
  }
  const actualProbes = extractActualProbes(refProbes, actualOrOptions, expected, controller, ref.profileHash);

  if (actualProbes == null || actualProbes === undefined) {
    if (ref.profileHash != null && refProbes.length > 0) {
      const computed = computeReferenceProbesHash(refProbes);
      if (!hashMatches(ref.profileHash, computed)) {
        return {
          match: false,
          reason: 'profile-hash-mismatch',
          failedProbeIndex: 0,
          maxRelError: Infinity,
          maxUlpError: Infinity,
          checkedCount: 0,
          profileHash: computed.profileHash,
        };
      }
      if (!controller || controller.fontProfileHash == null || hashMatches(ref.profileHash, computeReferenceProbesHash(refProbes))) {
        if (controller && controller.fontProfileHash != null) {
          const ctrlOk = hashMatches(controller.fontProfileHash, computed);
          return {
            match: ctrlOk,
            reason: ctrlOk ? 'ok' : 'profile-hash-mismatch',
            failedProbeIndex: ctrlOk ? -1 : 0,
            maxRelError: ctrlOk ? 0 : Infinity,
            maxUlpError: ctrlOk ? 0 : Infinity,
            checkedCount: refProbes.length,
            profileHash: computed.profileHash,
          };
        }
        return { match: true, reason: 'ok', failedProbeIndex: -1, maxRelError: 0, maxUlpError: 0, checkedCount: refProbes.length, profileHash: computed.profileHash };
      }
    }
    return {
      match: false,
      reason: 'no-actual-probes',
      failedProbeIndex: -1,
      maxRelError: 0,
      maxUlpError: 0,
      checkedCount: 0,
    };
  }

  if (refProbes.length === 0) {
    if (ref.profileHash != null) {
      const computed = computeReferenceProbesHash(actualProbes);
      const ok = hashMatches(ref.profileHash, computed);
      return {
        match: ok,
        reason: ok ? 'ok' : 'profile-hash-mismatch',
        failedProbeIndex: ok ? -1 : 0,
        maxRelError: ok ? 0 : Infinity,
        maxUlpError: ok ? 0 : Infinity,
        checkedCount: actualProbes.length,
        profileHash: computed.profileHash,
      };
    }
    return { match: false, reason: 'empty-reference-probes', failedProbeIndex: -1, maxRelError: 0, maxUlpError: 0, checkedCount: 0 };
  }

  if (actualProbes.length !== refProbes.length) {
    return {
      match: false,
      reason: 'probe-count-mismatch',
      failedProbeIndex: Math.min(actualProbes.length, refProbes.length),
      maxRelError: Infinity,
      maxUlpError: Infinity,
      checkedCount: 0,
    };
  }

  if (fallbackRefProbes && ref.profileHash != null) {
    const actualHash = computeReferenceProbesHash(actualProbes);
    if (hashMatches(ref.profileHash, actualHash)) {
      return {
        match: true,
        reason: 'ok',
        failedProbeIndex: -1,
        maxRelError: 0,
        maxUlpError: 0,
        checkedCount: refProbes.length,
        profileHash: actualHash.profileHash,
      };
    }
    const hasPositiveTol = tol.mode === 'bits' ? tol.bits > 0 : tol.epsilon > 0;
    if (!hasPositiveTol) {
      return {
        match: false,
        reason: 'profile-hash-mismatch',
        failedProbeIndex: -1,
        maxRelError: Infinity,
        maxUlpError: Infinity,
        checkedCount: refProbes.length,
        profileHash: actualHash.profileHash,
      };
    }
  }

  let match = true;
  let reason = 'ok';
  let failedProbeIndex = -1;
  let maxRelError = 0;
  let maxUlpError = 0;
  const count = refProbes.length;

  for (let i = 0; i < count; i += 1) {
    const expectedAdv = Math.fround(refProbes[i].advance);
    const actualItem = actualProbes[i];
    if (!Number.isFinite(expectedAdv)) {
      match = false;
      if (failedProbeIndex === -1) {
        failedProbeIndex = i;
        reason = 'invalid-expected-advance';
      }
      continue;
    }
    if (actualItem.hasExplicitLabel && actualItem.probeString !== refProbes[i].probeString) {
      match = false;
      if (failedProbeIndex === -1) {
        failedProbeIndex = i;
        reason = 'probe-string-mismatch';
      }
      continue;
    }
    const actualAdv = Math.fround(actualItem.advance);
    if (!Number.isFinite(actualAdv)) {
      match = false;
      if (failedProbeIndex === -1) {
        failedProbeIndex = i;
        reason = 'non-finite-advance';
      }
      maxRelError = Infinity;
      maxUlpError = Infinity;
      continue;
    }
    const absErr = Math.abs(actualAdv - expectedAdv);
    const relErr = expectedAdv !== 0 ? absErr / Math.abs(expectedAdv) : absErr;
    const ulpDist = ulpDistanceF32(actualAdv, expectedAdv);
    if (Number.isFinite(relErr)) {
      if (relErr > maxRelError) maxRelError = relErr;
    } else {
      maxRelError = Infinity;
    }
    if (ulpDist > maxUlpError) maxUlpError = ulpDist;

    const ok = tol.mode === 'bits' ? ulpDist <= tol.bits : (expectedAdv !== 0 ? relErr <= tol.epsilon : absErr <= tol.epsilon);
    if (!ok && failedProbeIndex === -1) {
      failedProbeIndex = i;
      reason = tol.mode === 'bits' ? 'advance-ulp-tolerance-exceeded' : 'advance-epsilon-tolerance-exceeded';
      match = false;
    }
  }

  return {
    match,
    reason,
    failedProbeIndex,
    maxRelError,
    maxUlpError,
    checkedCount: count,
    toleranceMode: tol.mode,
  };
}

export function matchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions) {
  return runMatchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions, null);
}

function nextSafeInteger(value, label) {
  if (value >= DEFAULT_MAX_INTEGER) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${value} + 1`);
  }
  return value + 1;
}

function probeListsEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i].probeString !== b[i].probeString || !Object.is(a[i].advance, b[i].advance)) return false;
  }
  return true;
}

export class FontGenerationController {
  constructor(options = {}) {
    if (typeof options === 'number') options = { epoch: options };
    if (options == null || typeof options !== 'object') options = {};
    const epochRaw = safeGet(options, 'epoch') ?? safeGet(options, 'fontGeneration') ?? safeGet(options, 'generation') ?? 1;
    this.epoch = assertNonNegInt(epochRaw, 'epoch');
    this.metricsRev = assertNonNegInt(safeGet(options, 'metricsRev') ?? 0, 'metricsRev');
    const referenceProbesRaw = safeGet(options, 'referenceProbes');
    const rawReference = referenceProbesRaw !== undefined ? referenceProbesRaw : safeGet(options, 'probes');
    this.referenceProbes = rawReference != null ? normalizeReferenceProbes(rawReference) : [];
    const fontProfileHashRaw = safeGet(options, 'fontProfileHash');
    const explicitHash = fontProfileHashRaw !== undefined ? fontProfileHashRaw : safeGet(options, 'profileHash');
    this.fontProfileHash = explicitHash !== undefined
      ? explicitHash
      : (this.referenceProbes.length > 0 ? computeFontProfileHash(this.referenceProbes) : null);
    this.revision = assertNonNegInt(safeGet(options, 'revision') ?? 1, 'revision');
    if (this.revision < 1) this.revision = 1;
    this.prebakedVerified = Boolean(safeGet(options, 'prebakedVerified') ?? false);
    const measureProbeRaw = safeGet(options, 'measureProbe');
    const measureRaw = safeGet(options, 'measure');
    this.measureProbe = typeof measureProbeRaw === 'function'
      ? measureProbeRaw
      : (typeof measureRaw === 'function' ? measureRaw : null);
    const currentProbesRaw = safeGet(options, 'currentProbes');
    const measuredProbesRaw = safeGet(options, 'measuredProbes');
    const rawCurrent = currentProbesRaw !== undefined
      ? currentProbesRaw
      : (measuredProbesRaw !== undefined
        ? measuredProbesRaw
        : (referenceProbesRaw !== undefined ? safeGet(options, 'probes') : undefined));
    this.currentProbes = rawCurrent != null ? normalizeReferenceProbes(rawCurrent) : null;
    this.lastInvalidationReason = null;
  }

  get fontGeneration() {
    return this.epoch;
  }

  get generation() {
    return this.epoch;
  }

  get profileHash() {
    return this.fontProfileHash;
  }

  get textMetricsEpoch() {
    return this.revision;
  }

  getGenerationToken() {
    return this.revision;
  }

  computeProfileHash(probes = this.referenceProbes) {
    return computeFontProfileHash(probes);
  }

  computeReferenceHash(probes = this.referenceProbes) {
    return computeReferenceProbesHash(probes);
  }

  setReferenceProbes(probes, options = {}) {
    const normalized = normalizeReferenceProbes(probes);
    const nextEpoch = nextSafeInteger(this.epoch, 'epoch');
    const nextRevision = nextSafeInteger(this.revision, 'revision');
    const nextHash = safeGet(options, 'recomputeHash') !== false
      ? (normalized.length > 0 ? computeFontProfileHash(normalized) : null)
      : this.fontProfileHash;
    this.referenceProbes = normalized;
    this.fontProfileHash = nextHash;
    this.epoch = nextEpoch;
    this.revision = nextRevision;
    this.prebakedVerified = false;
    return this.fontProfileHash;
  }

  setFontProfileHash(profileHash, options = {}) {
    let nextHash;
    if (typeof profileHash === 'object' && profileHash != null) {
      const inlineHash = safeGet(profileHash, 'profileHash');
      nextHash = inlineHash !== undefined
        ? inlineHash
        : computeFontProfileHash(safeGet(profileHash, 'probes') || safeGet(profileHash, 'referenceProbes') || []);
    } else {
      nextHash = profileHash;
    }
    const replacementProbesRaw = safeGet(options, 'referenceProbes');
    const replacementProbes = replacementProbesRaw != null ? normalizeReferenceProbes(replacementProbesRaw) : undefined;
    const changed = nextHash !== this.fontProfileHash
      || (replacementProbes !== undefined && !probeListsEqual(replacementProbes, this.referenceProbes));
    let nextEpoch = this.epoch;
    let nextRevision = this.revision;
    if (changed) {
      nextEpoch = nextSafeInteger(this.epoch, 'epoch');
      nextRevision = nextSafeInteger(this.revision, 'revision');
    }
    this.fontProfileHash = nextHash;
    if (replacementProbes !== undefined) this.referenceProbes = replacementProbes;
    if (changed) {
      this.epoch = nextEpoch;
      this.revision = nextRevision;
      this.prebakedVerified = false;
    }
    return this.fontProfileHash;
  }

  setFontProfile(profileOrHash, options = {}) {
    if (profileOrHash != null && typeof profileOrHash === 'object' && !Array.isArray(profileOrHash)) {
      const profileHashRaw = safeGet(profileOrHash, 'profileHash');
      const probesRaw = safeGet(profileOrHash, 'probes');
      const referenceProbesRaw = safeGet(profileOrHash, 'referenceProbes');
      return this.setFontProfileHash(profileHashRaw !== undefined ? profileHashRaw : profileOrHash, {
        referenceProbes: probesRaw !== undefined ? probesRaw : referenceProbesRaw,
        ...options,
      });
    }
    if (Array.isArray(profileOrHash)) {
      return this.setReferenceProbes(profileOrHash, options);
    }
    return this.setFontProfileHash(profileOrHash, options);
  }

  bumpMetricsRev(nextMetricsRev) {
    const nextRevision = nextSafeInteger(this.revision, 'revision');
    let nextMetrics;
    if (nextMetricsRev === undefined || nextMetricsRev === null) {
      nextMetrics = nextSafeInteger(this.metricsRev, 'metricsRev');
    } else {
      const requested = assertNonNegInt(nextMetricsRev, 'metricsRev');
      // A bump must strictly increase both tokens: an explicit request at
      // or below the current value collides with the value caches already
      // hold, so advance past the current metricsRev instead of landing
      // on it (an equal explicit value previously left the cache token
      // unchanged, and a lower one could resurrect a stale cache key).
      nextMetrics = requested > this.metricsRev ? requested : nextSafeInteger(this.metricsRev, 'metricsRev');
    }
    this.metricsRev = nextMetrics;
    this.revision = nextRevision;
    this.prebakedVerified = false;
    return this.metricsRev;
  }

  setMetricsRev(nextMetricsRev) {
    return this.bumpMetricsRev(nextMetricsRev);
  }

  invalidate(reasonOrOptions) {
    let reason = null;
    let opts = null;
    if (typeof reasonOrOptions === 'string') reason = reasonOrOptions;
    else if (typeof reasonOrOptions === 'number') opts = { metricsRev: reasonOrOptions };
    else if (reasonOrOptions != null && typeof reasonOrOptions === 'object') {
      opts = reasonOrOptions;
      const reasonRaw = safeGet(opts, 'reason');
      reason = reasonRaw != null ? String(reasonRaw) : null;
    }
    const nextEpoch = nextSafeInteger(this.epoch, 'epoch');
    const nextRevision = nextSafeInteger(this.revision, 'revision');
    let nextMetricsRev = this.metricsRev;
    let nextReferenceProbes = this.referenceProbes;
    let nextHash = this.fontProfileHash;
    if (opts) {
      const metricsRevRaw = safeGet(opts, 'metricsRev');
      if (metricsRevRaw !== undefined) {
        nextMetricsRev = assertNonNegInt(metricsRevRaw, 'metricsRev');
      }
      const referenceProbesRaw = safeGet(opts, 'referenceProbes');
      if (referenceProbesRaw !== undefined) {
        nextReferenceProbes = normalizeReferenceProbes(referenceProbesRaw);
        if (safeGet(opts, 'fontProfileHash') === undefined && safeGet(opts, 'profileHash') === undefined) {
          nextHash = nextReferenceProbes.length > 0 ? computeFontProfileHash(nextReferenceProbes) : null;
        }
      }
      const fontProfileHashRaw = safeGet(opts, 'fontProfileHash');
      const profileHashRaw = safeGet(opts, 'profileHash');
      if (fontProfileHashRaw !== undefined) nextHash = fontProfileHashRaw;
      else if (profileHashRaw !== undefined) nextHash = profileHashRaw;
    }
    this.epoch = nextEpoch;
    this.metricsRev = nextMetricsRev;
    this.referenceProbes = nextReferenceProbes;
    this.fontProfileHash = nextHash;
    this.revision = nextRevision;
    this.prebakedVerified = false;
    this.lastInvalidationReason = reason;
    return this.epoch;
  }

  sampleReferenceProbes(measureFn = this.measureProbe, probes = this.referenceProbes) {
    if (typeof measureFn !== 'function') {
      throw new TypeError('sampleReferenceProbes requires an injected measureProbe(probeString, index) function');
    }
    const source = normalizeReferenceProbes(probes);
    const measured = [];
    for (let i = 0; i < source.length; i += 1) {
      const probeString = source[i].probeString;
      const advance = safeNumber(measureFn(probeString, i));
      if (!Number.isFinite(advance)) {
        throw new RangeError(`measureProbe returned non-finite advance for probe index ${i} (${probeString})`);
      }
      measured.push({ probeString, advance });
    }
    const hash = computeReferenceProbesHash(measured);
    // Sampled probes feed the cache-facing comparison path
    // (useCachedProbes), so a changed sample must move the same
    // revision/textMetricsEpoch token advance caches key on; an identical
    // re-sample changes nothing and must not bump.
    const changed = !Array.isArray(this.currentProbes) || !probeListsEqual(measured, this.currentProbes);
    const nextRevision = changed ? nextSafeInteger(this.revision, 'revision') : this.revision;
    this.currentProbes = measured;
    if (changed) {
      this.revision = nextRevision;
      this.prebakedVerified = false;
    }
    return { probes: measured, referenceProbes: measured, profileHash: hash.profileHash, h1: hash.h1, h2: hash.h2 };
  }

  setCurrentProbes(probes) {
    const normalized = normalizeReferenceProbes(probes);
    const changed = !Array.isArray(this.currentProbes) || !probeListsEqual(normalized, this.currentProbes);
    const nextRevision = changed ? nextSafeInteger(this.revision, 'revision') : this.revision;
    this.currentProbes = normalized;
    if (changed) {
      this.revision = nextRevision;
      this.prebakedVerified = false;
    }
    return this.currentProbes;
  }

  matchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions) {
    const refExpected = expected === undefined || expected === null ? this.referenceProbes : expected;
    return runMatchFontProfile(refExpected, toleranceBitsOrEpsilon, actualOrOptions, this);
  }

  verifyFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions) {
    const result = this.matchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions);
    if (!result.match) {
      const nextEpoch = nextSafeInteger(this.epoch, 'epoch');
      const nextRevision = nextSafeInteger(this.revision, 'revision');
      this.epoch = nextEpoch;
      this.revision = nextRevision;
      this.lastInvalidationReason = 'font-profile-mismatch';
    }
    this.prebakedVerified = result.match;
    return result;
  }

  snapshot() {
    return {
      epoch: this.epoch,
      metricsRev: this.metricsRev,
      fontProfileHash: this.fontProfileHash,
      revision: this.revision,
      textMetricsEpoch: this.revision,
      prebakedVerified: this.prebakedVerified,
    };
  }
}

export function createFontGenerationController(options) {
  return new FontGenerationController(options);
}

export { DEFAULT_TOLERANCE_BITS as DEFAULT_FONT_TOLERANCE_BITS };
