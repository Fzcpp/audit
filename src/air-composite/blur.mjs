import { createFboPool } from './fbo-pool.mjs';
import {
  resolveValueCoreAdapter,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../air-style/value-core-adapter.mjs';
import {
  isFullyTrackedContext,
  readCachedTrackedParameter,
  readTrackedActiveTexture,
  readTrackedCapEnabled,
  readTrackedCurrentProgram,
  readTrackedMaxTextureSize,
  readTrackedPixelStorei,
  readTrackedTextureBinding,
  readTrackedViewport,
  snapshotTrackedGLState,
} from './gl-state-tracker.mjs';

const GL_FALLBACK = Object.freeze({
  FLUSH: 0xaa11,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  VIEWPORT: 0x0ba2,
  COLOR_BUFFER_BIT: 0x4000,
  COLOR_CLEAR_VALUE: 0x0c22,
  NEAREST: 0x2600,
  TRIANGLE_STRIP: 0x0005,
  BLEND: 0x0be2,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  SCISSOR_TEST: 0x0c11,
  SCISSOR_BOX: 0x0c10,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  FUNC_ADD: 0x8006,
  FRAGMENT_SHADER: 0x8b30,
  VERTEX_SHADER: 0x8b31,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ACTIVE_TEXTURE: 0x84e0,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  ACTIVE_TEXTURE: 0x84e0,
  MAX_TEXTURE_SIZE: 0x0d33,
  RGBA32F: 0x8814,
  RGBA: 0x1908,
  FLOAT: 0x1406,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  CLAMP_TO_EDGE: 0x812f,
});

// Cache a key only when gl has an OWN non-accessor, non-writable,
// non-configurable data property (an immutable constant). Mutable mock
// contexts keep reading gl[key] on every call, so a changed mock constant is
// never stale.
const GL_ENUM_CACHE = new WeakMap();
const GL_ENUM_DIRECT = Object.freeze({});

function readEnumDirectly(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

function immutableEnumValue(gl, key) {
  let desc;
  try {
    desc = Object.getOwnPropertyDescriptor(gl, key);
  } catch {
    return undefined;
  }
  if (desc !== undefined && desc.get === undefined && desc.set === undefined
    && desc.writable === false && desc.configurable === false
    && desc.value !== undefined && desc.value !== null) {
    return desc.value;
  }
  return undefined;
}

function enumOf(gl, key) {
  if (gl === null || gl === undefined) return GL_FALLBACK[key];
  const kind = typeof gl;
  if (kind !== 'object' && kind !== 'function') return readEnumDirectly(gl, key);
  let table = GL_ENUM_CACHE.get(gl);
  if (table !== undefined) {
    const hit = table[key];
    if (hit !== undefined) return hit === GL_ENUM_DIRECT ? readEnumDirectly(gl, key) : hit;
  } else {
    table = Object.create(null);
    GL_ENUM_CACHE.set(gl, table);
  }
  const immutable = immutableEnumValue(gl, key);
  if (immutable !== undefined) {
    table[key] = immutable;
    return immutable;
  }
  table[key] = GL_ENUM_DIRECT;
  return readEnumDirectly(gl, key);
}

function callIf(gl, method, a, b, c, d, e, f, g, h) {
  const fn = gl[method];
  if (typeof fn !== 'function') return undefined;
  switch (arguments.length) {
    case 2: return fn.call(gl);
    case 3: return fn.call(gl, a);
    case 4: return fn.call(gl, a, b);
    case 5: return fn.call(gl, a, b, c);
    case 6: return fn.call(gl, a, b, c, d);
    case 7: return fn.call(gl, a, b, c, d, e);
    case 8: return fn.call(gl, a, b, c, d, e, f);
    case 9: return fn.call(gl, a, b, c, d, e, f, g);
    case 10: return fn.call(gl, a, b, c, d, e, f, g, h);
    default: return fn.apply(gl, Array.prototype.slice.call(arguments, 2));
  }
}

export const MAX_GAUSSIAN_KERNEL_RADIUS = 64;
export const MAX_GAUSSIAN_KERNEL_TAPS = MAX_GAUSSIAN_KERNEL_RADIUS * 2 + 1;
const GAUSSIAN_STEP_H_CONST = Object.freeze([1, 0]);
const GAUSSIAN_STEP_V_CONST = Object.freeze([0, 1]);
// Polygon clip masks (M769/M1476): BACKDROP_COMPOSITE_FRAGMENT reads polygon
// vertices with texelFetch from an RGBA32F data texture (one texel per point:
// [x, y, 0, 0]) instead of a language-level uniform vec2 array, so the domain
// ceiling is 4096 points without exceeding mobile/WeChat
// MAX_FRAGMENT_UNIFORM_VECTORS. Polygons above the ceiling fail closed at
// normalization instead of silently truncating on the GPU.
export const MAX_MASK_POINTS = 4096;
// Texture unit used only by BACKDROP_COMPOSITE_FRAGMENT's u_maskPointsTex
// sampler (unit 0 is the composite background texture; the blur/filter passes
// bind unit 0 only). Mask-point uploads and the composite draw borrow this
// unit and restore the prior binding and active unit exactly.
export const MASK_POINT_TEXTURE_UNIT = 1;

// M826-r2: strict numeric coercion mirroring filters.mjs — Number() alone
// accepts ''/[]/[x]/true (finite after coercion) and numeric strings, which
// silently folded garbage channels/coverage/opacity to 0/1. Only genuine
// numbers pass; everything else is present-garbage (NaN) for the caller to
// reject. Kept local so blur.mjs stays free of a filters.mjs dependency.
function strictFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : NaN;
}

// M36: separable kernels are a pure function of (sigma, radius) and the
// gaussian chain rebuilds the identical kernel for the H and V passes of
// every item on every frame. Cache the computed weights (bounded) and hand
// out a copy so callers can never mutate the cached entry.
const SEPARABLE_KERNEL_CACHE = new Map();
const SEPARABLE_KERNEL_CACHE_MAX = 256;
// Frozen single-tap result shared by every degenerate kernel; public callers
// only ever receive copies (cached.slice() or a fresh [1]).
const SINGLE_TAP_KERNEL = Object.freeze([1]);

function cacheSetBounded(cache, key, value) {
  if (cache.size >= SEPARABLE_KERNEL_CACHE_MAX) {
    cache.delete(cache.keys().next().value);
  }
  cache.set(key, value);
}

export function buildSeparableKernel(sigma, radius) {
  // Only genuine finite-number inputs may hit the cache: a string-keyed
  // lookup would alias '2' onto the numeric-2 entry and silently accept
  // garbage the strict validator below rejects (m1014).
  const cacheable = (typeof sigma === 'number' || sigma === undefined || sigma === null)
    && (typeof radius === 'number' || radius === undefined);
  if (!cacheable) {
    const values = computeSeparableKernel(sigma, radius);
    return values === SINGLE_TAP_KERNEL ? [1] : values;
  }
  const cacheKey = `${sigma}|${radius}`;
  const cached = SEPARABLE_KERNEL_CACHE.get(cacheKey);
  if (cached !== undefined) return cached.slice();
  const weights = computeSeparableKernel(sigma, radius);
  cacheSetBounded(SEPARABLE_KERNEL_CACHE, cacheKey, weights);
  return weights.slice();
}

// M87 r3: internal upload view shared by the two gaussian chains below
// (blur.mjs + filter-exec.mjs each draw the same H/V kernel twice per
// frame). The cached Float32Array is shared read-only: WebGL uniform
// uploads never mutate the source array, and the mock records a copy.
// Public buildSeparableKernel keeps its copy-per-call contract above.
// M769: the upload memo is keyed on the exact (sigma, radius) inputs and
// built straight from the float64 kernel computation, so a cache miss no
// longer copies the float64 weights and converts them twice; eviction drops
// only the oldest entry instead of clearing the whole map.
const SEPARABLE_KERNEL_UPLOAD_CACHE = new Map();

export function buildSeparableKernelUpload(sigma, radius) {
  const cacheable = (typeof sigma === 'number' || sigma === undefined || sigma === null)
    && (typeof radius === 'number' || radius === undefined);
  if (!cacheable) return new Float32Array(computeSeparableKernel(sigma, radius));
  const cacheKey = `${sigma}|${radius}`;
  const cached = SEPARABLE_KERNEL_UPLOAD_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;
  const uploaded = new Float32Array(computeSeparableKernel(sigma, radius));
  cacheSetBounded(SEPARABLE_KERNEL_UPLOAD_CACHE, cacheKey, uploaded);
  return uploaded;
}

function computeSeparableKernel(sigma, radius) {
  const s = strictFiniteNumber(sigma);
  if (sigma === undefined || sigma === null || (Number.isFinite(s) && s <= 0)) {
    return SINGLE_TAP_KERNEL;
  }
  if (!Number.isFinite(s)) {
    throw new RangeError(`buildSeparableKernel: sigma must be finite, got ${String(sigma)}`);
  }
  // Default radius derives from sigma; clamp it to the shader tap budget so
  // a large sigma blurs at max width instead of throwing mid-pass. An
  // explicit radius over the budget stays fail-closed (existing contract).
  let r = radius === undefined
    ? Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.ceil(s * 3))
    : strictFiniteNumber(radius);
  if (!Number.isFinite(r) || r < 0) {
    throw new RangeError(`buildSeparableKernel: radius must be >= 0, got ${String(radius)}`);
  }
  r = Math.floor(r);
  if (r > MAX_GAUSSIAN_KERNEL_RADIUS) {
    throw new RangeError(`buildSeparableKernel: radius ${r} exceeds maximum ${MAX_GAUSSIAN_KERNEL_RADIUS}`);
  }
  if (r === 0) return SINGLE_TAP_KERNEL;
  const weights = new Array(2 * r + 1);
  let sum = 0;
  for (let i = -r; i <= r; i += 1) {
    // Divide by sigma before squaring: 2*s*s underflows to 0 for tiny sigma
    // (~1e-200), turning every off-centre tap into exp(-Infinity)=0 and the
    // centre into 0/0=NaN, which then poisoned the whole kernel (NaN sum ->
    // [NaN, NaN, NaN] -> black glow). (i/s)^2 stays finite for valid inputs.
    const t = i / s;
    const w = Math.exp(-(t * t) / 2);
    weights[i + r] = w;
    sum += w;
  }
  if (!Number.isFinite(sum) || sum <= 0) return SINGLE_TAP_KERNEL;
  const n = weights.length;
  for (let i = 0; i < n; i += 1) {
    weights[i] = weights[i] / sum;
  }
  const half = (n - 1) >> 1;
  for (let i = 1; i <= half; i += 1) {
    const sym = (weights[half - i] + weights[half + i]) / 2;
    weights[half - i] = sym;
    weights[half + i] = sym;
  }
  // Plain loops instead of reduce/every closures: this runs per frame on
  // every gaussian blur item and the array helpers allocated per call (M769).
  let sum2 = 0;
  for (let i = 0; i < n; i += 1) sum2 += weights[i];
  if (!Number.isFinite(sum2)) return SINGLE_TAP_KERNEL;
  weights[half] += 1 - sum2;
  for (let i = 0; i < n; i += 1) {
    if (!Number.isFinite(weights[i])) return SINGLE_TAP_KERNEL;
  }
  return weights;
}

export function buildDualKawasePasses(blurPx, levels = 2, baseSize, options = {}) {
  const b = blurPx === undefined ? 0 : Number(blurPx);
  if (!Number.isFinite(b) || b < 0) {
    throw new RangeError(`buildDualKawasePasses: blurPx must be a non-negative finite number, got ${String(blurPx)}`);
  }
  if (!Number.isInteger(levels) || levels < 0) {
    throw new RangeError(`buildDualKawasePasses: levels must be a non-negative integer, got ${String(levels)}`);
  }
  const passes = [];
  const down = [];
  const up = [];
  const bw = baseSize && Number.isFinite(baseSize.width) ? baseSize.width : undefined;
  const bh = baseSize && Number.isFinite(baseSize.height) ? baseSize.height : undefined;

  if (b === 0 || levels === 0) {
    attachPlanMeta(passes, down, up, 0, b);
    return passes;
  }

  const effectiveLevels = levels;
  const strength = Math.max(0.5, Math.min(8, (b / 8) || 1));
  // Small-sigma fast path (opt-in, levels === 1): one down/up pair must carry
  // the same convolution variance as the default 2-level pyramid so the CSS
  // sigma contract (visual blur strength) is unchanged while two offscreen
  // passes disappear. Device-px variance of the default chain:
  //   copy 0.25 + down1 2 + down2 8*(1+0.5s)^2 + up1 85.3333*(1+0.5s)^2 + up2 21.3333
  // A 1-level pair with both offsets at t-0.5 has variance
  //   0.25 + 2*t^2 + 21.3333*t^2 = 0.25 + 23.3333*t^2,
  // so t = sqrt(1 + 4*(1+0.5s)^2) matches the 2-level variance exactly.
  const matchedOffset = effectiveLevels === 1 && options && options.equivalentSigma === true
    ? Math.max(0.5, Math.sqrt(1 + 4 * (1 + 0.5 * strength) ** 2) - 0.5)
    : null;

  for (let i = 1; i <= effectiveLevels; i += 1) {
    const scale = 1 / 2 ** i;
    const p = {
      index: passes.length,
      type: 'downsample',
      kind: 'down',
      direction: 'down',
      level: i,
      scale,
      divisor: 2 ** i,
      offset: matchedOffset !== null ? matchedOffset : 0.5 + (i - 1) * 0.5 * strength,
      blurPx: b,
    };
    if (bw !== undefined) p.width = Math.max(1, Math.ceil(bw * scale));
    if (bh !== undefined) p.height = Math.max(1, Math.ceil(bh * scale));
    passes.push(p);
    down.push(p);
  }

  for (let i = effectiveLevels - 1; i >= 0; i -= 1) {
    const scale = i === 0 ? 1 : 1 / 2 ** i;
    const p = {
      index: passes.length,
      type: 'upsample',
      kind: 'up',
      direction: 'up',
      level: i + 1,
      targetLevel: i,
      scale,
      divisor: i === 0 ? 1 : 2 ** i,
      offset: matchedOffset !== null ? matchedOffset : 0.5 + i * 0.5 * strength,
      blurPx: b,
    };
    if (bw !== undefined) p.width = Math.max(1, Math.ceil(bw * scale));
    if (bh !== undefined) p.height = Math.max(1, Math.ceil(bh * scale));
    passes.push(p);
    up.push(p);
  }

  attachPlanMeta(passes, down, up, effectiveLevels, b);
  return passes;
}

function attachPlanMeta(passes, down, up, effectiveLevels, blurPx) {
  Object.defineProperties(passes, {
    passes: { value: passes, enumerable: false },
    down: { value: down, enumerable: false },
    downPasses: { value: down, enumerable: false },
    up: { value: up, enumerable: false },
    upPasses: { value: up, enumerable: false },
    levels: { value: effectiveLevels, enumerable: false },
    blurPx: { value: blurPx, enumerable: false },
  });
}

export function normalizeRect(rect, label = 'rect') {
  if (Array.isArray(rect) || ArrayBuffer.isView(rect)) {
    if (rect.length < 4) throw new RangeError(`${label}: array rect needs 4 numbers [x, y, width, height]`);
    return [Number(rect[0]), Number(rect[1]), Number(rect[2]), Number(rect[3])];
  }
  if (rect && typeof rect === 'object') {
    const x = Number(rect.x !== undefined ? rect.x : (rect.left !== undefined ? rect.left : 0));
    const y = Number(rect.y !== undefined ? rect.y : (rect.top !== undefined ? rect.top : 0));
    const w = Number(rect.width !== undefined ? Number(rect.width) : Number(rect.w));
    const h = Number(rect.height !== undefined ? Number(rect.height) : Number(rect.h));
    return [x, y, w, h];
  }
  throw new TypeError(`${label}: expected { x, y, width, height } or [x, y, width, height]`);
}

export function normalizeRadii(radius, width, height) {
  const w = Number(width);
  const h = Number(height);
  if (!Number.isFinite(w) || !Number.isFinite(h)) {
    throw new RangeError(`normalizeRadii: width/height must be finite, got ${String(width)}x${String(height)}`);
  }
  const maxR = Math.max(0, Math.min(w, h) / 2);
  const norm = (v) => {
    if (v === undefined || v === null) return 0;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new RangeError(`normalizeRadii: radius must be finite, got ${String(v)}`);
    return Math.max(0, Math.min(maxR, n));
  };
  if (typeof radius === 'number') {
    const r = norm(radius);
    return [r, r, r, r];
  }
  if (Array.isArray(radius) || ArrayBuffer.isView(radius)) {
    if (radius.length >= 4) return [norm(radius[0]), norm(radius[1]), norm(radius[2]), norm(radius[3])];
    if (radius.length === 1) return [norm(radius[0]), norm(radius[0]), norm(radius[0]), norm(radius[0])];
    if (radius.length === 2) {
      const a = norm(radius[0]);
      const b = norm(radius[1]);
      return [a, b, a, b];
    }
    if (radius.length === 3) {
      const a = norm(radius[0]);
      const b = norm(radius[1]);
      const c = norm(radius[2]);
      return [a, b, c, b];
    }
  }
  if (radius && typeof radius === 'object') {
    return [
      norm(radius.topLeft !== undefined ? radius.topLeft : radius.tl),
      norm(radius.topRight !== undefined ? radius.topRight : radius.tr),
      norm(radius.bottomRight !== undefined ? radius.bottomRight : radius.br),
      norm(radius.bottomLeft !== undefined ? radius.bottomLeft : radius.bl),
    ];
  }
  return [0, 0, 0, 0];
}

// Kernel-only CSS color string parsing (M141): every color string (named
// colors, #hex, rgb()/rgba(), hsl(), transparent, ...) goes through the bound
// value-core adapter's `parseColor(text, { strict: false })`
// (`air_style_value_parse_color`). Returns the normalized `[r, g, b, a]`
// 0..1 array or `null` when the kernel rejects the text as invalid CSS
// (status 1/2). An unbound adapter, invalid provider binding or kernel fault
// throws `ValueCoreAdapterError` — never a JS fallback table/hex parser.
export function parseColorStringViaValueCore(text) {
  let adapter;
  try {
    adapter = resolveValueCoreAdapter();
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    throw new ValueCoreAdapterError(
      `value core adapter resolution failed: ${error && error.message ? error.message : String(error)}`,
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      { operation: 'parseColor', reason: 'provider-resolve-failed', cause: error },
    );
  }
  if (!adapter) {
    throw new ValueCoreAdapterError(
      'color string parsing requires a bound value core adapter (fail-closed, no JS color parser fallback)',
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation: 'parseColor', reason: 'value-core-adapter-unbound' },
    );
  }
  let parsed;
  try {
    parsed = adapter.parseColor(text, { strict: false });
  } catch (error) {
    if (error instanceof ValueCoreAdapterError) throw error;
    throw new ValueCoreAdapterError(
      `value core parseColor threw: ${error && error.message ? error.message : String(error)}`,
      VALUE_CORE_ADAPTER_ERROR.KERNEL_FAILURE,
      { operation: 'parseColor', cause: error },
    );
  }
  if (parsed === null || parsed === undefined) return null;
  return [clamp01(parsed.r), clamp01(parsed.g), clamp01(parsed.b), clamp01(parsed.a)];
}

export function normalizeTintColor(tintColor) {
  if (tintColor === undefined || tintColor === null) return [0, 0, 0, 0];
  if (Array.isArray(tintColor) || ArrayBuffer.isView(tintColor)) {
    const num = (v) => {
      const n = Number(v);
      return Number.isFinite(n) ? n : 0;
    };
    const r = num(tintColor[0]);
    const g = num(tintColor[1]);
    const b = num(tintColor[2]);
    // A missing alpha defaults to opaque; a present but non-finite alpha is a caller bug and
    // must not silently become fully opaque (same fail-closed rule as the RGB channels above).
    const a = tintColor.length > 3 && tintColor[3] !== undefined && tintColor[3] !== null
      ? Number(tintColor[3])
      : 1;
    if (!Number.isFinite(a)) {
      throw new RangeError(`normalizeTintColor: alpha must be finite, got ${String(tintColor[3])}`);
    }
    const scale = Math.max(r, g, b) > 1.0001 ? 1 / 255 : 1;
    return [
      clamp01(r * scale),
      clamp01(g * scale),
      clamp01(b * scale),
      clamp01(a),
    ];
  }
  if (typeof tintColor === 'string') {
    const parsed = parseColorStringViaValueCore(tintColor);
    if (parsed) return parsed;
    throw new TypeError(`normalizeTintColor: unsupported color string '${tintColor}'`);
  }
  if (typeof tintColor === 'object' && !ArrayBuffer.isView(tintColor)) {
    return normalizeTintColor([
      tintColor.r !== undefined ? tintColor.r : tintColor.red,
      tintColor.g !== undefined ? tintColor.g : tintColor.green,
      tintColor.b !== undefined ? tintColor.b : tintColor.blue,
      tintColor.a !== undefined ? tintColor.a : tintColor.alpha !== undefined ? tintColor.alpha : 1,
    ]);
  }
  throw new TypeError('normalizeTintColor: unsupported tintColor format');
}

