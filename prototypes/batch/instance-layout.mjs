// Pure data-layout, batchKey and order-IB helpers for the audit WebGL2 batch-A prototype.
// Field offsets follow audit/docs/02-IR-SPEC-AND-SLOTS.md §5.1 (VecInstance 208 B / 13 vec4);
// primMode / batchKey / run grouping follow audit/docs/03-RENDERING-AND-BATCHING.md §2-§3.

export const V_STRIDE = 208;
export const V_FLOATS = V_STRIDE / 4;
export const MAX_VEC4_ATTRIBUTES = 13;
export const TOTAL_DECLARED_ATTRIBUTES = MAX_VEC4_ATTRIBUTES + 1; // 13 vec4 instance attrs + a_pos

export const V_OFFSETS = Object.freeze({
  RECT: 0,
  MAT_LINEAR: 16,
  MAT_T_OPACITY_PRIM: 32,
  COLOR: 48,
  R01: 64,
  R23: 80,
  INSETS: 96,
  HR01: 112,
  HR23: 128,
  HOLE_COV_PARAM: 144,
  AUX0: 160,
  AUX1: 176,
  AUX2: 192,
});

// 13 vec4 instance attributes in location order (locations 1..13; location 0 is a_pos).
export const V_ATTRS = Object.freeze([
  { name: 'a_rect', offset: V_OFFSETS.RECT, location: 1 },
  { name: 'a_mat_linear', offset: V_OFFSETS.MAT_LINEAR, location: 2 },
  { name: 'a_mat_t_opacity_prim', offset: V_OFFSETS.MAT_T_OPACITY_PRIM, location: 3 },
  { name: 'a_color', offset: V_OFFSETS.COLOR, location: 4 },
  { name: 'a_r01', offset: V_OFFSETS.R01, location: 5 },
  { name: 'a_r23', offset: V_OFFSETS.R23, location: 6 },
  { name: 'a_insets', offset: V_OFFSETS.INSETS, location: 7 },
  { name: 'a_hr01', offset: V_OFFSETS.HR01, location: 8 },
  { name: 'a_hr23', offset: V_OFFSETS.HR23, location: 9 },
  { name: 'a_hole_cov_param', offset: V_OFFSETS.HOLE_COV_PARAM, location: 10 },
  { name: 'a_aux0', offset: V_OFFSETS.AUX0, location: 11 },
  { name: 'a_aux1', offset: V_OFFSETS.AUX1, location: 12 },
  { name: 'a_aux2', offset: V_OFFSETS.AUX2, location: 13 },
]);

export const PRIM_MODE = Object.freeze({
  FILL: 0,
  RING: 1,
  GRADIENT: 2,
  DASH_RING: 3,
  SHADOW_TEXTURE: 4,
});

export const IDENTITY_LINEAR = Object.freeze([1, 0, 0, 1]);
export const WHITE = Object.freeze([1, 1, 1, 1]);

export function assertFiniteNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new RangeError(`${label}: expected finite number, got ${value}`);
  }
  return value;
}

function assertIntegerInRange(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new RangeError(`${label}: expected integer in [${min}, ${max}], got ${value}`);
  }
  return value;
}

export function normalizeRadii(radii) {
  if (typeof radii === 'number') {
    assertFiniteNumber(radii, 'radii');
    const r = Math.max(0, radii);
    return [[r, r], [r, r], [r, r], [r, r]];
  }
  if (Array.isArray(radii) && radii.length === 8 && radii.every((v) => typeof v === 'number')) {
    const flat = radii.map((v, i) => Math.max(0, assertFiniteNumber(v, `radii[${i}]`)));
    return [
      [flat[0], flat[1]],
      [flat[2], flat[3]],
      [flat[4], flat[5]],
      [flat[6], flat[7]],
    ];
  }
  if (Array.isArray(radii) && radii.length === 4) {
    return radii.map((entry) => {
      if (typeof entry === 'number') {
        assertFiniteNumber(entry, 'radii');
        const r = Math.max(0, entry);
        return [r, r];
      }
      if (Array.isArray(entry) && entry.length === 2) {
        assertFiniteNumber(entry[0], 'radii[0]');
        assertFiniteNumber(entry[1], 'radii[1]');
        return [Math.max(0, entry[0]), Math.max(0, entry[1])];
      }
      throw new TypeError('normalizeRadii: each corner must be a number or [rx, ry]');
    });
  }
  throw new TypeError('normalizeRadii: expected number, 4 corner pairs or 8 flat numbers');
}

