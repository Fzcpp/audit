// M119 等价性 oracle 副本(改造前逐字保留)。
const FNV_OFFSET_BASIS = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HASH2_SEED = 0x9e3779b9;
const F32_SCRATCH = new Float32Array(1);
const U32_SCRATCH = new Uint32Array(F32_SCRATCH.buffer);
const DEFAULT_MAX_INTEGER = Number.MAX_SAFE_INTEGER;

export const DEFAULT_TOLERANCE_BITS = 0;

export function f32BitsOf(value) {
  F32_SCRATCH[0] = Math.fround(Number(value));
  const bits = U32_SCRATCH[0] >>> 0;
  return bits === 0x80000000 ? 0 : bits;
}

function monotonicF32Key(f32Value) {
  const bits = f32BitsOf(f32Value);
  return bits >= 0x80000000 ? 0x80000000 - bits : bits;
}

export function ulpDistanceF32(a, b) {
  const fa = Math.fround(Number(a));
  const fb = Math.fround(Number(b));
  if (!Number.isFinite(fa) || !Number.isFinite(fb)) return Infinity;
  return Math.abs(monotonicF32Key(fa) - monotonicF32Key(fb));
}

export function nextF32After(value) {
  const f = Math.fround(Number(value));
  if (!Number.isFinite(f)) return f;
  if (f === 0) return f32FromBits(1);
  const bits = f32BitsOf(f);
  const next = f > 0 ? (bits + 1) >>> 0 : (bits - 1) >>> 0;
  return f32FromBits(next);
}