function clamp01(v) {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function maskFiniteNumber(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new RangeError(`normalizeBackdropMask: ${label} must be finite, got ${String(value)}`);
  return n;
}

// Normalize a resolved clip shape into mask geometry for the backdrop
// composite-back step (M769). Accepted inputs (absolute layout px):
//   - `null` / undefined                     -> null (rounded-rect mask)
//   - `{ type: 'polygon', fillRule?, points }` (points `{ x, y }` or `[x, y]`)
//   - `{ type: 'inset', rect: { x, y, w|width, h|height }, round? }`
//   - `{ type: 'circle', center: { x, y } | [x, y], radius }`
//   - `{ type: 'ellipse', center, radiusX, radiusY }`
// `scale` multiplies every coordinate (CSS px -> framebuffer px, matching
// the region/radius scaling in backdrop-blur-pass.mjs). Points are kept in
// absolute page coordinates so the shader can test them against the
// fragment's page position directly. Unsupported shapes and non-finite
// geometry fail closed (TypeError / RangeError); the backed-shapes list in
// `backdropFilterPassPlan` documents what is actually composited.
// `options.offsetX/offsetY` (CSS px, subtracted before scaling; M769 P2-1)
// shifts layout-space geometry into the screen frame the shader tests
// against (the plan's scroll-subtracted region frame).
export function normalizeBackdropMask(mask, scale = 1, options = {}) {
  if (mask === undefined || mask === null) return null;
  if (typeof mask !== 'object' || Array.isArray(mask)) {
    throw new TypeError('normalizeBackdropMask: expected a resolved clip shape object ({ type, ... }) or null');
  }
  const s = Number(scale);
  if (!Number.isFinite(s) || s <= 0) {
    throw new RangeError(`normalizeBackdropMask: scale must be a positive finite number, got ${String(scale)}`);
  }
  const offsetX = options && options.offsetX !== undefined && options.offsetX !== null ? Number(options.offsetX) : 0;
  const offsetY = options && options.offsetY !== undefined && options.offsetY !== null ? Number(options.offsetY) : 0;
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) {
    throw new RangeError(`normalizeBackdropMask: offsetX/offsetY must be finite, got ${String(options.offsetX)}/${String(options.offsetY)}`);
  }
  const centerOf = (center, label) => {
    if (Array.isArray(center) || ArrayBuffer.isView(center)) {
      if (center.length < 2) throw new RangeError(`normalizeBackdropMask: ${label} needs 2 entries`);
      return [
        (maskFiniteNumber(center[0], `${label}.x`) - offsetX) * s,
        (maskFiniteNumber(center[1], `${label}.y`) - offsetY) * s,
      ];
    }
    if (center && typeof center === 'object') {
      const cx = center.x !== undefined ? center.x : center.left;
      const cy = center.y !== undefined ? center.y : center.top;
      if (cx === undefined || cy === undefined) {
        throw new TypeError(`normalizeBackdropMask: ${label} requires x and y`);
      }
      return [
        (maskFiniteNumber(cx, `${label}.x`) - offsetX) * s,
        (maskFiniteNumber(cy, `${label}.y`) - offsetY) * s,
      ];
    }
    throw new TypeError(`normalizeBackdropMask: ${label} must be { x, y } or [x, y]`);
  };
  const type = typeof mask.type === 'string' ? mask.type : '';
  if (type === 'polygon') {
    const rawPoints = mask.points;
    if (!Array.isArray(rawPoints) && !ArrayBuffer.isView(rawPoints)) {
      throw new TypeError('normalizeBackdropMask: polygon points must be an array');
    }
    if (rawPoints.length < 3) {
      throw new RangeError(`normalizeBackdropMask: polygon needs at least 3 points, got ${rawPoints.length}`);
    }
    if (rawPoints.length > MAX_MASK_POINTS) {
      throw new RangeError(`normalizeBackdropMask: polygon has ${rawPoints.length} points, exceeding the ${MAX_MASK_POINTS} point domain ceiling`);
    }
    if (mask.fillRule !== undefined && mask.fillRule !== null
      && mask.fillRule !== 'evenodd' && mask.fillRule !== 'nonzero') {
      throw new TypeError(`normalizeBackdropMask: polygon fillRule must be 'evenodd' or 'nonzero', got ${String(mask.fillRule)}`);
    }
    const fillRule = mask.fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
    const points = Array.from(rawPoints, (point, i) => {
      if (Array.isArray(point) || ArrayBuffer.isView(point)) {
        if (point.length < 2) throw new RangeError(`normalizeBackdropMask: polygon point ${i} needs 2 entries`);
        return [
          (maskFiniteNumber(point[0], `polygon point ${i}.x`) - offsetX) * s,
          (maskFiniteNumber(point[1], `polygon point ${i}.y`) - offsetY) * s,
        ];
      }
      if (point && typeof point === 'object') {
        const px = point.x !== undefined ? point.x : point.left;
        const py = point.y !== undefined ? point.y : point.top;
        if (px === undefined || py === undefined) {
          throw new TypeError(`normalizeBackdropMask: polygon point ${i} requires x and y`);
        }
        return [
          (maskFiniteNumber(px, `polygon point ${i}.x`) - offsetX) * s,
          (maskFiniteNumber(py, `polygon point ${i}.y`) - offsetY) * s,
        ];
      }
      throw new TypeError(`normalizeBackdropMask: polygon point ${i} must be { x, y } or [x, y]`);
    });
    return { type: 'polygon', fillRule, points };
  }
  if (type === 'inset') {
    const rect = mask.rect;
    let rx;
    let ry;
    let rw;
    let rh;
    if (Array.isArray(rect) || ArrayBuffer.isView(rect)) {
      if (rect.length < 4) throw new RangeError('normalizeBackdropMask: inset rect array needs 4 entries [x, y, width, height]');
      [rx, ry, rw, rh] = [rect[0], rect[1], rect[2], rect[3]];
    } else if (rect && typeof rect === 'object') {
      rw = rect.width !== undefined ? rect.width : rect.w;
      rh = rect.height !== undefined ? rect.height : rect.h;
      rx = rect.x !== undefined ? rect.x : rect.left;
      ry = rect.y !== undefined ? rect.y : rect.top;
    } else {
      throw new TypeError('normalizeBackdropMask: inset rect must be an object or [x, y, width, height]');
    }
    if (rx === undefined || ry === undefined || rw === undefined || rh === undefined) {
      throw new TypeError('normalizeBackdropMask: inset rect requires x, y, width, height');
    }
    const x = (maskFiniteNumber(rx, 'inset rect.x') - offsetX) * s;
    const y = (maskFiniteNumber(ry, 'inset rect.y') - offsetY) * s;
    const w = maskFiniteNumber(rw, 'inset rect.width') * s;
    const h = maskFiniteNumber(rh, 'inset rect.height') * s;
    if (w < 0 || h < 0) throw new RangeError('normalizeBackdropMask: inset rect width/height must be >= 0');
    // Normalize radii at CSS scale first, then scale the result (M769 P2-3:
    // number/array/object forms previously passed raw CSS values against the
    // already-scaled rect, halving corners at scale > 1). normalizeRadii's
    // min(w, h)/2 cap at each scale gives the same clamped result.
    const scaledRadii = (value) => normalizeRadii(value, w / s, h / s).map((v) => v * s);
    const isQuad = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 4;
    let round = null;
    if (mask.round !== undefined && mask.round !== null) {
      const roundValue = mask.round;
      if (typeof roundValue === 'number' || Array.isArray(roundValue) || ArrayBuffer.isView(roundValue)) {
        round = { radii: scaledRadii(roundValue), verticalRadii: null };
      } else if (typeof roundValue === 'object') {
        const horizontal = roundValue.horizontal;
        const vertical = roundValue.vertical;
        const hasHorizontal = horizontal !== undefined && horizontal !== null;
        const hasVertical = vertical !== undefined && vertical !== null;
        if (hasHorizontal || hasVertical) {
          // Real resolver record: `{ horizontal: [x4], vertical: [x4] | null }`
          // (air-assembly/clip-path.mjs resolveInset). Either quad may be
          // absent/null (then it mirrors the other); the resolver always
          // emits horizontal, but a vertical-only record must not throw.
          if (hasHorizontal && !isQuad(horizontal)) {
            throw new RangeError('normalizeBackdropMask: inset round.horizontal must have exactly 4 entries');
          }
          if (hasVertical && !isQuad(vertical)) {
            throw new RangeError('normalizeBackdropMask: inset round.vertical must have exactly 4 entries');
          }
          const horiz = hasHorizontal
            ? Array.from(horizontal, (v, i) => maskFiniteNumber(v, `inset round.horizontal[${i}]`))
            : Array.from(vertical, (v, i) => maskFiniteNumber(v, `inset round.vertical[${i}]`));
          const vert = hasVertical
            ? Array.from(vertical, (v, i) => maskFiniteNumber(v, `inset round.vertical[${i}]`))
            : horiz.slice();
          const maxRx = Math.max(0, w / 2);
          const maxRy = Math.max(0, h / 2);
          const radii = horiz.map((v) => Math.min(maxRx, Math.max(0, v * s)));
          const verticalRadii = vert.map((v) => Math.min(maxRy, Math.max(0, v * s)));
          const uniform = radii.every((v, i) => v === verticalRadii[i]);
          round = { radii, verticalRadii: uniform ? null : verticalRadii };
        } else if (roundValue.verticalRadii !== undefined && roundValue.verticalRadii !== null) {
          // Already-normalized record (pass-through): keep both quads.
          const src = roundValue.verticalRadii;
          const isQ = (v) => (Array.isArray(v) || ArrayBuffer.isView(v)) && v.length === 4;
          if (!isQ(src)) {
            throw new RangeError('normalizeBackdropMask: inset round.verticalRadii must have exactly 4 entries');
          }
          const vert = Array.from(src, (v, i) => maskFiniteNumber(v, `inset round.verticalRadii[${i}]`));
          const horiz = roundValue.radii !== undefined && roundValue.radii !== null && isQ(roundValue.radii)
            ? Array.from(roundValue.radii, (v, i) => maskFiniteNumber(v, `inset round.radii[${i}]`))
            : vert.slice();
          const maxRx = Math.max(0, w / 2);
          const maxRy = Math.max(0, h / 2);
          const radiiN = horiz.map((v) => Math.min(maxRx, Math.max(0, v * s)));
          const verticalN = vert.map((v) => Math.min(maxRy, Math.max(0, v * s)));
          const uniformN = radiiN.every((v, i) => v === verticalN[i]);
          round = { radii: radiiN, verticalRadii: uniformN ? null : verticalN };
        } else if (roundValue.radii !== undefined || roundValue.radius !== undefined) {
          round = { radii: scaledRadii(roundValue.radii !== undefined ? roundValue.radii : roundValue.radius), verticalRadii: null };
        } else {
          throw new TypeError('normalizeBackdropMask: inset round must declare horizontal radii or a radius');
        }
      } else {
        throw new TypeError('normalizeBackdropMask: inset round must be a number, array, or object');
      }
    }
    return { type: 'inset', rect: [x, y, w, h], round };
  }
  if (type === 'circle') {
    const center = centerOf(mask.center, 'circle center');
    const radius = maskFiniteNumber(mask.radius, 'circle radius') * s;
    if (radius < 0) throw new RangeError('normalizeBackdropMask: circle radius must be >= 0');
    return { type: 'circle', center, radius };
  }
  if (type === 'ellipse') {
    const center = centerOf(mask.center, 'ellipse center');
    const radiusX = maskFiniteNumber(mask.radiusX, 'ellipse radiusX') * s;
    const radiusY = maskFiniteNumber(mask.radiusY, 'ellipse radiusY') * s;
    if (radiusX < 0 || radiusY < 0) {
      throw new RangeError('normalizeBackdropMask: ellipse radii must be >= 0');
    }
    return { type: 'ellipse', center, radiusX, radiusY };
  }
  throw new TypeError(`normalizeBackdropMask: unsupported mask shape type '${String(mask.type)}'`);
}

// Exact per-corner rounded-box signed distance in box-local coordinates
// (x right, y down), mirrored by `roundedBoxEllipticalSdf` in
// BACKDROP_COMPOSITE_FRAGMENT. Each corner is an ellipse rx x ry (TL, TR, BR,
// BL): a point in a corner's quadrant takes that corner ellipse's implicit
// distance, otherwise the distance is to the straight sides (inside) or the
// box rectangle (outside). Radii are normalized to <= half the box dimension
// per axis so adjacent corner quadrants never overlap (CSS corner-overlap
// guarantee), which keeps the decomposition exact for unequal per-corner and
// elliptical radii alike (the old single-radius cornerRadiusFor heuristic
// dropped any corner whose radius exceeded radii.x, e.g. [0, 0, r, r]).
function cornerEllipseSignedDistance(lx, ly, cx, cy, rx, ry) {
  const qx = (lx - cx) / rx;
  const qy = (ly - cy) / ry;
  const q = Math.hypot(qx, qy);
  const minR = Math.min(rx, ry);
  if (q > 1) return (q - 1) * minR;
  return -Math.min(rx - Math.abs(lx - cx), ry - Math.abs(ly - cy), (1 - q) * minR);
}

function roundedBoxEllipticalSignedDistance(lx, ly, w, h, rx, ry) {
  const tlX = rx[0] || 0;
  const trX = rx[1] || 0;
  const brX = rx[2] || 0;
  const blX = rx[3] || 0;
  const tlY = ry[0] || 0;
  const trY = ry[1] || 0;
  const brY = ry[2] || 0;
  const blY = ry[3] || 0;
  if (tlX > 0 && tlY > 0 && lx < tlX && ly < tlY) {
    return cornerEllipseSignedDistance(lx, ly, tlX, tlY, tlX, tlY);
  }
  if (trX > 0 && trY > 0 && lx > w - trX && ly < trY) {
    return cornerEllipseSignedDistance(lx, ly, w - trX, trY, trX, trY);
  }
  if (brX > 0 && brY > 0 && lx > w - brX && ly > h - brY) {
    return cornerEllipseSignedDistance(lx, ly, w - brX, h - brY, brX, brY);
  }
  if (blX > 0 && blY > 0 && lx < blX && ly > h - blY) {
    return cornerEllipseSignedDistance(lx, ly, blX, h - blY, blX, blY);
  }
  const dx = Math.max(-lx, 0, lx - w);
  const dy = Math.max(-ly, 0, ly - h);
  if (dx > 0 || dy > 0) return Math.hypot(dx, dy);
  return -Math.min(lx, ly, w - lx, h - ly);
}

// JS reference coverage for a normalized backdrop mask at a page point
// (absolute layout px, y down). Mirrors BACKDROP_COMPOSITE_FRAGMENT: inside
// -> 1, outside -> 0, with a smooth 1px anti-aliased band at the boundary.
// Polygons use the even-odd / nonzero winding rule selected by `fillRule`
// (ray casting to +x); circles/ellipses use the normalized implicit form;
// insets use the per-corner elliptical rounded-box SDF (sharp rect when no
// round radii).
function maskSignedDistance(mask, x, y) {
  if (mask.type === 'polygon') {
    const points = mask.points;
    let inside = false;
    let winding = 0;
    let minDist = Infinity;
    for (let i = 0, j = points.length - 1; i < points.length; j = i, i += 1) {
      const [xi, yi] = points[i];
      const [xj, yj] = points[j];
      // Distance to segment (j -> i) for the AA band width.
      const dx = xi - xj;
      const dy = yi - yj;
      const len2 = dx * dx + dy * dy;
      let t = len2 > 0 ? ((x - xj) * dx + (y - yj) * dy) / len2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const dist = Math.hypot(x - (xj + t * dx), y - (yj + t * dy));
      if (dist < minDist) minDist = dist;
      if (mask.fillRule === 'evenodd') {
        if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
      } else {
        // Winding sign of edge j->i at the point (2D cross product).
        const cross = (x - xj) * (yi - yj) - (y - yj) * (xi - xj);
        if (yi <= y) {
          if (yj > y && cross > 0) winding += 1;
        } else if (yj <= y && cross < 0) {
          winding -= 1;
        }
      }
    }
    if (mask.fillRule === 'evenodd') return inside ? -minDist : minDist;
    return winding !== 0 ? -minDist : minDist;
  }
  if (mask.type === 'circle') {
    // Degenerate (zero-radius) circle paints nothing, mirroring the
    // zero-radius ellipse below and the shader guard.
    if (mask.radius <= 0) return 1e9;
    const [cx, cy] = mask.center;
    return Math.hypot(x - cx, y - cy) - mask.radius;
  }
  if (mask.type === 'ellipse') {
    const [cx, cy] = mask.center;
    const rx = mask.radiusX;
    const ry = mask.radiusY;
    // Degenerate (zero-radius) ellipse paints nothing: distance is large
    // everywhere including the exact center, so coverage clamps to 0.
    if (rx <= 0 || ry <= 0) return 1e9;
    // Normalized implicit distance scaled to px; exact on the axes.
    return (Math.hypot((x - cx) / rx, (y - cy) / ry) - 1) * Math.min(rx, ry);
  }
  // inset: per-corner elliptical rounded-box SDF in page coordinates.
  // `round.verticalRadii` carries the vertical quad when elliptical; null
  // means the corners are circular (vertical mirrors horizontal).
  const [rx, ry, w, h] = mask.rect;
  const radii = mask.round ? mask.round.radii : [0, 0, 0, 0];
  const verticalRadii = mask.round && mask.round.verticalRadii ? mask.round.verticalRadii : radii;
  return roundedBoxEllipticalSignedDistance(x - rx, y - ry, w, h, radii, verticalRadii);
}

// `mask` must be CSS-px geometry (layout coords); it is re-normalized at
// scale 1 (plus `options.offsetX/offsetY` in the same units) before testing,
// so an already-scaled normalized mask must not be passed here.
export function computeBackdropMaskCoverage(mask, x, y, options = {}) {
  if (mask === undefined || mask === null) return 1;
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) {
    throw new RangeError('computeBackdropMaskCoverage: x/y must be finite numbers');
  }
  const normalized = normalizeBackdropMask(mask, 1, options);
  const d = maskSignedDistance(normalized, px, py);
  return clamp01(0.5 - d);
}

// JS reference coverage for the rounded-rect backdrop mask (maskType 0:
// `roundedBoxEllipticalSdf` over `u_shapeRect` in BACKDROP_COMPOSITE_FRAGMENT).
// `rect` is the element's UNCLIPPED rounded-box frame [x, y, w, h] in page px
// (the pass's scaled bounds); clipping to clipRect/viewport is a separate
// step (the composite quad + `u_rect` discard), so corner shape never changes
// when an element is clipped. `radii` is the horizontal corner quad (TL, TR,
// BR, BL; scalar/array/object forms accepted). `options.verticalRadii` (alias
// `options.radiiY`) is the vertical quad for elliptical border-radius
// (`border-radius: rx / ry`, horizontal % resolved against width and vertical
// % against height upstream). Circular radii keep normalizeRadii's
// min(w, h)/2 clamp; elliptical quads clamp each axis to half its own box
// dimension (rx <= w/2, ry <= h/2), matching normalizeBackdropMask's inset
// round rules. Returns clamp01(0.5 - d), identical to the shader.
export function computeBackdropRoundedRectCoverage(rect, radii, x, y, options = {}) {
  const shape = normalizeRect(rect, 'computeBackdropRoundedRectCoverage rect');
  const [sx, sy, sw, sh] = shape;
  if (![sx, sy, sw, sh].every(Number.isFinite) || sw < 0 || sh < 0) {
    throw new RangeError(`computeBackdropRoundedRectCoverage: invalid rect [${shape.join(', ')}]`);
  }
  const px = Number(x);
  const py = Number(y);
  if (!Number.isFinite(px) || !Number.isFinite(py)) {
    throw new RangeError('computeBackdropRoundedRectCoverage: x/y must be finite numbers');
  }
  const opts = options && typeof options === 'object' ? options : {};
  const rawVertical = opts.verticalRadii !== undefined ? opts.verticalRadii : opts.radiiY;
  const elliptical = rawVertical !== undefined && rawVertical !== null;
  const horizontal = elliptical
    ? normalizeRadii(radii, sw, sw)
    : normalizeRadii(radii, sw, sh);
  const vertical = elliptical
    ? normalizeRadii(rawVertical, sh, sh)
    : horizontal;
  const d = roundedBoxEllipticalSignedDistance(px - sx, py - sy, sw, sh, horizontal, vertical);
  return clamp01(0.5 - d);
}

// Direct-plan helpers (backdropFilterPassPlan / runBackdropPass) use the same accepted
// algorithm names as createBackdropBlurPass, but fail closed instead of silently defaulting.
function resolvePlanAlgorithm(value) {
  if (value === undefined || value === null || value === '') return 'kawase';
  const name = String(value).trim().toLowerCase();
  if (name === 'gaussian') return 'gaussian';
  if (name === 'kawase' || name === 'dual-kawase' || name === 'dualkawase') return 'kawase';
  throw new RangeError(`algorithm must be 'kawase' or 'gaussian', got ${String(value)}`);
}

/**
 * JS reference for BACKDROP_COMPOSITE_FRAGMENT's premultiplied over composite.
 * `bg` is premultiplied RGBA sampled from the screen/offscreen target; `tintColor` is
 * NON-premultiplied RGBA. Matches the GLSL:
 *   t = clamp01(tintColor.a)
 *   srcPremultRgb = tintColor.rgb * t + bg.rgb * (1 - t)
 *   srcA = t + bg.a * (1 - t)
 *   k = clamp01(coverage) * opacity
 *   result = [srcPremultRgb * k, srcA * k]
 * The fragment is then blended with (ONE, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA).
 */
export function computeBackdropComposite({
  bg = [0, 0, 0, 0],
  tintColor = [0, 0, 0, 0],
  coverage = 1,
  opacity = 1,
} = {}) {
  // M826: JS reference must agree with the shader path for null/garbage
  // channels instead of coercing them to 0 via `|| 0` (which also turned an
  // explicit `opacity: null` into 0). Missing (undefined/null) coverage
  // keeps the documented default of 1; missing opacity keeps 1; present
  // non-finite tint/bg/coverage/opacity fail closed.
  // M826-r2: same strictness for the coercion class the reviewer probed —
  // ''/[]/[x]/true and numeric strings no longer pass through Number();
  // a null bg/tintColor array is missing (destructuring defaults cover only
  // undefined), not a bare TypeError on element read.
  const finiteChannel = (value, label) => {
    const n = strictFiniteNumber(value);
    if (!Number.isFinite(n)) throw new RangeError(`computeBackdropComposite: ${label} must be finite, got ${String(value)}`);
    return n;
  };
  const channel = (value, label) => (value === undefined || value === null ? 0 : finiteChannel(value, label));
  const safeBg = bg === undefined || bg === null ? [0, 0, 0, 0] : bg;
  const safeTintColor = tintColor === undefined || tintColor === null ? [0, 0, 0, 0] : tintColor;
  const t = clamp01(channel(safeTintColor[3], 'tintColor alpha'));
  const coverageValue = coverage === undefined || coverage === null ? 1 : finiteChannel(coverage, 'coverage');
  const opacityValue = opacity === undefined || opacity === null ? 1 : finiteChannel(opacity, 'opacity');
  const k = clamp01(coverageValue) * clamp01(opacityValue);
  const inv = 1 - t;
  const bgR = channel(safeBg[0], 'bg[0]');
  const bgG = channel(safeBg[1], 'bg[1]');
  const bgB = channel(safeBg[2], 'bg[2]');
  const bgA = channel(safeBg[3], 'bg[3]');
  return [
    (channel(safeTintColor[0], 'tintColor[0]') * t + bgR * inv) * k,
    (channel(safeTintColor[1], 'tintColor[1]') * t + bgG * inv) * k,
    (channel(safeTintColor[2], 'tintColor[2]') * t + bgB * inv) * k,
    (t + bgA * inv) * k,
  ];
}

function strictRgbaChannels(rgba, label) {
  if ((!Array.isArray(rgba) && !ArrayBuffer.isView(rgba)) || rgba.length < 4) {
    throw new TypeError(`${label}: expected RGBA array-like with 4 entries`);
  }
  const out = [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    const n = strictFiniteNumber(rgba[i]);
    if (!Number.isFinite(n)) {
      throw new RangeError(`${label}: channel ${i} must be finite, got ${String(rgba[i])}`);
    }
    out[i] = clamp01(n);
  }
  return out;
}