export function flattenRadii(radii) {
  const pairs = normalizeRadii(radii);
  return [
    pairs[0][0], pairs[0][1],
    pairs[1][0], pairs[1][1],
    pairs[2][0], pairs[2][1],
    pairs[3][0], pairs[3][1],
  ];
}

export function normalizeColor(color, label = 'color') {
  if (!color || typeof color.length !== 'number' || color.length !== 4) {
    throw new TypeError(`${label}: expected [r, g, b, a]`);
  }
  return [0, 1, 2, 3].map((i) => assertFiniteNumber(color[i], `${label}[${i}]`));
}

export function normalizeRect(rect, label = 'rect') {
  if (!rect || rect.length !== 4) throw new TypeError(`${label}: expected [x, y, w, h]`);
  return [0, 1, 2, 3].map((i) => assertFiniteNumber(rect[i], `${label}[${i}]`));
}

export function frameRect(rect) {
  const [x, y, w, h] = normalizeRect(rect);
  return [x, y, x + w, y + h];
}

export function normalizeInsets(insets) {
  if (typeof insets === 'number') {
    assertFiniteNumber(insets, 'insets');
    return [insets, insets, insets, insets];
  }
  if (insets && typeof insets === 'object' && typeof insets.length === 'number') {
    if (insets.length !== 4) throw new TypeError('normalizeInsets: expected [left,top,right,bottom] with length 4');
    return [0, 1, 2, 3].map((i) => assertFiniteNumber(insets[i], `insets[${i}]`));
  }
  if (insets && typeof insets === 'object') {
    const pick = (value, label) => (value === undefined ? 0 : assertFiniteNumber(value, label));
    return [
      pick(insets.left, 'insets.left'),
      pick(insets.top, 'insets.top'),
      pick(insets.right, 'insets.right'),
      pick(insets.bottom, 'insets.bottom'),
    ];
  }
  throw new TypeError('normalizeInsets: expected number, {left,top,right,bottom} or [left,top,right,bottom]');
}

// Baseline fill() snapping rule (typora renderer.js:3159-3179, baseline c8b2f04):
// axis-aligned boxes snap to integer pixels; true circles keep round(left/top)+ceil(right/bottom)
// with a diameter pull-back when the snapped box size disagrees with ceil(diameter).
export function snapFillRect(rect, radii, axisAligned = true) {
  const [x, y, w, h] = normalizeRect(rect);
  const pairs = normalizeRadii(radii);
  if (!axisAligned) {
    return { box: [x, y, x + w, y + h], size: [w, h], isCircle: false };
  }
  const half = Math.min(w, h) / 2;
  const isCircle = pairs.some(([rx, ry]) => rx >= half - 0.01 && ry >= half - 0.01);
  const circleW = Math.ceil(w);
  const circleH = Math.ceil(h);
  let box = isCircle
    ? [Math.round(x), Math.round(y), Math.ceil(x + w), Math.ceil(y + h)]
    : [Math.round(x), Math.round(y), Math.round(x + w), Math.round(y + h)];
  if (isCircle && (box[2] - box[0] !== circleW || box[3] - box[1] !== circleH)) {
    box = [box[0], box[1], box[0] + circleW, box[1] + circleH];
  }
  const size = isCircle ? [circleW, circleH] : [box[2] - box[0], box[3] - box[1]];
  return { box, size, isCircle };
}

