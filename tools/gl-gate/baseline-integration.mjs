// M218 pure-Node integration helpers for wiring the M101 GL counter wrapper into the
// formal M0b-② baseline window harness (docs/06 §5.4 + §4 window conditions).
//
// Design constraints:
// - Pure ESM, zero node:* imports, no DOM access, no external dependencies: safe to import
//   from tools/bench-baseline/* or any Node harness, and from a browser context if needed.
// - Every hard threshold is frozen and identical to docs/06 §5.4:
//   * lossless: delta>4 == 0, maxDelta <= 2, maxBoxDelta <= 0.5px, pageErrors == 0,
//     trajectory end state equal;
//   * overhead target: median delta < 3% OR < 0.2ms/frame (strict less-than);
//   * M1 GL draws stay <= 40 / <= 120 / <= 45 / <= 100 (re-exported from gl-gate-evaluator.mjs).
// - Fail-closed honesty: missing/malformed evidence yields gateStatus 'invalid' (never pass);
//   a non-formal window can never issue formalWindow/formalM1GlGateRunOnRealGames=true;
//   self-check PASS is never interpreted as a real-game M1 GL gate pass.
import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_GATE_GLOBAL,
  AUDIT_GL_COUNTER_VERSION,
} from './gl-counter-init.mjs';
import {
  evaluateGlGates,
  validateCounterFrame,
  GL_GATE_THRESHOLDS,
  REQUIRED_COUNTER_FIELDS,
} from './gl-gate-evaluator.mjs';

export const GL_WRAPPER_LOSSLESS_REQUIREMENTS = Object.freeze({
  deltaGt4PixelsMax: 0,
  maxDeltaMax: 2,
  maxBoxDeltaPx: 0.5,
  maxPageErrors: 0,
  requireTrajectoryEndStateMatch: true,
  rule: 'delta>4 == 0 && maxDelta <= 2 && maxBoxDelta <= 0.5px && pageErrors == 0 && trajectoryEndState equal (docs/06 §5.4)',
});

export const GL_WRAPPER_OVERHEAD_TARGETS = Object.freeze({
  maxExtraPct: 3,
  maxExtraMsPerFrame: 0.2,
  rule: 'deltaPct < 3 || deltaMs < 0.2 (docs/06 §5.4; strict less-than on median ON - OFF)',
});

export const GL_WRAPPER_WINDOW_FLAG_KEYS = Object.freeze([
  'windowValid',
  'chromeLockHeld',
  'uiPassDepthBalanced',
  'wrapperLosslessPass',
]);

// Every boolean check emitted by gl-counter-init wrapSelfCheck() must be literally true.
export const WRAPPER_SELF_CHECK_REQUIRED_CHECKS = Object.freeze([
  'contextWrapperInstalled',
  'wrapperInstallOk',
  'noProxyUsed',
  'instanceofWebGL2',
  'constructorIntact',
  'prototypeChainIntact',
  'drawMethodIsWrapped',
  'allCounterIdentitiesHold',
  'scopeExceptionSafe',
  'selfCheckLeftCountersUnchanged',
  'uiPassDepthBalanced',
  'uiPassDepthZero',
]);

export const GL_BASELINE_REPORT_FIELD_CONTRACT = Object.freeze([
  'schemaVersion',
  'gate',
  'thresholds',
  'officialThresholds',
  'windowFlags',
  'window',
  'windowValid',
  'chromeLockHeld',
  'formalWindow',
  'wrapperLosslessPass',
  'wrapperSelfCheckPass',
  'wrapperSelfCheck',
  'losslessGate',
  'overheadGate',
  'overheadGateSource',
  'glGate',
  'fullM1FourScenarioCertificate',
  'formalM1GlGateRunOnRealGames',
  'realGameRun',
  'readiness',
  'reasonCodes',
  'snapshotDepthFailureCount',
]);

const LOSS = GL_WRAPPER_LOSSLESS_REQUIREMENTS;
const OVERHEAD = GL_WRAPPER_OVERHEAD_TARGETS;

const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value));
}

function isNonNegativeFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function safeErrorLabel(err) {
  try {
    const raw = err && err.message ? err.message : err;
    const text = typeof raw === 'string' ? raw : String(raw);
    return text ? text.slice(0, 200) : 'unknown-error';
  } catch {
    return 'unreadable-error';
  }
}