/**
 * Premultiplied-alpha reference for the backdrop blur chain (M1263).
 *
 * The backdrop snapshot copied from the live target holds STRAIGHT
 * (unpremultiplied) RGBA: transparent texels are (0,0,0,0) while translucent
 * texels keep full-brightness RGB. Blurring raw straight RGBA without alpha
 * weighting mixes transparent black into the RGB of brighter neighbours (and
 * leaves blurred rgb unscaled by alpha while BACKDROP_COMPOSITE_FRAGMENT
 * consumes its bg as premultiplied), so the chain converts each snapshot texel
 * to premultiplied RGBA ONCE at the copy-pass boundary — `vec4(c.rgb * c.a,
 * c.a)` per texel before the copy pass's bilinear weights in COPY_FRAGMENT
 * (`u_premultiply = 0`, the GLSL default — see COPY_FRAGMENT — manual 4-tap texelFetch so hardware LINEAR never mixes
 * straight RGB ahead of the alpha multiply), mirrored by `premultiplyRgba` /
 * `blurPremultipliedSample`. Every weighted blur sum is then linear in
 * premultiplied space (rgb and alpha scale together, transparent texels
 * contribute zero to both), and the composite consumes the blurred sample as
 * premultiplied. When blur(0) skips the copy pass, BACKDROP_COMPOSITE_FRAGMENT
 * fetches the raw straight snapshot with the same per-texel premultiplied
 * 4-tap texelFetch bilinear (the composite's `u_premultiplyBg = 0` default) before its weights, so the
 * blur(0) path premultiplies before filtering too — never after.
 *
 * `premultiplyRgba` / `unpremultiplyRgba` clamp channels to [0,1] and fail
 * closed (TypeError on shape, RangeError on non-finite) like the composite
 * reference above. `blurPremultipliedSample(taps, { premultiplied })` models
 * one weighted blur sum: each tap is `{ rgba, weight }` with a finite
 * non-negative weight; weights are normalized by their sum, straight inputs
 * (default) are premultiplied per tap before weighting, premultiplied inputs
 * (`{ premultiplied: true }`, the linear blur passes) are summed as-is, and the
 * result is premultiplied RGBA clamped to [0,1]. Empty taps or zero total
 * weight return transparent [0,0,0,0].
 */
export function premultiplyRgba(rgba) {
  const [r, g, b, a] = strictRgbaChannels(rgba, 'premultiplyRgba');
  return [r * a, g * a, b * a, a];
}

export function unpremultiplyRgba(rgba) {
  const [r, g, b, a] = strictRgbaChannels(rgba, 'unpremultiplyRgba');
  if (a <= 0) return [0, 0, 0, 0];
  return [clamp01(r / a), clamp01(g / a), clamp01(b / a), a];
}

export function blurPremultipliedSample(taps, options = {}) {
  if (!Array.isArray(taps)) {
    throw new TypeError('blurPremultipliedSample: taps must be an array of { rgba, weight }');
  }
  const premultipliedInput = Boolean(options && options.premultiplied === true);
  let totalWeight = 0;
  const parsed = new Array(taps.length);
  for (let i = 0; i < taps.length; i += 1) {
    const tap = taps[i];
    if (!tap || typeof tap !== 'object') {
      throw new TypeError(`blurPremultipliedSample: tap ${i} must be an object { rgba, weight }`);
    }
    const weight = strictFiniteNumber(tap.weight);
    if (!Number.isFinite(weight) || weight < 0) {
      throw new RangeError(`blurPremultipliedSample: tap ${i} weight must be a non-negative finite number, got ${String(tap.weight)}`);
    }
    const channels = strictRgbaChannels(tap.rgba, `blurPremultipliedSample tap ${i}`);
    totalWeight += weight;
    parsed[i] = { channels, weight };
  }
  if (!(totalWeight > 0)) return [0, 0, 0, 0];
  let r = 0;
  let g = 0;
  let b = 0;
  let a = 0;
  for (let i = 0; i < parsed.length; i += 1) {
    const { channels, weight } = parsed[i];
    const w = weight / totalWeight;
    if (w === 0) continue;
    const alpha = channels[3];
    if (premultipliedInput) {
      r += channels[0] * w;
      g += channels[1] * w;
      b += channels[2] * w;
    } else {
      r += channels[0] * alpha * w;
      g += channels[1] * alpha * w;
      b += channels[2] * alpha * w;
    }
    a += alpha * w;
  }
  return [clamp01(r), clamp01(g), clamp01(b), clamp01(a)];
}

/**
 * Backdrop pass plan. All rects are page pixels with top-left origin.
 * `shapeRect` (M1489) is the element's UNCLIPPED rounded-box frame (defaults
 * to `clampedRect` for region-only callers); `radii` / `verticalRadii` are
 * the horizontal and vertical corner quads normalized against `shapeRect`
 * (vertical mirrors horizontal for circular radii). The composite shader
 * evaluates its rounded-rect SDF over `u_shapeRect` while `clampedRect` stays
 * the clipRect/viewport-clipped composite region, so clipping never re-rounds
 * or shrinks corner radii.
 * `uvClamp` / `kClamp` are page-normalized top-left UV of the element border box.
 * `sourceUvRect` is the blur window mapped into page-texture UV with GL orientation (v = 0 at bottom).
 * `windowUvClamp` is the kClamp border box in canonical window UV (0,0 = window bottom-left,
 * 1,1 = window top-right) used by every internal blur pass.
 * `passes` mirrors exactly the pass chain runBackdropPass executes (before the final composite):
 * one half-resolution downsample copy followed by the blur chain when blurPx > 0, empty when blurPx = 0.
 */
export function backdropFilterPassPlan({
  rect,
  radius = 0,
  verticalRadii,
  shapeRect,
  mask,
  blurPx = 0,
  viewportWidth,
  viewportHeight,
  levels = 2,
  algorithm = 'kawase',
  kawaseEquivalentSigma = false,
} = {}) {
  if (!rect) throw new TypeError('backdropFilterPassPlan: rect is required');
  const [rx, ry, rw, rh] = normalizeRect(rect, 'rect');
  if (![rx, ry, rw, rh].every(Number.isFinite) || rw < 0 || rh < 0) {
    throw new RangeError(`backdropFilterPassPlan: invalid rect [${[rx, ry, rw, rh].join(', ')}]`);
  }
  const vw = Number(viewportWidth !== undefined ? viewportWidth : rw);
  const vh = Number(viewportHeight !== undefined ? viewportHeight : rh);
  if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) {
    throw new RangeError(`backdropFilterPassPlan: viewportWidth/viewportHeight must be > 0, got ${String(vw)}x${String(vh)}`);
  }
  const b = Number(blurPx === undefined || blurPx === null ? 0 : blurPx);
  if (!Number.isFinite(b) || b < 0) {
    throw new RangeError(`backdropFilterPassPlan: blurPx must be >= 0, got ${String(blurPx)}`);
  }
  const algo = resolvePlanAlgorithm(algorithm);
  // Clip mask geometry (M769): normalized here so invalid shapes fail before
  // any GL work. `mask` coordinates are already in the same page-pixel frame
  // as `rect` (the caller applies scale/dpr); they are NOT clamped to the
  // viewport here because valid mask shapes routinely extend past the
  // element rect (negative inset offsets, polygons through corners).
  const normalizedMask = normalizeBackdropMask(mask);

  const clampedRect = [
    Math.max(0, Math.min(vw, rx)),
    Math.max(0, Math.min(vh, ry)),
    0,
    0,
  ];
  const right = Math.max(0, Math.min(vw, rx + rw));
  const bottom = Math.max(0, Math.min(vh, ry + rh));
  clampedRect[2] = Math.max(0, right - clampedRect[0]);
  clampedRect[3] = Math.max(0, bottom - clampedRect[1]);

  const reach = b > 0 ? Math.ceil(b * 1.5) + 2 : 2;
  const winX0 = Math.max(0, Math.floor(clampedRect[0] - reach));
  const winY0 = Math.max(0, Math.floor(clampedRect[1] - reach));
  const winX1 = Math.min(vw, Math.ceil(clampedRect[0] + clampedRect[2] + reach));
  const winY1 = Math.min(vh, Math.ceil(clampedRect[1] + clampedRect[3] + reach));
  const winW = Math.max(0, winX1 - winX0);
  const winH = Math.max(0, winY1 - winY0);
  const windowRect = [winX0, winY0, winW, winH];
  const empty = clampedRect[2] <= 0 || clampedRect[3] <= 0 || winW <= 0 || winH <= 0;

  // M1489 rounded-box SDF frame: `shapeRect` is the element's UNCLIPPED
  // rounded-box rect in page px (the pass's scaled bounds). Clipping to
  // clipRect/viewport stays in clampedRect (composite quad + u_rect discard),
  // so the SDF frame must not shrink to the clipped region: normalizing radii
  // against a clipped height/width was shrinking pill radii and painting the
  // blurred backdrop outside the element's real rounded outline. Defaults to
  // clampedRect for direct callers that only supply a region. Elliptical
  // radii (`verticalRadii` given) clamp horizontal radii to w/2 and vertical
  // radii to h/2; circular radii keep normalizeRadii's min(w, h)/2 clamp.
  let shape = clampedRect;
  if (shapeRect !== undefined && shapeRect !== null) {
    const parsedShape = normalizeRect(shapeRect, 'shapeRect');
    if (!parsedShape.every(Number.isFinite) || parsedShape[2] < 0 || parsedShape[3] < 0) {
      throw new RangeError(`backdropFilterPassPlan: invalid shapeRect [${parsedShape.join(', ')}]`);
    }
    shape = parsedShape;
  }
  const hasVerticalRadii = verticalRadii !== undefined && verticalRadii !== null;
  const radii = hasVerticalRadii
    ? normalizeRadii(radius, shape[2], shape[2])
    : normalizeRadii(radius, shape[2], shape[3]);
  const radiiY = hasVerticalRadii
    ? normalizeRadii(verticalRadii, shape[3], shape[3])
    : radii.slice();
  const uvClamp = [
    clampedRect[0] / vw,
    clampedRect[1] / vh,
    (clampedRect[0] + clampedRect[2]) / vw,
    (clampedRect[1] + clampedRect[3]) / vh,
  ];
  const sourceUvRect = empty
    ? [0, 0, 0, 0]
    : [
      winX0 / vw,
      1 - winY1 / vh,
      winX1 / vw,
      1 - winY0 / vh,
    ];
  const windowUvClamp = empty
    ? [0, 0, 0, 0]
    : [
      (clampedRect[0] - winX0) / winW,
      1 - (clampedRect[1] + clampedRect[3] - winY0) / winH,
      (clampedRect[0] + clampedRect[2] - winX0) / winW,
      1 - (clampedRect[1] - winY0) / winH,
    ];

  const halfW = Math.max(1, Math.ceil(winW / 2));
  const halfH = Math.max(1, Math.ceil(winH / 2));

  const passes = [];
  if (!empty && b > 0) {
    passes.push({
      index: passes.length,
      kind: 'copy',
      type: 'snapshot-downsample',
      passType: 'snapshot-downsample',
      direction: 'down',
      level: 0,
      scale: 1,
      width: halfW,
      height: halfH,
      offset: 0,
    });
    if (algo === 'kawase') {
      const chain = buildDualKawasePasses(
        b,
        levels,
        { width: halfW, height: halfH },
        { equivalentSigma: kawaseEquivalentSigma === true },
      );
      for (const p of chain) {
        passes.push({
          index: passes.length,
          kind: p.kind,
          type: p.type,
          passType: p.type,
          direction: p.direction,
          level: p.level,
          scale: p.scale,
          width: p.width,
          height: p.height,
          offset: p.offset,
        });
      }
    } else {
      passes.push({
        index: passes.length,
        kind: 'gaussianH',
        type: 'gaussian-horizontal',
        passType: 'gaussian-horizontal',
        direction: 'horizontal',
        level: 0,
        scale: 1,
        width: halfW,
        height: halfH,
        offset: 0,
      });
      passes.push({
        index: passes.length,
        kind: 'gaussianV',
        type: 'gaussian-vertical',
        passType: 'gaussian-vertical',
        direction: 'vertical',
        level: 0,
        scale: 1,
        width: halfW,
        height: halfH,
        offset: 0,
      });
    }
  }
  const downPasses = [];
  const upPasses = [];
  for (let i = 0; i < passes.length; i += 1) {
    const p = passes[i];
    if (p.kind === 'down') downPasses.push(p);
    else if (p.kind === 'up') upPasses.push(p);
  }

  return {
    rect: [rx, ry, rw, rh],
    clampedRect,
    shapeRect: shape.slice(),
    windowRect,
    region: windowRect,
    width: winW,
    height: winH,
    halfWidth: halfW,
    halfHeight: halfH,
    radius: radii[0],
    radii,
    verticalRadii: radiiY.slice(),
    blurPx: b,
    reach,
    levels: b > 0 && algo === 'kawase' ? levels : 0,
    algorithm: algo,
    viewportWidth: vw,
    viewportHeight: vh,
    uvClamp,
    kClamp: uvClamp,
    windowUvClamp,
    sourceUvRect,
    compositeUvRect: sourceUvRect,
    // M769: normalized mask geometry carried on the plan so the composite
    // step (and JS reference tests) can mask by polygon/circle/ellipse/inset
    // instead of only the rounded-rect radii.
    mask: normalizedMask,
    maskType: normalizedMask ? normalizedMask.type : 'rounded-rect',
    passes,
    downPasses,
    upPasses,
    empty,
    needsCopy: false,
  };
}

const FULLSCREEN_VERTEX = `#version 300 es
precision highp float;
out vec2 v_uv;
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  v_uv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

// M1263 premultiplied-alpha boundary: the backdrop snapshot holds STRAIGHT
// RGBA (transparent texels are (0,0,0,0), translucent texels keep full RGB).
// The premultiplied branch is the GLSL DEFAULT state (u_premultiply == 0,
// the WebGL-initialized value): it premultiplies EVERY texel BEFORE bilinear
// weighting (`vec4(c.rgb * c.a, c.a)`, mirrored by `premultiplyRgba` /
// `blurPremultipliedSample` in JS) using a manual 4-tap texelFetch filter —
// hardware LINEAR filtering of straight texels would blend transparent
// black into rgb ahead of the alpha multiply and leave a dark halo at the
// half-res block edges. runBackdropPass uploads u_premultiply = 0 explicitly
// so the intent is on record; a dropped upload can never silently fall back
// to the straight path because the un-uploaded state IS the premultiplied
// branch. The gaussian / dual-kawase passes then weight premultiplied
// samples linearly so rgb and alpha stay scaled together, and
// BACKDROP_COMPOSITE_FRAGMENT consumes the blurred result as premultiplied.
// Non-backdrop callers of the copy program (filter-exec element-filter blur,
// whose working texture is already premultiplied AIR content) must opt into
// the verbatim straight branch explicitly with u_premultiply = 1 — uploading
// 0 there would double-multiply. createCompositePrograms seeds that opt-in
// at program creation; see setUniform1iRequired.
const COPY_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
// M1263 r3: 0 (GL default) = premultiplied fetch (safe default for the
// backdrop snapshot boundary); 1 = verbatim straight filtered copy.
uniform int u_premultiply;
out vec4 outColor;
vec4 premultiplyAlpha(vec4 c) {
  return vec4(c.rgb * c.a, c.a);
}
vec4 fetchPremultiplied(ivec2 p, ivec2 hi) {
  ivec2 q = ivec2(min(max(p.x, 0), hi.x), min(max(p.y, 0), hi.y));
  return premultiplyAlpha(texelFetch(u_texture, q, 0));
}
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  if (u_premultiply != 1) {
    ivec2 size = textureSize(u_texture, 0);
    ivec2 hi = size - ivec2(1);
    vec2 texel = uv * vec2(size) - 0.5;
    vec2 base = floor(texel);
    vec2 f = texel - base;
    ivec2 p = ivec2(base);
    vec4 c00 = fetchPremultiplied(p, hi);
    vec4 c10 = fetchPremultiplied(p + ivec2(1, 0), hi);
    vec4 c01 = fetchPremultiplied(p + ivec2(0, 1), hi);
    vec4 c11 = fetchPremultiplied(p + ivec2(1, 1), hi);
    outColor = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
    return;
  }
  outColor = texture(u_texture, uv);
}
`;

const GAUSSIAN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_uvClamp;
uniform vec2 u_texelSize;
uniform vec2 u_step;
uniform float u_weights[129];
uniform int u_radius;
out vec4 outColor;
vec2 mapWindowUv(vec2 windowUv) {
  vec2 clamped = clamp(windowUv, u_uvClamp.xy, u_uvClamp.zw);
  return u_uvRect.xy + clamped * (u_uvRect.zw - u_uvRect.xy);
}
void main() {
  // M1263: samples are already premultiplied RGBA (the copy pass converts the
  // straight snapshot once). The linear weighted sum keeps premultiplied rgb
  // and alpha scaled together; rgb must not be multiplied by alpha again.
  vec4 sum = texture(u_texture, mapWindowUv(v_uv)) * u_weights[u_radius];
  for (int i = 1; i <= 64; i++) {
    if (i > u_radius) break;
    vec2 offset = u_step * u_texelSize * float(i);
    sum += texture(u_texture, mapWindowUv(v_uv - offset)) * u_weights[u_radius - i];
    sum += texture(u_texture, mapWindowUv(v_uv + offset)) * u_weights[u_radius + i];
  }
  outColor = sum;
}
`;

const DUAL_KAWASE_DOWN_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_uvClamp;
uniform vec2 u_texelSize;
uniform float u_offset;
out vec4 outColor;
vec2 mapWindowUv(vec2 windowUv) {
  vec2 clamped = clamp(windowUv, u_uvClamp.xy, u_uvClamp.zw);
  return u_uvRect.xy + clamped * (u_uvRect.zw - u_uvRect.xy);
}
void main() {
  // M1263: premultiplied RGBA in, premultiplied RGBA out (linear weights, no
  // second rgb * alpha multiply).
  vec2 halfStep = u_texelSize * (u_offset + 0.5);
  vec4 sum = texture(u_texture, mapWindowUv(v_uv)) * 4.0;
  sum += texture(u_texture, mapWindowUv(v_uv - halfStep));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(halfStep.x, -halfStep.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(-halfStep.x, halfStep.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + halfStep));
  outColor = sum / 8.0;
}
`;