export function f32FromBits(bits) {
  U32_SCRATCH[0] = Number(bits) >>> 0;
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

function readProbeString(item) {
  if (item == null) return undefined;
  if (Array.isArray(item)) return item[0] != null ? String(item[0]) : undefined;
  if (typeof item === 'object') {
    if (item.probeString !== undefined) return String(item.probeString);
    if (item.text !== undefined) return String(item.text);
    if (item.ch !== undefined) return String(item.ch);
    if (item.string !== undefined) return String(item.string);
    if (item.char !== undefined) return String(item.char);
  }
  return undefined;
}

function readProbeAdvance(item) {
  if (item == null) return undefined;
  if (Array.isArray(item)) return item[1] !== undefined ? Number(item[1]) : undefined;
  if (typeof item === 'object') {
    if (item.advance !== undefined) return Number(item.advance);
    if (item.width !== undefined) return Number(item.width);
  }
  if (typeof item === 'number') return item;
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
    if (expectedHash.profileHash != null) return hashMatches(expectedHash.profileHash, computed);
    if (expectedHash.hash != null) return hashMatches(expectedHash.hash, computed);
    if (expectedHash.h1 !== undefined && (expectedHash.h1 >>> 0) !== computed.h1) return false;
    if (expectedHash.h2 !== undefined && (expectedHash.h2 >>> 0) !== computed.h2) return false;
    if (expectedHash.hash1 !== undefined && (expectedHash.hash1 >>> 0) !== computed.h1) return false;
    if (expectedHash.hash2 !== undefined && (expectedHash.hash2 >>> 0) !== computed.h2) return false;
    return expectedHash.h1 !== undefined || expectedHash.h2 !== undefined || expectedHash.hash1 !== undefined || expectedHash.hash2 !== undefined;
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
    if (Number.isInteger(t)) return { mode: 'bits', bits: t, epsilon: 0 };
    return { mode: 'epsilon', bits: 0, epsilon: t };
  }
  if (typeof toleranceBitsOrEpsilon === 'object') {
    const obj = toleranceBitsOrEpsilon;
    if (obj.bits !== undefined) {
      const b = Number(obj.bits);
      if (!Number.isInteger(b) || b < 0) throw new RangeError(`bits tolerance must be a non-negative integer, got ${obj.bits}`);
      return { mode: 'bits', bits: b, epsilon: 0 };
    }
    if (obj.epsilon !== undefined || obj.eps !== undefined || obj.relativeEpsilon !== undefined) {
      const e = Number(obj.epsilon !== undefined ? obj.epsilon : obj.eps !== undefined ? obj.eps : obj.relativeEpsilon);
      if (!Number.isFinite(e) || e < 0) throw new RangeError(`epsilon tolerance must be non-negative and finite, got ${e}`);
      return { mode: 'epsilon', bits: 0, epsilon: e };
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
  if (typeof expected[Symbol.iterator] === 'function' && !expected.probeString && expected.probes === undefined && expected.referenceProbes === undefined && expected.profileHash === undefined && expected.hash === undefined) {
    return { probes: normalizeReferenceProbes(Array.from(expected)), profileHash: null, sourceObject: null };
  }
  const rawProbes = expected.probes !== undefined
    ? expected.probes
    : expected.referenceProbes !== undefined
      ? expected.referenceProbes
      : expected.pairs !== undefined
        ? expected.pairs
        : (expected.expected !== undefined && typeof expected.expected !== 'string' ? expected.expected : undefined);
  const hasPairHashes = expected.h1 !== undefined || expected.h2 !== undefined || expected.hash1 !== undefined || expected.hash2 !== undefined;
  const profileHash = expected.profileHash !== undefined
    ? expected.profileHash
    : expected.fontProfileHash !== undefined
      ? expected.fontProfileHash
      : (expected.hash !== undefined ? expected.hash : (hasPairHashes ? expected : null));
  return {
    probes: rawProbes != null ? normalizeReferenceProbes(rawProbes) : [],
    profileHash,
    sourceObject: expected,
  };
}

function extractActualProbes(refProbes, actualOrOptions, expected, controller, refHash) {
  let spec = actualOrOptions;
  if (spec == null && expected && typeof expected === 'object' && !Array.isArray(expected)) {
    spec = expected.actualProbes !== undefined
      ? expected.actualProbes
      : expected.measuredProbes !== undefined
        ? expected.measuredProbes
        : expected.actual !== undefined
          ? expected.actual
          : expected.currentProbes !== undefined
            ? expected.currentProbes
            : undefined;
  }

  if (spec != null && typeof spec === 'object' && typeof spec !== 'function' && !Array.isArray(spec) && typeof spec[Symbol.iterator] !== 'function') {
    if (typeof spec.measure === 'function') spec = spec.measure;
    else if (typeof spec.measureProbe === 'function') spec = spec.measureProbe;
    else if (spec.probes !== undefined) spec = spec.probes;
    else if (spec.actual !== undefined) spec = spec.actual;
    else if (spec.actualProbes !== undefined) spec = spec.actualProbes;
    else if (spec.measured !== undefined) spec = spec.measured;
  }

  if (typeof spec === 'function') {
    const out = [];
    for (let i = 0; i < refProbes.length; i += 1) {
      out.push({ probeString: refProbes[i].probeString, advance: Number(spec(refProbes[i].probeString, i)) });
    }
    return out;
  }
  if (spec != null && typeof spec[Symbol.iterator] === 'function') {
    const arr = Array.from(spec);
    const out = [];
    for (let i = 0; i < arr.length; i += 1) {
      const item = arr[i];
      const label = readProbeString(item);
      const adv = readProbeAdvance(item);
      out.push({
        probeString: label !== undefined ? label : (refProbes[i] ? refProbes[i].probeString : String(i)),
        advance: adv !== undefined ? adv : NaN,
        hasExplicitLabel: label !== undefined,
      });
    }
    return out;
  }

  if (controller) {
    const preferCached = Boolean(
      (actualOrOptions && typeof actualOrOptions === 'object' && !Array.isArray(actualOrOptions) && actualOrOptions.useCachedProbes === true)
      || (expected && typeof expected === 'object' && !Array.isArray(expected) && expected.useCachedProbes === true),
    );
    if (preferCached && controller.currentProbes && controller.currentProbes.length > 0) {
      return controller.currentProbes.map((p) => ({ probeString: p.probeString, advance: p.advance, hasExplicitLabel: true }));
    }
    if (typeof controller.measureProbe === 'function' && refProbes.length > 0) {
      const out = [];
      for (let i = 0; i < refProbes.length; i += 1) {
        out.push({ probeString: refProbes[i].probeString, advance: Number(controller.measureProbe(refProbes[i].probeString, i)), hasExplicitLabel: false });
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

function assertNonNegInt(value, label) {
  if (!Number.isInteger(value) || value < 0 || value > DEFAULT_MAX_INTEGER) {
    throw new RangeError(`${label} must be a non-negative safe integer, got ${value}`);
  }
  return value;
}

export class FontGenerationController {
  constructor(options = {}) {
    if (typeof options === 'number') options = { epoch: options };
    if (options == null || typeof options !== 'object') options = {};
    this.epoch = assertNonNegInt(options.epoch ?? options.fontGeneration ?? options.generation ?? 1, 'epoch');
    this.metricsRev = assertNonNegInt(options.metricsRev ?? 0, 'metricsRev');
    const rawReference = options.referenceProbes !== undefined ? options.referenceProbes : options.probes;
    this.referenceProbes = rawReference != null ? normalizeReferenceProbes(rawReference) : [];
    const explicitHash = options.fontProfileHash !== undefined ? options.fontProfileHash : options.profileHash;
    this.fontProfileHash = explicitHash !== undefined
      ? explicitHash
      : (this.referenceProbes.length > 0 ? computeFontProfileHash(this.referenceProbes) : null);
    this.revision = assertNonNegInt(options.revision ?? 1, 'revision');
    if (this.revision < 1) this.revision = 1;
    this.prebakedVerified = Boolean(options.prebakedVerified ?? false);
    this.measureProbe = typeof options.measureProbe === 'function'
      ? options.measureProbe
      : (typeof options.measure === 'function' ? options.measure : null);
    const rawCurrent = options.currentProbes !== undefined
      ? options.currentProbes
      : (options.measuredProbes !== undefined
        ? options.measuredProbes
        : (options.referenceProbes !== undefined ? options.probes : undefined));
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
    this.referenceProbes = normalizeReferenceProbes(probes);
    if (options.recomputeHash !== false) {
      this.fontProfileHash = this.referenceProbes.length > 0 ? computeFontProfileHash(this.referenceProbes) : null;
    }
    this.epoch += 1;
    this.revision += 1;
    this.prebakedVerified = false;
    return this.fontProfileHash;
  }

  setFontProfileHash(profileHash, options = {}) {
    const nextHash = typeof profileHash === 'object' && profileHash != null
      ? (profileHash.profileHash !== undefined ? profileHash.profileHash : computeFontProfileHash(profileHash.probes || profileHash.referenceProbes || []))
      : profileHash;
    const changed = nextHash !== this.fontProfileHash;
    this.fontProfileHash = nextHash;
    if (options.referenceProbes != null) this.referenceProbes = normalizeReferenceProbes(options.referenceProbes);
    if (changed) {
      this.epoch += 1;
      this.revision += 1;
      this.prebakedVerified = false;
    }
    return this.fontProfileHash;
  }

  setFontProfile(profileOrHash, options = {}) {
    if (profileOrHash != null && typeof profileOrHash === 'object' && !Array.isArray(profileOrHash)) {
      return this.setFontProfileHash(profileOrHash.profileHash !== undefined ? profileOrHash.profileHash : profileOrHash, {
        referenceProbes: profileOrHash.probes !== undefined ? profileOrHash.probes : profileOrHash.referenceProbes,
        ...options,
      });
    }
    if (Array.isArray(profileOrHash)) {
      return this.setReferenceProbes(profileOrHash, options);
    }
    return this.setFontProfileHash(profileOrHash, options);
  }

  bumpMetricsRev(nextMetricsRev) {
    if (nextMetricsRev === undefined || nextMetricsRev === null) {
      this.metricsRev += 1;
    } else {
      this.metricsRev = assertNonNegInt(nextMetricsRev, 'metricsRev');
    }
    this.revision += 1;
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
      reason = opts.reason != null ? String(opts.reason) : null;
    }
    this.epoch += 1;
    if (opts && opts.metricsRev !== undefined) {
      this.metricsRev = assertNonNegInt(opts.metricsRev, 'metricsRev');
    }
    if (opts && opts.referenceProbes !== undefined) {
      this.referenceProbes = normalizeReferenceProbes(opts.referenceProbes);
      if (opts.fontProfileHash === undefined && opts.profileHash === undefined) {
        this.fontProfileHash = this.referenceProbes.length > 0 ? computeFontProfileHash(this.referenceProbes) : null;
      }
    }
    if (opts && opts.fontProfileHash !== undefined) this.fontProfileHash = opts.fontProfileHash;
    else if (opts && opts.profileHash !== undefined) this.fontProfileHash = opts.profileHash;
    this.revision += 1;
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
      const advance = Number(measureFn(probeString, i));
      if (!Number.isFinite(advance)) {
        throw new RangeError(`measureProbe returned non-finite advance for probe index ${i} (${probeString})`);
      }
      measured.push({ probeString, advance });
    }
    const hash = computeReferenceProbesHash(measured);
    this.currentProbes = measured;
    return { probes: measured, referenceProbes: measured, profileHash: hash.profileHash, h1: hash.h1, h2: hash.h2 };
  }

  setCurrentProbes(probes) {
    this.currentProbes = normalizeReferenceProbes(probes);
    return this.currentProbes;
  }

  matchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions) {
    const refExpected = expected === undefined || expected === null ? this.referenceProbes : expected;
    return runMatchFontProfile(refExpected, toleranceBitsOrEpsilon, actualOrOptions, this);
  }

  verifyFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions) {
    const result = this.matchFontProfile(expected, toleranceBitsOrEpsilon, actualOrOptions);
    this.prebakedVerified = result.match;
    if (!result.match) {
      this.epoch += 1;
      this.revision += 1;
      this.lastInvalidationReason = 'font-profile-mismatch';
    }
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