// Baseline insetFill() hole geometry (renderer.js:3894-3928): per-side insets,
// hole radii subtract the matching horizontal/vertical inset, hole offset is the centre shift.
export function computeRingGeometry(rect, radii, insets) {
  normalizeRect(rect);
  const pairs = normalizeRadii(radii);
  const [left, top, right, bottom] = normalizeInsets(insets);
  const holeRadii = [
    [Math.max(0, pairs[0][0] - left), Math.max(0, pairs[0][1] - top)],
    [Math.max(0, pairs[1][0] - right), Math.max(0, pairs[1][1] - top)],
    [Math.max(0, pairs[2][0] - right), Math.max(0, pairs[2][1] - bottom)],
    [Math.max(0, pairs[3][0] - left), Math.max(0, pairs[3][1] - bottom)],
  ];
  const holeOffset = [(left - right) / 2, (top - bottom) / 2];
  return {
    insets: [left, top, right, bottom],
    holeRadii,
    holeOffset,
    holeSize: [
      Math.max(0, rect[2] - left - right),
      Math.max(0, rect[3] - top - bottom),
    ],
  };
}

// primMode + subFlags*256 stored as one f32 at V_MAT_T_OPACITY_PRIM.w (02 §5.1 @44).
export function primParam(primMode, subFlags = 0) {
  assertIntegerInRange(primMode, 0, 15, 'primMode');
  assertIntegerInRange(subFlags, 0, 255, 'subFlags');
  return primMode + subFlags * 256;
}

function createInstance() {
  return new Float32Array(V_FLOATS);
}

function writeVec4(target, byteOffset, values) {
  const base = byteOffset / 4;
  target[base] = values[0];
  target[base + 1] = values[1];
  target[base + 2] = values[2];
  target[base + 3] = values[3];
}

function writeRadii(target, byteOffset, pairs) {
  writeVec4(target, byteOffset, [pairs[0][0], pairs[0][1], pairs[1][0], pairs[1][1]]);
}

export function packFillInstance({ rect, radii = 0, color, opacity = 1, covPow = 1, axisAligned = true }) {
  assertFiniteNumber(opacity, 'packFillInstance opacity');
  assertFiniteNumber(covPow, 'packFillInstance covPow');
  const instance = createInstance();
  const snapped = snapFillRect(rect, radii, axisAligned);
  const pairs = normalizeRadii(radii);
  const rgba = normalizeColor(color);
  writeVec4(instance, V_OFFSETS.RECT, snapped.box);
  writeVec4(instance, V_OFFSETS.MAT_LINEAR, IDENTITY_LINEAR);
  writeVec4(instance, V_OFFSETS.MAT_T_OPACITY_PRIM, [0, 0, opacity, primParam(PRIM_MODE.FILL, 0)]);
  writeVec4(instance, V_OFFSETS.COLOR, rgba);
  writeRadii(instance, V_OFFSETS.R01, [pairs[0], pairs[1]]);
  writeRadii(instance, V_OFFSETS.R23, [pairs[2], pairs[3]]);
  writeVec4(instance, V_OFFSETS.HOLE_COV_PARAM, [0, 0, covPow, 0]);
  return instance;
}

export function packRingInstance({ rect, radii = 0, color, insets = 0, opacity = 1 }) {
  assertFiniteNumber(opacity, 'packRingInstance opacity');
  const instance = createInstance();
  const pairs = normalizeRadii(radii);
  const rgba = normalizeColor(color);
  const ring = computeRingGeometry(rect, pairs, insets);
  writeVec4(instance, V_OFFSETS.RECT, frameRect(rect));
  writeVec4(instance, V_OFFSETS.MAT_LINEAR, IDENTITY_LINEAR);
  writeVec4(instance, V_OFFSETS.MAT_T_OPACITY_PRIM, [0, 0, opacity, primParam(PRIM_MODE.RING, 0)]);
  writeVec4(instance, V_OFFSETS.COLOR, rgba);
  writeRadii(instance, V_OFFSETS.R01, [pairs[0], pairs[1]]);
  writeRadii(instance, V_OFFSETS.R23, [pairs[2], pairs[3]]);
  writeVec4(instance, V_OFFSETS.INSETS, ring.insets);
  writeRadii(instance, V_OFFSETS.HR01, [ring.holeRadii[0], ring.holeRadii[1]]);
  writeRadii(instance, V_OFFSETS.HR23, [ring.holeRadii[2], ring.holeRadii[3]]);
  writeVec4(instance, V_OFFSETS.HOLE_COV_PARAM, [ring.holeOffset[0], ring.holeOffset[1], 1, 0]);
  return instance;
}