const DUAL_KAWASE_UP_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_uvClamp;
uniform vec2 u_texelSize;
uniform float u_offset;
out vec4 outColor;
vec2 mapWindowUv(vec2 windowUv) {
  vec2 clamped = clamp(windowUv, u_uvClamp.xy, u_uvClamp.zw);
  return u_uvRect.xy + clamped * (u_uvRect.zw - u_uvRect.xy);
}
void main() {
  // Symmetric 12-weight 8-tap kernel (sum = 12, centroid = (0, 0)):
  // (-2,0):1, (-1,-1):2, (0,-2):1, (1,-1):2, (2,0):1, (1,1):2, (0,2):1, (-1,1):2.
  // M1263: premultiplied RGBA in, premultiplied RGBA out (linear weights, no
  // second rgb * alpha multiply).
  vec2 stepUv = u_texelSize * (u_offset + 0.5);
  vec4 sum = texture(u_texture, mapWindowUv(v_uv + vec2(-2.0 * stepUv.x, 0.0)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(-stepUv.x, -stepUv.y))) * 2.0;
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(0.0, -2.0 * stepUv.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(stepUv.x, -stepUv.y))) * 2.0;
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(2.0 * stepUv.x, 0.0)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(stepUv.x, stepUv.y))) * 2.0;
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(0.0, 2.0 * stepUv.y)));
  sum += texture(u_texture, mapWindowUv(v_uv + vec2(-stepUv.x, stepUv.y))) * 2.0;
  outColor = sum / 12.0;
}
`;

const BACKDROP_COMPOSITE_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_quadRect;
uniform vec4 u_rect;
// M1489: u_rect stays the clipped composite region (element bounds ∩ clipRect
// ∩ viewport) used by the discard guard below; u_shapeRect is the element's
// UNCLIPPED rounded-box frame (page px) that the rounded-rect SDF evaluates,
// so clipRect/viewport clipping cuts straight instead of re-rounding corners
// at the clip edge or shrinking the corner radii.
uniform vec4 u_shapeRect;
uniform vec4 u_window;
uniform vec4 u_radius;
// Vertical corner radii (TL, TR, BR, BL) for elliptical border-radius
// (rx != ry); mirrors u_radius for circular radii.
uniform vec4 u_radiusY;
uniform vec4 u_tintColor;
uniform float u_opacity;
// M1263 premultiplied-alpha contract: bg is premultiplied RGBA. The blur
// chain's copy pass converts the straight snapshot once (the copy program's
// premultiplied default), so the composite consumes it as-is; when blur(0)
// skips the copy pass the composite fetches the raw straight snapshot with
// the same per-texel premultiplied 4-tap texelFetch bilinear. The
// premultiplying fetch is the GLSL DEFAULT state (u_premultiplyBg == 0, the
// WebGL-initialized value): both backdrop branches (blur(0) straight
// snapshot, blur>0 already-premultiplied chain output) are therefore safe
// when the upload is dropped — the un-uploaded state never draws straight.
// u_premultiplyBg = 1 selects the already-premultiplied consume-as-is path
// and is only ever seeded by runBackdropPass after its copy pass ran
// (createCompositePrograms uploads it at program creation).
uniform int u_premultiplyBg;
// M769 clip-mask uniforms. u_maskType: 0 = rounded-rect (plain radii),
// 1 = polygon, 2 = inset (rounded), 3 = circle, 4 = ellipse. All geometry is
// in page pixels (top-left origin), matching u_rect/u_window.
uniform int u_maskType;
uniform vec4 u_maskData;      // circle: (cx, cy, radius, 0); ellipse: (cx, cy, radiusX, radiusY); inset: (x, y, w, h)
uniform vec4 u_maskRadii;     // inset horizontal (x) corner radii; unused otherwise
uniform vec4 u_maskVerticalRadii; // inset vertical (y) corner radii; zero = mirror u_maskRadii
uniform int u_maskFillRule;   // polygon: 0 = nonzero, 1 = evenodd
uniform int u_maskPointCount;
// M1476: polygon vertices live in an RGBA32F data texture (1 texel per point:
// [x, y, 0, 0]) sampled with texelFetch, not a uniform array — the 64-point
// vec2 array could not grow past mobile/WeChat MAX_FRAGMENT_UNIFORM_VECTORS.
// u_maskTexWidth is the row width mapping vertex index i to
// ivec2(i % width, i / width); the domain ceiling is MAX_MASK_POINTS (4096).
uniform sampler2D u_maskPointsTex;
uniform int u_maskTexWidth;
out vec4 outColor;

vec2 maskPointAt(int i) {
  return texelFetch(u_maskPointsTex, ivec2(i % u_maskTexWidth, i / u_maskTexWidth), 0).xy;
}

vec4 fetchPremultipliedBg(ivec2 p, ivec2 hi) {
  ivec2 q = ivec2(min(max(p.x, 0), hi.x), min(max(p.y, 0), hi.y));
  vec4 c = texelFetch(u_texture, q, 0);
  return vec4(c.rgb * c.a, c.a);
}

// M1489: exact per-corner rounded-box signed distance in box-local
// coordinates (y down) with elliptical corner radii: rx = horizontal quad,
// ry = vertical quad (TL, TR, BR, BL). A fragment in a corner's quadrant
// takes that corner ellipse's implicit distance (center (rx, ry) from the
// corner); every other fragment takes the straight-side distance (inside) or
// the box-rectangle distance (outside). Radii are normalized to <= half the
// box dimension per axis upstream, so adjacent corner quadrants never overlap
// and this decomposition is exact for unequal per-corner and elliptical
// ('border-radius: rx / ry') radii alike. The old single-radius
// cornerRadiusFor heuristic dropped any corner whose radius exceeded
// radii.x (e.g. a bottom-rounded [0, 0, r, r] bar painted square corners,
// bleeding the blurred backdrop outside the rounded outline).
float ellipseCornerSignedDistance(vec2 localPos, vec2 center, vec2 radii) {
  vec2 q = (localPos - center) / radii;
  float ql = length(q);
  float minR = min(radii.x, radii.y);
  if (ql > 1.0) return (ql - 1.0) * minR;
  return -min(min(radii.x - abs(localPos.x - center.x), radii.y - abs(localPos.y - center.y)),
              (1.0 - ql) * minR);
}

float roundedBoxEllipticalSdf(vec2 localPos, vec2 size, vec4 rx, vec4 ry) {
  if (rx.x > 0.0 && ry.x > 0.0 && localPos.x < rx.x && localPos.y < ry.x) {
    return ellipseCornerSignedDistance(localPos, vec2(rx.x, ry.x), vec2(rx.x, ry.x));
  }
  if (rx.y > 0.0 && ry.y > 0.0 && localPos.x > size.x - rx.y && localPos.y < ry.y) {
    return ellipseCornerSignedDistance(localPos, vec2(size.x - rx.y, ry.y), vec2(rx.y, ry.y));
  }
  if (rx.z > 0.0 && ry.z > 0.0 && localPos.x > size.x - rx.z && localPos.y > size.y - ry.z) {
    return ellipseCornerSignedDistance(localPos, vec2(size.x - rx.z, size.y - ry.z), vec2(rx.z, ry.z));
  }
  if (rx.w > 0.0 && ry.w > 0.0 && localPos.x < rx.w && localPos.y > size.y - ry.w) {
    return ellipseCornerSignedDistance(localPos, vec2(rx.w, size.y - ry.w), vec2(rx.w, ry.w));
  }
  vec2 dOut = max(max(-localPos, localPos - size), vec2(0.0));
  if (dOut.x > 0.0 || dOut.y > 0.0) return length(dOut);
  return -min(min(localPos.x, localPos.y), min(size.x - localPos.x, size.y - localPos.y));
}

float segmentDistance(vec2 p, vec2 a, vec2 b) {
  vec2 ab = b - a;
  float len2 = dot(ab, ab);
  float t = len2 > 0.0 ? clamp(dot(p - a, ab) / len2, 0.0, 1.0) : 0.0;
  return length(p - (a + ab * t));
}

// Signed distance to the mask shape (negative inside). For polygons this is
// min edge distance signed by the winding / even-odd inside test, so the AA
// band clamp(0.5 - d) behaves like the rounded-rect SDF band.
float maskSignedDistance(vec2 p) {
  if (u_maskType == 1) {
    if (u_maskPointCount < 3) return 1e9;
    bool inside = false;
    int winding = 0;
    float minDist = 1e9;
    vec2 prev = maskPointAt(u_maskPointCount - 1);
    for (int i = 0; i < ${MAX_MASK_POINTS}; i++) {
      if (i >= u_maskPointCount) break;
      vec2 cur = maskPointAt(i);
      minDist = min(minDist, segmentDistance(p, prev, cur));
      if (u_maskFillRule == 1) {
        if ((prev.y > p.y) != (cur.y > p.y)
            && p.x < (cur.x - prev.x) * (p.y - prev.y) / (cur.y - prev.y) + prev.x) {
          inside = !inside;
        }
      } else {
        float cross = (p.x - prev.x) * (cur.y - prev.y) - (p.y - prev.y) * (cur.x - prev.x);
        if (prev.y <= p.y) {
          if (cur.y > p.y && cross > 0.0) winding += 1;
        } else if (cur.y <= p.y && cross < 0.0) {
          winding -= 1;
        }
      }
      prev = cur;
    }
    bool contains = u_maskFillRule == 1 ? inside : (winding != 0);
    return contains ? -minDist : minDist;
  }
  if (u_maskType == 2) {
    // Inset clip shape: per-corner elliptical rounded box; the vertical quad
    // mirrors the horizontal quad for circular corners (see runBackdropPass).
    return roundedBoxEllipticalSdf(p - u_maskData.xy, u_maskData.zw, u_maskRadii, u_maskVerticalRadii);
  }
  if (u_maskType == 3) {
    if (u_maskData.z <= 0.0) return 1e9;
    return length(p - u_maskData.xy) - u_maskData.z;
  }
  if (u_maskType == 4) {
    vec2 radii = u_maskData.zw;
    if (radii.x <= 0.0 || radii.y <= 0.0) return 1e9;
    vec2 q = (p - u_maskData.xy) / radii;
    return (length(q) - 1.0) * min(radii.x, radii.y);
  }
  // maskType 0 (rounded-rect): evaluated over the element's unclipped
  // rounded-box frame (u_shapeRect = scaled bounds); clipRect/viewport
  // clipping is the u_rect discard + composite quad, so clipped elements keep
  // their true corner radii and never round at the clip boundary.
  return roundedBoxEllipticalSdf(p - u_shapeRect.xy, u_shapeRect.zw, u_radius, u_radiusY);
}

void main() {
  vec2 frag = vec2(u_quadRect.x + v_uv.x * u_quadRect.z, u_quadRect.y + (1.0 - v_uv.y) * u_quadRect.w);
  vec2 localPos = frag - u_rect.xy;
  if (localPos.x < 0.0 || localPos.y < 0.0 || localPos.x > u_rect.z || localPos.y > u_rect.w) discard;
  float d = maskSignedDistance(frag);
  float coverage = clamp(0.5 - d, 0.0, 1.0);
  float k = coverage * u_opacity;
  if (k <= 0.0) discard;
  vec2 windowUv = vec2((frag.x - u_window.x) / u_window.z, 1.0 - (frag.y - u_window.y) / u_window.w);
  vec2 uv = u_uvRect.xy + clamp(windowUv, 0.0, 1.0) * (u_uvRect.zw - u_uvRect.xy);
  vec4 bg = texture(u_texture, uv);
  if (u_premultiplyBg != 1) {
    // blur(0) skipped the copy pass: premultiply each straight texel BEFORE
    // the bilinear weights (4-tap texelFetch fetch, mirroring COPY_FRAGMENT)
    // so translucent edges keep rgb == alpha instead of darkening toward
    // black through the hardware LINEAR mix of straight RGB.
    ivec2 size = textureSize(u_texture, 0);
    ivec2 hi = size - ivec2(1);
    vec2 texel = uv * vec2(size) - 0.5;
    vec2 base = floor(texel);
    vec2 f = texel - base;
    ivec2 p = ivec2(base);
    vec4 c00 = fetchPremultipliedBg(p, hi);
    vec4 c10 = fetchPremultipliedBg(p + ivec2(1, 0), hi);
    vec4 c01 = fetchPremultipliedBg(p + ivec2(0, 1), hi);
    vec4 c11 = fetchPremultipliedBg(p + ivec2(1, 1), hi);
    bg = mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y);
  }
  float t = u_tintColor.a;
  vec3 srcPremultRgb = u_tintColor.rgb * t + bg.rgb * (1.0 - t);
  float srcA = t + bg.a * (1.0 - t);
  outColor = vec4(srcPremultRgb * k, srcA * k);
}
`;

// Group-layer composite vertex stage: attributeless unit quad (TRIANGLE_STRIP, gl_VertexID
// 0..3 -> (0,0),(1,0),(0,1),(1,1)). Quad coordinates become layer-local pixel coordinates
// (origin at the layer content top-left, y down, 0..layerSize), `u_matrix` (column-major 3x3)
// maps them to parent-target page coordinates, and `u_viewport` (the fixed parent target
// viewport [x, y, w, h]) projects page coordinates into clip space the same way the layer FBO
// captured them: window = (vp.x + page.x, vp.y + vp.h - page.y), NDC in [-1, 1].
const GROUP_LAYER_VERTEX = `#version 300 es
precision highp float;
uniform mat3 u_matrix;
uniform vec2 u_layerSize;
uniform vec2 u_quadSizePx;
uniform vec4 u_viewport;
out vec2 v_uv;
void main() {
  vec2 q = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  v_uv = q;
  vec2 quadSize = (u_quadSizePx.x > 0.0 && u_quadSizePx.y > 0.0) ? u_quadSizePx : u_layerSize;
  vec2 localPx = vec2(q.x, 1.0 - q.y) * quadSize;
  vec2 page = (u_matrix * vec3(localPx, 1.0)).xy;
  vec2 win = vec2(u_viewport.x + page.x, u_viewport.y + u_viewport.w - page.y);
  vec2 ndc = ((win - u_viewport.xy) / u_viewport.zw) * 2.0 - 1.0;
  gl_Position = vec4(ndc, 0.0, 1.0);
}
`;

const GROUP_LAYER_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform sampler2D u_backdrop;
uniform float u_opacity;
uniform vec4 u_uvRect;
uniform vec4 u_radius;
uniform vec2 u_layerSizePx;
uniform mat3 u_matrix;
uniform vec4 u_backdropRect;
uniform vec2 u_backdropFrameSize;
uniform int u_blendId;
uniform int u_premult;
uniform int u_backdropPremult;
// M872 element-filter stepwise uniforms (docs/03 §9.2): up to FILTER_MAX_OPS=8
// row-major 3x3 matrices + offsets packed flat (clamp after every step), plus the
// folded opacity() multiplier. u_filterStepCount=0 with u_filterAlpha=1 keeps the
// pre-M872 path byte-identical. u_contentOffsetPx/u_quadSizePx let one quad span a
// snapshot window larger than the element content rect (blur/shadow reach margin):
// localPos is window-local minus the content offset; both default to the legacy
// full-layer behaviour (offset 0, quad = content) when not uploaded.
//
// CUSTOM-PROGRAM CONTRACT (M872 P2-4): hosts compiling this fragment MUST
// upload u_filterAlpha = 1 for identity (WebGL default is 0.0, which blanks
// the group); there is no 0-as-1 sentinel because opacity(0) is valid. The
// built-in paths in group-layer.mjs and filter-exec.mjs upload it; external
// custom programs own the same upload. See blur.mjs module docs.
uniform int u_filterStepCount;
uniform float u_filterAlpha;
uniform float u_filterMatrixData[72];
uniform float u_filterOffsetData[24];
uniform vec2 u_contentOffsetPx;
uniform vec2 u_quadSizePx;
out vec4 outColor;
float roundedBoxSdf(vec2 p, vec2 halfSize, float r) {
  vec2 q = abs(p) - (halfSize - vec2(r));
  return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
}
float cornerRadiusFor(vec2 localPos, vec2 size) {
  float r = u_radius.x;
  if (localPos.x > size.x - r && localPos.y < r) r = u_radius.y;
  else if (localPos.x > size.x - r && localPos.y >= size.y - r) r = u_radius.z;
  else if (localPos.x <= r && localPos.y >= size.y - r) r = u_radius.w;
  return r;
}
float blendLum(vec3 c) { return 0.3 * c.r + 0.59 * c.g + 0.11 * c.b; }
float blendSat(vec3 c) { return max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b)); }
vec3 clipColor(vec3 c) {
  float l = blendLum(c);
  float n = min(c.r, min(c.g, c.b));
  float x = max(c.r, max(c.g, c.b));
  if (n < 0.0) c = l + ((c - l) * l) / (l - n);
  if (x > 1.0) c = l + ((c - l) * (1.0 - l)) / (x - l);
  return c;
}
vec3 setLum(vec3 c, float l) {
  float d = l - blendLum(c);
  return clipColor(c + vec3(d));
}
vec3 setSat(vec3 c, float s) {
  float mn = min(c.r, min(c.g, c.b));
  float mx = max(c.r, max(c.g, c.b));
  float md = (c.r > mn && c.r < mx) ? c.r : ((c.g > mn && c.g < mx) ? c.g : c.b);
  float lo = 0.0;
  float mid = 0.0;
  float hi = 0.0;
  if (mx > mn) {
    mid = (md - mn) * s / (mx - mn);
    hi = s;
  }
  vec3 outc;
  outc.r = (c.r == mn) ? lo : ((c.r == mx) ? hi : mid);
  outc.g = (c.g == mn) ? lo : ((c.g == mx) ? hi : mid);
  outc.b = (c.b == mn) ? lo : ((c.b == mx) ? hi : mid);
  return outc;
}
float softLightD(float cb) {
  return cb <= 0.25 ? ((16.0 * cb - 12.0) * cb + 4.0) * cb : sqrt(cb);
}
vec3 blendColor(vec3 cb, vec3 cs, int id) {
  if (id == 1) return cb * cs;
  if (id == 2) return 1.0 - (1.0 - cb) * (1.0 - cs);
  if (id == 3) {
    vec3 res;
    res.r = cb.r <= 0.5 ? 2.0 * cb.r * cs.r : 1.0 - 2.0 * (1.0 - cb.r) * (1.0 - cs.r);
    res.g = cb.g <= 0.5 ? 2.0 * cb.g * cs.g : 1.0 - 2.0 * (1.0 - cb.g) * (1.0 - cs.g);
    res.b = cb.b <= 0.5 ? 2.0 * cb.b * cs.b : 1.0 - 2.0 * (1.0 - cb.b) * (1.0 - cs.b);
    return res;
  }
  if (id == 4) return min(cb, cs);
  if (id == 5) return max(cb, cs);
  if (id == 6) {
    vec3 res;
    res.r = cb.r <= 0.0 ? 0.0 : (cs.r >= 1.0 ? 1.0 : min(1.0, cb.r / (1.0 - cs.r)));
    res.g = cb.g <= 0.0 ? 0.0 : (cs.g >= 1.0 ? 1.0 : min(1.0, cb.g / (1.0 - cs.g)));
    res.b = cb.b <= 0.0 ? 0.0 : (cs.b >= 1.0 ? 1.0 : min(1.0, cb.b / (1.0 - cs.b)));
    return res;
  }
  if (id == 7) {
    vec3 res;
    res.r = cb.r >= 1.0 ? 1.0 : (cs.r <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - cb.r) / cs.r));
    res.g = cb.g >= 1.0 ? 1.0 : (cs.g <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - cb.g) / cs.g));
    res.b = cb.b >= 1.0 ? 1.0 : (cs.b <= 0.0 ? 0.0 : 1.0 - min(1.0, (1.0 - cb.b) / cs.b));
    return res;
  }
  if (id == 8) {
    vec3 res;
    res.r = cs.r <= 0.5 ? 2.0 * cb.r * cs.r : 1.0 - 2.0 * (1.0 - cb.r) * (1.0 - cs.r);
    res.g = cs.g <= 0.5 ? 2.0 * cb.g * cs.g : 1.0 - 2.0 * (1.0 - cb.g) * (1.0 - cs.g);
    res.b = cs.b <= 0.5 ? 2.0 * cb.b * cs.b : 1.0 - 2.0 * (1.0 - cb.b) * (1.0 - cs.b);
    return res;
  }
  if (id == 9) {
    vec3 res;
    res.r = cs.r <= 0.5 ? cb.r - (1.0 - 2.0 * cs.r) * cb.r * (1.0 - cb.r) : cb.r + (2.0 * cs.r - 1.0) * (softLightD(cb.r) - cb.r);
    res.g = cs.g <= 0.5 ? cb.g - (1.0 - 2.0 * cs.g) * cb.g * (1.0 - cb.g) : cb.g + (2.0 * cs.g - 1.0) * (softLightD(cb.g) - cb.g);
    res.b = cs.b <= 0.5 ? cb.b - (1.0 - 2.0 * cs.b) * cb.b * (1.0 - cb.b) : cb.b + (2.0 * cs.b - 1.0) * (softLightD(cb.b) - cb.b);
    return res;
  }
  if (id == 10) return abs(cb - cs);
  if (id == 11) return cb + cs - 2.0 * cb * cs;
  if (id == 12) return setLum(setSat(cs, blendSat(cb)), blendLum(cb));
  if (id == 13) return setLum(setSat(cb, blendSat(cs)), blendLum(cb));
  if (id == 14) return setLum(cs, blendLum(cb));
  if (id == 15) return setLum(cb, blendLum(cs));
  return cs;
}
vec3 applyFilterSteps(vec3 c) {
  for (int i = 0; i < 8; i++) {
    if (i >= u_filterStepCount) break;
    int m = i * 9;
    vec3 next = vec3(
      u_filterMatrixData[m] * c.r + u_filterMatrixData[m + 1] * c.g + u_filterMatrixData[m + 2] * c.b + u_filterOffsetData[i * 3],
      u_filterMatrixData[m + 3] * c.r + u_filterMatrixData[m + 4] * c.g + u_filterMatrixData[m + 5] * c.b + u_filterOffsetData[i * 3 + 1],
      u_filterMatrixData[m + 6] * c.r + u_filterMatrixData[m + 7] * c.g + u_filterMatrixData[m + 8] * c.b + u_filterOffsetData[i * 3 + 2]);
    c = clamp(next, 0.0, 1.0);
  }
  return c;
}
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  vec4 src = texture(u_texture, uv);
  float a = clamp(src.a, 0.0, 1.0);
  vec2 size = u_layerSizePx;
  vec2 quadSize = (u_quadSizePx.x > 0.0 && u_quadSizePx.y > 0.0) ? u_quadSizePx : size;
  vec2 windowPos = vec2(v_uv.x, 1.0 - v_uv.y) * quadSize;
  vec2 localPos = windowPos - u_contentOffsetPx;
  float maxR = max(u_radius.x, max(u_radius.y, max(u_radius.z, u_radius.w)));
  float coverage = 1.0;
  if (maxR > 0.0 && size.x > 0.0 && size.y > 0.0) {
    float r = cornerRadiusFor(localPos, size);
    float d = roundedBoxSdf(localPos - size * 0.5, size * 0.5, r);
    coverage = clamp(0.5 - d, 0.0, 1.0);
  }
  float filterAlpha = clamp(u_filterAlpha, 0.0, 1.0);
  if (u_blendId == 0) {
    vec3 plain = clamp(src.rgb, 0.0, 1.0);
    vec3 filtered = u_filterStepCount > 0 && a > 0.0 ? applyFilterSteps(plain / a) * a : plain;
    outColor = vec4(filtered, a) * (u_opacity * coverage * filterAlpha);
    return;
  }
  float sa = a * u_opacity * coverage * filterAlpha;
  vec3 srgb = clamp(src.rgb, 0.0, 1.0);
  vec3 cs = u_premult == 1 ? (a > 0.0 ? srgb / a : vec3(0.0)) : srgb;
  if (u_filterStepCount > 0) cs = applyFilterSteps(cs);
  vec2 page = (u_matrix * vec3(localPos, 1.0)).xy;
  vec2 backdropFrame = u_backdropFrameSize.x > 0.0 && u_backdropFrameSize.y > 0.0 ? u_backdropFrameSize : u_backdropRect.zw;
  vec2 buv = vec2((page.x - u_backdropRect.x) / backdropFrame.x, 1.0 - (page.y - u_backdropRect.y) / backdropFrame.y);
  vec4 bg = texture(u_backdrop, buv);
  float ba = clamp(bg.a, 0.0, 1.0);
  vec3 brgb = clamp(bg.rgb, 0.0, 1.0);
  vec3 cb = u_backdropPremult == 1 ? (ba > 0.0 ? brgb / ba : vec3(0.0)) : brgb;
  vec3 blended = blendColor(cb, cs, u_blendId);
  float ao = sa + ba - sa * ba;
  vec3 co = sa * (1.0 - ba) * cs + sa * ba * blended + (1.0 - sa) * ba * cb;
  outColor = vec4(co, ao);
}
`;

// M872: solid-colour silhouette composite for `drop-shadow()` (element-filter
// execution). The fragment reads the (already blurred) source alpha and emits
// the shadow colour premultiplied by that alpha times `u_shadowAlpha`, so an
// opaque shadow colour never writes a solid rectangle: transparent source
// pixels stay transparent, half-covered pixels stay half-strength. Blending is
// the caller's fixed-function premult-over (ONE, ONE_MINUS_SRC_ALPHA).
const SHADOW_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform vec4 u_uvRect;
uniform vec4 u_shadowColor;
uniform float u_shadowAlpha;
out vec4 outColor;
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  float a = clamp(texture(u_texture, uv).a, 0.0, 1.0) * clamp(u_shadowAlpha, 0.0, 1.0);
  outColor = vec4(u_shadowColor.rgb * a, a);
}
`;

export const shaderSources = Object.freeze({
  fullscreenVertex: FULLSCREEN_VERTEX,
  vertex: FULLSCREEN_VERTEX,
  quadVertex: FULLSCREEN_VERTEX,
  groupLayerVertex: GROUP_LAYER_VERTEX,
  copyFragment: COPY_FRAGMENT,
  gaussianHorizontalFragment: GAUSSIAN_FRAGMENT,
  gaussianVerticalFragment: GAUSSIAN_FRAGMENT,
  separableBlurHorizontalFragment: GAUSSIAN_FRAGMENT,
  separableBlurVerticalFragment: GAUSSIAN_FRAGMENT,
  dualKawaseDownFragment: DUAL_KAWASE_DOWN_FRAGMENT,
  dualKawaseUpFragment: DUAL_KAWASE_UP_FRAGMENT,
  backdropCompositeFragment: BACKDROP_COMPOSITE_FRAGMENT,
  roundedCompositeFragment: BACKDROP_COMPOSITE_FRAGMENT,
  groupLayerFragment: GROUP_LAYER_FRAGMENT,
  shadowFragment: SHADOW_FRAGMENT,
  dropShadowFragment: SHADOW_FRAGMENT,
});

export const shaders = shaderSources;

const PROGRAM_CACHE = new WeakMap();
const INTERNAL_POOLS = new WeakMap();
const INTERNAL_POOL_BUCKET = 32;