function dedupeStrings(arr) {
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    if (typeof item !== 'string' || item.length === 0 || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function medianOfNumbers(values) {
  const n = values.length;
  if (n === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = n >> 1;
  return (n & 1) === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isArrayLike(value) {
  if (value === null || value === undefined) return false;
  if (Array.isArray(value)) return true;
  if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(value)) return true;
  return false;
}

function readArrayLike(value) {
  const len = value.length;
  if (!Number.isInteger(len) || len < 0) return null;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) out[i] = value[i];
  return out;
}

function deepEqualJson(a, b) {
  if (a === b) return true;
  if (typeof a === 'number' && typeof b === 'number') {
    return (Number.isNaN(a) && Number.isNaN(b)) || a === b;
  }
  if (isArrayLike(a)) {
    if (!isArrayLike(b)) return false;
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqualJson(a[i], b[i])) return false;
    }
    return true;
  }
  if (isArrayLike(b)) return false;
  if (isPlainObject(a) && isPlainObject(b)) {
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    for (const k of ak) {
      if (!hasOwn(b, k)) return false;
      if (!deepEqualJson(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function numbersExactlyEqual(a, b) {
  const A = readArrayLike(a);
  const B = readArrayLike(b);
  if (!A || !B || A.length !== B.length) return false;
  for (let i = 0; i < A.length; i += 1) {
    if (typeof A[i] !== 'number' || typeof B[i] !== 'number') return false;
    if (Number.isNaN(A[i]) || Number.isNaN(B[i])) return false;
    if (A[i] !== B[i]) return false;
  }
  return true;
}

function validatePixelBuffer(buffer, label) {
  if (!buffer || typeof buffer !== 'object') throw new Error(label + '-pixels-not-object');
  const { width, height } = buffer;
  if (!Number.isInteger(width) || width <= 0) throw new Error(label + '-pixels-invalid-width');
  if (!Number.isInteger(height) || height <= 0) throw new Error(label + '-pixels-invalid-height');
  const data = buffer.data;
  if (!isArrayLike(data)) throw new Error(label + '-pixels-data-not-array-like');
  const expected = width * height * 4;
  if (data.length !== expected) {
    throw new Error(`${label}-pixels-length-mismatch:${data.length}!=${expected}`);
  }
  return { width, height, data, totalPixels: width * height };
}

/**
 * Pure RGB(A) pixel comparator with the docs/06 §5.4 lossless thresholds.
 * Returns max channel delta over RGB, count of pixels with delta > 4 and the pass flags.
 * Throws on malformed buffers / dimension mismatch (callers fail closed).
 */
export function compareWrapperPixels(off, on) {
  const a = validatePixelBuffer(off, 'off');
  const b = validatePixelBuffer(on, 'on');
  if (a.width !== b.width || a.height !== b.height) {
    throw new Error(`pixel-dimension-mismatch:${a.width}x${a.height}!=${b.width}x${b.height}`);
  }
  const totalPixels = a.totalPixels;
  let maxDelta = 0;
  let deltaGt4Pixels = 0;
  let diffAnyPixels = 0;
  let alphaDiffPixels = 0;
  for (let i = 0; i < totalPixels; i += 1) {
    const p = i * 4;
    const r0 = a.data[p]; const g0 = a.data[p + 1]; const b0 = a.data[p + 2]; const a0 = a.data[p + 3];
    const r1 = b.data[p]; const g1 = b.data[p + 1]; const b1 = b.data[p + 2]; const a1 = b.data[p + 3];
    if (![r0, g0, b0, a0, r1, g1, b1, a1].every((v) => typeof v === 'number' && Number.isFinite(v))) {
      throw new Error('pixel-data-non-numeric@' + i);
    }
    const dr = Math.abs(r0 - r1);
    const dg = Math.abs(g0 - g1);
    const db = Math.abs(b0 - b1);
    const d = Math.max(dr, dg, db);
    const alphaDiff = a0 !== a1;
    if (d > 0 || alphaDiff) diffAnyPixels += 1;
    if (alphaDiff) alphaDiffPixels += 1;
    if (d > 4) deltaGt4Pixels += 1;
    if (d > maxDelta) maxDelta = d;
  }
  return {
    width: a.width,
    height: a.height,
    totalPixels,
    maxDelta,
    deltaGt4Pixels,
    diffAnyPixels,
    alphaDiffPixels,
    deltaGt4Pass: deltaGt4Pixels === LOSS.deltaGt4PixelsMax,
    maxDeltaPass: maxDelta <= LOSS.maxDeltaMax,
  };
}

function normalizeBoxEntry(box) {
  if (!isPlainObject(box)) return null;
  const id = box.id;
  if (typeof id !== 'string' && typeof id !== 'number') return null;
  const nums = [box.x, box.y, box.width, box.height];
  if (!nums.every((v) => typeof v === 'number' && Number.isFinite(v))) return null;
  return { id, x: box.x, y: box.y, width: box.width, height: box.height };
}

/**
 * Pure box comparator (same semantics as run-gl-gate-verify compareBoxLists):
 * matching ids on both arms, max |delta| over x/y/width/height <= 0.5px.
 * Structural mismatches return { valid:false, pass:false, maxBoxDelta:Infinity }.
 */
export function compareWrapperBoxes(boxesOff, boxesOn) {
  if (!Array.isArray(boxesOff) || !Array.isArray(boxesOn)) {
    return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'boxes-not-array' };
  }
  const mapOff = new Map();
  for (const raw of boxesOff) {
    const b = normalizeBoxEntry(raw);
    if (!b) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-off-invalid' };
    if (mapOff.has(b.id)) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-off-duplicate-id:' + b.id };
    mapOff.set(b.id, b);
  }
  const seenOn = new Set();
  const perBox = [];
  let maxBoxDelta = 0;
  for (const raw of boxesOn) {
    const b = normalizeBoxEntry(raw);
    if (!b) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-on-invalid' };
    if (seenOn.has(b.id)) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-on-duplicate-id:' + b.id };
    seenOn.add(b.id);
    const ref = mapOff.get(b.id);
    if (!ref) return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'missing-box-off:' + b.id };
    const delta = Math.max(
      Math.abs(ref.x - b.x),
      Math.abs(ref.y - b.y),
      Math.abs(ref.width - b.width),
      Math.abs(ref.height - b.height),
    );
    if (delta > maxBoxDelta) maxBoxDelta = delta;
    perBox.push({ id: b.id, maxDelta: delta });
  }
  if (mapOff.size !== boxesOn.length) {
    return { valid: false, pass: false, maxBoxDelta: Infinity, perBox: [], reason: 'box-count-mismatch' };
  }
  return {
    valid: true,
    pass: maxBoxDelta <= LOSS.maxBoxDeltaPx,
    maxBoxDelta,
    perBox,
    reason: null,
  };
}

function losslessResult({ gateStatus, pass, pixels, boxes, pageErrors, trajectoryEndState, vertices, sceneHashes, violations, invalidReasons }) {
  return {
    gate: 'wrapper-lossless',
    gateStatus,
    pass,
    wrapperLosslessPass: pass === true,
    requirements: { ...GL_WRAPPER_LOSSLESS_REQUIREMENTS },
    pixels,
    boxes,
    pageErrors,
    trajectoryEndState,
    vertices,
    sceneHashes,
    violations: dedupeStrings(violations),
    invalidReasons: dedupeStrings(invalidReasons),
    reasonCodes: dedupeStrings([...invalidReasons, ...violations]),
    formalWindow: false,
    formalM1GlGateRunOnRealGames: false,
    windowFlagContribution: { wrapperLosslessPass: pass === true },
  };
}

function losslessInvalid(reasons, partial = {}) {
  return losslessResult({
    gateStatus: 'invalid',
    pass: false,
    pixels: partial.pixels || null,
    boxes: partial.boxes || null,
    pageErrors: partial.pageErrors || null,
    trajectoryEndState: partial.trajectoryEndState || { compared: false, equal: false },
    vertices: partial.vertices || null,
    sceneHashes: partial.sceneHashes || null,
    violations: partial.violations || [],
    invalidReasons: reasons,
  });
}

/**
 * Strict shape validator for an evaluateWrapperLosslessGate(...) result used as passthrough evidence
 * by other gates. A bare `{gate, gateStatus:'pass', pass:true}` claim is not evidence: all positive
 * evidence fields must be present, carry the frozen docs/06 §5.4 requirements, and meet the thresholds.
 */
export function isStrictLosslessGatePass(gate) {
  if (!isPlainObject(gate)) return false;
  if (gate.gate !== 'wrapper-lossless') return false;
  if (gate.gateStatus !== 'pass' || gate.pass !== true || gate.wrapperLosslessPass !== true) return false;
  const req = gate.requirements;
  if (!isPlainObject(req)
    || req.deltaGt4PixelsMax !== LOSS.deltaGt4PixelsMax
    || req.maxDeltaMax !== LOSS.maxDeltaMax
    || req.maxBoxDeltaPx !== LOSS.maxBoxDeltaPx
    || req.maxPageErrors !== LOSS.maxPageErrors
    || req.requireTrajectoryEndStateMatch !== LOSS.requireTrajectoryEndStateMatch) return false;
  if (!isPlainObject(gate.pixels) || gate.pixels.pass !== true) return false;
  if (gate.pixels.deltaGt4Pixels !== LOSS.deltaGt4PixelsMax) return false;
  if (!isNonNegativeFiniteNumber(gate.pixels.maxDelta) || gate.pixels.maxDelta > LOSS.maxDeltaMax) return false;
  if (!isPlainObject(gate.boxes) || gate.boxes.valid !== true || gate.boxes.pass !== true) return false;
  if (!isNonNegativeFiniteNumber(gate.boxes.maxBoxDelta) || gate.boxes.maxBoxDelta > LOSS.maxBoxDeltaPx) return false;
  if (!isPlainObject(gate.pageErrors) || gate.pageErrors.pass !== true) return false;
  if (!Array.isArray(gate.pageErrors.off) || gate.pageErrors.off.length > LOSS.maxPageErrors) return false;
  if (!Array.isArray(gate.pageErrors.on) || gate.pageErrors.on.length > LOSS.maxPageErrors) return false;
  if (!isPlainObject(gate.trajectoryEndState)
    || gate.trajectoryEndState.compared !== true
    || gate.trajectoryEndState.equal !== true) return false;
  if (!Array.isArray(gate.violations) || gate.violations.length !== 0) return false;
  if (!Array.isArray(gate.invalidReasons) || gate.invalidReasons.length !== 0) return false;
  if (!Array.isArray(gate.reasonCodes) || gate.reasonCodes.length !== 0) return false;
  if (gate.formalWindow === true || gate.formalM1GlGateRunOnRealGames === true) return false;
  return true;
}

/**
 * Evaluate the docs/06 §5.4 wrapper-OFF vs wrapper-ON lossless gate.
 *
 * Input:
 *   {
 *     off: { pixels, boxes, pageErrors, trajectoryEndState },
 *     on:  { pixels, boxes, pageErrors, trajectoryEndState },
 *     // Optional extra equality evidence: if supplied it must match (fail-closed), never loosens core gate.
 *     vertices?: { off: number[], on: number[] },
 *     sceneHashes?: { off: string, on: string },
 *     // Optional precomputed pixel comparison (only when raw pixels are unavailable):
 *     // { deltaGt4Pixels, maxDelta } produced by compareWrapperPixels / pixelmatch raw diff.
 *     pixelComparison?: { deltaGt4Pixels, maxDelta, diffAnyPixels? },
 *   }
 *
 * pixels: { width, height, data } RGBA bytes (or pixelComparison).
 * trajectoryEndState is REQUIRED by docs/06 §5.4 ("轨迹终态一致"): missing/null evidence => invalid.
 */
export function evaluateWrapperLosslessGate(input) {
  try {
    return evaluateWrapperLosslessGateUnchecked(input);
  } catch (err) {
    return losslessInvalid(['input-threw:' + safeErrorLabel(err)]);
  }
}

function evaluateWrapperLosslessGateUnchecked(input) {
  if (!isPlainObject(input)) return losslessInvalid(['input-not-object']);
  const invalidReasons = [];
  const violations = [];

  const off = isPlainObject(input.off) ? input.off : null;
  const on = isPlainObject(input.on) ? input.on : null;
  if (!off) invalidReasons.push('arm-off-missing');
  if (!on) invalidReasons.push('arm-on-missing');

  // --- Pixels ---
  let pixels = null;
  if (off && on) {
    const offPixels = off.pixels !== undefined ? off.pixels : (isPlainObject(input.pixels) ? input.pixels.off : undefined);
    const onPixels = on.pixels !== undefined ? on.pixels : (isPlainObject(input.pixels) ? input.pixels.on : undefined);
    if (offPixels !== undefined || onPixels !== undefined) {
      try {
        const cmp = compareWrapperPixels(offPixels, onPixels);
        pixels = { source: 'raw-pixels', ...cmp, pass: cmp.deltaGt4Pass && cmp.maxDeltaPass };
      } catch (err) {
        invalidReasons.push('pixels-invalid:' + safeErrorLabel(err));
      }
    } else if (isPlainObject(input.pixelComparison)) {
      const pc = input.pixelComparison;
      const dgt4 = pc.deltaGt4Pixels;
      const md = pc.maxDelta;
      if (!isNonNegativeInt(dgt4)) invalidReasons.push('pixel-comparison-invalid:deltaGt4Pixels');
      if (!isNonNegativeFiniteNumber(md)) invalidReasons.push('pixel-comparison-invalid:maxDelta');
      if (isNonNegativeInt(dgt4) && isNonNegativeFiniteNumber(md)) {
        if (hasOwn(pc, 'diffAnyPixels') && !isNonNegativeInt(pc.diffAnyPixels)) {
          invalidReasons.push('pixel-comparison-invalid:diffAnyPixels');
        }
        pixels = {
          source: 'provided-comparison',
          maxDelta: md,
          deltaGt4Pixels: dgt4,
          diffAnyPixels: hasOwn(pc, 'diffAnyPixels') && isNonNegativeInt(pc.diffAnyPixels) ? pc.diffAnyPixels : null,
          alphaDiffPixels: null,
          deltaGt4Pass: dgt4 === LOSS.deltaGt4PixelsMax,
          maxDeltaPass: md <= LOSS.maxDeltaMax,
          pass: dgt4 === LOSS.deltaGt4PixelsMax && md <= LOSS.maxDeltaMax,
        };
      }
    } else {
      invalidReasons.push('pixels-missing');
    }
  }

  // --- Boxes ---
  let boxes = null;
  if (off && on) {
    if (!Array.isArray(off.boxes) || !Array.isArray(on.boxes)) {
      invalidReasons.push('boxes-missing');
    } else {
      const cmp = compareWrapperBoxes(off.boxes, on.boxes);
      if (!cmp.valid) {
        invalidReasons.push('boxes-invalid:' + (cmp.reason || 'unknown'));
      } else if (off.boxes.length === 0) {
        invalidReasons.push('boxes-empty');
      } else {
        boxes = cmp;
      }
    }
  }

  // --- pageErrors ---
  let pageErrors = null;
  if (off && on) {
    const offPe = off.pageErrors;
    const onPe = on.pageErrors;
    const peInvalid = [];
    if (!Array.isArray(offPe)) peInvalid.push('page-errors-invalid:off');
    if (!Array.isArray(onPe)) peInvalid.push('page-errors-invalid:on');
    // Optional total counters: any non-zero value is a violation, malformed shape invalid.
    for (const [label, arm] of [['off', off], ['on', on]]) {
      if (hasOwn(arm, 'pageErrorsTotal') && arm.pageErrorsTotal !== undefined) {
        if (typeof arm.pageErrorsTotal !== 'number' || !Number.isFinite(arm.pageErrorsTotal) || arm.pageErrorsTotal < 0) {
          peInvalid.push('page-errors-total-invalid:' + label);
        } else if (arm.pageErrorsTotal > LOSS.maxPageErrors) {
          violations.push('page-errors-total-nonzero:' + label + ':' + arm.pageErrorsTotal);
        }
      }
    }
    if (peInvalid.length > 0) {
      invalidReasons.push(...peInvalid);
    } else {
      if (offPe.length > LOSS.maxPageErrors) violations.push('page-errors-off:' + offPe.length);
      if (onPe.length > LOSS.maxPageErrors) violations.push('page-errors-on:' + onPe.length);
      pageErrors = { off: offPe.slice(), on: onPe.slice(), pass: offPe.length === 0 && onPe.length === 0 };
    }
  }

  // --- Trajectory end state (mandatory per docs/06 §5.4) ---
  let trajectoryEndState = { compared: false, equal: false };
  if (off && on) {
    const topTraj = isPlainObject(input.trajectoryEndState) ? input.trajectoryEndState : null;
    const offTraj = hasOwn(off, 'trajectoryEndState') ? off.trajectoryEndState : (topTraj ? topTraj.off : undefined);
    const onTraj = hasOwn(on, 'trajectoryEndState') ? on.trajectoryEndState : (topTraj ? topTraj.on : undefined);
    // null is the natural serialization of a failed/uncaptured trajectory collection: treat it as missing, never equal.
    if (offTraj === undefined || offTraj === null || onTraj === undefined || onTraj === null) {
      invalidReasons.push('trajectory-end-state-missing');
    } else {
      const equal = deepEqualJson(offTraj, onTraj);
      trajectoryEndState = { compared: true, equal };
      if (!equal) violations.push('trajectory-end-state-mismatch');
    }
  }

  // --- Optional vertices exact equality ---
  let vertices = null;
  if (input.vertices !== undefined) {
    const v = input.vertices;
    if (!isPlainObject(v) || !isArrayLike(v.off) || !isArrayLike(v.on)) {
      invalidReasons.push('vertices-invalid');
    } else {
      const equal = numbersExactlyEqual(v.off, v.on);
      vertices = { checked: true, equal, offCount: v.off.length, onCount: v.on.length };
      if (!equal) violations.push('vertices-mismatch');
    }
  }

  // --- Optional scene hash equality ---
  let sceneHashes = null;
  if (input.sceneHashes !== undefined) {
    const h = input.sceneHashes;
    if (!isPlainObject(h) || h.off === undefined || h.on === undefined || (typeof h.off !== 'string' && typeof h.off !== 'number') || (typeof h.on !== 'string' && typeof h.on !== 'number')) {
      invalidReasons.push('scene-hashes-invalid');
    } else {
      const equal = h.off === h.on;
      sceneHashes = { checked: true, equal, off: h.off, on: h.on };
      if (!equal) violations.push('scene-hash-mismatch');
    }
  }

  // Pixel threshold violations (only when comparison itself is structurally valid).
  if (pixels) {
    if (!pixels.deltaGt4Pass) violations.push('pixels-delta-gt4:' + pixels.deltaGt4Pixels);
    if (!pixels.maxDeltaPass) violations.push('pixels-max-delta-gt-' + LOSS.maxDeltaMax + ':' + pixels.maxDelta);
  }
  if (boxes && boxes.valid && !boxes.pass) {
    violations.push('boxes-max-delta-gt-' + LOSS.maxBoxDeltaPx + ':' + boxes.maxBoxDelta);
  }
  if (pageErrors && !pageErrors.pass) {
    if (pageErrors.off.length > 0) violations.push('page-errors-off:' + pageErrors.off.length);
    if (pageErrors.on.length > 0) violations.push('page-errors-on:' + pageErrors.on.length);
  }

  const invalid = dedupeStrings(invalidReasons);
  if (invalid.length > 0) {
    return losslessInvalid(invalid, { pixels, boxes, pageErrors, trajectoryEndState, vertices, sceneHashes, violations });
  }
  const vio = dedupeStrings(violations);
  const pass = vio.length === 0;
  return losslessResult({
    gateStatus: pass ? 'pass' : 'fail',
    pass,
    pixels,
    boxes,
    pageErrors,
    trajectoryEndState,
    vertices,
    sceneHashes,
    violations: vio,
    invalidReasons: [],
  });
}

function invalidOverheadResult(reasons) {
  const flags = { windowValid: false, chromeLockHeld: false, uiPassDepthBalanced: false, wrapperLosslessPass: false };
  return {
    gate: 'wrapper-overhead',
    gateStatus: 'invalid',
    pass: false,
    formalOverheadGatePass: false,
    formalWindow: false,
    referenceOnly: true,
    windowValid: false,
    chromeLockHeld: false,
    meetsTarget: false,
    referenceTargetCheck: { meetsReferenceTargetInThisNonFormalWindow: false, target: { ...GL_WRAPPER_OVERHEAD_TARGETS }, rule: GL_WRAPPER_OVERHEAD_TARGETS.rule },
    targets: { ...GL_WRAPPER_OVERHEAD_TARGETS },
    losslessGate: null,
    offSamplesMs: [],
    onSamplesMs: [],
    offSampleCount: 0,
    onSampleCount: 0,
    offMedianMs: null,
    onMedianMs: null,
    deltaMs: null,
    deltaPct: null,
    pairedDeltaMedianMs: null,
    meetsMsCriterion: false,
    meetsPctCriterion: false,
    windowFlags: flags,
    windowFlagFailures: dedupeStrings(reasons),
    violations: [],
    invalidReasons: dedupeStrings(reasons),
    reasonCodes: dedupeStrings(reasons),
    formalWindowHonesty: { formalWindow: false, formalM1GlGateRunOnRealGames: false },
    formalM1GlGateRunOnRealGames: false,
  };
}

/**
 * Evaluate the docs/06 §5.4 wrapper overhead target (median ON - OFF < 3% OR < 0.2ms/frame).
 *
 * Formal gate semantics: gateStatus is 'pass' ONLY when every formal window flag is literally true,
 * explicit lossless evidence is supplied AND passed, and the measured median delta meets the target
 * (strict <3% or <0.2ms). Otherwise:
 *   - malformed samples / missing window/lossless evidence => gateStatus 'invalid' (referenceOnly=true);
 *   - formal window but target missed => gateStatus 'fail'.
 * meetsTarget is always disclosed so a non-formal reference run can record the coarse measurement
 * without being misread as a formal gate pass.
 */
export function evaluateWrapperOverheadGate(input) {
  try {
    return evaluateWrapperOverheadGateUnchecked(input);
  } catch (err) {
    return invalidOverheadResult(['input-threw:' + safeErrorLabel(err)]);
  }
}

function evaluateWrapperOverheadGateUnchecked(input) {
  if (!isPlainObject(input)) return invalidOverheadResult(['input-not-object']);
  const invalidReasons = [];

  const offSamples = input.offSamplesMs;
  const onSamples = input.onSamplesMs;
  let offOk = Array.isArray(offSamples) && offSamples.length > 0 && offSamples.every(isNonNegativeFiniteNumber);
  let onOk = Array.isArray(onSamples) && onSamples.length > 0 && onSamples.every(isNonNegativeFiniteNumber);
  if (!offOk) invalidReasons.push('off-samples-invalid');
  if (!onOk) invalidReasons.push('on-samples-invalid');
  if (!offOk || !onOk) {
    return invalidOverheadResult(invalidReasons);
  }

  const windowFlagsSrc = isPlainObject(input.windowFlags) ? input.windowFlags : {};
  const hasLossless = hasOwn(input, 'losslessGate');
  const losslessGate = hasLossless && isPlainObject(input.losslessGate) ? input.losslessGate : null;
  const losslessPass = isStrictLosslessGatePass(losslessGate);
  const windowFlagFailures = [];
  if (!isPlainObject(input.windowFlags)) windowFlagFailures.push('window-flags-missing');
  if (!hasLossless) windowFlagFailures.push('lossless-evidence-missing');
  else if (!losslessPass) windowFlagFailures.push('lossless-gate-not-pass');

  const effectiveFlags = {
    windowValid: windowFlagsSrc.windowValid === true,
    chromeLockHeld: windowFlagsSrc.chromeLockHeld === true,
    uiPassDepthBalanced: windowFlagsSrc.uiPassDepthBalanced === true,
    wrapperLosslessPass: windowFlagsSrc.wrapperLosslessPass === true && losslessPass,
  };
  for (const k of GL_WRAPPER_WINDOW_FLAG_KEYS) {
    if (effectiveFlags[k] !== true) windowFlagFailures.push('window-flag-not-true:' + k);
  }
  const formalWindow = effectiveFlags.windowValid === true
    && effectiveFlags.chromeLockHeld === true
    && effectiveFlags.uiPassDepthBalanced === true
    && effectiveFlags.wrapperLosslessPass === true;

  const offMedianMs = medianOfNumbers(offSamples);
  const onMedianMs = medianOfNumbers(onSamples);
  const deltaMs = onMedianMs - offMedianMs;
  const deltaPct = offMedianMs > 0 ? (deltaMs / offMedianMs) * 100 : null;
  const meetsMsCriterion = deltaMs < OVERHEAD.maxExtraMsPerFrame;
  const meetsPctCriterion = deltaPct !== null && deltaPct < OVERHEAD.maxExtraPct;
  const meetsTarget = meetsPctCriterion || meetsMsCriterion;
  let pairedDeltaMedianMs = null;
  if (offSamples.length === onSamples.length) {
    pairedDeltaMedianMs = medianOfNumbers(offSamples.map((v, i) => onSamples[i] - v));
  }

  const violations = [];
  if (!meetsTarget) {
    if (!meetsMsCriterion) violations.push('overhead-delta-ms-not-met:' + deltaMs);
    if (deltaPct === null) violations.push('overhead-delta-pct-undefined');
    else if (!meetsPctCriterion) violations.push('overhead-delta-pct-not-met:' + deltaPct);
  }

  const invalidFinal = dedupeStrings(formalWindow ? invalidReasons : [...invalidReasons, ...windowFlagFailures]);
  let gateStatus;
  if (invalidFinal.length > 0) gateStatus = 'invalid';
  else if (meetsTarget) gateStatus = 'pass';
  else gateStatus = 'fail';
  const pass = gateStatus === 'pass';

  return {
    gate: 'wrapper-overhead',
    gateStatus,
    pass,
    formalOverheadGatePass: pass,
    formalWindow,
    referenceOnly: !formalWindow,
    windowValid: effectiveFlags.windowValid,
    chromeLockHeld: effectiveFlags.chromeLockHeld,
    meetsTarget,
    referenceTargetCheck: {
      meetsReferenceTargetInThisNonFormalWindow: meetsTarget,
      target: { ...GL_WRAPPER_OVERHEAD_TARGETS },
      rule: GL_WRAPPER_OVERHEAD_TARGETS.rule,
    },
    targets: { ...GL_WRAPPER_OVERHEAD_TARGETS },
    losslessGate: losslessPass ? losslessGate : null,
    offSamplesMs: offSamples.slice(),
    onSamplesMs: onSamples.slice(),
    offSampleCount: offSamples.length,
    onSampleCount: onSamples.length,
    offMedianMs,
    onMedianMs,
    deltaMs,
    deltaPct,
    pairedDeltaMedianMs,
    meetsMsCriterion,
    meetsPctCriterion,
    windowFlags: effectiveFlags,
    windowFlagFailures: dedupeStrings(windowFlagFailures),
    violations: dedupeStrings(violations),
    invalidReasons: invalidFinal,
    reasonCodes: dedupeStrings([...invalidFinal, ...violations]),
    formalWindowHonesty: { formalWindow, formalM1GlGateRunOnRealGames: false },
    formalM1GlGateRunOnRealGames: false,
  };
}

/**
 * Strictly normalize the four evaluator window flags.
 * Only literal `true` is accepted. `wrapperLosslessPass` is derived from explicit lossless evidence:
 * a missing or failing losslessGate can never be upgraded to true by a flag.
 */
export function buildGlGateWindowFlags(input = {}) {
  const src = isPlainObject(input) ? input : {};
  const hasLossless = hasOwn(src, 'losslessGate');
  const losslessGate = hasLossless && isPlainObject(src.losslessGate) ? src.losslessGate : null;
  const losslessPass = isStrictLosslessGatePass(losslessGate);
  return Object.freeze({
    windowValid: src.windowValid === true,
    chromeLockHeld: src.chromeLockHeld === true,
    uiPassDepthBalanced: src.uiPassDepthBalanced === true,
    wrapperLosslessPass: hasLossless && losslessPass
      && (src.wrapperLosslessPass === undefined || src.wrapperLosslessPass === true),
  });
}

/**
 * Strict validator for gl-counter-init wrapSelfCheck() output (docs/06 §5.1: wrapper install failure
 * invalidates the GL gate). Requires pass/readOnly/glStateTouched/uiPassDepth/errors plus every
 * boolean check literally true and counter identity evidence all true.
 */
export function validateWrapperSelfCheck(selfCheck) {
  const reasons = [];
  if (!isPlainObject(selfCheck)) return { ok: false, reasons: ['self-check-not-object'] };
  if (selfCheck.pass !== true) reasons.push('pass-not-true');
  if (selfCheck.readOnly !== true) reasons.push('read-only-not-true');
  if (selfCheck.glStateTouched !== false) reasons.push('gl-state-touched');
  if (selfCheck.uiPassDepth !== 0) reasons.push('ui-pass-depth-not-zero');
  if (!Array.isArray(selfCheck.errors)) reasons.push('errors-not-array');
  else if (selfCheck.errors.length !== 0) reasons.push('errors-nonempty');
  const checks = isPlainObject(selfCheck.checks) ? selfCheck.checks : null;
  if (!checks) reasons.push('checks-missing');
  else {
    for (const key of WRAPPER_SELF_CHECK_REQUIRED_CHECKS) {
      if (checks[key] !== true) reasons.push('check-not-true:' + key);
    }
  }
  const info = isPlainObject(selfCheck.info) ? selfCheck.info : null;
  if (!info) {
    reasons.push('info-missing');
  } else {
    if (info.prototypeWrapperInstalled !== true && info.instanceWrapped !== true) {
      reasons.push('wrapper-not-installed');
    }
    if (!isNonNegativeInt(info.passEnters) || !isNonNegativeInt(info.passExits) || info.passEnters !== info.passExits) {
      reasons.push('pass-counters-unbalanced');
    }
    if (info.passUnderflowCount !== 0) reasons.push('pass-underflow-nonzero');
    if (!isPlainObject(info.counterIdentities) || Object.keys(info.counterIdentities).length === 0) {
      reasons.push('counter-identities-missing');
    } else if (!Object.keys(info.counterIdentities).every((k) => info.counterIdentities[k] === true)) {
      reasons.push('counter-identities-not-all-true');
    }
  }
  const uniq = dedupeStrings(reasons);
  return { ok: uniq.length === 0, reasons: uniq };
}

/**
 * Validate one wrapper snapshotCounters() frame before it is shipped to evaluateGlGates.
 * Delegates to the evaluator's exported validateCounterFrame (single source of truth) so every
 * required/optional field type, frame-level window flag/pageErrors check, uiPassDepth check and
 * draw/FBO/instance accounting identity matches evaluateGlGates exactly. Accepts the same frame
 * shapes as the evaluator (flat record, JSON string, `{ gl: {...} }` envelope). Does not drop frames.
 */
export function validateWrapperSnapshot(snapshot) {
  const missingRequired = [];
  const badFields = [];
  try {
    if (!isPlainObject(snapshot) && typeof snapshot !== 'string') {
      return {
        ok: false,
        missingRequired: REQUIRED_COUNTER_FIELDS.slice(),
        badFields: [],
        reasonCodes: ['snapshot-not-object'],
      };
    }
    const result = validateCounterFrame(snapshot);
    const record = isPlainObject(result.record) ? result.record : null;
    if (!record) {
      missingRequired.push(...REQUIRED_COUNTER_FIELDS);
    } else {
      for (const field of REQUIRED_COUNTER_FIELDS) {
        if (!hasOwn(record, field) || record[field] === undefined || record[field] === null) missingRequired.push(field);
        else if (!isNonNegativeInt(record[field])) badFields.push(field);
      }
    }
    const reasonCodes = dedupeStrings(Array.isArray(result.reasons) ? result.reasons : []);
    return {
      ok: result.valid === true && reasonCodes.length === 0,
      missingRequired: dedupeStrings(missingRequired),
      badFields: dedupeStrings(badFields),
      reasonCodes,
    };
  } catch (err) {
    return {
      ok: false,
      missingRequired,
      badFields,
      reasonCodes: ['snapshot-unreadable:' + safeErrorLabel(err)],
    };
  }
}

/**
 * Copy wrapper snapshots into plain evaluator records. Every input element is preserved in order
 * (no filtering/dropping): invalid frames must reach evaluateGlGates so the gate rejects them.
 */
export function buildGlScenarioRecords(snapshots) {
  if (!Array.isArray(snapshots)) return [];
  return snapshots.map((snap) => {
    try {
      return JSON.parse(JSON.stringify(snap));
    } catch {
      return snap;
    }
  });
}

/**
 * Build the OFF/ON wrapper arm injection spec for an A/B lossless run.
 * OFF arm injects no wrapper; ON arm injects the generated init script before page scripts.
 */
export function buildWrapperArmSpec(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const initOptions = isPlainObject(opts.initOptions) ? { ...opts.initOptions } : {};
  const candidate = initOptions.globalName;
  const globalName = typeof candidate === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(candidate)
    ? candidate
    : AUDIT_GL_GATE_GLOBAL;
  const initScript = buildAuditGlCounterInitScript({ ...initOptions, globalName });
  return {
    counterVersion: AUDIT_GL_COUNTER_VERSION,
    globalName,
    off: Object.freeze({
      arm: 'wrapper-off',
      wrapperEnabled: false,
      initScript: null,
      pageInitScripts: Object.freeze([]),
      globalName,
    }),
    on: Object.freeze({
      arm: 'wrapper-on',
      wrapperEnabled: true,
      initScript,
      pageInitScripts: Object.freeze([initScript]),
      globalName,
    }),
    contract: Object.freeze({
      injectBeforePageScripts: true,
      offArmMustNotInjectWrapper: true,
      sameFixtureAndScenarioRequired: true,
      teardown: 'api.unwrap() full teardown; verify api.verifyUnwrapped(gl).pass === true',
    }),
  };
}

function snapshotDepthInfo(snapshotsByScenario) {
  let failures = 0;
  if (!isPlainObject(snapshotsByScenario)) return { checked: false, failures: 0 };
  for (const key of Object.keys(snapshotsByScenario)) {
    const arr = snapshotsByScenario[key];
    if (!Array.isArray(arr)) continue;
    for (const frame of arr) {
      let obj = null;
      if (isPlainObject(frame)) obj = frame;
      else if (typeof frame === 'string') {
        try {
          const parsed = JSON.parse(frame);
          if (isPlainObject(parsed)) obj = parsed;
        } catch { obj = null; }
      }
      if (!obj) continue;
      const inner = isPlainObject(obj.gl) ? obj.gl : null;
      const depth = obj.uiPassDepth !== undefined ? obj.uiPassDepth : (inner ? inner.uiPassDepth : undefined);
      const underflow = obj.passUnderflowCount !== undefined ? obj.passUnderflowCount : (inner ? inner.passUnderflowCount : undefined);
      const balanced = obj.uiPassDepthBalanced !== undefined ? obj.uiPassDepthBalanced : (inner ? inner.uiPassDepthBalanced : undefined);
      if (depth !== 0) failures += 1;
      if (underflow !== undefined && underflow !== 0) failures += 1;
      if (balanced === false) failures += 1;
    }
  }
  return { checked: true, failures };
}

function buildBaselineResult(fields) {
  const out = {};
  for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
    out[key] = hasOwn(fields, key) ? fields[key] : null;
  }
  for (const key of Object.keys(fields)) {
    if (!hasOwn(out, key)) out[key] = fields[key];
  }
  return out;
}

function buildInvalidBaselineResult(reasons, base = {}) {
  const flags = {
    windowValid: false,
    chromeLockHeld: false,
    uiPassDepthBalanced: false,
    wrapperLosslessPass: false,
  };
  const evaluation = base.evaluation || evaluateGlGates(null, flags);
  const reasonList = dedupeStrings(reasons);
  return buildBaselineResult({
    schemaVersion: 1,
    gate: 'baseline-gl-gate',
    thresholds: { ...GL_GATE_THRESHOLDS },
    officialThresholds: { ...GL_GATE_THRESHOLDS },
    windowFlags: flags,
    window: { ...evaluation.window },
    windowValid: false,
    chromeLockHeld: false,
    formalWindow: false,
    wrapperLosslessPass: false,
    wrapperSelfCheckPass: false,
    wrapperSelfCheck: base.wrapperSelfCheck !== undefined ? base.wrapperSelfCheck : null,
    losslessGate: base.losslessGate !== undefined ? base.losslessGate : null,
    overheadGate: base.overheadGate !== undefined ? base.overheadGate : invalidOverheadResult(['overhead-gate-missing']),
    overheadGateSource: 'missing',
    glGate: evaluation,
    fullM1FourScenarioCertificate: false,
    formalM1GlGateRunOnRealGames: false,
    realGameRun: false,
    readiness: {
      realGameRun: false,
      windowValid: false,
      chromeLockHeld: false,
      uiPassDepthBalanced: false,
      wrapperLosslessPass: false,
      wrapperSelfCheckPass: false,
      fourScenariosEvaluated: false,
      fourScenarioCertificate: false,
      overheadFormalPass: false,
      formalWindow: false,
      baselineGlIntegrationReady: false,
    },
    reasonCodes: reasonList.length > 0 ? reasonList : ['invalid-input'],
    snapshotDepthFailureCount: 0,
  });
}

/**
 * Reconcile a precomputed evaluateWrapperOverheadGate(...) passthrough with the CURRENT evaluation.
 * Never trusts precomputed pass/formalWindow claims: the provider must carry its raw samples,
 * frozen targets, passing lossless evidence and windowFlags that are all literally true AND match
 * the current derived flags; the gate is then recomputed from those raw samples under the current
 * window flags and lossless evidence.
 */
function reconcileOverheadPassthrough(provided, currentFlags, losslessGate) {
  const reasons = [];
  if (!isPlainObject(provided)) {
    return { gate: invalidOverheadResult(['overhead-passthrough-not-object']), source: 'passthrough-rejected' };
  }
  if (provided.gate !== 'wrapper-overhead') reasons.push('overhead-passthrough-gate-invalid');
  const offSamples = provided.offSamplesMs;
  const onSamples = provided.onSamplesMs;
  if (!Array.isArray(offSamples) || offSamples.length === 0) reasons.push('overhead-passthrough-off-samples-missing');
  if (!Array.isArray(onSamples) || onSamples.length === 0) reasons.push('overhead-passthrough-on-samples-missing');
  if (!isNonNegativeInt(provided.offSampleCount) || provided.offSampleCount <= 0
    || !Array.isArray(offSamples) || provided.offSampleCount !== offSamples.length) {
    reasons.push('overhead-passthrough-off-sample-count-invalid');
  }
  if (!isNonNegativeInt(provided.onSampleCount) || provided.onSampleCount <= 0
    || !Array.isArray(onSamples) || provided.onSampleCount !== onSamples.length) {
    reasons.push('overhead-passthrough-on-sample-count-invalid');
  }
  if (!isPlainObject(provided.targets)
    || provided.targets.maxExtraPct !== OVERHEAD.maxExtraPct
    || provided.targets.maxExtraMsPerFrame !== OVERHEAD.maxExtraMsPerFrame) {
    reasons.push('overhead-passthrough-targets-mismatch');
  }
  if (!isStrictLosslessGatePass(provided.losslessGate)) {
    reasons.push('overhead-passthrough-lossless-evidence-not-pass');
  }
  if (!isPlainObject(provided.windowFlags)) {
    reasons.push('overhead-passthrough-window-flags-missing');
  } else {
    for (const k of GL_WRAPPER_WINDOW_FLAG_KEYS) {
      if (provided.windowFlags[k] !== true) reasons.push('overhead-passthrough-window-flag-not-true:' + k);
      if (currentFlags[k] !== true) reasons.push('overhead-passthrough-window-flag-conflict:' + k);
    }
  }
  if (reasons.length > 0) {
    return { gate: invalidOverheadResult(dedupeStrings(reasons)), source: 'passthrough-rejected' };
  }
  return {
    gate: evaluateWrapperOverheadGate({
      offSamplesMs: offSamples,
      onSamplesMs: onSamples,
      windowFlags: {
        windowValid: currentFlags.windowValid,
        chromeLockHeld: currentFlags.chromeLockHeld,
        uiPassDepthBalanced: currentFlags.uiPassDepthBalanced,
        wrapperLosslessPass: currentFlags.wrapperLosslessPass,
      },
      losslessGate: losslessGate || undefined,
    }),
    source: 'recomputed-from-passthrough-samples',
  };
}

/**
 * Baseline harness entry point: assemble the report-ready GL gate section from the wrapper
 * snapshots of the four M1 scenarios, the lossless gate evidence, the wrapper install self-check
 * and the overhead evidence.
 *
 * Input:
 *   {
 *     snapshotsByScenario: { battleNoBackdrop: snapshot[], battleTwoLiveBackdrop: ..., deckScrollPrebaked: ..., deckScrollLive: ... },
 *     windowValid: boolean,            // from outerMeta (formal clean window only)
 *     chromeLockHeld: boolean,         // from outerMeta (exclusive chrome.lock held throughout)
 *     uiPassDepthBalanced: boolean,    // caller's assertion; AND-ed with per-snapshot uiPassDepth checks
 *     losslessGate: evaluateWrapperLosslessGate(...) result (full evidence shape required),
 *     wrapperSelfCheck: wrapSelfCheck() result (required fail-closed; wrapperInstallOk/wrapOk must hold),
 *     overheadSamples?: { offSamplesMs: number[], onSamplesMs: number[] },
 *     overheadGate?: evaluateWrapperOverheadGate(...) result (used when overheadSamples is absent;
 *                    must carry its raw samples + matching windowFlags/targets/lossless evidence and is
 *                    recomputed under the current window flags, never trusted as a bare claim),
 *     thresholds?: stricter-only overrides passed through to evaluateGlGates,
 *     statRule?: 'mean-and-median' (anything else invalid),
 *     realGameRun: boolean,            // true only for a real-game run (mock/self-check must never set)
 *   }
 *
 * Formal honesty: formalM1GlGateRunOnRealGames is true ONLY when realGameRun=true, the evaluator
 * issues the four-scenario certificate (all 4 scenarios pass, all window flags true, mean+median
 * within official thresholds), the wrapper self-check passed AND the formal overhead gate passed
 * under a formal window with strict lossless evidence.
 */
export function evaluateBaselineGlGate(input) {
  try {
    return evaluateBaselineGlGateUnchecked(input);
  } catch (err) {
    return buildInvalidBaselineResult(['input-threw:' + safeErrorLabel(err)]);
  }
}

function evaluateBaselineGlGateUnchecked(input) {
  if (!isPlainObject(input)) return buildInvalidBaselineResult(['input-not-object']);
  const invalidReasons = [];

  const losslessGate = isPlainObject(input.losslessGate) ? input.losslessGate : null;
  const losslessPass = isStrictLosslessGatePass(losslessGate);
  if (!losslessGate) invalidReasons.push('lossless-evidence-missing');
  else if (!losslessPass) invalidReasons.push('wrapper-lossless-not-pass');

  const wrapperSelfCheckInput = isPlainObject(input.wrapperSelfCheck) ? input.wrapperSelfCheck : null;
  const wrapperSelfCheckResult = validateWrapperSelfCheck(wrapperSelfCheckInput);
  const wrapperSelfCheckPass = wrapperSelfCheckResult.ok === true;
  if (!wrapperSelfCheckInput) invalidReasons.push('wrapper-self-check-missing');
  else if (!wrapperSelfCheckPass) {
    invalidReasons.push('wrapper-self-check-not-pass');
    for (const r of wrapperSelfCheckResult.reasons) invalidReasons.push('wrapper-self-check:' + r);
  }

  const snapshotsByScenario = input.snapshotsByScenario;
  const depthInfo = snapshotDepthInfo(snapshotsByScenario);
  if (!depthInfo.checked) invalidReasons.push('scenarios-missing');
  if (depthInfo.failures > 0) invalidReasons.push('window-ui-pass-depth-unbalanced:snapshots');

  const flags = buildGlGateWindowFlags({
    windowValid: input.windowValid,
    chromeLockHeld: input.chromeLockHeld,
    uiPassDepthBalanced: input.uiPassDepthBalanced === true && depthInfo.checked && depthInfo.failures === 0,
    wrapperLosslessPass: input.wrapperLosslessPass,
    losslessGate: losslessGate || undefined,
  });

  const recordsInput = isPlainObject(snapshotsByScenario) ? snapshotsByScenario : null;
  const evalOptions = {
    windowValid: flags.windowValid,
    chromeLockHeld: flags.chromeLockHeld,
    uiPassDepthBalanced: flags.uiPassDepthBalanced,
    wrapperLosslessPass: flags.wrapperLosslessPass,
  };
  if (input.thresholds !== undefined) evalOptions.thresholds = input.thresholds;
  if (input.statRule !== undefined) evalOptions.statRule = input.statRule;
  const evaluation = evaluateGlGates(recordsInput, evalOptions);

  const realGameRun = input.realGameRun === true;
  const certificate = evaluation.fullM1FourScenarioCertificate === true;
  const formalWindow = flags.windowValid === true
    && flags.chromeLockHeld === true
    && flags.uiPassDepthBalanced === true
    && flags.wrapperLosslessPass === true
    && wrapperSelfCheckPass === true;

  // Overhead evidence: always recomputed under the CURRENT window flags + lossless evidence.
  const currentOverheadFlags = {
    windowValid: flags.windowValid,
    chromeLockHeld: flags.chromeLockHeld,
    uiPassDepthBalanced: flags.uiPassDepthBalanced,
    wrapperLosslessPass: flags.wrapperLosslessPass,
  };
  let overheadGate;
  let overheadGateSource;
  if (isPlainObject(input.overheadSamples)) {
    overheadGate = evaluateWrapperOverheadGate({
      offSamplesMs: input.overheadSamples.offSamplesMs,
      onSamplesMs: input.overheadSamples.onSamplesMs,
      windowFlags: currentOverheadFlags,
      losslessGate: losslessGate || undefined,
    });
    overheadGateSource = 'raw-samples';
  } else if (isPlainObject(input.overheadGate)) {
    const reconciled = reconcileOverheadPassthrough(input.overheadGate, flags, losslessGate);
    overheadGate = reconciled.gate;
    overheadGateSource = reconciled.source;
  } else {
    overheadGate = invalidOverheadResult(['overhead-evidence-missing']);
    overheadGateSource = 'missing';
  }
  const overheadFormalPass = Boolean(
    formalWindow
    && overheadGate
    && overheadGate.gate === 'wrapper-overhead'
    && overheadGate.gateStatus === 'pass'
    && overheadGate.pass === true
    && overheadGate.formalWindow === true,
  );
  const formalM1GlGateRunOnRealGames = Boolean(realGameRun && certificate && overheadFormalPass && formalWindow);

  const extraReasons = [];
  if (depthInfo.failures > 0) extraReasons.push('window-ui-pass-depth-unbalanced:snapshots');
  if (!realGameRun) extraReasons.push('real-game-run-not-declared');
  if (!overheadFormalPass) {
    const orc = Array.isArray(overheadGate && overheadGate.reasonCodes) ? overheadGate.reasonCodes : [];
    extraReasons.push(...(orc.length > 0 ? orc : ['overhead-gate-not-pass']));
  }
  const evalReasons = Array.isArray(evaluation.reasonCodes) ? evaluation.reasonCodes : [];
  const reasonCodes = formalM1GlGateRunOnRealGames
    ? ['ok']
    : dedupeStrings([...evalReasons, ...invalidReasons, ...extraReasons]).filter((r) => r !== 'ok');

  const readiness = {
    realGameRun,
    windowValid: flags.windowValid === true,
    chromeLockHeld: flags.chromeLockHeld === true,
    uiPassDepthBalanced: flags.uiPassDepthBalanced === true,
    wrapperLosslessPass: flags.wrapperLosslessPass === true,
    wrapperSelfCheckPass,
    fourScenariosEvaluated: evaluation.allFourScenariosEvaluated === true,
    fourScenarioCertificate: certificate,
    overheadFormalPass,
    formalWindow,
    baselineGlIntegrationReady: formalM1GlGateRunOnRealGames,
  };

  return buildBaselineResult({
    schemaVersion: 1,
    gate: 'baseline-gl-gate',
    thresholds: { ...evaluation.thresholds },
    officialThresholds: { ...GL_GATE_THRESHOLDS },
    windowFlags: { ...flags },
    window: { ...evaluation.window },
    windowValid: flags.windowValid === true,
    chromeLockHeld: flags.chromeLockHeld === true,
    formalWindow,
    wrapperLosslessPass: flags.wrapperLosslessPass === true,
    wrapperSelfCheckPass,
    wrapperSelfCheck: wrapperSelfCheckInput,
    losslessGate: losslessGate || null,
    overheadGate,
    overheadGateSource,
    glGate: evaluation,
    fullM1FourScenarioCertificate: certificate,
    formalM1GlGateRunOnRealGames,
    realGameRun,
    readiness,
    reasonCodes: reasonCodes.length > 0 ? reasonCodes : ['invalid-input'],
    snapshotDepthFailureCount: depthInfo.failures,
  });
}

function makeSyntheticSnapshot(uiDraws) {
  return {
    glDrawCallsUi: uiDraws,
    glDrawCallsDirect: 0,
    glDrawCallsBuildRun: 0,
    otherUiBucket: uiDraws,
    irGlDrawCallsBatch: 0,
    irGlDrawCallsSlot: 0,
    irGlDrawCallsBackdrop: 0,
    irGlDrawCallsText: uiDraws,
    otherIrPass: 0,
    irGlDrawCallsUi: uiDraws,
    otherDrawCalls: 7,
    allGlDrawCalls: uiDraws + 7,
    fboBindCalls: 0,
    fboSwitches: 0,
    redundantFboBinds: 0,
    invalidTargetFboBinds: 0,
    programSwitches: 0,
    useProgramCalls: 0,
    uniformCalls: 0,
    instancesDrawnTotal: 0,
    uiInstancesDrawnTotal: 0,
    instanceDrawCalls: 0,
    nonInstancedDrawCallsUi: uiDraws,
    zeroInstanceDrawCallsUi: 0,
    uiPassDepth: 0,
    passUnderflowCount: 0,
    uiPassDepthBalanced: true,
  };
}

function makeSyntheticPixels() {
  const data = new Uint8Array(2 * 2 * 4);
  for (let i = 0; i < 4; i += 1) {
    data[i * 4] = 10;
    data[i * 4 + 1] = 20;
    data[i * 4 + 2] = 30;
    data[i * 4 + 3] = 255;
  }
  return { width: 2, height: 2, data };
}

function makeSyntheticLosslessInput({ badPixels = false, includeTrajectory = true } = {}) {
  const offPixels = makeSyntheticPixels();
  const onPixels = makeSyntheticPixels();
  if (badPixels) onPixels.data[0] = 15;
  const off = {
    pixels: offPixels,
    boxes: [{ id: 'hud', x: 1, y: 2, width: 10, height: 12 }],
    pageErrors: [],
  };
  const on = {
    pixels: onPixels,
    boxes: [{ id: 'hud', x: 1, y: 2, width: 10, height: 12 }],
    pageErrors: [],
  };
  if (includeTrajectory) {
    off.trajectoryEndState = { scrollTop: 10, screen: 'deck' };
    on.trajectoryEndState = { scrollTop: 10, screen: 'deck' };
  }
  return { off, on };
}

function makeSyntheticWrapperSelfCheck(overrides = {}) {
  const baseChecks = {};
  for (const key of WRAPPER_SELF_CHECK_REQUIRED_CHECKS) baseChecks[key] = true;
  const baseInfo = {
    prototypeWrapperInstalled: true,
    instanceWrapped: true,
    passEnters: 1,
    passExits: 1,
    passUnderflowCount: 0,
    counterIdentities: { totalDraw: true, uiSubBuckets: true, fboBindPartition: true },
  };
  const opts = isPlainObject(overrides) ? overrides : {};
  const checks = { ...baseChecks, ...(isPlainObject(opts.checks) ? opts.checks : {}) };
  const info = { ...baseInfo, ...(isPlainObject(opts.info) ? opts.info : {}) };
  return {
    pass: true,
    readOnly: true,
    glStateTouched: false,
    uiPassDepth: 0,
    errors: [],
    ...opts,
    checks,
    info,
  };
}

/**
 * Pure-Node self-check for the baseline integration helper contract itself.
 * A baseline harness (and the M101 --local-mock self-check) can call this at startup to prove
 * the frozen thresholds, OFF/ON lossless/overhead gates and formal honesty labels behave.
 */
export function runBaselineIntegrationSelfCheck() {
  const checks = {};
  const llGood = evaluateWrapperLosslessGate(makeSyntheticLosslessInput());
  const llBadPixel = evaluateWrapperLosslessGate(makeSyntheticLosslessInput({ badPixels: true }));
  const llNoTraj = evaluateWrapperLosslessGate(makeSyntheticLosslessInput({ includeTrajectory: false }));
  const llNullTrajInput = makeSyntheticLosslessInput();
  llNullTrajInput.off.trajectoryEndState = null;
  llNullTrajInput.on.trajectoryEndState = null;
  const llNullTraj = evaluateWrapperLosslessGate(llNullTrajInput);
  const llForged = { gate: 'wrapper-lossless', gateStatus: 'pass', pass: true };
  const flagsForgedLossless = buildGlGateWindowFlags({
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, losslessGate: llForged,
  });
  const windowFlagsAll = {
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true,
  };
  const ohGood = evaluateWrapperOverheadGate({
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: windowFlagsAll,
    losslessGate: llGood,
  });
  const ohBoundary = evaluateWrapperOverheadGate({
    offSamplesMs: [100, 100, 100],
    onSamplesMs: [103, 103, 103],
    windowFlags: windowFlagsAll,
    losslessGate: llGood,
  });
  const ohNonFormal = evaluateWrapperOverheadGate({
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: { ...windowFlagsAll, windowValid: false },
    losslessGate: llGood,
  });
  const ohNoLossless = evaluateWrapperOverheadGate({
    offSamplesMs: [10, 10, 10],
    onSamplesMs: [10.1, 10.1, 10.1],
    windowFlags: windowFlagsAll,
  });
  const flagsNoLossless = buildGlGateWindowFlags({
    windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true,
  });
  const armSpec = buildWrapperArmSpec();

  const snapsFour = () => ({
    battleNoBackdrop: [makeSyntheticSnapshot(5)],
    battleTwoLiveBackdrop: [makeSyntheticSnapshot(5)],
    deckScrollPrebaked: [makeSyntheticSnapshot(5)],
    deckScrollLive: [makeSyntheticSnapshot(5)],
  });
  const syntheticSelfCheck = makeSyntheticWrapperSelfCheck();
  const baselineInput = (over = {}) => ({
    snapshotsByScenario: snapsFour(),
    windowValid: true,
    chromeLockHeld: true,
    uiPassDepthBalanced: true,
    losslessGate: llGood,
    wrapperSelfCheck: syntheticSelfCheck,
    overheadSamples: { offSamplesMs: [10, 10, 10], onSamplesMs: [10.1, 10.1, 10.1] },
    realGameRun: true,
    ...over,
  });
  const baseGood = evaluateBaselineGlGate(baselineInput());
  const baseDirty = evaluateBaselineGlGate(baselineInput({ windowValid: false }));
  const baseLoosen = evaluateBaselineGlGate(baselineInput({ thresholds: { battleNoBackdrop: 100 } }));
  const baseNoOverhead = evaluateBaselineGlGate(baselineInput({ overheadSamples: undefined }));
  const baseNoSelfCheck = evaluateBaselineGlGate(baselineInput({ wrapperSelfCheck: undefined }));
  const baseBadSelfCheck = evaluateBaselineGlGate(baselineInput({
    wrapperSelfCheck: makeSyntheticWrapperSelfCheck({ checks: { wrapperInstallOk: false }, pass: false, errors: ['wrapper-install-not-ok'] }),
  }));
  const baseForgedOverhead = evaluateBaselineGlGate(baselineInput({
    overheadSamples: undefined,
    overheadGate: { gate: 'wrapper-overhead', gateStatus: 'pass', pass: true, formalWindow: true },
  }));
  const basePassthroughDirtyWindow = evaluateBaselineGlGate(baselineInput({
    overheadSamples: undefined,
    overheadGate: ohGood,
    windowValid: false,
  }));
  const tamperedSnap = { ...makeSyntheticSnapshot(5) };
  tamperedSnap.allGlDrawCalls += 1;
  const instanceTamperedSnap = { ...makeSyntheticSnapshot(5), instanceDrawCalls: 5, instancesDrawnTotal: 0 };
  const uiInstanceTamperedSnap = { ...makeSyntheticSnapshot(5), uiInstancesDrawnTotal: 30, instancesDrawnTotal: 20 };

  checks.thresholdsFrozenExact = GL_GATE_THRESHOLDS.battleNoBackdrop === 40
    && GL_GATE_THRESHOLDS.battleTwoLiveBackdrop === 120
    && GL_GATE_THRESHOLDS.deckScrollPrebaked === 45
    && GL_GATE_THRESHOLDS.deckScrollLive === 100
    && LOSS.deltaGt4PixelsMax === 0 && LOSS.maxDeltaMax === 2
    && LOSS.maxBoxDeltaPx === 0.5 && LOSS.maxPageErrors === 0
    && OVERHEAD.maxExtraPct === 3 && OVERHEAD.maxExtraMsPerFrame === 0.2;
  checks.losslessPassesCleanEvidence = llGood.pass === true && llGood.gateStatus === 'pass'
    && llGood.trajectoryEndState.compared === true && llGood.trajectoryEndState.equal === true;
  checks.losslessRejectsDeltaGt4 = llBadPixel.pass === false && llBadPixel.gateStatus === 'fail'
    && llBadPixel.violations.some((v) => v.startsWith('pixels-delta-gt4:'));
  checks.losslessRejectsMissingTrajectory = llNoTraj.pass === false && llNoTraj.gateStatus === 'invalid';
  checks.overheadFormalPassBelowTarget = ohGood.pass === true && ohGood.gateStatus === 'pass'
    && ohGood.formalWindow === true && ohGood.formalOverheadGatePass === true;
  checks.overheadBoundaryFails = ohBoundary.pass === false && ohBoundary.gateStatus === 'fail'
    && ohBoundary.meetsTarget === false;
  checks.overheadNonFormalWindowInvalid = ohNonFormal.pass === false && ohNonFormal.gateStatus === 'invalid'
    && ohNonFormal.referenceOnly === true && ohNonFormal.meetsTarget === true
    && ohNonFormal.formalM1GlGateRunOnRealGames === false;
  checks.overheadMissingLosslessInvalid = ohNoLossless.pass === false && ohNoLossless.gateStatus === 'invalid'
    && ohNoLossless.windowFlags.wrapperLosslessPass === false
    && ohNoLossless.windowFlagFailures.includes('lossless-evidence-missing');
  checks.windowFlagsRequireLosslessEvidence = flagsNoLossless.wrapperLosslessPass === false;
  checks.wrapperArmSpecOffOnSwitching = armSpec.off.initScript === null
    && armSpec.off.pageInitScripts.length === 0
    && armSpec.on.initScript === buildAuditGlCounterInitScript()
    && armSpec.on.pageInitScripts.length === 1;
  let allContractFields = true;
  for (const key of GL_BASELINE_REPORT_FIELD_CONTRACT) {
    if (!hasOwn(baseGood, key)) allContractFields = false;
  }
  checks.reportContractFieldsPresent = allContractFields;
  checks.baselineGateFormalPassRequiresAllEvidence = baseGood.fullM1FourScenarioCertificate === true
    && baseGood.formalM1GlGateRunOnRealGames === true
    && baseGood.readiness.baselineGlIntegrationReady === true;
  checks.baselineGateRejectsDirtyWindow = baseDirty.formalM1GlGateRunOnRealGames === false
    && baseDirty.fullM1FourScenarioCertificate === false
    && baseDirty.glGate.gateStatus === 'invalid';
  checks.baselineGateRejectsThresholdLoosening = baseLoosen.formalM1GlGateRunOnRealGames === false
    && baseLoosen.thresholds.battleNoBackdrop === 40
    && baseLoosen.glGate.gateStatus === 'invalid';
  checks.baselineGateRejectsMissingOverhead = baseNoOverhead.formalM1GlGateRunOnRealGames === false
    && baseNoOverhead.readiness.overheadFormalPass === false;
  checks.snapshotValidationFlagsTampering = validateWrapperSnapshot(makeSyntheticSnapshot(5)).ok === true
    && validateWrapperSnapshot(tamperedSnap).ok === false;
  checks.losslessRejectsNullTrajectory = llNullTraj.pass === false && llNullTraj.gateStatus === 'invalid'
    && llNullTraj.invalidReasons.includes('trajectory-end-state-missing')
    && llNullTraj.trajectoryEndState.compared !== true;
  checks.losslessShapeHardened = flagsForgedLossless.wrapperLosslessPass === false
    && isStrictLosslessGatePass(llGood) === true && isStrictLosslessGatePass(llForged) === false;
  checks.snapshotValidatorMirrorsEvaluator = validateWrapperSnapshot(instanceTamperedSnap).ok === false
    && validateWrapperSnapshot(instanceTamperedSnap).reasonCodes.includes('instances-drawn-less-than-instance-draw-calls')
    && validateWrapperSnapshot(uiInstanceTamperedSnap).ok === false
    && validateWrapperSnapshot(uiInstanceTamperedSnap).reasonCodes.includes('ui-instances-exceed-total-instances')
    && validateWrapperSnapshot(makeSyntheticSnapshot(5)).reasonCodes.length === 0;
  checks.overheadPassthroughReconciled = baseForgedOverhead.readiness.overheadFormalPass === false
    && baseForgedOverhead.formalM1GlGateRunOnRealGames === false
    && baseForgedOverhead.overheadGate.gateStatus === 'invalid'
    && basePassthroughDirtyWindow.readiness.overheadFormalPass === false
    && basePassthroughDirtyWindow.readiness.formalWindow === false
    && basePassthroughDirtyWindow.formalM1GlGateRunOnRealGames === false;
  checks.wrapperSelfCheckRequired = baseGood.wrapperSelfCheckPass === true
    && baseGood.readiness.wrapperSelfCheckPass === true
    && baseNoSelfCheck.wrapperSelfCheckPass === false
    && baseNoSelfCheck.formalM1GlGateRunOnRealGames === false
    && baseNoSelfCheck.reasonCodes.includes('wrapper-self-check-missing')
    && baseBadSelfCheck.wrapperSelfCheckPass === false
    && baseBadSelfCheck.formalM1GlGateRunOnRealGames === false
    && baseBadSelfCheck.reasonCodes.includes('wrapper-self-check-not-pass');

  const failures = Object.keys(checks).filter((k) => checks[k] !== true);
  return {
    gate: 'baseline-integration-self-check',
    syntheticSelfCheck: true,
    browserStarted: false,
    windowValid: false,
    formalWindow: false,
    formalM1GlGateRunOnRealGames: false,
    pass: failures.length === 0,
    checks,
    failures,
  };
}