// Gradient geometry and stops both live in the RGBA32F parameter row; the instance only
// carries paramRow at V_HOLE_COV_PARAM.w (02 §5.1 @156, 03 §3.2/§3.4).
export function packGradientInstance({ rect, radii = 0, paramRow, opacity = 1, color = WHITE }) {
  if (!Number.isInteger(paramRow) || paramRow < 0 || paramRow > 0xffffff) throw new RangeError(`paramRow must be a non-negative integer <= 16777215, got ${paramRow}`);
  assertFiniteNumber(opacity, 'packGradientInstance opacity');
  const instance = createInstance();
  const pairs = normalizeRadii(radii);
  const rgba = normalizeColor(color, 'gradient color');
  writeVec4(instance, V_OFFSETS.RECT, frameRect(rect));
  writeVec4(instance, V_OFFSETS.MAT_LINEAR, IDENTITY_LINEAR);
  writeVec4(instance, V_OFFSETS.MAT_T_OPACITY_PRIM, [0, 0, opacity, primParam(PRIM_MODE.GRADIENT, 0)]);
  writeVec4(instance, V_OFFSETS.COLOR, rgba);
  writeRadii(instance, V_OFFSETS.R01, [pairs[0], pairs[1]]);
  writeRadii(instance, V_OFFSETS.R23, [pairs[2], pairs[3]]);
  writeVec4(instance, V_OFFSETS.HOLE_COV_PARAM, [0, 0, 1, paramRow]);
  return instance;
}

// batchKey — integer triple (03 §2.3), zero strings, compared word by word.
export function makeBatchKey(options = {}) {
  if (options === null || typeof options !== 'object') throw new TypeError('makeBatchKey: options must be an object');
  const {
    programKind = 0,
    samplerMode = 0,
    targetId = 0,
    blendState = 0,
    scissorId = 0,
    fragVariant = 0,
    clipSetId = 0,
    texBinding = 0,
    auxTexId = 0,
  } = options;
  assertIntegerInRange(programKind, 0, 7, 'batchKey.programKind');
  assertIntegerInRange(samplerMode, 0, 7, 'batchKey.samplerMode');
  assertIntegerInRange(targetId, 0, 63, 'batchKey.targetId');
  assertIntegerInRange(blendState, 0, 3, 'batchKey.blendState');
  assertIntegerInRange(scissorId, 0, 255, 'batchKey.scissorId');
  assertIntegerInRange(fragVariant, 0, 15, 'batchKey.fragVariant');
  assertIntegerInRange(clipSetId, 0, 0xffffffff, 'batchKey.clipSetId');
  assertIntegerInRange(texBinding, 0, 0xffff, 'batchKey.texBinding');
  assertIntegerInRange(auxTexId, 0, 0xff, 'batchKey.auxTexId');
  const w0 = (
    (programKind & 0x7)
    | ((samplerMode & 0x7) << 3)
    | ((targetId & 0x3f) << 6)
    | ((blendState & 0x3) << 12)
    | ((scissorId & 0xff) << 14)
    | ((fragVariant & 0xf) << 22)
  ) >>> 0;
  const w1 = clipSetId >>> 0;
  const w2 = ((texBinding & 0xffff) | ((auxTexId & 0xff) << 16)) >>> 0;
  return Object.freeze({ w0, w1, w2 });
}

export function batchKeyEquals(a, b) {
  if (!a || !b) return false;
  return a.w0 === b.w0 && a.w1 === b.w1 && a.w2 === b.w2;
}