function getInternalPool(gl, needWidth, needHeight) {
  const needW = Math.ceil(Math.max(needWidth, 64) / INTERNAL_POOL_BUCKET) * INTERNAL_POOL_BUCKET;
  const needH = Math.ceil(Math.max(needHeight, 64) / INTERNAL_POOL_BUCKET) * INTERNAL_POOL_BUCKET;
  let pool = INTERNAL_POOLS.get(gl);
  if (!pool) {
    pool = createFboPool({
      gl,
      maxWidth: Math.max(4096, needW),
      maxHeight: Math.max(4096, needH),
      bucketSize: INTERNAL_POOL_BUCKET,
    });
    INTERNAL_POOLS.set(gl, pool);
  } else if (needW > pool.maxWidth || needH > pool.maxHeight) {
    pool.resize(Math.max(needW, pool.maxWidth), Math.max(needH, pool.maxHeight));
  }
  return pool;
}

// M1476: per-GL RGBA32F mask-point data texture (1 texel per vertex: [x, y,
// 0, 0]). The backing allocation grows with power-of-two hysteresis up to
// MAX_MASK_POINTS (clamped per dimension to MAX_TEXTURE_SIZE, with height > 1
// so 4096 points still fit on a 2048-max texture), reuses the same texture
// while pointCount fits, and only runs texSubImage2D (or the 9-arg texImage2D
// fallback on partial wrappers) when the point data actually changes — static
// polygons cost no per-frame texture upload. Lifecycle matches PROGRAM_CACHE /
// INTERNAL_POOLS (WeakMap per GL context; the texture is never attached to an
// FBO and is replaced with deleteTexture on capacity growth).
const MASK_POINT_TEXTURES = new WeakMap();
const MASK_UNPACK_PIN = Object.freeze([
  ['UNPACK_FLIP_Y_WEBGL', 0x9240, false],
  ['UNPACK_PREMULTIPLY_ALPHA_WEBGL', 0x9241, false],
  ['UNPACK_ROW_LENGTH', 0x0cf2, 0],
  ['UNPACK_SKIP_ROWS', 0x0cf6, 0],
  ['UNPACK_SKIP_PIXELS', 0x0cf4, 0],
  ['UNPACK_ALIGNMENT', 0x0cf5, 4],
]);

// Pin the tight unpack tuple for the mask-point upload and restore the
// caller's values afterwards (M1415/M1312 discipline): a shared WebGL2 context
// (Three.js leaves UNPACK_FLIP_Y_WEBGL=true) must never flip or skew the
// vertex table. Best-effort: missing pixelStorei or rejected params are
// skipped, never thrown. M55: prev values come from the tracked pixel-store
// cache (seeded once / kept current through wrapped pixelStorei; a
// post-seed pixelStorei replacement is re-detected and reseeded there)
// instead of six getParameter polls per upload, skipping a restore entry
// exactly when the tracked value is unreadable, mirroring the legacy guard.
function pinMaskUnpackState(gl) {
  const saved = [];
  if (!gl || typeof gl.pixelStorei !== 'function') return saved;
  for (let i = 0; i < MASK_UNPACK_PIN.length; i += 1) {
    const [name, fallbackEnum, pinned] = MASK_UNPACK_PIN[i];
    let pname = fallbackEnum;
    try {
      const raw = gl[name];
      if (typeof raw === 'number' && Number.isFinite(raw)) pname = raw;
    } catch { /* hostile getter: keep numeric fallback */ }
    const prev = readTrackedPixelStorei(gl, pname);
    if (typeof prev === 'boolean' || (typeof prev === 'number' && Number.isFinite(prev))) {
      saved.push([pname, prev]);
    }
    try {
      gl.pixelStorei(pname, pinned);
    } catch { /* minimal mock: best-effort pin */ }
  }
  return saved;
}

function restoreMaskUnpackState(gl, saved) {
  if (!gl || typeof gl.pixelStorei !== 'function' || !Array.isArray(saved)) return;
  for (let i = 0; i < saved.length; i += 1) {
    try {
      gl.pixelStorei(saved[i][0], saved[i][1]);
    } catch { /* best-effort restore */ }
  }
}

function borrowMaskTextureUnit(gl) {
  const texture0 = enumOf(gl, 'TEXTURE0');
  const targetUnit = texture0 + MASK_POINT_TEXTURE_UNIT;
  // M36: tracked reads; the borrow's own activeTexture/bindTexture calls are
  // tracked by the wrappers, so releaseMaskTextureUnit restores stay coherent.
  const prevActive = readTrackedActiveTexture(gl);
  let switched = false;
  if (prevActive !== targetUnit) {
    callIf(gl, 'activeTexture', targetUnit);
    switched = true;
  }
  const prevBinding = readTrackedTextureBinding(gl, targetUnit);
  return { targetUnit, prevActive, switched, prevBinding };
}

function releaseMaskTextureUnit(gl, borrowed, deletedTexture) {
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const restore = borrowed.prevBinding === deletedTexture ? null : borrowed.prevBinding;
  callIf(gl, 'bindTexture', textureTarget, restore === undefined ? null : restore);
  if (borrowed.switched) callIf(gl, 'activeTexture', borrowed.prevActive);
}

function nextMaskPointCapacity(pointCount) {
  let capacity = 64;
  while (capacity < pointCount && capacity < MAX_MASK_POINTS) capacity *= 2;
  return Math.min(capacity, MAX_MASK_POINTS);
}

function ensureMaskPointsTexture(gl, points) {
  const pointCount = points.length;
  if (pointCount < 3) return null;
  if (pointCount > MAX_MASK_POINTS) {
    throw new RangeError(`ensureMaskPointsTexture: polygon has ${pointCount} points, exceeding the ${MAX_MASK_POINTS} point domain ceiling`);
  }
  const canStore = typeof gl.createTexture === 'function' && typeof gl.bindTexture === 'function'
    && (typeof gl.texStorage2D === 'function' || typeof gl.texImage2D === 'function');
  if (!canStore) {
    throw new Error('runBackdropPass: polygon mask requires WebGL2 data-texture support (createTexture/bindTexture/texStorage2D or texImage2D)');
  }
  let state = MASK_POINT_TEXTURES.get(gl);
  if (!state) {
    state = {
      texture: null,
      capacity: 0,
      width: 0,
      height: 0,
      maxSize: 0,
      uploadedTexture: null,
      uploadedPoints: null,
      staging: null,
    };
    MASK_POINT_TEXTURES.set(gl, state);
  }
  if (!state.maxSize) {
    const rawMax = readTrackedMaxTextureSize(gl);
    const maxNum = typeof rawMax === 'number' ? rawMax : Number(rawMax);
    state.maxSize = Number.isFinite(maxNum) && maxNum >= 2 ? Math.floor(maxNum) : 4096;
  }
  const capacity = nextMaskPointCapacity(pointCount);
  const allocW = Math.min(capacity, state.maxSize);
  const allocH = Math.ceil(capacity / allocW);
  const needNewTexture = !state.texture || state.capacity !== capacity
    || state.width !== allocW || state.height !== allocH;
  let needUpload = needNewTexture || state.uploadedTexture !== state.texture
    || !state.uploadedPoints || state.uploadedPoints.length !== pointCount * 2;
  if (!needUpload) {
    for (let i = 0; i < pointCount; i += 1) {
      if (state.uploadedPoints[i * 2] !== Math.fround(points[i][0])
        || state.uploadedPoints[i * 2 + 1] !== Math.fround(points[i][1])) {
        needUpload = true;
        break;
      }
    }
  }
  if (!needNewTexture && !needUpload) {
    return { texture: state.texture, width: state.width, height: state.height, pointCount, uploaded: false };
  }
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const borrowed = borrowMaskTextureUnit(gl);
  let deletedTexture = null;
  let unpackSaved = [];
  try {
    unpackSaved = pinMaskUnpackState(gl);
    if (needNewTexture) {
      const previous = state.texture;
      if (previous && typeof gl.deleteTexture === 'function') {
        gl.deleteTexture(previous);
        deletedTexture = previous;
      }
      // Drop the old handle/upload signature before allocating the
      // replacement so a throwing createTexture/texStorage2D leaves a
      // retryable state (never a stale handle or signature).
      state.texture = null;
      state.capacity = 0;
      state.width = 0;
      state.height = 0;
      state.uploadedTexture = null;
      state.uploadedPoints = null;
      state.staging = null;
      const created = gl.createTexture();
      state.texture = created;
      gl.bindTexture(textureTarget, created);
      if (typeof gl.texStorage2D === 'function') {
        gl.texStorage2D(textureTarget, 1, enumOf(gl, 'RGBA32F'), allocW, allocH);
      }
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_MIN_FILTER'), enumOf(gl, 'NEAREST'));
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_MAG_FILTER'), enumOf(gl, 'NEAREST'));
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_WRAP_S'), enumOf(gl, 'CLAMP_TO_EDGE'));
      callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_WRAP_T'), enumOf(gl, 'CLAMP_TO_EDGE'));
      state.capacity = capacity;
      state.width = allocW;
      state.height = allocH;
    } else if (borrowed.prevBinding !== state.texture) {
      gl.bindTexture(textureTarget, state.texture);
    }
    if (needUpload) {
      const floatCount = state.width * state.height * 4;
      if (!state.staging || state.staging.length !== floatCount) {
        state.staging = new Float32Array(floatCount);
      } else {
        state.staging.fill(0);
      }
      const staging = state.staging;
      for (let i = 0; i < pointCount; i += 1) {
        staging[i * 4] = points[i][0];
        staging[i * 4 + 1] = points[i][1];
      }
      // Tightly packed rows; texel i = [x, y, 0, 0] at linear index i (row
      // ivec2(i % width, i / width)), matching maskPointAt() in the shader.
      if (typeof gl.texSubImage2D === 'function') {
        gl.texSubImage2D(textureTarget, 0, 0, 0, state.width, state.height, enumOf(gl, 'RGBA'), enumOf(gl, 'FLOAT'), staging);
      } else if (typeof gl.texImage2D === 'function') {
        gl.texImage2D(textureTarget, 0, enumOf(gl, 'RGBA32F'), state.width, state.height, 0, enumOf(gl, 'RGBA'), enumOf(gl, 'FLOAT'), staging);
      }
      const uploaded = new Float32Array(pointCount * 2);
      for (let i = 0; i < pointCount; i += 1) {
        uploaded[i * 2] = points[i][0];
        uploaded[i * 2 + 1] = points[i][1];
      }
      state.uploadedPoints = uploaded;
      state.uploadedTexture = state.texture;
    }
    return { texture: state.texture, width: state.width, height: state.height, pointCount, uploaded: true };
  } finally {
    releaseMaskTextureUnit(gl, borrowed, deletedTexture);
    restoreMaskUnpackState(gl, unpackSaved);
  }
}

// Seed the non-default program states once at creation so non-backdrop
// callers that draw the copy program without uploading u_premultiply (the
// filter-exec element-filter path, whose working texture is already
// premultiplied) draw the verbatim straight branch they expect, and the
// composite program starts in its consume-as-is state (M1476: the composite
// polygon sampler `u_maskPointsTex` is also seeded to its dedicated
// MASK_POINT_TEXTURE_UNIT so it can never alias the unit-0 background
// texture). These are
// best-effort here (uniformLoc + uniform1i only); runBackdropPass re-uploads
// fail-closed whatever branch it needs before drawing, so a wrapper that
// drops these creation-time uploads is caught there whenever a proof
// channel exists.
function seedPremultiplyDefaults(gl, programs) {
  const seed = (key, name, v) => {
    if (typeof gl.uniform1i !== 'function' || typeof gl.getUniformLocation !== 'function') return;
    const loc = uniformLoc(gl, programs, key, name);
    if (loc === null || loc === undefined) return;
    // Uniforms are per-program state: bind the program first (a strict GL
    // rejects a location that does not belong to the current program), then
    // restore the caller's program so creation leaves GL state untouched.
    const prev = readTrackedCurrentProgram(gl);
    callIf(gl, 'useProgram', programs[key]);
    // Creation-time seed is unproven: drop any memo for this (program, uniform)
    // so a later required upload re-uploads and proves the value.
    forgetRequiredUniform(programs[key], name);
    gl.uniform1i(loc, v);
    callIf(gl, 'useProgram', prev === undefined ? null : prev);
  };
  seed('copy', 'u_premultiply', 1);
  seed('composite', 'u_premultiplyBg', 1);
  // M1476: the polygon mask sampler always targets the dedicated mask-point
  // texture unit (never unit 0, which holds the composite background texture).
  seed('composite', 'u_maskPointsTex', MASK_POINT_TEXTURE_UNIT);
}

const COMPOSITE_PROGRAM_SPECS = Object.freeze([
  ['copy', COPY_FRAGMENT, FULLSCREEN_VERTEX],
  ['gaussianH', GAUSSIAN_FRAGMENT, FULLSCREEN_VERTEX],
  ['gaussianV', GAUSSIAN_FRAGMENT, FULLSCREEN_VERTEX],
  ['down', DUAL_KAWASE_DOWN_FRAGMENT, FULLSCREEN_VERTEX],
  ['up', DUAL_KAWASE_UP_FRAGMENT, FULLSCREEN_VERTEX],
  ['composite', BACKDROP_COMPOSITE_FRAGMENT, FULLSCREEN_VERTEX],
  ['groupLayer', GROUP_LAYER_FRAGMENT, GROUP_LAYER_VERTEX],
  ['shadow', SHADOW_FRAGMENT, FULLSCREEN_VERTEX],
]);

function cleanupProgramBatch(gl, entries) {
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.vs) {
      try { callIf(gl, 'deleteShader', entry.vs); } catch { /* best-effort cleanup */ }
      entry.vs = null;
    }
    if (entry.fs) {
      try { callIf(gl, 'deleteShader', entry.fs); } catch { /* best-effort cleanup */ }
      entry.fs = null;
    }
  }
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry.program) {
      try { callIf(gl, 'deleteProgram', entry.program); } catch { /* best-effort cleanup */ }
      entry.program = null;
    }
  }
}

// Phase 1 posts every shader compile and program link without querying
// COMPILE_STATUS / LINK_STATUS so ANGLE can compile and link in parallel.
// Shaders stay alive until Phase 2 checks COMPILE_STATUS (querying a
// deleteShader'd handle is INVALID_OPERATION in WebGL), then are released
// before each LINK_STATUS query as single-program creation did.
function compileAndLinkCompositePrograms(gl) {
  const entries = [];
  try {
    for (let i = 0; i < COMPOSITE_PROGRAM_SPECS.length; i += 1) {
      const [key, fragmentSource, vertexSource] = COMPOSITE_PROGRAM_SPECS[i];
      const program = gl.createProgram();
      const entry = { key, program, vs: null, fs: null };
      entries.push(entry);
      if (!program) {
        throw new Error('blur: program link failed: ');
      }
      const vs = gl.createShader(enumOf(gl, 'VERTEX_SHADER'));
      if (!vs) {
        throw new Error('blur: shader compile failed: ');
      }
      entry.vs = vs;
      gl.shaderSource(vs, vertexSource);
      gl.compileShader(vs);
      const fs = gl.createShader(enumOf(gl, 'FRAGMENT_SHADER'));
      if (!fs) {
        throw new Error('blur: shader compile failed: ');
      }
      entry.fs = fs;
      gl.shaderSource(fs, fragmentSource);
      gl.compileShader(fs);
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
    }

    // Phase 2 checks each program in posting order: shader COMPILE_STATUS,
    // shader release, then LINK_STATUS, keeping the original per-program error
    // precedence. Any failure cleans up every created shader and program.
    const compileStatus = typeof gl.getShaderParameter === 'function' ? enumOf(gl, 'COMPILE_STATUS') : undefined;
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (compileStatus !== undefined) {
        if (gl.getShaderParameter(entry.vs, compileStatus) === false) {
          const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(entry.vs) : '';
          throw new Error(`blur: shader compile failed: ${String(log || '')}`);
        }
        if (gl.getShaderParameter(entry.fs, compileStatus) === false) {
          const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(entry.fs) : '';
          throw new Error(`blur: shader compile failed: ${String(log || '')}`);
        }
      }
      if (typeof gl.deleteShader === 'function') {
        gl.deleteShader(entry.vs);
        gl.deleteShader(entry.fs);
        entry.vs = null;
        entry.fs = null;
      }
      if (typeof gl.getProgramParameter === 'function') {
        const ok = gl.getProgramParameter(entry.program, enumOf(gl, 'LINK_STATUS'));
        if (ok === false) {
          const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(entry.program) : '';
          throw new Error(`blur: program link failed: ${String(log || '')}`);
        }
      }
    }
  } catch (err) {
    cleanupProgramBatch(gl, entries);
    throw err;
  }

  return entries;
}

export function createCompositePrograms(gl) {
  if (!gl || typeof gl.createProgram !== 'function' || typeof gl.createShader !== 'function') {
    return null;
  }
  const cached = PROGRAM_CACHE.get(gl);
  if (cached) return cached;
  if (typeof gl.attachShader !== 'function' || typeof gl.shaderSource !== 'function') {
    return null;
  }
  const prewarmed = takePrewarmedCompositeEntries(gl);
  const entries = prewarmed || compileAndLinkCompositePrograms(gl);
  const programs = {
    copy: null,
    gaussianH: null,
    gaussianV: null,
    down: null,
    up: null,
    composite: null,
    groupLayer: null,
    shadow: null,
    locations: new Map(),
  };
  for (let i = 0; i < entries.length; i += 1) {
    programs[entries[i].key] = entries[i].program;
  }
  seedPremultiplyDefaults(gl, programs);
  PROGRAM_CACHE.set(gl, programs);
  return programs;
}

// ADR-037 single-path contract for composite prewarm:
// - `startCompositePrewarm` (explicit Symbol bridge entry) either starts prewarm
//   and returns true, joins an existing pending/ready prewarm and returns true,
//   or returns false ONLY when programs are already cached/linked on `gl`.
//   Every unsupported environment or failure path THROWS a typed
//   CompositePrewarmError (`name === 'CompositePrewarmError'`, specific `.code`,
//   and `.cause` for underlying errors).
// - Preflight validation runs BEFORE state / ATTEMPTED registration and creates
//   zero GL objects and zero timers: bad options, missing WebGL methods (or
//   missing deleteProgram/deleteShader cleanup methods), missing timers,
//   missing KHR_parallel_shader_compile or throwing getExtension reject the
//   start before prewarm ever started on `gl`.
// - Once posting starts on `gl`, createCompositePrograms ALWAYS hands over THE
//   SAME 8 prewarmed WebGLProgram handles or THROWS; it NEVER falls back to
//   compileAndLinkCompositePrograms (that direct path is used ONLY when no
//   prewarm state exists in COMPOSITE_PREWARM_STATES and gl is not in
//   COMPOSITE_PREWARM_ATTEMPTED). Pending handles at handoff are completed by
//   checking LINK_STATUS on those exact already-linked-posted handles.
// - Failures after posting starts clean every timer/shader/program immediately
//   and keep a sticky `{ status: 'failed', error }` record in
//   COMPOSITE_PREWARM_STATES (and ATTEMPTED) so every later handoff and every
//   later startCompositePrewarm throws that same typed error. Async timer poll
//   failures never throw into the host event loop; they store state.error and
//   surface synchronously at createCompositePrograms.
// - Clean lifecycle rule: release dropping refs to 0 while pending/ready and
//   unconsumed performs a clean cancel (deletes unadopted programs/shaders,
//   clears timer, deletes state from COMPOSITE_PREWARM_STATES and gl from
//   COMPOSITE_PREWARM_ATTEMPTED). Only after such a clean cancel may the same
//   context start a fresh prewarm or run the direct non-prewarm path. A failed
//   prewarm is never cleared by release or by starting again.
const COMPOSITE_PREWARM_STATES = new WeakMap();
const COMPOSITE_PREWARM_ATTEMPTED = new WeakSet();
const COMPOSITE_PREWARM_POLL_MS = 16;
const COMPOSITE_PREWARM_TIMEOUT_MS = 1500;
const COMPOSITE_PREWARM_SYMBOL = Symbol.for('air.composite.startPrewarm');
const COMPOSITE_PREWARM_METHODS = Object.freeze([
  'getExtension',
  'createProgram',
  'createShader',
  'shaderSource',
  'compileShader',
  'attachShader',
  'linkProgram',
  'getProgramParameter',
  'getShaderParameter',
  'deleteProgram',
  'deleteShader',
]);

class CompositePrewarmError extends Error {
  constructor(code, message, cause) {
    if (cause === undefined) {
      super(message);
    } else {
      super(message, { cause });
      if (this.cause === undefined) this.cause = cause;
    }
    this.name = 'CompositePrewarmError';
    this.code = code;
  }
}

function compositePrewarmError(code, message, cause) {
  return new CompositePrewarmError(code, message, cause);
}

function asCompositePrewarmError(err, code, message) {
  if (err instanceof CompositePrewarmError) return err;
  return compositePrewarmError(code, message, err);
}

function prewarmNow() {
  return Date.now();
}

function prewarmTimers() {
  const scope = typeof globalThis !== 'undefined' ? globalThis : null;
  if (!scope || typeof scope.setTimeout !== 'function' || typeof scope.clearTimeout !== 'function') {
    throw compositePrewarmError(
      'COMPOSITE_PREWARM_TIMERS_UNAVAILABLE',
      'composite prewarm requires globalThis.setTimeout and globalThis.clearTimeout (or explicit timer options)',
    );
  }
  return {
    setTimeoutFn: scope.setTimeout.bind(scope),
    clearTimeoutFn: scope.clearTimeout.bind(scope),
  };
}

function clearCompositePrewarmTimer(state) {
  if (state.timerId !== null) {
    const id = state.timerId;
    state.timerId = null;
    state.clearTimeoutFn(id);
  }
}

function releaseCompositePrewarmEntryShaders(gl, entry) {
  const vs = entry.vs;
  const fs = entry.fs;
  entry.vs = null;
  entry.fs = null;
  let firstError = null;
  if (vs) {
    try {
      gl.deleteShader(vs);
    } catch (err) {
      firstError = err;
    }
  }
  if (fs) {
    try {
      gl.deleteShader(fs);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  if (firstError !== null) throw firstError;
}

function releaseCompositePrewarmShaders(gl, state) {
  let firstError = null;
  for (let i = 0; i < state.entries.length; i += 1) {
    try {
      releaseCompositePrewarmEntryShaders(gl, state.entries[i]);
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  }
  if (firstError !== null) throw firstError;
}

// Deterministic, idempotent cleanup: handles are detached from state BEFORE
// each delete call so repeated cleanup never double-deletes. Returns the first
// cleanup error (if any) to the caller instead of swallowing it.
function cleanupCompositePrewarmHandles(state) {
  const gl = state.gl;
  let firstError = null;
  if (state.timerId !== null) {
    const id = state.timerId;
    state.timerId = null;
    try {
      state.clearTimeoutFn(id);
    } catch (err) {
      firstError = err;
    }
  }
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i];
    const vs = entry.vs;
    const fs = entry.fs;
    const program = entry.program;
    entry.vs = null;
    entry.fs = null;
    entry.program = null;
    entry.complete = false;
    if (vs) {
      try {
        gl.deleteShader(vs);
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
    if (fs) {
      try {
        gl.deleteShader(fs);
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
    if (program) {
      try {
        gl.deleteProgram(program);
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
  }
  state.programsByKey = Object.create(null);
  state.remaining = 0;
  return firstError;
}

function failCompositePrewarm(gl, state, typedError) {
  const typed = asCompositePrewarmError(
    typedError,
    'COMPOSITE_PREWARM_FAILED',
    'composite prewarm failed',
  );
  state.status = 'failed';
  state.error = typed;
  state.consumed = false;
  const cleanupError = cleanupCompositePrewarmHandles(state);
  if (cleanupError !== null && typed.cleanupError === undefined) {
    typed.cleanupError = cleanupError;
  }
  if (COMPOSITE_PREWARM_STATES.get(gl) !== state) {
    COMPOSITE_PREWARM_STATES.set(gl, state);
  }
  COMPOSITE_PREWARM_ATTEMPTED.add(gl);
  return typed;
}

function checkCompositePrewarmEntryLink(gl, state, entry) {
  if (gl.getProgramParameter(entry.program, enumOf(gl, 'LINK_STATUS')) !== true) {
    const compileStatus = enumOf(gl, 'COMPILE_STATUS');
    const vsBad = entry.vs !== null && gl.getShaderParameter(entry.vs, compileStatus) !== true;
    const fsBad = entry.fs !== null && gl.getShaderParameter(entry.fs, compileStatus) !== true;
    if (vsBad || fsBad) {
      const log = (vsBad && typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(entry.vs) : '')
        || (fsBad && typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(entry.fs) : '')
        || '';
      failCompositePrewarm(gl, state, compositePrewarmError(
        'COMPOSITE_PREWARM_COMPILE_FAILED',
        `blur: shader compile failed: ${String(log || '')}`,
      ));
    } else {
      const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(entry.program) : '';
      failCompositePrewarm(gl, state, compositePrewarmError(
        'COMPOSITE_PREWARM_LINK_FAILED',
        `blur: program link failed: ${String(log || '')}`,
      ));
    }
    return false;
  }
  return true;
}

function finishCompositePrewarmIfReady(gl, state) {
  const entries = state.entries;
  if (entries.length !== COMPOSITE_PROGRAM_SPECS.length) return false;
  const programsByKey = Object.create(null);
  for (let i = 0; i < entries.length; i += 1) {
    if (!entries[i].complete || !entries[i].program || entries[i].key !== COMPOSITE_PROGRAM_SPECS[i][0]) return false;
    programsByKey[entries[i].key] = entries[i].program;
  }
  clearCompositePrewarmTimer(state);
  releaseCompositePrewarmShaders(gl, state);
  state.programsByKey = programsByKey;
  state.remaining = 0;
  state.status = 'ready';
  state.error = null;
  return true;
}

function advanceCompositePrewarm(gl, state) {
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i];
    if (entry.complete) continue;
    if (!entry.program) {
      failCompositePrewarm(gl, state, compositePrewarmError(
        'COMPOSITE_PREWARM_INVALID_HANDLE',
        'composite prewarm lost a program handle before handoff',
      ));
      return false;
    }
    if (gl.getProgramParameter(entry.program, state.completionPname) === true) {
      if (!checkCompositePrewarmEntryLink(gl, state, entry)) return false;
      entry.complete = true;
      state.remaining -= 1;
    }
  }
  return state.remaining === 0 ? finishCompositePrewarmIfReady(gl, state) : state.status === 'pending';
}

// Pending at handoff: all 8 linkProgram calls were already posted during
// prewarm posting. Complete the SAME handles via LINK_STATUS (never a second
// compile/link batch, never delete-and-relink) and release remaining shaders.
function completePendingCompositePrewarmHandles(gl, state) {
  clearCompositePrewarmTimer(state);
  const linkStatus = enumOf(gl, 'LINK_STATUS');
  const compileStatus = enumOf(gl, 'COMPILE_STATUS');
  for (let i = 0; i < state.entries.length; i += 1) {
    const entry = state.entries[i];
    if (!entry.complete) {
      if (entry.vs && gl.getShaderParameter(entry.vs, compileStatus) !== true) {
        const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(entry.vs) : '';
        throw compositePrewarmError('COMPOSITE_PREWARM_COMPILE_FAILED', `blur: shader compile failed: ${String(log || '')}`);
      }
      if (entry.fs && gl.getShaderParameter(entry.fs, compileStatus) !== true) {
        const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(entry.fs) : '';
        throw compositePrewarmError('COMPOSITE_PREWARM_COMPILE_FAILED', `blur: shader compile failed: ${String(log || '')}`);
      }
      if (gl.getProgramParameter(entry.program, linkStatus) !== true) {
        const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(entry.program) : '';
        throw compositePrewarmError('COMPOSITE_PREWARM_LINK_FAILED', `blur: program link failed: ${String(log || '')}`);
      }
      entry.complete = true;
      state.remaining -= 1;
    }
  }
  if (!finishCompositePrewarmIfReady(gl, state)) {
    throw compositePrewarmError(
      'COMPOSITE_PREWARM_INVALID_HANDLE',
      'composite prewarm failed to produce 8 linked program handles',
    );
  }
}

function scheduleCompositePrewarmTick(state) {
  const id = state.setTimeoutFn(() => pollCompositePrewarm(state.gl, state), state.pollIntervalMs);
  state.timerId = id;
  if (id && typeof id.unref === 'function') id.unref();
}

function pollCompositePrewarm(gl, state) {
  state.timerId = null;
  if (state.consumed || state.status !== 'pending') return;
  try {
    if (state.nowFn() - state.startedAt >= state.timeoutMs) {
      throw compositePrewarmError(
        'COMPOSITE_PREWARM_TIMEOUT',
        `composite prewarm timed out after ${state.timeoutMs} ms`,
      );
    }
    advanceCompositePrewarm(gl, state);
    if (state.status === 'pending') scheduleCompositePrewarmTick(state);
  } catch (err) {
    const typed = asCompositePrewarmError(
      err,
      'COMPOSITE_PREWARM_POLL_FAILED',
      'composite prewarm poll failed',
    );
    failCompositePrewarm(gl, state, typed);
  }
}

function takePrewarmedCompositeEntries(gl) {
  const state = COMPOSITE_PREWARM_STATES.get(gl);
  if (!state) {
    if (COMPOSITE_PREWARM_ATTEMPTED.has(gl)) {
      throw compositePrewarmError(
        'COMPOSITE_PREWARM_STATE_LOST',
        'composite prewarm state missing after prewarm was started on this context',
      );
    }
    return null;
  }
  if (state.consumed) return null;
  if (state.status === 'failed') {
    throw state.error || compositePrewarmError('COMPOSITE_PREWARM_FAILED', 'composite prewarm failed');
  }
  try {
    if (state.status === 'pending') {
      advanceCompositePrewarm(gl, state);
      if (state.status === 'pending' && state.nowFn() - state.startedAt >= state.timeoutMs) {
        throw compositePrewarmError(
          'COMPOSITE_PREWARM_TIMEOUT',
          `composite prewarm timed out after ${state.timeoutMs} ms`,
        );
      }
    }
    if (state.status === 'failed') throw state.error;
    if (state.status === 'pending') {
      completePendingCompositePrewarmHandles(gl, state);
    }
    if (state.status !== 'ready') {
      throw compositePrewarmError('COMPOSITE_PREWARM_NOT_READY', 'composite prewarm state is not ready for handoff');
    }
  } catch (err) {
    const typed = asCompositePrewarmError(
      err,
      'COMPOSITE_PREWARM_HANDOFF_FAILED',
      'composite prewarm handoff failed',
    );
    if (state.status !== 'failed') failCompositePrewarm(gl, state, typed);
    throw state.error || typed;
  }
  const programsByKey = state.programsByKey;
  const entries = COMPOSITE_PROGRAM_SPECS.map(([key]) => ({ key, program: programsByKey[key] }));
  for (let i = 0; i < entries.length; i += 1) {
    if (!entries[i].program) {
      const typed = failCompositePrewarm(gl, state, compositePrewarmError(
        'COMPOSITE_PREWARM_INVALID_HANDLE',
        'composite prewarm ready state is missing a program handle',
      ));
      throw typed;
    }
  }
  state.consumed = true;
  state.status = 'consumed';
  COMPOSITE_PREWARM_STATES.delete(gl);
  state.entries.length = 0;
  state.programsByKey = Object.create(null);
  return entries;
}

function releaseCompositePrewarmRef(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return;
  const state = COMPOSITE_PREWARM_STATES.get(gl);
  if (!state || state.consumed) return;
  if (state.status === 'failed') {
    const cleanupError = cleanupCompositePrewarmHandles(state);
    if (cleanupError !== null && state.error && state.error.cleanupError === undefined) {
      state.error.cleanupError = cleanupError;
    }
    return;
  }
  state.refs -= 1;
  if (state.refs <= 0) {
    state.status = 'cancelled';
    const cleanupError = cleanupCompositePrewarmHandles(state);
    COMPOSITE_PREWARM_STATES.delete(gl);
    COMPOSITE_PREWARM_ATTEMPTED.delete(gl);
    if (cleanupError !== null) throw cleanupError;
  }
}

function validateCompositePrewarmOptions(options) {
  if (options === undefined) return {};
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw compositePrewarmError('COMPOSITE_PREWARM_INVALID_OPTIONS', 'composite prewarm options must be an object');
  }
  if (options.timeoutMs !== undefined && !(typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0)) {
    throw compositePrewarmError('COMPOSITE_PREWARM_INVALID_OPTIONS', 'composite prewarm timeoutMs must be a finite number > 0');
  }
  if (options.pollIntervalMs !== undefined && !(typeof options.pollIntervalMs === 'number' && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0)) {
    throw compositePrewarmError('COMPOSITE_PREWARM_INVALID_OPTIONS', 'composite prewarm pollIntervalMs must be a finite number > 0');
  }
  for (const key of ['now', 'setTimeoutFn', 'clearTimeoutFn']) {
    if (options[key] !== undefined && typeof options[key] !== 'function') {
      throw compositePrewarmError('COMPOSITE_PREWARM_INVALID_OPTIONS', `composite prewarm ${key} must be a function when provided`);
    }
  }
  return options;
}

function startCompositePrewarm(gl, options = {}) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw compositePrewarmError('COMPOSITE_PREWARM_INVALID_GL', 'composite prewarm requires a WebGL2 context object');
  }
  if (PROGRAM_CACHE.has(gl)) return false;
  const existing = COMPOSITE_PREWARM_STATES.get(gl);
  if (existing && !existing.consumed) {
    if (existing.status === 'failed') {
      throw existing.error || compositePrewarmError('COMPOSITE_PREWARM_FAILED', 'composite prewarm previously failed on this context');
    }
    if (existing.status === 'pending' || existing.status === 'ready') {
      existing.refs += 1;
      return true;
    }
  }
  if (COMPOSITE_PREWARM_ATTEMPTED.has(gl)) {
    throw compositePrewarmError(
      'COMPOSITE_PREWARM_FAILED',
      'composite prewarm already failed or was invalidated on this context and cannot silently restart',
    );
  }

  // Preflight validation: throws BEFORE registering state/ATTEMPTED and before
  // creating any GL object or timer, so rejection leaves gl untouched.
  const opts = validateCompositePrewarmOptions(options);
  for (let m = 0; m < COMPOSITE_PREWARM_METHODS.length; m += 1) {
    const method = COMPOSITE_PREWARM_METHODS[m];
    if (typeof gl[method] !== 'function') {
      throw compositePrewarmError(
        'COMPOSITE_PREWARM_GL_METHOD_MISSING',
        `composite prewarm requires WebGL method ${method}`,
      );
    }
  }
  for (let i = 0; i < COMPOSITE_PROGRAM_SPECS.length; i += 1) {
    const spec = COMPOSITE_PROGRAM_SPECS[i];
    if (typeof spec[1] !== 'string' || spec[1] === '' || typeof spec[2] !== 'string' || spec[2] === '') {
      throw compositePrewarmError('COMPOSITE_PREWARM_INVALID_SHADER_SOURCE', 'composite prewarm shader source invariant violated');
    }
  }
  const needsGlobalTimers = typeof opts.setTimeoutFn !== 'function' || typeof opts.clearTimeoutFn !== 'function';
  const timers = needsGlobalTimers ? prewarmTimers() : null;
  const setTimeoutFn = typeof opts.setTimeoutFn === 'function' ? opts.setTimeoutFn : timers.setTimeoutFn;
  const clearTimeoutFn = typeof opts.clearTimeoutFn === 'function' ? opts.clearTimeoutFn : timers.clearTimeoutFn;

  let ext = null;
  try {
    ext = gl.getExtension('KHR_parallel_shader_compile');
  } catch (err) {
    throw compositePrewarmError(
      'COMPOSITE_PREWARM_KHR_UNAVAILABLE',
      'composite prewarm: getExtension(KHR_parallel_shader_compile) failed',
      err,
    );
  }
  if (!ext || ext.COMPLETION_STATUS_KHR === undefined || ext.COMPLETION_STATUS_KHR === null) {
    throw compositePrewarmError(
      'COMPOSITE_PREWARM_KHR_UNAVAILABLE',
      'composite prewarm requires KHR_parallel_shader_compile with COMPLETION_STATUS_KHR',
    );
  }

  const state = {
    gl,
    status: 'pending',
    consumed: false,
    refs: 1,
    error: null,
    programsByKey: Object.create(null),
    entries: [],
    timerId: null,
    remaining: COMPOSITE_PROGRAM_SPECS.length,
    startedAt: 0,
    timeoutMs: opts.timeoutMs !== undefined ? opts.timeoutMs : COMPOSITE_PREWARM_TIMEOUT_MS,
    pollIntervalMs: opts.pollIntervalMs !== undefined ? opts.pollIntervalMs : COMPOSITE_PREWARM_POLL_MS,
    completionPname: ext.COMPLETION_STATUS_KHR,
    nowFn: typeof opts.now === 'function' ? opts.now : prewarmNow,
    setTimeoutFn,
    clearTimeoutFn,
  };

  // From here prewarm has started on gl: every failure is sticky fail-closed.
  COMPOSITE_PREWARM_ATTEMPTED.add(gl);
  COMPOSITE_PREWARM_STATES.set(gl, state);

  try {
    state.startedAt = state.nowFn();
    for (let i = 0; i < COMPOSITE_PROGRAM_SPECS.length; i += 1) {
      const [key, fragmentSource, vertexSource] = COMPOSITE_PROGRAM_SPECS[i];
      const program = gl.createProgram();
      const entry = { key, program, vs: null, fs: null, complete: false };
      state.entries.push(entry);
      if (!program) {
        throw compositePrewarmError('COMPOSITE_PREWARM_CREATE_PROGRAM_FAILED', 'blur: program link failed: createProgram returned null');
      }
      const vs = gl.createShader(enumOf(gl, 'VERTEX_SHADER'));
      if (!vs) {
        throw compositePrewarmError('COMPOSITE_PREWARM_CREATE_SHADER_FAILED', 'blur: shader compile failed: createShader vs returned null');
      }
      entry.vs = vs;
      gl.shaderSource(vs, vertexSource);
      gl.compileShader(vs);
      const fs = gl.createShader(enumOf(gl, 'FRAGMENT_SHADER'));
      if (!fs) {
        throw compositePrewarmError('COMPOSITE_PREWARM_CREATE_SHADER_FAILED', 'blur: shader compile failed: createShader fs returned null');
      }
      entry.fs = fs;
      gl.shaderSource(fs, fragmentSource);
      gl.compileShader(fs);
      gl.attachShader(program, vs);
      gl.attachShader(program, fs);
      gl.linkProgram(program);
    }
    scheduleCompositePrewarmTick(state);
    return true;
  } catch (err) {
    const typed = asCompositePrewarmError(
      err,
      'COMPOSITE_PREWARM_START_FAILED',
      `composite prewarm posting failed: ${err && err.message ? err.message : String(err)}`,
    );
    failCompositePrewarm(gl, state, typed);
    throw state.error;
  }
}

Object.defineProperty(startCompositePrewarm, 'release', {
  value: releaseCompositePrewarmRef,
  enumerable: false,
  configurable: true,
  writable: false,
});
Object.defineProperty(createCompositePrograms, COMPOSITE_PREWARM_SYMBOL, {
  value: startCompositePrewarm,
  enumerable: false,
  configurable: true,
  writable: true,
});

function uniformLoc(gl, programs, key, name) {
  let map = programs.locations.get(key);
  if (!map) {
    map = new Map();
    programs.locations.set(key, map);
  }
  if (map.has(name)) return map.get(name);
  const loc = typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(programs[key], name) : null;
  map.set(name, loc);
  return loc;
}

function setUniform4f(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform4f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform4f(loc, v[0], v[1], v[2], v[3]);
}

function setUniform2f(gl, programs, key, name, x, y) {
  if (!programs || typeof gl.uniform2f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform2f(loc, x, y);
}

function setUniform1f(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1f !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1f(loc, v);
}

// M461: per-program memo of uniform1i values whose upload + readback proof
// already succeeded. Keyed by the program object (WeakMap) so entries die with
// the program. Only the uniforms guarded by setUniform1iRequired are recorded;
// every other write to the same uniform (setUniform1i, the creation-time seed)
// drops the memo, so a stale entry can never mask a real value change. Values
// are integers, never mutable objects, so a cache hit cannot leak shared state
// to callers.
const REQUIRED_UNIFORM_CACHE = new WeakMap();

function isCacheableProgram(program) {
  return Boolean(program) && (typeof program === 'object' || typeof program === 'function');
}

function rememberRequiredUniform(program, name, v) {
  if (!isCacheableProgram(program)) return;
  let map = REQUIRED_UNIFORM_CACHE.get(program);
  if (!map) {
    map = new Map();
    REQUIRED_UNIFORM_CACHE.set(program, map);
  }
  map.set(name, v);
}

function forgetRequiredUniform(program, name) {
  if (!isCacheableProgram(program)) return;
  const map = REQUIRED_UNIFORM_CACHE.get(program);
  if (map) map.delete(name);
}

function setUniform1i(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1i !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc === null || loc === undefined) return;
  // Any non-required upload is unproven: drop the memo so the next required
  // upload of this uniform re-uploads and re-verifies instead of trusting a
  // stale proof (the upload may also have changed the value).
  forgetRequiredUniform(programs[key], name);
  gl.uniform1i(loc, v);
}

// Fail-closed variant for the M1263 premultiply switches (r3 redesign).
//
// Reviewer fix direction (a): the premultiplying branch is the GLSL default
// on both switches (u_premultiply = 0, u_premultiplyBg = 0), so the
// un-uploaded state is already the safe premultiplied behavior and needs no
// proof channel. Only NON-default uploads are required uploads and must be
// proven landed before any draw, because a dropped one would silently
// change branch semantics:
//   - the copy program's u_premultiply = 1 straight opt-in, seeded once at
//     program creation for non-backdrop callers (filter-exec element-filter
//     blur on already-premultiplied content) — see seedPremultiplyDefaults;
//   - the composite's u_premultiplyBg = 1 consume-as-is upload after the
//     blur chain converted the snapshot.
// Proof channels, in order:
//   1. gl.getUniform present (real WebGL2 always exposes it): the uploaded
//      value is read back; an undefined or mismatching readback fails
//      closed. This is the ONLY channel used when getUniform exists — a
//      getUniform that returns undefined fails closed by design.
//   2. Otherwise (partial wrappers, test doubles), fall back to any
//      recorded uniform state the GL exposes on the program/location
//      objects — the air-composite mock's `program.uniformValues` Map
//      (a recorded mismatch fails closed), then the flat
//      `state.uniform_<name>` record when the state holder carries it as an
//      own property (a recorded mismatch fails closed). A wrapper exposing
//      no record is accepted — the upload is issued, and if it was dropped
//      the GLSL-default branch still draws premultiplied, which is the
//      honest limit of a record-free wrapper (disclosed, not claimed
//      closed).
// Diagnostics carry only the expected/observed value, never GL state.
function setUniform1iRequired(gl, programs, key, name, v) {
  if (!programs) throw new Error(`blur: program '${key}' is unavailable for required uniform ${name}`);
  if (!gl || typeof gl.uniform1i !== 'function') throw new Error(`blur: gl.uniform1i is required to upload uniform ${name}`);
  const program = programs[key];
  // M461: a previous call already uploaded this exact value on this program and
  // proved it by readback; the uniform is module-private and every other write
  // path to it drops the memo (setUniform1i / seed), so re-uploading and
  // re-reading cannot change the outcome. Skip both calls (a getUniform is a
  // synchronous pipeline readback).
  if (isCacheableProgram(program)) {
    const map = REQUIRED_UNIFORM_CACHE.get(program);
    if (map && map.has(name) && map.get(name) === v) return;
  }
  const loc = uniformLoc(gl, programs, key, name);
  if (loc === null || loc === undefined) throw new Error(`blur: uniform ${name} is missing on program '${key}'`);
  // The upload below is unproven until the readback passes: clear any stale
  // memo first so a failed proof can never leave a value marked verified.
  forgetRequiredUniform(program, name);
  gl.uniform1i(loc, v);
  if (typeof gl.getUniform === 'function') {
    const readback = gl.getUniform(program, loc);
    if (readback === undefined || readback !== v) {
      throw new Error(`blur: uniform ${name} upload failed (expected ${v}, read back ${String(readback)})`);
    }
    rememberRequiredUniform(program, name, v);
    return;
  }
  // M87 r3: reuse the cached location (identity already proven above) instead
  // of a fresh getUniformLocation round-trip per required upload. The fresh
  // null check is preserved: a cached null already threw at the loc guard.
  const fresh = loc;
  const fromMap = (owner) => (owner && owner.uniformValues instanceof Map && owner.uniformValues.has(name)
    ? owner.uniformValues.get(name)
    : undefined);
  const mapValue = fromMap(program) !== undefined ? fromMap(program) : fromMap(loc && loc.program);
  if (mapValue !== undefined) {
    if (mapValue !== v) {
      throw new Error(`blur: uniform ${name} upload failed (expected ${v}, read back ${String(mapValue)})`);
    }
    rememberRequiredUniform(program, name, v);
    return;
  }
  // Flat-record mismatch check (air-assembly mock shape): recognized only
  // when an own `uniform_<name>` property exists on the GL state holder.
  // A recorded mismatch fails closed; a wrapper exposing no record at all
  // accepts the upload — the GLSL-default branch covers a dropped upload
  // (see header).
  const stateHolder = gl.__backdropState || (loc && loc.state) || null;
  const flatKey = `uniform_${name}`;
  if (stateHolder && Object.prototype.hasOwnProperty.call(stateHolder, flatKey)) {
    const flatValue = stateHolder[flatKey];
    if (flatValue !== v) {
      throw new Error(`blur: uniform ${name} upload failed (expected ${v}, read back ${String(flatValue)})`);
    }
    rememberRequiredUniform(program, name, v);
    return;
  }
  // No proof channel exists on this GL; the upload is unverified, so leave the
  // memo empty and re-run the upload (and any future proof) next time.
}

function setUniform1fv(gl, programs, key, name, v) {
  if (!programs || typeof gl.uniform1fv !== 'function') return;
  const loc = uniformLoc(gl, programs, key, name);
  if (loc !== null && loc !== undefined) gl.uniform1fv(loc, v);
}

// M36: tracked entry-state read (see backdrop-blur-pass.mjs snapshotGLState).
// The legacy shape had no hasStateQuery gate (restoreGLState ran field by
// field); the tracked snapshot's extra hasStateQuery field is inert here.
function snapshotGLState(gl) {
  return snapshotTrackedGLState(gl);
}

const RESTORE_CAP_KEYS = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']);
const TRACKED_CAP_MUTATOR_NAME = 'trackedGLStateMutator';

function sameSavedQuad(savedQuad, liveQuad) {
  if (!savedQuad || !liveQuad || savedQuad.length < 4 || liveQuad.length < 4) return false;
  return savedQuad[0] !== undefined && savedQuad[0] !== null && savedQuad[0] === liveQuad[0]
    && savedQuad[1] !== undefined && savedQuad[1] !== null && savedQuad[1] === liveQuad[1]
    && savedQuad[2] !== undefined && savedQuad[2] !== null && savedQuad[2] === liveQuad[2]
    && savedQuad[3] !== undefined && savedQuad[3] !== null && savedQuad[3] === liveQuad[3];
}

function readCachedRestoreValue(gl, key) {
  const pname = enumOf(gl, key);
  if (pname === undefined || pname === null) return undefined;
  const cached = readCachedTrackedParameter(gl, pname);
  return cached && cached.hit === true && cached.value !== undefined ? cached.value : undefined;
}

function readRestoreLiveMirror(gl, texture0, activeUnit) {
  try {
    if (!isFullyTrackedContext(gl)) return null;
    let caps = null;
    if (typeof gl.isEnabled === 'function'
      && typeof gl.enable === 'function' && typeof gl.disable === 'function'
      && gl.enable.name === TRACKED_CAP_MUTATOR_NAME && gl.disable.name === TRACKED_CAP_MUTATOR_NAME) {
      caps = {};
      for (let i = 0; i < RESTORE_CAP_KEYS.length; i += 1) {
        const key = RESTORE_CAP_KEYS[i];
        caps[key] = readTrackedCapEnabled(gl, key);
      }
    }
    const activeTex = readCachedRestoreValue(gl, 'ACTIVE_TEXTURE');
    const unit0Binding = activeTex === texture0
      ? readCachedRestoreValue(gl, 'TEXTURE_BINDING_2D')
      : readTrackedTextureBinding(gl, texture0);
    let activeBinding;
    if (activeUnit !== undefined && activeUnit !== texture0) {
      activeBinding = activeTex === activeUnit
        ? readCachedRestoreValue(gl, 'TEXTURE_BINDING_2D')
        : readTrackedTextureBinding(gl, activeUnit);
    }
    return {
      drawFb: readCachedRestoreValue(gl, 'DRAW_FRAMEBUFFER_BINDING'),
      readFb: readCachedRestoreValue(gl, 'READ_FRAMEBUFFER_BINDING'),
      prog: readCachedRestoreValue(gl, 'CURRENT_PROGRAM'),
      vao: readCachedRestoreValue(gl, 'VERTEX_ARRAY_BINDING'),
      clearColor: readCachedRestoreValue(gl, 'COLOR_CLEAR_VALUE'),
      blend: [
        readCachedRestoreValue(gl, 'BLEND_SRC_RGB'),
        readCachedRestoreValue(gl, 'BLEND_DST_RGB'),
        readCachedRestoreValue(gl, 'BLEND_SRC_ALPHA'),
        readCachedRestoreValue(gl, 'BLEND_DST_ALPHA'),
        readCachedRestoreValue(gl, 'BLEND_EQUATION_RGB'),
        readCachedRestoreValue(gl, 'BLEND_EQUATION_ALPHA'),
      ],
      activeTex,
      unit0Binding,
      activeBinding,
      caps,
    };
  } catch {
    return null;
  }
}

function restoreGLState(gl, saved) {
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  const live = readRestoreLiveMirror(gl, texture0, saved.activeTex);
  const savedDrawFb = saved.drawFb || null;
  if (!live || live.drawFb === undefined || live.drawFb !== savedDrawFb) {
    callIf(gl, 'bindFramebuffer', drawTarget, savedDrawFb);
  }
  if (saved.readFb !== undefined) {
    if (!live || live.readFb === undefined || live.readFb !== saved.readFb) {
      callIf(gl, 'bindFramebuffer', readTarget, saved.readFb);
    }
  }
  if (saved.viewport) {
    callIf(gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.scissorBox) {
    callIf(gl, 'scissor', saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
  }
  const savedProg = saved.prog || null;
  if (!live || live.prog === undefined || live.prog !== savedProg) {
    callIf(gl, 'useProgram', savedProg);
  }
  if (saved.vao !== null && typeof gl.bindVertexArray === 'function') {
    const savedVao = saved.vao || null;
    if (!live || live.vao === undefined || live.vao !== savedVao) {
      callIf(gl, 'bindVertexArray', savedVao);
    }
  }
  if (saved.clearColor && typeof gl.clearColor === 'function'
    && !sameSavedQuad(saved.clearColor, live ? live.clearColor : null)) {
    gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
  }
  const liveCaps = live ? live.caps : null;
  for (let i = 0; i < RESTORE_CAP_KEYS.length; i += 1) {
    const key = RESTORE_CAP_KEYS[i];
    if (saved.caps[key] === undefined) continue;
    if (liveCaps && liveCaps[key] === saved.caps[key]) continue;
    if (saved.caps[key]) callIf(gl, 'enable', enumOf(gl, key));
    else callIf(gl, 'disable', enumOf(gl, key));
  }
  const b = saved.blend;
  const lb = live ? live.blend : null;
  const rgbSrc = b[0];
  const rgbDst = b[1];
  if (rgbSrc !== undefined && rgbSrc !== null && rgbDst !== undefined && rgbDst !== null) {
    const srcAlpha = b[2] === undefined || b[2] === null ? rgbSrc : b[2];
    const dstAlpha = b[3] === undefined || b[3] === null ? rgbDst : b[3];
    const skipFactors = typeof gl.blendFuncSeparate === 'function'
      && lb && lb[0] !== undefined && lb[0] !== null
      && lb[1] !== undefined && lb[1] !== null
      && lb[2] !== undefined && lb[2] !== null
      && lb[3] !== undefined && lb[3] !== null
      && lb[0] === rgbSrc && lb[1] === rgbDst
      && lb[2] === srcAlpha && lb[3] === dstAlpha;
    if (!skipFactors) {
      if (typeof gl.blendFuncSeparate === 'function') {
        callIf(gl, 'blendFuncSeparate', rgbSrc, rgbDst, srcAlpha, dstAlpha);
      } else if (typeof gl.blendFunc === 'function') {
        gl.blendFunc(rgbSrc, rgbDst);
      }
    }
  }
  if (b[4] !== undefined && b[4] !== null) {
    const eqAlpha = b[5] === undefined || b[5] === null ? b[4] : b[5];
    const skipEquation = typeof gl.blendEquationSeparate === 'function'
      && lb && lb[4] !== undefined && lb[4] !== null && lb[4] === b[4]
      && lb[5] !== undefined && lb[5] !== null && lb[5] === eqAlpha;
    if (!skipEquation) {
      if (typeof gl.blendEquationSeparate === 'function') {
        callIf(gl, 'blendEquationSeparate', b[4], eqAlpha);
      } else if (typeof gl.blendEquation === 'function') {
        gl.blendEquation(b[4]);
      }
    }
  }
  const targetActive = saved.activeTex === undefined ? texture0 : saved.activeTex;
  if (!live || live.activeTex === undefined || live.activeTex === null || live.unit0Binding === undefined) {
    callIf(gl, 'activeTexture', texture0);
    callIf(gl, 'bindTexture', textureTarget, saved.unit0Binding);
    if (saved.activeTex !== undefined && saved.activeTex !== texture0) {
      callIf(gl, 'activeTexture', saved.activeTex);
      callIf(gl, 'bindTexture', textureTarget, saved.activeBinding);
    }
    if (saved.activeTex !== undefined) callIf(gl, 'activeTexture', saved.activeTex);
    return;
  }
  let curActive = live.activeTex;
  if (live.unit0Binding !== saved.unit0Binding) {
    if (curActive !== texture0) {
      callIf(gl, 'activeTexture', texture0);
      curActive = texture0;
    }
    callIf(gl, 'bindTexture', textureTarget, saved.unit0Binding);
  }
  if (saved.activeTex !== undefined && saved.activeTex !== texture0
    && (live.activeBinding === undefined || live.activeBinding !== saved.activeBinding)) {
    if (curActive !== saved.activeTex) {
      callIf(gl, 'activeTexture', saved.activeTex);
      curActive = saved.activeTex;
    }
    callIf(gl, 'bindTexture', textureTarget, saved.activeBinding);
  }
  if (curActive !== targetActive) {
    callIf(gl, 'activeTexture', targetActive);
  }
}

// M586: within one pass `apply()` call, panels with the same source texture,
// viewport frame and blur bucket share one full-frame blur chain output; each
// panel composites its own region/mask from that shared texture. The caller
// passes a per-call `shareCache` array; entries are matched by source texture
// identity and the handles are released when the call returns, so no state
// ever crosses frames.
function blurBucketKey(blurPx) {
  return blurPx > 0 ? `b${Math.round(blurPx * 1024)}` : 'b0';
}

function sharedBackdropKey(plan) {
  return [
    plan.algorithm,
    plan.levels,
    plan.kawaseEquivalentSigma === true ? 1 : 0,
    blurBucketKey(plan.blurPx),
    plan.viewportWidth,
    plan.viewportHeight,
  ].join('|');
}

function drawQuad(gl, state, count = 4) {
  callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, count);
  state.drawCalls += 1;
}

/**
 * Runs the backdrop snapshot -> blur chain -> rounded composite for a page-space region.
 *
 * Coordinate contract:
 * - `shapeRect` (optional, M1489) is the element's UNCLIPPED rounded-box frame in page px and
 *   `verticalRadii` the vertical corner quad for elliptical radii; both default to the clamped
 *   rect / horizontal radii so region-only callers keep the legacy rounded-rect path.
 * - `region`, `rect`, `windowRect`, `radii` are page pixels (top-left origin) in the viewport
 *   frame, which may be a negative-offset layer viewport (docs/03 6.2): page (x, y) maps to
 *   framebuffer window coordinates x = viewport.x + x, y = viewport.y + viewport.height - y.
 * - When no `sourceTexture` is given, the snapshot is copied from the caller's saved DRAW
 *   framebuffer mapped through the saved viewport. The snapshot FBO is cleared to transparent
 *   before the copy, so window pixels clipped outside the source bounds stay transparent in the
 *   snapshot (`result.snapshot.clipped`), even when the pooled snapshot texture is reused. The
 *   copy is clipped to the source attachment bounds: `sourceBounds: [x0, y0, x1, y1]` (window
 *   pixels), else `sourceWidth`/`sourceHeight` (attachment size, bounds `[0, 0, w, h]`), else
 *   the saved viewport's window extent `[vx, vy, vx + vw, vy + vh]`.
 * - Snapshot window pixels are addressed with `u_uvRect = [0, 0, ww/texW, wh/texH]`: pixel
 *   `(w, h)` of the blur window always lands at snapshot texel `(w, h)` (copyTexSubImage2D
 *   writes the clipped source rect at offset `(copyX0 - srcX0, copyY0 - srcY0)`, which keeps
 *   window-local coordinates aligned with snapshot texels), while clipped regions are the
 *   cleared transparent texels `[0, dstX)` / `[dstX + copyW, ww)`.
 * - Every internal pass and the final composite use window-local UV clamped to kClamp mapped
 *   through the same `[0, ...]`-anchored `u_uvRect`, so clipping never shifts the blur source.
 * - `targetFramebuffer` composites into the clipped rect sub-viewport (page coordinates mapped
 *   via `targetViewport` / saved viewport, with optional `targetOriginX`/`targetOriginY`).
 *   The default framebuffer composites over the full saved viewport with page-coordinate
 *   `u_quadRect = [0, 0, viewport.width, viewport.height]`.
 * - Premultiplied-alpha contract (M1263): the snapshot / `sourceTexture` holds straight
 *   (unpremultiplied) RGBA. The premultiplying branch is the GLSL DEFAULT on both switches
 *   (`u_premultiply = 0`, `u_premultiplyBg = 0` — the WebGL-initialized values), so a dropped
 *   upload can never draw the straight-sample path. When the blur chain runs, its `copy` pass
 *   uploads `u_premultiply = 0` explicitly (COPY_FRAGMENT converts each texel once with
 *   `vec4(c.rgb * c.a, c.a)`) so the gaussian / dual-kawase weighted sums operate on
 *   premultiplied samples; the composite then uploads `u_premultiplyBg = 1` (consume-as-is)
 *   for the already-premultiplied chain output. With `blurPx = 0` no copy pass runs, so the
 *   composite uploads `u_premultiplyBg = 0` and fetches the raw straight snapshot with the same
 *   per-texel premultiplied 4-tap texelFetch bilinear before its weights — never a
 *   post-filter multiply of the hardware-filtered straight sample.
 *   `result.premultipliedAlpha` is per-call provenance: false when nothing ran
 *   (empty region), true once the copy pass or the blur(0) composite conversion
 *   executed; `result.bgPremultipliedByComposite` reports which branch converted
 *   the snapshot. Only the NON-default uploads are fail-closed (required setter with
 *   getUniform-proven readback): the straight copy opt-in seeded at program creation
 *   and the composite consume-as-is upload. A required setter throws on a missing
 *   location or an unproven/mismatched upload before the draw; the default-branch
 *   uploads ride on the GLSL default itself, so honest GLs without a proof channel
 *   (no `getUniform`, no recorded uniform state) still draw correctly.
 */
export function runBackdropPass(options = {}) {
  const {
    gl,
    sourceTexture = null,
    region,
    radius = 0,
    blurPx = 0,
    tintColor = [0, 0, 0, 0],
    levels = 2,
  } = options;
  if (!gl || typeof gl !== 'object') throw new TypeError('runBackdropPass: gl is required');
  const fboPool = options.fboPool || null;
  const algorithm = resolvePlanAlgorithm(options.algorithm);

  const vpRaw = readTrackedViewport(gl);
  const viewportWidth = options.viewportWidth !== undefined
    ? options.viewportWidth
    : vpRaw && vpRaw.length >= 4
      ? vpRaw[2]
      : undefined;
  const viewportHeight = options.viewportHeight !== undefined
    ? options.viewportHeight
    : vpRaw && vpRaw.length >= 4
      ? vpRaw[3]
      : undefined;

  // M826: an explicit null opacity previously threw (Number(null) === 0 is
  // finite, so it silently composited at 0). Missing (undefined/null) keeps
  // the default of 1, matching computeBackdropComposite and the pass layer.
  let opacity = 1;
  if (options.opacity !== undefined && options.opacity !== null) {
    // M826-r2: strictFiniteNumber so ''/[0.5]/true fail closed instead of
    // coercing to 0/0.5/1 through Number() (same class as computeBackdropComposite).
    opacity = strictFiniteNumber(options.opacity);
    if (!Number.isFinite(opacity)) {
      throw new RangeError(`runBackdropPass: opacity must be finite, got ${String(options.opacity)}`);
    }
    opacity = opacity < 0 ? 0 : opacity > 1 ? 1 : opacity;
  }
  const tint = normalizeTintColor(tintColor);
  const plan = backdropFilterPassPlan({
    rect: region,
    radius,
    verticalRadii: options.verticalRadii !== undefined ? options.verticalRadii : options.radiiY,
    shapeRect: options.shapeRect,
    mask: options.mask,
    blurPx,
    viewportWidth,
    viewportHeight,
    levels,
    algorithm,
    kawaseEquivalentSigma: options.kawaseEquivalentSigma === true,
  });
  plan.kawaseEquivalentSigma = options.kawaseEquivalentSigma === true;
  plan.needsCopy = !sourceTexture;
  const [wx, wy, ww, wh] = plan.windowRect;

  const earlyRelease = options.earlyRelease === true;
  // Live-canvas snapshot ordering (M746): `liveCanvas` reports whether the backdrop was
  // snapshotted from the default (live canvas) framebuffer; `snapshotFlushed` records that the
  // pre-snapshot flush() ran. Both are pure reporting fields (no GL reads) so empty/sourceless
  // passes stay byte-identical apart from these two fields. Hosts that own frame ordering must
  // still call the pass after the live canvas content is drawn (M735 link 3).
  const result = {
    passCount: 0,
    drawCalls: 0,
    skipped: false,
    blurPx: plan.blurPx,
    region: plan.windowRect,
    windowRect: plan.windowRect,
    clampedRect: plan.clampedRect,
    uvClamp: plan.uvClamp,
    windowUvClamp: plan.windowUvClamp,
    sourceUvRect: plan.sourceUvRect,
    passes: [],
    acquired: 0,
    released: 0,
    peakInUse: 0,
    earlyRelease,
    tintColor: tint,
    plan,
    liveCanvas: !sourceTexture,
    snapshotFlushed: false,
    snapshotSource: sourceTexture ? 'sourceTexture' : 'live-canvas',
    premultipliedAlpha: false,
    bgPremultipliedByComposite: false,
  };

  if (plan.empty) {
    result.skipped = true;
    return result;
  }

  const pool = fboPool || getInternalPool(
    gl,
    Math.max(plan.viewportWidth, ww, plan.halfWidth),
    Math.max(plan.viewportHeight, wh, plan.halfHeight),
  );

  const saved = snapshotGLState(gl);
  const savedViewport = saved.viewport || [0, 0, plan.viewportWidth, plan.viewportHeight];
  const acquiredHandles = new Set();
  const state = { drawCalls: 0 };

  const acquireTracked = (w, h) => {
    const handle = pool.acquire({ width: w, height: h, needDepth: false });
    acquiredHandles.add(handle);
    result.acquired += 1;
    if (result.acquired - result.released > result.peakInUse) {
      result.peakInUse = result.acquired - result.released;
    }
    return handle;
  };

  const releaseTracked = (handle) => {
    try {
      pool.release(handle);
      result.released += 1;
    } catch {
      // pool may have been resized/disposed externally
    }
    acquiredHandles.delete(handle);
  };

  try {
    const programs = options.programs || createCompositePrograms(gl);
    if (!programs) throw new Error('runBackdropPass: composite programs are unavailable');
    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
    const textureTarget = enumOf(gl, 'TEXTURE_2D');
    const texture0 = enumOf(gl, 'TEXTURE0');
    const triStripEnum = enumOf(gl, 'TRIANGLE_STRIP');
    const scissorTestEnum = enumOf(gl, 'SCISSOR_TEST');
    const stencilTestEnum = enumOf(gl, 'STENCIL_TEST');
    const depthTestEnum = enumOf(gl, 'DEPTH_TEST');
    const blendEnum = enumOf(gl, 'BLEND');
    const colorBufferBitEnum = enumOf(gl, 'COLOR_BUFFER_BIT');
    const nearestEnum = enumOf(gl, 'NEAREST');
    const funcAddEnum = enumOf(gl, 'FUNC_ADD');
    const oneEnum = enumOf(gl, 'ONE');
    const oneMinusSrcAlphaEnum = enumOf(gl, 'ONE_MINUS_SRC_ALPHA');

    const disablePassCaps = () => {
      callIf(gl, 'disable', scissorTestEnum);
      callIf(gl, 'disable', stencilTestEnum);
      callIf(gl, 'disable', depthTestEnum);
      callIf(gl, 'disable', blendEnum);
    };

    const bindInput = (unit, tex) => {
      callIf(gl, 'activeTexture', texture0 + unit);
      callIf(gl, 'bindTexture', textureTarget, tex);
    };

    const drawPassTo = (programKey, dstHandle, dstW, dstH, srcTex, uniforms) => {
      callIf(gl, 'bindFramebuffer', drawTarget, dstHandle.framebuffer);
      callIf(gl, 'viewport', 0, 0, dstW, dstH);
      disablePassCaps();
      callIf(gl, 'useProgram', programs[programKey]);
      bindInput(0, srcTex);
      setUniform1i(gl, programs, programKey, 'u_texture', 0);
      setUniform4f(gl, programs, programKey, 'u_uvRect', uniforms.uvRect);
      if (uniforms.uvClamp) setUniform4f(gl, programs, programKey, 'u_uvClamp', uniforms.uvClamp);
      if (uniforms.texelSize) {
        setUniform2f(gl, programs, programKey, 'u_texelSize', uniforms.texelSize[0], uniforms.texelSize[1]);
      }
      if (uniforms.offset !== undefined) setUniform1f(gl, programs, programKey, 'u_offset', uniforms.offset);
      if (uniforms.premultiply !== undefined) {
        // 0 is the GLSL-default premultiplied branch (backdrop copy): safe
        // even if dropped. 1 (verbatim straight, non-backdrop callers) is
        // non-default and must be proven landed before the draw.
        if (uniforms.premultiply === 1) {
          setUniform1iRequired(gl, programs, programKey, 'u_premultiply', 1);
        } else {
          setUniform1i(gl, programs, programKey, 'u_premultiply', uniforms.premultiply);
        }
      }
      if (uniforms.weights) {
        setUniform1fv(gl, programs, programKey, 'u_weights', uniforms.weights);
        setUniform1i(gl, programs, programKey, 'u_radius', uniforms.radius);
        setUniform2f(gl, programs, programKey, 'u_step', uniforms.step[0], uniforms.step[1]);
      }
      callIf(gl, 'drawArrays', triStripEnum, 0, 4);
      state.drawCalls += 1;
    };

    const shareCache = options.shareCache && typeof options.shareCache === 'object' ? options.shareCache : null;
    const shareEnabled = Boolean(shareCache) && Boolean(sourceTexture) && plan.blurPx > 0 && plan.passes.length > 0;
    const shareKey = shareEnabled ? sharedBackdropKey(plan) : null;
    const sharedEntry = shareKey
      ? shareCache.find((entry) => entry.key === shareKey && entry.source === sourceTexture)
      : null;
    // M854 (BLURREGIONS): only a shared chain (shareCache producer/reuse keyed by
    // sharedBackdropKey) needs the full-viewport frame. Every non-shared pass —
    // including the single-panel segment hot path — keeps `plan`, whose windowRect is
    // the clamped item rect expanded by the kernel reach and clipped to the viewport,
    // so its downsample/blur passes stay panel-sized while sourceUvRect /
    // windowUvClamp / composite u_window still map page pixels to the same source
    // texels as the full-viewport frame.
    const sharedFramePlan = shareEnabled
      ? backdropFilterPassPlan({
        rect: [0, 0, plan.viewportWidth, plan.viewportHeight],
        blurPx: plan.blurPx,
        viewportWidth: plan.viewportWidth,
        viewportHeight: plan.viewportHeight,
        levels: plan.levels,
        algorithm: plan.algorithm,
        kawaseEquivalentSigma: plan.kawaseEquivalentSigma === true,
      })
      : null;
    const chainPlan = sharedFramePlan || plan;
    let working;
    if (sourceTexture) {
      working = {
        texture: sourceTexture,
        uvRect: sharedFramePlan ? sharedFramePlan.sourceUvRect.slice() : plan.sourceUvRect.slice(),
        logicalW: sharedFramePlan ? sharedFramePlan.viewportWidth : plan.viewportWidth,
        logicalH: sharedFramePlan ? sharedFramePlan.viewportHeight : plan.viewportHeight,
      };
    } else {
      const snapHandle = acquireTracked(ww, wh);
      // Page -> saved framebuffer window coordinates (GL bottom-left origin):
      // windowX = vx + pageX, windowY = vy + vh - pageY. For a full-screen viewport this is
      // [wx, vh - (wy + wh)]; for a negative-offset layer viewport it is [vx + wx, vy + vh - (wy + wh)].
      const srcX0 = savedViewport[0] + wx;
      const srcY0 = savedViewport[1] + savedViewport[3] - (wy + wh);
      let boundsX0 = savedViewport[0];
      let boundsY0 = savedViewport[1];
      let boundsX1 = savedViewport[0] + savedViewport[2];
      let boundsY1 = savedViewport[1] + savedViewport[3];
      if (options.sourceBounds !== undefined && options.sourceBounds !== null) {
        const sb = options.sourceBounds;
        if (!Array.isArray(sb) && !ArrayBuffer.isView(sb)) {
          throw new TypeError('runBackdropPass: sourceBounds must be [x0, y0, x1, y1]');
        }
        if (sb.length < 4) {
          throw new RangeError('runBackdropPass: sourceBounds must have 4 entries [x0, y0, x1, y1]');
        }
        boundsX0 = Number(sb[0]);
        boundsY0 = Number(sb[1]);
        boundsX1 = Number(sb[2]);
        boundsY1 = Number(sb[3]);
      } else if (options.sourceWidth !== undefined || options.sourceHeight !== undefined) {
        boundsX0 = 0;
        boundsY0 = 0;
        boundsX1 = options.sourceWidth !== undefined ? Number(options.sourceWidth) : savedViewport[2];
        boundsY1 = options.sourceHeight !== undefined ? Number(options.sourceHeight) : savedViewport[3];
      }
      if (![boundsX0, boundsY0, boundsX1, boundsY1].every(Number.isFinite)) {
        throw new RangeError('runBackdropPass: sourceBounds/sourceWidth/sourceHeight must be finite numbers');
      }
      const copyX0 = Math.max(srcX0, boundsX0);
      const copyY0 = Math.max(srcY0, boundsY0);
      const copyX1 = Math.min(srcX0 + ww, boundsX1);
      const copyY1 = Math.min(srcY0 + wh, boundsY1);
      const copyW = Math.max(0, copyX1 - copyX0);
      const copyH = Math.max(0, copyY1 - copyY0);
      const dstX = copyX0 - srcX0;
      const dstY = copyY0 - srcY0;
      result.snapshot = {
        framebuffer: snapHandle.framebuffer,
        texture: snapHandle.texture,
        width: ww,
        height: wh,
        textureWidth: snapHandle.width,
        textureHeight: snapHandle.height,
        sourceX: srcX0,
        sourceY: srcY0,
        sourceBounds: [boundsX0, boundsY0, boundsX1, boundsY1],
        copyX: copyX0,
        copyY: copyY0,
        copyWidth: copyW,
        copyHeight: copyH,
        dstX,
        dstY,
        clipped: copyW !== ww || copyH !== wh,
      };
      // Pooled snapshot textures may still hold pixels from a previous owner: clear the whole
      // color attachment to transparent so clipped / unwritten window pixels are transparent
      // (never stale pool content). SCISSOR_TEST must be off for the clear and is restored by
      // restoreGLState in the outer finally; clearColor is captured/restored the same way.
      callIf(gl, 'bindFramebuffer', drawTarget, snapHandle.framebuffer);
      callIf(gl, 'disable', scissorTestEnum);
      if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
      callIf(gl, 'clear', colorBufferBitEnum);
      const canCopy = typeof gl.copyTexSubImage2D === 'function';
      const canBlit = typeof gl.blitFramebuffer === 'function';
      if (!canCopy && !canBlit) {
        throw new Error('runBackdropPass: gl.copyTexSubImage2D or gl.blitFramebuffer is required for framebuffer snapshots');
      }
      if (copyW > 0 && copyH > 0) {
        // Live-canvas ordering (M746, from M731 P0 / M733 P1 / M735 B1): the backdrop source is
        // usually the shared live WebGL2 canvas the game just painted this tick (default
        // framebuffer). Issue flush() so the game pass is submitted before the snapshot copy
        // reads the drawing buffer; the per-item sequential snapshot already reads the target
        // after earlier items composited, so no cross-frame stale capture is possible here.
        callIf(gl, 'flush');
        result.snapshotFlushed = true;
        // Copy from the caller's DRAW framebuffer (explicit null for the default framebuffer).
        // READ_FRAMEBUFFER must never be the snapshot FBO: its color attachment is the copy target
        // texture, which would form a WebGL2 feedback loop (INVALID_OPERATION).
        if (canCopy) {
          callIf(gl, 'bindFramebuffer', readTarget, saved.drawFb || null);
          callIf(gl, 'activeTexture', texture0);
          callIf(gl, 'bindTexture', textureTarget, snapHandle.texture);
          gl.copyTexSubImage2D(textureTarget, 0, dstX, dstY, copyX0, copyY0, copyW, copyH);
          callIf(gl, 'bindTexture', textureTarget, null);
        } else {
          callIf(gl, 'bindFramebuffer', readTarget, saved.drawFb || null);
          callIf(gl, 'bindFramebuffer', drawTarget, snapHandle.framebuffer);
          // SCISSOR_TEST applies to blit destination window coordinates; a caller scissor box
          // (e.g. leftover element clip) would discard the snapshot. Disabled for the blit and
          // restored by restoreGLState in the outer finally.
          callIf(gl, 'disable', scissorTestEnum);
          gl.blitFramebuffer(
            copyX0,
            copyY0,
            copyX0 + copyW,
            copyY0 + copyH,
            dstX,
            dstY,
            dstX + copyW,
            dstY + copyH,
            colorBufferBitEnum,
            nearestEnum,
          );
        }
      }
      working = {
        handle: snapHandle,
        texture: snapHandle.texture,
        // Window-local UV (0..1) maps linearly to snapshot texels [0, ww) x [0, wh): texel
        // (w, h) is always window pixel (w, h), because copyTexSubImage2D places the clipped
        // copy at (dstX, dstY) = (copyX0 - srcX0, copyY0 - srcY0) and the cleared transparent
        // texels represent the clipped-out window border.
        uvRect: [0, 0, ww / snapHandle.width, wh / snapHandle.height],
        logicalW: ww,
        logicalH: wh,
      };
    }

    let chainPremultiplied = false;
    if (sharedEntry) {
      working = {
        handle: sharedEntry.handle,
        texture: sharedEntry.handle.texture,
        uvRect: sharedEntry.uvRect.slice(),
        logicalW: sharedEntry.logicalW,
        logicalH: sharedEntry.logicalH,
      };
      chainPremultiplied = true;
      result.premultipliedAlpha = true;
      result.sharedBackdropReused = true;
    } else {
    const chainPasses = chainPlan.passes;
    let weightsCache = null;
    let weightsRadiusCache = 0;
    const uvWindow = chainPlan.windowUvClamp;
    const uvScratch = [0, 0, 0, 0];
    const texelScratch = [0, 0];
    const drawUniforms = {};
    for (let pi = 0; pi < chainPasses.length; pi += 1) {
      const step = chainPasses[pi];
      const dst = acquireTracked(step.width, step.height);
      const kind = step.kind;
      let programKey;
      let uvClamp = null;
      let texelSize = null;
      let offset;
      let premultiply;
      let weights = null;
      let kernelRadius = 0;
      let stepPair = null;
      const curUv = working.uvRect;
      uvScratch[0] = curUv[0];
      uvScratch[1] = curUv[1];
      uvScratch[2] = curUv[2];
      uvScratch[3] = curUv[3];
      if (kind === 'copy') {
        programKey = 'copy';
        premultiply = 0;
      } else if (kind === 'gaussianH' || kind === 'gaussianV') {
        let weightsUpload;
        if (kind === 'gaussianV' && weightsCache !== null) {
          weightsUpload = weightsCache;
          kernelRadius = weightsRadiusCache;
        } else {
          const sigma = chainPlan.blurPx / 2;
          const radiusCap = Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.ceil(sigma * 3));
          weightsUpload = buildSeparableKernelUpload(sigma, radiusCap);
          kernelRadius = Math.min(MAX_GAUSSIAN_KERNEL_RADIUS, Math.max(1, (weightsUpload.length - 1) >> 1));
          if (kind === 'gaussianH') {
            weightsCache = weightsUpload;
            weightsRadiusCache = kernelRadius;
          }
        }
        programKey = kind;
        uvClamp = uvWindow;
        texelScratch[0] = 1 / Math.max(1, working.logicalW);
        texelScratch[1] = 1 / Math.max(1, working.logicalH);
        texelSize = texelScratch;
        weights = weightsUpload;
        stepPair = kind === 'gaussianH' ? GAUSSIAN_STEP_H_CONST : GAUSSIAN_STEP_V_CONST;
      } else {
        programKey = kind === 'down' ? 'down' : 'up';
        uvClamp = uvWindow;
        texelScratch[0] = 1 / Math.max(1, working.logicalW);
        texelScratch[1] = 1 / Math.max(1, working.logicalH);
        texelSize = texelScratch;
        offset = step.offset;
      }
      drawUniforms.uvRect = uvScratch;
      drawUniforms.uvClamp = uvClamp;
      drawUniforms.texelSize = texelSize;
      drawUniforms.offset = offset;
      drawUniforms.premultiply = premultiply;
      drawUniforms.weights = weights;
      drawUniforms.radius = kernelRadius;
      drawUniforms.step = stepPair;
      drawPassTo(programKey, dst, step.width, step.height, working.texture, drawUniforms);
      if (kind === 'copy') {
        chainPremultiplied = true;
        result.premultipliedAlpha = true;
      }
      result.passCount += 1;
      result.passes.push({
        kind,
        passType: kind === 'copy' ? (sourceTexture ? 'snapshot-downsample' : 'window-snapshot') : step.passType,
        width: step.width,
        height: step.height,
        target: dst,
      });
      const consumedHandle = working.handle || null;
      const srcW = dst.width;
      const srcH = dst.height;
      const nextW = step.width;
      const nextH = step.height;
      working.handle = dst;
      working.texture = dst.texture;
      if (!working.uvRect) working.uvRect = [0, 0, 0, 0];
      working.uvRect[0] = 0;
      working.uvRect[1] = 0;
      working.uvRect[2] = nextW / srcW;
      working.uvRect[3] = nextH / srcH;
      working.logicalW = nextW;
      working.logicalH = nextH;
      if (earlyRelease && consumedHandle) releaseTracked(consumedHandle);
    }
    if (shareKey && working.handle && sharedFramePlan && sharedFramePlan.passes.length > 0) {
      acquiredHandles.delete(working.handle);
      shareCache.push({
        key: shareKey,
        source: sourceTexture,
        handle: working.handle,
        uvRect: working.uvRect.slice(),
        logicalW: working.logicalW,
        logicalH: working.logicalH,
      });
      result.sharedBackdrop = true;
      result.sharedHandle = working.handle;
    }
    }

    const targetFramebuffer = options.targetFramebuffer !== undefined
      ? options.targetFramebuffer
      : (saved.drawFb || null);
    const [crx, cry, crw, crh] = plan.clampedRect;
    let compViewport;
    let compQuadRect;
    if (targetFramebuffer) {
      let tv;
      if (options.targetViewport !== undefined && options.targetViewport !== null) {
        const rawTv = options.targetViewport;
        if (Array.isArray(rawTv) || ArrayBuffer.isView(rawTv)) {
          if (rawTv.length < 4) throw new RangeError('runBackdropPass: targetViewport must have 4 entries [x, y, width, height]');
          tv = [Number(rawTv[0]), Number(rawTv[1]), Number(rawTv[2]), Number(rawTv[3])];
        } else if (typeof rawTv === 'object') {
          tv = [
            Number(rawTv.x !== undefined ? rawTv.x : 0),
            Number(rawTv.y !== undefined ? rawTv.y : 0),
            rawTv.width !== undefined ? Number(rawTv.width) : plan.viewportWidth,
            rawTv.height !== undefined ? Number(rawTv.height) : plan.viewportHeight,
          ];
        } else {
          throw new TypeError('runBackdropPass: targetViewport must be [x, y, width, height] or { x, y, width, height }');
        }
        if (!tv.every(Number.isFinite)) {
          throw new RangeError(`runBackdropPass: targetViewport must be finite, got [${tv.join(', ')}]`);
        }
      } else if (saved.drawFb === targetFramebuffer && saved.viewport) tv = saved.viewport.slice();
      else tv = [0, 0, plan.viewportWidth, plan.viewportHeight];
      const originX = options.targetOriginX !== undefined && options.targetOriginX !== null ? Number(options.targetOriginX) : 0;
      const originY = options.targetOriginY !== undefined && options.targetOriginY !== null ? Number(options.targetOriginY) : 0;
      if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
        throw new RangeError(`runBackdropPass: targetOriginX/targetOriginY must be finite, got ${String(options.targetOriginX)}/${String(options.targetOriginY)}`);
      }
      compViewport = [
        tv[0] + crx - originX,
        tv[1] + tv[3] - (cry - originY) - crh,
        crw,
        crh,
      ];
      compQuadRect = [crx, cry, crw, crh];
      callIf(gl, 'bindFramebuffer', drawTarget, targetFramebuffer);
    } else {
      // Default framebuffer: draw over the whole saved viewport. The quad spans page coordinates
      // [0, 0, viewport.width, viewport.height] (page origin is the viewport's top-left, not the
      // window origin; a non-zero viewport origin only shifts where the viewport rasterizes).
      compViewport = [savedViewport[0], savedViewport[1], savedViewport[2], savedViewport[3]];
      compQuadRect = [0, 0, savedViewport[2], savedViewport[3]];
      callIf(gl, 'bindFramebuffer', drawTarget, null);
    }
    callIf(gl, 'viewport', compViewport[0], compViewport[1], compViewport[2], compViewport[3]);
    disablePassCaps();
    callIf(gl, 'enable', blendEnum);
    if (typeof gl.blendEquationSeparate === 'function') {
      gl.blendEquationSeparate(funcAddEnum, funcAddEnum);
    } else if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(funcAddEnum);
    }
    if (typeof gl.blendFuncSeparate === 'function') {
      gl.blendFuncSeparate(oneEnum, oneMinusSrcAlphaEnum, oneEnum, oneMinusSrcAlphaEnum);
    } else if (typeof gl.blendFunc === 'function') {
      gl.blendFunc(oneEnum, oneMinusSrcAlphaEnum);
    }
    callIf(gl, 'useProgram', programs.composite);
    bindInput(0, working.texture);
    setUniform1i(gl, programs, 'composite', 'u_texture', 0);
    setUniform4f(gl, programs, 'composite', 'u_uvRect', working.uvRect);
    setUniform4f(gl, programs, 'composite', 'u_quadRect', compQuadRect);
    setUniform4f(gl, programs, 'composite', 'u_rect', plan.clampedRect);
    setUniform4f(gl, programs, 'composite', 'u_shapeRect', plan.shapeRect);
    setUniform4f(gl, programs, 'composite', 'u_window', sharedFramePlan
      ? [0, 0, plan.viewportWidth, plan.viewportHeight]
      : plan.windowRect);
    setUniform4f(gl, programs, 'composite', 'u_radius', plan.radii);
    setUniform4f(gl, programs, 'composite', 'u_radiusY', plan.verticalRadii);
    setUniform4f(gl, programs, 'composite', 'u_tintColor', result.tintColor);
    setUniform1f(gl, programs, 'composite', 'u_opacity', opacity);
    // M1263: blurred chain output is premultiplied (consume-as-is upload);
    // blur(0) skips the copy pass so the composite premultiplies each straight
    // texel itself (the u_premultiplyBg = 0 GLSL default). Only the
    // non-default consume-as-is upload is fail-closed; the default-branch
    // upload is safe even if dropped (see setUniform1iRequired).
    if (chainPremultiplied) {
      setUniform1iRequired(gl, programs, 'composite', 'u_premultiplyBg', 1);
    } else {
      setUniform1i(gl, programs, 'composite', 'u_premultiplyBg', 0);
    }
    result.bgPremultipliedByComposite = !chainPremultiplied;
    result.premultipliedAlpha = true;
    // M769/M1476 clip-mask uniforms (rounded-rect default: type 0 + zeroed data
    // keeps the pre-existing composite behavior byte-identical). Polygon
    // points live in the RGBA32F mask-point data texture (1 texel per vertex,
    // [x, y, 0, 0]) sampled with texelFetch; the old 64-vec2 uniform array
    // (and its 64-point cap) is gone. Non-polygon masks keep maskPointCount 0
    // so the polygon branch never runs.
    let maskUpload = null;
    {
      const mask = plan.mask || null;
      const maskType = plan.maskType === 'polygon' ? 1
        : plan.maskType === 'inset' ? 2
          : plan.maskType === 'circle' ? 3
            : plan.maskType === 'ellipse' ? 4 : 0;
      let maskData = [0, 0, 0, 0];
      let maskRadii = [0, 0, 0, 0];
      let maskVerticalRadii = [0, 0, 0, 0];
      let maskFillRule = 0;
      let maskPointCount = 0;
      let maskTexWidth = 1;
      if (maskType === 1 && mask) {
        maskFillRule = mask.fillRule === 'evenodd' ? 1 : 0;
        maskPointCount = mask.points.length;
        maskUpload = ensureMaskPointsTexture(gl, mask.points);
        if (maskUpload) maskTexWidth = maskUpload.width;
      } else if (maskType === 2 && mask) {
        maskData = mask.rect.slice();
        maskRadii = mask.round ? mask.round.radii.slice() : [0, 0, 0, 0];
        // Elliptical corners: upload the vertical quad; uniform corners leave
        // zeros and the shader mirrors u_maskRadii (compare detects it).
        if (mask.round && mask.round.verticalRadii) {
          maskVerticalRadii = mask.round.verticalRadii.slice();
        } else {
          maskVerticalRadii = maskRadii.slice();
        }
      } else if (maskType === 3 && mask) {
        maskData = [mask.center[0], mask.center[1], mask.radius, 0];
      } else if (maskType === 4 && mask) {
        maskData = [mask.center[0], mask.center[1], mask.radiusX, mask.radiusY];
      }
      setUniform1i(gl, programs, 'composite', 'u_maskType', maskType);
      setUniform4f(gl, programs, 'composite', 'u_maskData', maskData);
      setUniform4f(gl, programs, 'composite', 'u_maskRadii', maskRadii);
      setUniform4f(gl, programs, 'composite', 'u_maskVerticalRadii', maskVerticalRadii);
      setUniform1i(gl, programs, 'composite', 'u_maskFillRule', maskFillRule);
      setUniform1i(gl, programs, 'composite', 'u_maskPointCount', maskPointCount);
      setUniform1i(gl, programs, 'composite', 'u_maskPointsTex', MASK_POINT_TEXTURE_UNIT);
      setUniform1i(gl, programs, 'composite', 'u_maskTexWidth', maskTexWidth);
      result.mask = mask;
      result.maskType = plan.maskType;
    }
    // Bind the mask-point texture (or null for non-polygon masks, so the
    // always-active u_maskPointsTex sampler can never alias a host texture /
    // draw-target attachment) on the dedicated unit for the draw, then restore
    // the prior binding and active unit exactly.
    {
      const maskUnit = texture0 + MASK_POINT_TEXTURE_UNIT;
      callIf(gl, 'activeTexture', maskUnit);
      const prevMaskBinding = readTrackedTextureBinding(gl, maskUnit);
      callIf(gl, 'bindTexture', textureTarget, maskUpload ? maskUpload.texture : null);
      try {
        callIf(gl, 'drawArrays', triStripEnum, 0, 4);
        state.drawCalls += 1;
      } finally {
        callIf(gl, 'activeTexture', maskUnit);
        callIf(gl, 'bindTexture', textureTarget, prevMaskBinding);
        callIf(gl, 'activeTexture', texture0);
      }
    }
    result.passCount += 1;
    result.passes.push({
      kind: 'composite',
      passType: 'rounded-backdrop-composite',
      width: crw,
      height: crh,
      target: targetFramebuffer || 'default-framebuffer',
    });
    result.drawCalls = state.drawCalls;
    result.compositeViewport = compViewport;
    result.compositeQuadRect = compQuadRect;
    result.targetFramebuffer = targetFramebuffer;
    return result;
  } finally {
    for (const handle of Array.from(acquiredHandles)) {
      releaseTracked(handle);
    }
    restoreGLState(gl, saved);
  }
}

/**
 * JS reference for SHADOW_FRAGMENT: premultiplied shadow output for a source
 * alpha sample. `color` is NON-premultiplied RGBA (0..1); alpha is clamped
 * after scaling (mirrors the shader's clamp on both factors).
 */
export function computeDropShadowComposite({ alpha = 0, color = [0, 0, 0, 1], shadowAlpha = 1 } = {}) {
  const channel = (value, label) => {
    const n = strictFiniteNumber(value);
    if (!Number.isFinite(n)) throw new RangeError(`computeDropShadowComposite: ${label} must be finite, got ${String(value)}`);
    return n;
  };
  const a = clamp01(channel(alpha, 'alpha')) * clamp01(channel(shadowAlpha, 'shadowAlpha'));
  return [
    channel(color[0], 'color[0]') * a,
    channel(color[1], 'color[1]') * a,
    channel(color[2], 'color[2]') * a,
    a,
  ];
}