export function isBarrierEntry(entry) {
  return entry !== null && typeof entry === 'object' && entry.barrier === true;
}

// Order-IB run grouping: only adjacent entries with an equal batchKey triple merge.
// Barriers always close the current run and can never be crossed. Non-barrier entries
// receive consecutive packed instance indices starting at 0.
export function buildRuns(order, keyOfSlot) {
  if (!Array.isArray(order)) throw new TypeError('buildRuns: order must be an array');
  if (typeof keyOfSlot !== 'function') throw new TypeError('buildRuns: keyOfSlot must be a function');
  const segments = [];
  let current = null;
  let packedCount = 0;
  for (let index = 0; index < order.length; index += 1) {
    const entry = order[index];
    if (isBarrierEntry(entry)) {
      if (current) {
        segments.push(current);
        current = null;
      }
      segments.push({ type: 'barrier', kind: entry.kind || null, orderIndex: index, packedIndex: packedCount });
      continue;
    }
    const rawKey = keyOfSlot(entry);
    let key;
    if (Array.isArray(rawKey)) {
      if (rawKey.length !== 3) throw new TypeError('buildRuns: keyOfSlot array key must have exactly 3 words');
      for (let wi = 0; wi < 3; wi += 1) {
        if (!Number.isInteger(rawKey[wi]) || rawKey[wi] < 0 || rawKey[wi] > 0xffffffff) {
          throw new RangeError(`buildRuns: keyOfSlot word ${wi} must be a u32 integer, got ${rawKey[wi]}`);
        }
      }
      key = { w0: rawKey[0] >>> 0, w1: rawKey[1] >>> 0, w2: rawKey[2] >>> 0 };
    } else if (rawKey !== null && typeof rawKey === 'object') {
      for (const word of ['w0', 'w1', 'w2']) {
        const value = rawKey[word];
        if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
          throw new RangeError(`buildRuns: keyOfSlot ${word} must be a u32 integer, got ${value}`);
        }
      }
      key = { w0: rawKey.w0 >>> 0, w1: rawKey.w1 >>> 0, w2: rawKey.w2 >>> 0 };
    } else {
      throw new TypeError('buildRuns: keyOfSlot must return a batchKey object or [w0, w1, w2] array');
    }
    if (current && current.key.w0 === key.w0 && current.key.w1 === key.w1 && current.key.w2 === key.w2) {
      current.count += 1;
      current.slots.push(entry);
      current.orderIndices.push(index);
      packedCount += 1;
    } else {
      if (current) segments.push(current);
      current = {
        type: 'run',
        key,
        firstInstance: packedCount,
        count: 1,
        slots: [entry],
        orderIndices: [index],
        clipSetId: key.w1,
      };
      packedCount += 1;
    }
  }
  if (current) segments.push(current);
  return segments;
}

export function runsOnly(segments) {
  return segments.filter((segment) => segment.type === 'run');
}

export function mergeDirtyRanges(ranges) {
  if (ranges == null) return [];
  if (typeof ranges[Symbol.iterator] !== 'function') throw new TypeError('mergeDirtyRanges: expected iterable');
  const intervals = [];
  for (const item of ranges) {
    if (item == null) throw new TypeError('mergeDirtyRanges: null range');
    let start;
    let end;
    if (Array.isArray(item)) {
      [start, end] = item;
    } else {
      start = item.start !== undefined ? item.start : item.byteOffset;
      end = item.end !== undefined ? item.end : (item.byteLength !== undefined ? item.byteOffset + item.byteLength : undefined);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
      throw new RangeError(`mergeDirtyRanges: invalid range [${start}, ${end})`);
    }
    if (end > start) intervals.push([start, end]);
  }
  intervals.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
  const merged = [];
  for (const interval of intervals) {
    const last = merged[merged.length - 1];
    if (last && interval[0] <= last[1]) {
      if (interval[1] > last[1]) last[1] = interval[1];
    } else {
      merged.push([interval[0], interval[1]]);
    }
  }
  return merged.map(([start, end]) => ({ start, end }));
}
