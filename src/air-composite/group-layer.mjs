import { createCompositePrograms, MAX_MASK_POINTS, normalizeRadii, shaderSources } from './blur.mjs';
import { buildFilterMatrix, isIdentityColorMatrix } from './filters.mjs';
import {
  resolveValueCoreAdapter,
  ValueCoreAdapterError,
  VALUE_CORE_ADAPTER_ERROR,
} from '../air-style/value-core-adapter.mjs';
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  snapshotLayerCompositorGLState as snapshotState,
  readTrackedViewport,
  readTrackedDrawFramebuffer,
  readTrackedReadFramebuffer,
  readTrackedCurrentProgram,
  readTrackedClearColor,
  readTrackedCapEnabled,
  readTrackedMaxTextureSize,
} from './gl-state-tracker.mjs';

const GL_FALLBACK = Object.freeze({
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  VIEWPORT: 0x0ba2,
  COLOR_BUFFER_BIT: 0x4000,
  DEPTH_BUFFER_BIT: 0x0100,
  STENCIL_BUFFER_BIT: 0x0400,
  COLOR_CLEAR_VALUE: 0x0c22,
  TRIANGLE_STRIP: 0x0005,
  BLEND: 0x0be2,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  SCISSOR_BOX: 0x0c10,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  ONE: 1,
  ZERO: 0,
  FUNC_ADD: 0x8006,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ACTIVE_TEXTURE: 0x84e0,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  SRC_COLOR: 0x0300,
  ONE_MINUS_SRC_COLOR: 0x0301,
  DST_ALPHA: 0x0304,
  ONE_MINUS_DST_ALPHA: 0x0305,
  DST_COLOR: 0x0306,
  ONE_MINUS_DST_COLOR: 0x0307,
  SRC_ALPHA_SATURATE: 0x0308,
  CONSTANT_COLOR: 0x8001,
  ONE_MINUS_CONSTANT_COLOR: 0x8002,
  CONSTANT_ALPHA: 0x8003,
  ONE_MINUS_CONSTANT_ALPHA: 0x8004,
  FUNC_SUBTRACT: 0x800a,
  FUNC_REVERSE_SUBTRACT: 0x800b,
  MIN: 0x8007,
  MAX: 0x8008,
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

function callIf(gl, method, a, b, c, d, e) {
  const fn = gl[method];
  if (typeof fn !== 'function') return undefined;
  switch (arguments.length) {
    case 2: return fn.call(gl);
    case 3: return fn.call(gl, a);
    case 4: return fn.call(gl, a, b);
    case 5: return fn.call(gl, a, b, c);
    case 6: return fn.call(gl, a, b, c, d);
    case 7: return fn.call(gl, a, b, c, d, e);
    default: return fn.apply(gl, Array.prototype.slice.call(arguments, 2));
  }
}

function drainGlError(gl) {
  if (typeof gl.getError !== 'function') return 0;
  let code = 0;
  try {
    code = gl.getError() || 0;
  } catch (err) {
    const error = new RenderContractError([{ index: null, nodeId: null, field: 'gl-state', reason: `gl.getError threw: ${err && err.message ? err.message : String(err)}`, valueSummary: null }], 1);
    error.cause = err;
    throw error;
  }
  return code;
}

function assertNoGlError(gl, context) {
  const code = drainGlError(gl);
  if (code !== 0) {
    throw new Error(`drawCompositeQuad: GL error 0x${code.toString(16)} during ${context}`);
  }
}

export const IDENTITY_MATRIX_2D = Object.freeze([1, 0, 0, 1, 0, 0]);

const EMPTY_LIST = Object.freeze([]);
const EMPTY_OUTSETS = Object.freeze([]);
const ZERO_RADII = Object.freeze([0, 0, 0, 0]);
const ZERO_PAIR = Object.freeze([0, 0]);
const EMPTY_OPTS = Object.freeze({});
const BOX_SHADOW_OPTS = Object.freeze({ boxShadow: true });
const RESTORE_CAP_NAMES = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']);

function finiteMatrixElement(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new RangeError('normalizeMatrix2D: non-finite matrix element');
  return n;
}

export function normalizeMatrix2D(matrix) {
  if (matrix === undefined || matrix === null) return Array.from(IDENTITY_MATRIX_2D);
  if (Array.isArray(matrix) || ArrayBuffer.isView(matrix)) {
    if (matrix.length === 6) {
      return [
        finiteMatrixElement(matrix[0]), finiteMatrixElement(matrix[1]),
        finiteMatrixElement(matrix[2]), finiteMatrixElement(matrix[3]),
        finiteMatrixElement(matrix[4]), finiteMatrixElement(matrix[5]),
      ];
    }
    if (matrix.length === 16) {
      return [
        finiteMatrixElement(matrix[0]), finiteMatrixElement(matrix[1]),
        finiteMatrixElement(matrix[4]), finiteMatrixElement(matrix[5]),
        finiteMatrixElement(matrix[12]), finiteMatrixElement(matrix[13]),
      ];
    }
    if (matrix.length === 9) {
      return [
        finiteMatrixElement(matrix[0]), finiteMatrixElement(matrix[1]),
        finiteMatrixElement(matrix[3]), finiteMatrixElement(matrix[4]),
        finiteMatrixElement(matrix[6]), finiteMatrixElement(matrix[7]),
      ];
    }
  }
  if (matrix && typeof matrix === 'object') {
    if (Array.isArray(matrix.values) || ArrayBuffer.isView(matrix.values)) return normalizeMatrix2D(matrix.values);
    if (matrix.a !== undefined) {
      return [
        finiteMatrixElement(matrix.a), finiteMatrixElement(matrix.b), finiteMatrixElement(matrix.c),
        finiteMatrixElement(matrix.d),
        finiteMatrixElement(matrix.tx !== undefined ? matrix.tx : matrix.e),
        finiteMatrixElement(matrix.ty !== undefined ? matrix.ty : matrix.f),
      ];
    }
  }
  throw new TypeError('normalizeMatrix2D: expected 6-element affine matrix [a, b, c, d, tx, ty]');
}

export function multiplyAffine2D(m, n) {
  return [
    m[0] * n[0] + m[2] * n[1],
    m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3],
    m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4],
    m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}

function invertAffine2D(m) {
  const a = m[0]; const b = m[1]; const c = m[2]; const d = m[3]; const tx = m[4]; const ty = m[5];
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;
  return [
    d * invDet,
    -b * invDet,
    -c * invDet,
    a * invDet,
    (c * ty - d * tx) * invDet,
    (b * tx - a * ty) * invDet,
  ];
}

function transformRectAABB(rect, matrix) {
  const a = matrix[0];
  const b = matrix[1];
  const c = matrix[2];
  const d = matrix[3];
  const tx = matrix[4];
  const ty = matrix[5];
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = rect.x + rect.width;
  const y1 = rect.y + rect.height;
  const qx0 = a * x0 + c * y0 + tx;
  const qy0 = b * x0 + d * y0 + ty;
  const qx1 = a * x1 + c * y0 + tx;
  const qy1 = b * x1 + d * y0 + ty;
  const qx2 = a * x0 + c * y1 + tx;
  const qy2 = b * x0 + d * y1 + ty;
  const qx3 = a * x1 + c * y1 + tx;
  const qy3 = b * x1 + d * y1 + ty;
  const minX = Math.min(qx0, qx1, qx2, qx3);
  const maxX = Math.max(qx0, qx1, qx2, qx3);
  const minY = Math.min(qy0, qy1, qy2, qy3);
  const maxY = Math.max(qy0, qy1, qy2, qy3);
  if (!Number.isFinite(minX) || !Number.isFinite(minY) || !Number.isFinite(maxX) || !Number.isFinite(maxY)) return null;
  return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
}

const SUPPORTED_BLEND_ALIASES = Object.freeze(Object.assign(Object.create(null), {
  'premult-over': 'premult-over',
  premultiplied: 'premult-over',
  premult: 'premult-over',
  over: 'premult-over',
  normal: 'premult-over',
  'premult-accumulate': 'premult-over',
  accumulate: 'premult-over',
  'straight-alpha': 'straight-alpha',
  straight: 'straight-alpha',
  'src-alpha': 'straight-alpha',
  'plus-lighter': 'plus-lighter',
  pluslighter: 'plus-lighter',
  none: 'none',
  disabled: 'none',
  off: 'none',
}));

export const LINEAR_BLEND_ID_BY_MODE = Object.freeze(Object.assign(Object.create(null), {
  normal: 0,
  multiply: 1,
  screen: 2,
  overlay: 3,
  darken: 4,
  lighten: 5,
  'color-dodge': 6,
  'color-burn': 7,
  'hard-light': 8,
  'soft-light': 9,
  difference: 10,
  exclusion: 11,
  hue: 12,
  saturation: 13,
  color: 14,
  luminosity: 15,
}));

export const LINEAR_BLEND_MODES = Object.freeze(Object.keys(LINEAR_BLEND_ID_BY_MODE).slice(1));

const CSS_BLEND_MODES = new Set(Object.keys(LINEAR_BLEND_ID_BY_MODE));

function finiteChannelStrict(value, label) {
  const n = typeof value === 'number' ? value : NaN;
  if (!Number.isFinite(n)) throw new RangeError(`${label} must be finite, got ${String(value)}`);
  return n;
}

function readBlendChannelTriple(value, label) {
  if (value === undefined || value === null) {
    throw new TypeError(`computeCssBlendColor: ${label} is required and must have 3 finite channels`);
  }
  if (typeof value === 'number' || typeof value === 'string') {
    throw new TypeError(`computeCssBlendColor: ${label} must be an array of 3 finite channels`);
  }
  const c0 = value[0];
  const c1 = value[1];
  const c2 = value[2];
  if (c0 === undefined || c1 === undefined || c2 === undefined) {
    throw new RangeError(`computeCssBlendColor: ${label} must have 3 channels`);
  }
  return [
    finiteChannelStrict(c0, `computeCssBlendColor: ${label}[0]`),
    finiteChannelStrict(c1, `computeCssBlendColor: ${label}[1]`),
    finiteChannelStrict(c2, `computeCssBlendColor: ${label}[2]`),
  ];
}

export function computeCssBlendColor(backdrop, source, mode) {
  const key = String(mode === undefined || mode === null ? 'normal' : mode).trim().toLowerCase();
  const cb = readBlendChannelTriple(backdrop, 'backdrop');
  const cs2 = readBlendChannelTriple(source, 'source');
  switch (key) {
    case 'multiply': return [cb[0] * cs2[0], cb[1] * cs2[1], cb[2] * cs2[2]];
    case 'screen': return [1 - (1 - cb[0]) * (1 - cs2[0]), 1 - (1 - cb[1]) * (1 - cs2[1]), 1 - (1 - cb[2]) * (1 - cs2[2])];
    case 'overlay': return cb.map((v, i) => (v <= 0.5 ? 2 * v * cs2[i] : 1 - 2 * (1 - v) * (1 - cs2[i])));
    case 'darken': return [Math.min(cb[0], cs2[0]), Math.min(cb[1], cs2[1]), Math.min(cb[2], cs2[2])];
    case 'lighten': return [Math.max(cb[0], cs2[0]), Math.max(cb[1], cs2[1]), Math.max(cb[2], cs2[2])];
    case 'color-dodge': return cb.map((v, i) => (v <= 0 ? 0 : (cs2[i] >= 1 ? 1 : Math.min(1, v / (1 - cs2[i])))));
    case 'color-burn': return cb.map((v, i) => (v >= 1 ? 1 : (cs2[i] <= 0 ? 0 : 1 - Math.min(1, (1 - v) / cs2[i]))));
    case 'hard-light': return cs2.map((v2, i) => (v2 <= 0.5 ? 2 * cb[i] * v2 : 1 - 2 * (1 - cb[i]) * (1 - v2)));
    case 'soft-light': return cb.map((v, i) => {
      const d = v <= 0.25 ? ((16 * v - 12) * v + 4) * v : Math.sqrt(Math.max(0, v));
      return cs2[i] <= 0.5 ? v - (1 - 2 * cs2[i]) * v * (1 - v) : v + (2 * cs2[i] - 1) * (d - v);
    });
    case 'difference': return [Math.abs(cb[0] - cs2[0]), Math.abs(cb[1] - cs2[1]), Math.abs(cb[2] - cs2[2])];
    case 'exclusion': return cb.map((v, i) => v + cs2[i] - 2 * v * cs2[i]);
    case 'hue': case 'saturation': case 'color': case 'luminosity': {
      const lum = (c) => 0.3 * c[0] + 0.59 * c[1] + 0.11 * c[2];
      const sat = (c) => Math.max(...c) - Math.min(...c);
      const clip = (c) => {
        const l = lum(c);
        const n = Math.min(...c);
        const x = Math.max(...c);
        let out = [...c];
        if (n < 0) out = out.map((v) => l + ((v - l) * l) / (l - n));
        if (x > 1) out = out.map((v) => l + ((v - l) * (1 - l)) / (x - l));
        return out;
      };
      const setLum = (c, l) => { const d = l - lum(c); return clip(c.map((v) => v + d)); };
      const setSat = (c, s) => {
        const mn = Math.min(...c);
        const mx = Math.max(...c);
        const midIdx = ((c[0] > mn && c[0] < mx) ? 0 : ((c[1] > mn && c[1] < mx) ? 1 : 2));
        let mid = 0;
        let hi = 0;
        if (mx > mn) { mid = (c[midIdx] - mn) * s / (mx - mn); hi = s; }
        return c.map((v) => (v === mn ? 0 : (v === mx ? hi : mid)));
      };
      if (key === 'hue') return setLum(setSat(cs2, sat(cb)), lum(cb));
      if (key === 'saturation') return setLum(setSat(cb, sat(cs2)), lum(cb));
      if (key === 'color') return setLum(cs2, lum(cb));
      return setLum(cb, lum(cs2));
    }
    case 'normal':
    default:
      return [cs2[0], cs2[1], cs2[2]];
  }
}

export function composeCssBlendPremult({ backdropPremult, backdropAlpha = 1, sourcePremult, sourceAlpha = 1, mode }) {
  const key = String(mode === undefined || mode === null ? 'normal' : mode).trim().toLowerCase();
  const baRaw = backdropAlpha === undefined || backdropAlpha === null ? 1 : backdropAlpha;
  const saRaw = sourceAlpha === undefined || sourceAlpha === null ? 1 : sourceAlpha;
  const ba = Math.min(1, Math.max(0, finiteChannelStrict(baRaw, 'composeCssBlendPremult: backdropAlpha')));
  const sa = Math.min(1, Math.max(0, finiteChannelStrict(saRaw, 'composeCssBlendPremult: sourceAlpha')));
  const unpre = (c, a) => (a > 0 ? [c[0] / a, c[1] / a, c[2] / a] : [0, 0, 0]);
  const cb = unpre(backdropPremult, ba);
  const cs2 = unpre(sourcePremult, sa);
  const blended = computeCssBlendColor(cb, cs2, key);
  const ao = sa + ba - sa * ba;
  const co = [0, 1, 2].map((i) => sa * (1 - ba) * cs2[i] + sa * ba * blended[i] + (1 - sa) * ba * cb[i]);
  return { rgb: co, alpha: ao, blended };
}

/**
 * Classifies a layer blend mode. CSS separable/non-separable modes are implemented by the
 * default groupLayer program's shader blend pass (u_blendId 1-15, W3C Compositing and Blending
 * Level 1 `source-over` generalised with the blend function on unpremultiplied colours).
 * The pass needs a backdrop snapshot (an FBO copy of the parent target), so `supportable`
 * reports the modes are supported when either the built-in shader path is available
 * (`hasProgrammableShaderPath` / `allowShaderBlend`, default true) or a caller blend hook
 * is supplied. Fail-closed: a mode with neither shader path nor hook, and any unrecognized
 * name, stays `supported: false` (`mode: 'unsupported'`) so `beginGroup` throws
 * ERR_UNSUPPORTED_BLEND_MODE before acquiring an FBO instead of silently degrading.
 * Supported fixed-function modes: premult-over (default), straight-alpha, plus-lighter, none.
 */
export function classifyLayerBlendMode(blendMode, options = {}) {
  const hasHook = Boolean(options && options.hasProgrammableHook);
  const hasShaderPath = !(options && (options.hasProgrammableShaderPath === false || options.allowShaderBlend === false));
  if (blendMode === undefined || blendMode === null || (typeof blendMode === 'string' && blendMode.trim() === '')) {
    return { mode: 'premult-over', requested: 'premult-over', cssBlendMode: 'normal', supported: true, reason: null };
  }
  if (typeof blendMode === 'number') {
    switch (blendMode) {
      case 0:
        return { mode: 'straight-alpha', requested: '0', cssBlendMode: 'normal', supported: true, reason: null };
      case 1:
      case 2:
        return { mode: 'premult-over', requested: String(blendMode), cssBlendMode: 'normal', supported: true, reason: null };
      case 3:
        return { mode: 'none', requested: '3', cssBlendMode: 'normal', supported: true, reason: null };
      default:
        return {
          mode: 'unsupported',
          requested: String(blendMode),
          cssBlendMode: 'normal',
          supported: false,
          reason: `unknown numeric blend mode ${String(blendMode)}`,
        };
    }
  }
  const key = String(blendMode).trim().toLowerCase();
  const alias = SUPPORTED_BLEND_ALIASES[key];
  if (alias) {
    return {
      mode: alias,
      requested: key,
      cssBlendMode: key === 'normal' || key === 'over' || key === 'premult-over' || key === 'premultiplied' || key === 'premult' ? 'normal' : key,
      supported: true,
      reason: null,
    };
  }
  if (CSS_BLEND_MODES.has(key)) {
    const supported = hasShaderPath || hasHook;
    return {
      mode: key,
      requested: key,
      cssBlendMode: key,
      supported,
      reason: supported ? null : `CSS blend mode '${key}' requires programmable blending and is not supported by WebGL2 fixed-function blending`,
    };
  }
  return {
    mode: 'unsupported',
    requested: key,
    cssBlendMode: key,
    supported: false,
    reason: `unknown blend mode '${key}'`,
  };
}

export function normalizeLayerBlendMode(blendMode) {
  return classifyLayerBlendMode(blendMode).mode;
}

/**
 * Normalizes a group opacity to a finite number clamped to [0, 1]: absent
 * (`undefined`/`null`) defaults to 1 (no dimming, identity composite), finite
 * values clamp, and non-finite values (NaN, ±Infinity, non-numeric strings)
 * fail closed with a RangeError instead of uploading a poisoned alpha
 * (which could blank the group or leak NaN into the blend). Callers such as
 * the hostile-getter / Proxy sweeps catch that RangeError before any FBO is
 * acquired, so a bad alpha never leaves a group on the stack. Pure helper —
 * no GL state is touched.
 */
export function normalizeGroupOpacity(raw) {
  if (raw === undefined || raw === null) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new RangeError(`normalizeGroupOpacity: opacity must be finite, got ${String(raw)}`);
  }
  return n < 0 ? 0 : n > 1 ? 1 : n;
}

const BLEND_FACTOR_NAMES = new Set([
  'ZERO', 'ONE', 'SRC_COLOR', 'ONE_MINUS_SRC_COLOR', 'SRC_ALPHA', 'ONE_MINUS_SRC_ALPHA',
  'DST_ALPHA', 'ONE_MINUS_DST_ALPHA', 'DST_COLOR', 'ONE_MINUS_DST_COLOR',
  'SRC_ALPHA_SATURATE', 'CONSTANT_COLOR', 'ONE_MINUS_CONSTANT_COLOR', 'CONSTANT_ALPHA', 'ONE_MINUS_CONSTANT_ALPHA',
]);
const BLEND_EQUATION_NAMES = new Set(['FUNC_ADD', 'FUNC_SUBTRACT', 'FUNC_REVERSE_SUBTRACT', 'MIN', 'MAX']);

function resolveBlendFactor(gl, value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`blend hook: factor must be finite, got ${String(value)}`);
    return value;
  }
  if (typeof value === 'string') {
    const key = value.trim().toUpperCase();
    if (!BLEND_FACTOR_NAMES.has(key)) throw new RangeError(`blend hook: unknown blend factor '${value}'`);
    const resolved = enumOf(gl, key);
    if (resolved === undefined) throw new RangeError(`blend hook: blend factor '${key}' is not available on this GL context`);
    return resolved;
  }
  throw new TypeError('blend hook: factors must be numbers or symbolic blend factor names');
}

function resolveBlendEquation(gl, value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new RangeError(`blend hook: equation must be finite, got ${String(value)}`);
    return value;
  }
  if (typeof value === 'string') {
    const key = value.trim().toUpperCase();
    if (!BLEND_EQUATION_NAMES.has(key)) throw new RangeError(`blend hook: unknown blend equation '${value}'`);
    const resolved = enumOf(gl, key);
    if (resolved === undefined) throw new RangeError(`blend hook: blend equation '${key}' is not available on this GL context`);
    return resolved;
  }
  throw new TypeError('blend hook: equation must be a number or a symbolic blend equation name');
}

export function normalizeBlendHook(gl, blend) {
  if (blend === undefined || blend === null) return null;
  if (typeof blend !== 'object' || Array.isArray(blend)) {
    throw new TypeError('blend hook: expected { factors: [sRGB, dRGB, sA, dA], equation? }');
  }
  const factors = blend.factors;
  if (!Array.isArray(factors) && !ArrayBuffer.isView(factors)) {
    throw new TypeError('blend hook: factors must be an array of 4 entries [sRGB, dRGB, sA, dA]');
  }
  if (factors.length !== 4) {
    throw new RangeError(`blend hook: factors must have exactly 4 entries, got ${factors.length}`);
  }
  const resolved = [0, 1, 2, 3].map((i) => resolveBlendFactor(gl, factors[i]));
  const equationRaw = blend.equation !== undefined ? blend.equation : blend.equationSeparate;
  let equation = null;
  let equationAlpha = null;
  if (blend.equationSeparate !== undefined && blend.equationSeparate !== null) {
    const es = blend.equationSeparate;
    if (!Array.isArray(es) && !ArrayBuffer.isView(es)) throw new TypeError('blend hook: equationSeparate must be [rgb, alpha]');
    if (es.length !== 2) throw new RangeError(`blend hook: equationSeparate must have exactly 2 entries, got ${es.length}`);
    if (es[0] === undefined || es[0] === null || es[1] === undefined || es[1] === null) {
      throw new TypeError('blend hook: equationSeparate entries must be non-null numbers or symbolic equation names');
    }
    equation = resolveBlendEquation(gl, es[0]);
    equationAlpha = resolveBlendEquation(gl, es[1]);
  } else if (equationRaw !== undefined && equationRaw !== null) {
    equation = resolveBlendEquation(gl, equationRaw);
    equationAlpha = equation;
  }
  return Object.freeze({ factors: Object.freeze(resolved), equation, equationAlpha });
}

// M1045/M1477: domain ceiling for group-layer FBO extents (per axis).
// 16384 matches the common WebGL2 MAX_TEXTURE_SIZE floor and stays a power
// of two. Blueprint §4.3 exact-size discipline: `beginGroup` computes the
// exact desired paint rect (content/draw rect + shadow/filter outsets) and
// fails closed with `RenderContractError` (code FBO_EXTENT_EXCEEDS_LIMIT)
// BEFORE any FBO acquire when the required device-pixel extent exceeds the
// effective limit min(GROUP_LAYER_MAX_DIMENSION, fboPool max dims, gl
// MAX_TEXTURE_SIZE) on either axis — it never silently truncates the window.
// The exported pure-geometry `computeGroupPaintBounds` helper retains its
// legacy M1045 cap for standalone callers.
export const GROUP_LAYER_MAX_DIMENSION = 16384;
export const GROUP_LAYER_EXTENT_ERROR_CODE = 'FBO_EXTENT_EXCEEDS_LIMIT';

// ---- M524: abi-v13 group paint bounds kernel binding ----
// `src/air-composite/group-layer.mjs` stays pure browser-safe JS (0 `node:`
// imports); the host injects a wasm kernel binding (`{ exports, memory }` or
// a zero-arg provider returning one, `null` clears). When a binding is
// installed, group paint bounds / shadow outset / filter blur outset go
// through the stateless `air_render_group_*` exports of the render kernel
// abi-v13 profile (`crates/audit-render-plan-kernel/dist-group-bounds`) and
// any kernel error or non-finite output fails closed with a
// `GroupBoundsKernelError` — there is no silent JS fallback. With no binding
// installed the pure JS math below stays unchanged (legacy behavior).
export const GROUP_BOUNDS_KERNEL_ABI_VERSION = 1;
export const GROUP_BOUNDS_KERNEL_IN_STRIDE_FLOATS = 8;
export const GROUP_BOUNDS_KERNEL_OUT_STRIDE_FLOATS = 5;
export const GROUP_BOUNDS_KERNEL_OUT_FLAG_UNION = 1;
export const GROUP_BOUNDS_KERNEL_INSET_SENTINEL = -1;
export const GROUP_BOUNDS_KERNEL_REQUIRED_EXPORTS = Object.freeze([
  'air_render_group_bounds_abi_version',
  'air_render_group_shadow_outset',
  'air_render_group_blur_outset',
  'air_render_group_bounds_in_stride_floats',
  'air_render_group_bounds_out_stride_floats',
  'air_render_group_bounds_compute',
  'air_render_group_bounds_max_dimension',
]);
// The bounds compute path stages its input/output rows in wasm linear memory
// through the base render ABI staging helper (present in the committed
// dist-group-bounds profile). Checked fail-closed when bounds compute runs.
export const GROUP_BOUNDS_KERNEL_STAGING_EXPORT = 'air_render_input_ensure_capacity';
export const GROUP_BOUNDS_KERNEL_ERROR_CODE = Object.freeze({
  INVALID_BINDING: 'GROUP_BOUNDS_KERNEL_INVALID_BINDING',
  MISSING_EXPORT: 'GROUP_BOUNDS_KERNEL_MISSING_EXPORT',
  ABI_MISMATCH: 'GROUP_BOUNDS_KERNEL_ABI_MISMATCH',
  KERNEL_ERROR: 'GROUP_BOUNDS_KERNEL_ERROR',
  NON_FINITE: 'GROUP_BOUNDS_KERNEL_NON_FINITE',
  INVALID_STATUS: 'GROUP_BOUNDS_KERNEL_INVALID_STATUS',
  STAGING_FAILED: 'GROUP_BOUNDS_KERNEL_STAGING_FAILED',
  OVERFLOW_SENTINEL: 'GROUP_BOUNDS_KERNEL_OVERFLOW_SENTINEL',
});

export class GroupBoundsKernelError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'GroupBoundsKernelError';
    this.code = code;
    Object.assign(this, details);
  }
}

const F32_MAX = 3.4028234663852886e38;
const F32_EXACT_INT_LIMIT = 16777216;

function nextUpF32(value) {
  if (Number.isNaN(value) || value === Infinity) return value;
  if (value === -Infinity) return -F32_MAX;
  if (value === 0) return 1.401298464324817e-45;
  const f = Math.fround(value);
  const buf = new Float32Array(1);
  const bits = new Uint32Array(buf.buffer);
  buf[0] = f;
  bits[0] = f > 0 ? bits[0] + 1 : bits[0] - 1;
  return buf[0];
}

function nextDownF32(value) {
  if (Number.isNaN(value) || value === -Infinity) return value;
  if (value === Infinity) return F32_MAX;
  if (value === 0) return -1.401298464324817e-45;
  const f = Math.fround(value);
  const buf = new Float32Array(1);
  const bits = new Uint32Array(buf.buffer);
  buf[0] = f;
  bits[0] = f > 0 ? bits[0] - 1 : bits[0] + 1;
  return buf[0];
}

function roundUpF32(value) {
  const f = Math.fround(value);
  return f < value ? nextUpF32(f) : f;
}

function roundDownF32(value) {
  const f = Math.fround(value);
  return f > value ? nextDownF32(f) : f;
}

// Widen a finite magnitude outward (away from zero) so a kernel f32 input
// never under-covers the JS f64 value it was rounded from. A magnitude that
// cannot be staged in f32 (widening would overflow to Infinity) fails closed:
// clamping it would silently shrink a huge finite declaration.
function widenMagnitudeF32(value, label) {
  if (!Number.isFinite(value)) return value;
  const widened = value >= 0 ? roundUpF32(value) : roundDownF32(value);
  if (!Number.isFinite(widened)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      `group bounds kernel ${label} input ${String(value)} exceeds the f32 range`,
      { label, value },
    );
  }
  return widened;
}

// Widen a positive f32 kernel reach outward by one ulp, clamped to F32_MAX
// (nextUpF32(F32_MAX) would overflow to Infinity; F32_MAX is the largest
// representable finite reach and already covers the JS f64 value).
function widenOutsetResult(reach, label) {
  if (!(reach > 0)) return reach;
  const widened = nextUpF32(reach);
  const out = Number.isFinite(widened) ? widened : F32_MAX;
  if (!Number.isFinite(out)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      `group bounds kernel ${label} widened reach is non-finite`,
      { label, reach },
    );
  }
  return out;
}

// `air_render_group_shadow_outset` / `air_render_group_blur_outset` return the
// `GROUP_LAYER_MAX_DIMENSION` (16384) sentinel when an input is non-finite, the
// f64 reach is non-finite, or `out_f32(reach)` is non-finite (f32 overflow) —
// see `crates/audit-render-plan-kernel/src/group_bounds.rs` (`shadow_outset` /
// `blur_outset`: `if out.is_finite() { out } else { GROUP_BOUNDS_MAX_DIMENSION }`).
// A genuine finite reach whose f32 rounding is exactly 16384 is returned
// unclamped. The expected kernel reach MUST be computed from the widened f32
// inputs actually passed to the export (mirroring the Rust formula exactly):
// inputs are widened outward to f32, so the kernel reach can legitimately round
// to 16384 when the JS reach sits in the last f32 ULP below 16384.
function assertKernelOutsetNotOverflowSentinel(raw, expectedKernelReach, label) {
  if (raw !== GROUP_LAYER_MAX_DIMENSION) return;
  if (Number.isFinite(expectedKernelReach)
    && Math.fround(expectedKernelReach) === GROUP_LAYER_MAX_DIMENSION) {
    return;
  }
  throw groupBoundsKernelError(
    GROUP_BOUNDS_KERNEL_ERROR_CODE.OVERFLOW_SENTINEL,
    `${label} returned the ${GROUP_LAYER_MAX_DIMENSION} overflow sentinel for widened-input f64 reach ${String(expectedKernelReach)}`,
    { label, expectedKernelReach, sentinel: GROUP_LAYER_MAX_DIMENSION },
  );
}

function groupBoundsKernelError(code, message, details) {
  return new GroupBoundsKernelError(code, message, details);
}

const VALIDATED_GROUP_BOUNDS_KERNELS = new WeakMap();

function isGroupBoundsKernelBinding(value) {
  return Boolean(value) && typeof value === 'object'
    && Boolean(value.exports) && typeof value.exports === 'object';
}

// Validate a binding against the abi-v13 group bounds surface. Fail-closed
// typed errors: a partial or mismatched kernel is rejected, never degraded
// to the JS path.
function validateGroupBoundsKernelBinding(binding) {
  const cached = VALIDATED_GROUP_BOUNDS_KERNELS.get(binding);
  if (cached !== undefined) return cached;
  if (!isGroupBoundsKernelBinding(binding)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_BINDING,
      'group bounds kernel binding must be { exports, memory }',
    );
  }
  const exportsObj = binding.exports;
  for (const name of GROUP_BOUNDS_KERNEL_REQUIRED_EXPORTS) {
    if (typeof exportsObj[name] !== 'function') {
      throw groupBoundsKernelError(
        GROUP_BOUNDS_KERNEL_ERROR_CODE.MISSING_EXPORT,
        `group bounds kernel binding is missing export ${name}`,
        { exportName: name },
      );
    }
  }
  const memory = binding.memory !== undefined && binding.memory !== null
    ? binding.memory
    : exportsObj.memory;
  if (!memory || typeof memory !== 'object' || typeof memory.buffer !== 'object') {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_BINDING,
      'group bounds kernel binding is missing wasm memory',
    );
  }
  let abiVersion;
  let inStride;
  let outStride;
  try {
    abiVersion = exportsObj.air_render_group_bounds_abi_version() >>> 0;
    inStride = exportsObj.air_render_group_bounds_in_stride_floats() >>> 0;
    outStride = exportsObj.air_render_group_bounds_out_stride_floats() >>> 0;
  } catch (err) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR,
      `group bounds kernel probe threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err },
    );
  }
  if (abiVersion !== GROUP_BOUNDS_KERNEL_ABI_VERSION
    || inStride !== GROUP_BOUNDS_KERNEL_IN_STRIDE_FLOATS
    || outStride !== GROUP_BOUNDS_KERNEL_OUT_STRIDE_FLOATS) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.ABI_MISMATCH,
      `group bounds kernel ABI mismatch: version ${abiVersion}, strides ${inStride}/${outStride}`,
      { abiVersion, inStride, outStride },
    );
  }
  const resolved = { exports: exportsObj, memory };
  VALIDATED_GROUP_BOUNDS_KERNELS.set(binding, resolved);
  VALIDATED_GROUP_BOUNDS_KERNELS.set(resolved, resolved);
  return resolved;
}

let moduleGroupBoundsKernel = null;
let moduleGroupBoundsKernelResolved = null;
let moduleGroupBoundsKernelBinding = null;
let moduleGroupBoundsKernelError = null;

/**
 * Install (or clear with `null`) the process-wide group bounds kernel
 * binding used by `shadowOutsetFor` / `filterBlurOutset` /
 * `parseShadowOutset` / `computeGroupPaintBounds` and the `beginGroup` hot
 * path. Accepts a `{ exports, memory }` binding or a zero-arg provider
 * returning one; validation is lazy (thrown on first kernel-backed call) so
 * a host can install the provider before its wasm instance exists. Passing
 * `null` restores the pure JS path.
 */
export function setGroupBoundsKernel(provider) {
  moduleGroupBoundsKernel = (typeof provider === 'function'
    || (provider !== null && typeof provider === 'object'))
    ? provider
    : null;
  moduleGroupBoundsKernelResolved = null;
  moduleGroupBoundsKernelBinding = null;
  moduleGroupBoundsKernelError = null;
  return moduleGroupBoundsKernel;
}

export function getGroupBoundsKernel() {
  return moduleGroupBoundsKernel;
}

export function clearGroupBoundsKernel() {
  return setGroupBoundsKernel(null);
}

// Ambient default binding: production boots (air-web-boot / air-assembly)
// install the unified core into the value-core adapter provider; the abi-v13
// group-bounds exports live on that same exports table. Resolve a binding
// from the ambient provider only when the core carries the complete
// group-bounds surface (all required exports plus the staging helper and wasm
// memory), cached per exports table. Returns `null` when no usable unified
// core is available so callers keep the documented `groupBoundsKernel: null`
// pure-JS contract; once bound, kernel faults stay fail-closed.
const AMBIENT_GROUP_BOUNDS_KERNELS = new WeakMap();
const GROUP_BOUNDS_KERNEL_SURFACE_EXPORTS = Object.freeze([
  ...GROUP_BOUNDS_KERNEL_REQUIRED_EXPORTS,
  GROUP_BOUNDS_KERNEL_STAGING_EXPORT,
]);

function exportsCarryGroupBoundsSurface(exportsObj, memory) {
  if (!exportsObj || typeof exportsObj !== 'object') return false;
  if (!memory || typeof memory !== 'object' || !memory.buffer) return false;
  for (const name of GROUP_BOUNDS_KERNEL_SURFACE_EXPORTS) {
    if (typeof exportsObj[name] !== 'function') return false;
  }
  return true;
}

/**
 * Resolve the default group bounds kernel binding from the ambient unified
 * core (the value-core adapter provider installed by the assembly/boot path).
 * Returns a `{ exports, memory }` binding when the ambient core exposes the
 * complete abi-v13 group-bounds surface, or `null` when no ambient core is
 * available or it lacks that surface (callers keep the documented
 * `groupBoundsKernel: null` pure-JS contract).
 */
export function resolveDefaultGroupBoundsKernel() {
  let adapter = null;
  try {
    adapter = resolveValueCoreAdapter();
  } catch {
    return null;
  }
  if (adapter === null || adapter === undefined) return null;
  let exportsObj;
  let memory;
  try {
    exportsObj = adapter.exports;
    memory = adapter.memory;
  } catch {
    return null;
  }
  if (!exportsObj || typeof exportsObj !== 'object') return null;
  const cached = AMBIENT_GROUP_BOUNDS_KERNELS.get(exportsObj);
  if (cached !== undefined) return cached;
  const binding = exportsCarryGroupBoundsSurface(exportsObj, memory)
    ? { exports: exportsObj, memory }
    : null;
  AMBIENT_GROUP_BOUNDS_KERNELS.set(exportsObj, binding);
  return binding;
}

// Resolve the active kernel binding: an explicit `{ groupBoundsKernel }` option
// wins over the module provider. `{ groupBoundsKernel: null }` (or
// `undefined`) explicitly disables the module provider for that call and
// forces the pure JS path; an absent key falls through to the module
// provider. Returns `null` when no kernel is active; throws a typed
// GroupBoundsKernelError when an installed provider/binding is unusable
// (fail-closed — never silently degrades to the JS math).
function resolveGroupBoundsKernel(explicit) {
  if (explicit !== undefined) {
    if (explicit === null) return null;
    if (explicit === moduleGroupBoundsKernelResolved && moduleGroupBoundsKernelBinding) {
      return moduleGroupBoundsKernelBinding;
    }
    return validateGroupBoundsKernelBinding(explicit);
  }
  const provider = moduleGroupBoundsKernel;
  if (provider === null || provider === undefined) return null;
  if (provider === moduleGroupBoundsKernelResolved) {
    if (moduleGroupBoundsKernelError) throw moduleGroupBoundsKernelError;
    return moduleGroupBoundsKernelBinding;
  }
  moduleGroupBoundsKernelResolved = null;
  moduleGroupBoundsKernelBinding = null;
  moduleGroupBoundsKernelError = null;
  let source = provider;
  if (typeof provider === 'function') {
    try {
      source = provider();
    } catch (err) {
      moduleGroupBoundsKernelError = groupBoundsKernelError(
        GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR,
        `group bounds kernel provider threw: ${err && err.message ? err.message : String(err)}`,
        { cause: err },
      );
      throw moduleGroupBoundsKernelError;
    }
    if (source === null || source === undefined) return null;
  }
  let binding;
  try {
    binding = validateGroupBoundsKernelBinding(source);
  } catch (err) {
    moduleGroupBoundsKernelError = err;
    throw err;
  }
  moduleGroupBoundsKernelResolved = provider;
  moduleGroupBoundsKernelBinding = binding;
  return binding;
}

function assertFiniteKernelResult(value, label) {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      `group bounds kernel ${label} returned non-finite ${String(value)}`,
      { label, value },
    );
  }
  return n;
}

function callKernelExport(binding, name, args, label) {
  let raw;
  try {
    raw = binding.exports[name](...args);
  } catch (err) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR,
      `${label} threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err, exportName: name },
    );
  }
  return raw;
}

// One shadow layer's outward-safe outset through
// `air_render_group_shadow_outset`. Inputs are widened outward to f32 so the
// kernel f64 math sees at least the JS f64 magnitudes, and the f32 return is
// widened by one ulp (`nextUpF32`, clamped to F32_MAX) so a kernel-rounded
// reach never shrinks below the JS f64 `shadowOutsetFor` reach. The kernel's
// 16384 overflow sentinel is distinguished from a genuine f32-16384 reach and
// fails closed. `insetFlag != 0` maps the kernel `-1` skip sentinel to 0 (JS
// inset outset).
function kernelShadowOutset(binding, { offsetX, offsetY, blur, spread }, insetFlag) {
  const kDx = widenMagnitudeF32(offsetX, 'shadowOutsetFor.offsetX');
  const kDy = widenMagnitudeF32(offsetY, 'shadowOutsetFor.offsetY');
  const kBlur = widenMagnitudeF32(blur, 'shadowOutsetFor.blur');
  const kSpread = widenMagnitudeF32(spread, 'shadowOutsetFor.spread');
  const raw = callKernelExport(
    binding,
    'air_render_group_shadow_outset',
    [kDx, kDy, kBlur, kSpread, insetFlag >>> 0],
    'air_render_group_shadow_outset',
  );
  const reach = assertFiniteKernelResult(raw, 'air_render_group_shadow_outset');
  if (insetFlag !== 0) {
    if (reach !== GROUP_BOUNDS_KERNEL_INSET_SENTINEL) {
      throw groupBoundsKernelError(
        GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_STATUS,
        `air_render_group_shadow_outset inset sentinel mismatch: got ${String(raw)}`,
        { value: raw },
      );
    }
    return 0;
  }
  // Mirror `group_bounds::shadow_outset` on the widened f32 inputs actually
  // passed to the kernel: `(3 * max(0, blur)) / 2 + |spread| + hypot(dx, dy)`
  // in f64 (the kernel widens each f32 input back to f64).
  const expectedKernelReach = (3 * Math.max(0, kBlur)) / 2
    + Math.abs(kSpread) + Math.hypot(kDx, kDy);
  assertKernelOutsetNotOverflowSentinel(reach, expectedKernelReach, 'air_render_group_shadow_outset');
  return widenOutsetResult(reach, 'air_render_group_shadow_outset');
}

// `blur()` filter reach through `air_render_group_blur_outset`, widened
// outward by one f32 ulp (clamped to F32_MAX) like `kernelShadowOutset`, with
// the same 16384 overflow-sentinel distinction.
function kernelBlurOutset(binding, blur) {
  const kBlur = widenMagnitudeF32(blur, 'filterBlurOutset.blur');
  const raw = callKernelExport(
    binding,
    'air_render_group_blur_outset',
    [kBlur],
    'air_render_group_blur_outset',
  );
  const reach = assertFiniteKernelResult(raw, 'air_render_group_blur_outset');
  // Mirror `group_bounds::blur_outset` on the widened f32 input actually
  // passed to the kernel: `(3 * max(0, blur)) / 2` in f64.
  const expectedKernelReach = (3 * Math.max(0, kBlur)) / 2;
  assertKernelOutsetNotOverflowSentinel(reach, expectedKernelReach, 'air_render_group_blur_outset');
  return widenOutsetResult(reach, 'air_render_group_blur_outset');
}

// Outward-safe f32 staging of one JS rect: floor-direction for the min corner
// and ceil-direction for the max corner, so the kernel union can only expand.
// A rect that cannot be represented in f32 (staging would overflow to
// Infinity and the kernel would skip the row as unreadable) fails closed.
function stageBoundsRectOutward(rect) {
  const xLo = roundDownF32(rect.x);
  const yLo = roundDownF32(rect.y);
  const xHi = roundUpF32(rect.x + rect.width);
  const yHi = roundUpF32(rect.y + rect.height);
  const staged = [xLo, yLo, roundUpF32(xHi - xLo), roundUpF32(yHi - yLo)];
  if (!staged.every(Number.isFinite)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      `group bounds kernel rect [${rect.x}, ${rect.y}, ${rect.width}, ${rect.height}] exceeds the f32 range`,
      { rect },
    );
  }
  return staged;
}

// Inclusive f64 interval of all values a rounded f32 kernel field could have
// come from (the field is an integer rounded to nearest f32 by the kernel).
// Values below 2^24 are exact integers. Above it the interval is bounded by
// the midpoints to the neighbouring f32 values; a saturated field yields the
// full f32 range. Non-finite fields return null (caller fails closed).
function boundsFieldInterval(value) {
  if (!Number.isFinite(value)) return null;
  if (Math.abs(value) < F32_EXACT_INT_LIMIT) return [value, value];
  const down = nextDownF32(value);
  const up = nextUpF32(value);
  const lo = Number.isFinite(down) ? (value + down) / 2 : -F32_MAX;
  const hi = Number.isFinite(up) ? (value + up) / 2 : F32_MAX;
  return [lo, hi];
}

// Decode the kernel's 4-f32 row `[x, y, width, height]` into outward-safe JS
// integer edges. The kernel stores each field rounded to nearest f32, so the
// true integer edges `ix0`/`ix1`/`iy0`/`iy1` sit somewhere in the field
// intervals. `ix0` is an integer in `[x.lo, x.hi]` -> the smallest possible
// left edge is `ceil(x.lo)`; `ix1 = ix0 + iw` is an integer in
// `[x.lo + w.lo, x.hi + w.hi]` -> the largest possible right edge is
// `floor(x.hi + w.hi)`. The returned rect therefore NEVER under-covers the
// kernel's exact f64 union (and thus the JS f64 bounds), including for
// |coord| >= 2^24 where rounding the four fields independently lets the right
// edge shrink by up to one f32 ULP (64 px at 1e9). Width/height are derived
// from the decoded edges (`x1 - x0` / `y1 - y0`); all four are exact integers
// below 2^53.
function decodeBoundsRowEdges(out) {
  const xi = boundsFieldInterval(out[0]);
  const yi = boundsFieldInterval(out[1]);
  const wi = boundsFieldInterval(out[2]);
  const hi = boundsFieldInterval(out[3]);
  if (!xi || !yi || !wi || !hi) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      'air_render_group_bounds_compute returned a non-finite bounds field',
      { out: Array.from(out) },
    );
  }
  const x0 = Math.ceil(xi[0]);
  const y0 = Math.ceil(yi[0]);
  const x1 = Math.floor(xi[1] + wi[1]);
  const y1 = Math.floor(yi[1] + hi[1]);
  if (![x0, y0, x1, y1].every(Number.isFinite)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      'air_render_group_bounds_compute decoded edges are non-finite',
      { out: Array.from(out) },
    );
  }
  if (!(x1 > x0 && y1 > y0)) return null;
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

// Mirrors the kernel's exact f64 union over the staged 8-f32 rows (same
// `normalize_rect` + `grow` + union semantics as `group_bounds.rs`), returning
// the raw f64 union corners. Used to disambiguate the kernel's EMPTY status
// (genuinely empty vs f32 output overflow) and as an under-coverage safety net
// on the decoded output.
function mirrorUnionFromStaged(inFloats, rowCount, inStride) {
  const row = (r, c) => inFloats[r * inStride + c];
  const norm = (x, y, w, h) => {
    if (![x, y, w, h].every(Number.isFinite) || w < 0 || h < 0) return null;
    return [x, y, w, h];
  };
  const base = norm(row(0, 0), row(0, 1), row(0, 2), row(0, 3));
  if (!base || row(0, 7) !== 1) {
    return { x0: NaN, y0: NaN, x1: NaN, y1: NaN, empty: true };
  }
  let [x0, y0, x1, y1] = [base[0], base[1], base[0] + base[2], base[1] + base[3]];
  for (let r = 1; r < rowCount; r += 1) {
    if (row(r, 7) === 0) continue;
    const rect = norm(row(r, 0), row(r, 1), row(r, 2), row(r, 3));
    if (!rect) continue;
    const [rx, ry, rw, rh] = rect;
    for (let c = 4; c <= 6; c += 1) {
      const g = row(r, c);
      if (!Number.isFinite(g) || g <= 0) continue;
      x0 = Math.min(x0, rx - g);
      y0 = Math.min(y0, ry - g);
      x1 = Math.max(x1, rx + rw + g);
      y1 = Math.max(y1, ry + rh + g);
    }
    x0 = Math.min(x0, rx);
    y0 = Math.min(y0, ry);
    x1 = Math.max(x1, rx + rw);
    y1 = Math.max(y1, ry + rh);
  }
  return { x0, y0, x1, y1, empty: false };
}

// Bounds union through `air_render_group_bounds_compute` (abi-v13). Rows are
// staged as f32 in wasm linear memory via the base render ABI staging helper;
// every view is re-created AFTER the ensure_capacity call (never cached across
// memory.grow). Returns the JS-shaped rect, or `null` when the kernel reports
// the empty status. Any kernel error / unexpected status / non-finite output
// throws GroupBoundsKernelError (fail-closed).
function kernelBoundsCompute(binding, base, childRows) {
  const stagingName = GROUP_BOUNDS_KERNEL_STAGING_EXPORT;
  if (typeof binding.exports[stagingName] !== 'function') {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.MISSING_EXPORT,
      `group bounds kernel binding is missing export ${stagingName}`,
      { exportName: stagingName },
    );
  }
  const inStride = GROUP_BOUNDS_KERNEL_IN_STRIDE_FLOATS;
  const outStride = GROUP_BOUNDS_KERNEL_OUT_STRIDE_FLOATS;
  const rowCount = 1 + childRows.length;
  const inFloats = new Float32Array(rowCount * inStride);
  const baseStage = stageBoundsRectOutward(base);
  inFloats[0] = baseStage[0];
  inFloats[1] = baseStage[1];
  inFloats[2] = baseStage[2];
  inFloats[3] = baseStage[3];
  inFloats[4] = 0;
  inFloats[5] = 0;
  inFloats[6] = 0;
  inFloats[7] = 1;
  for (let i = 0; i < childRows.length; i += 1) {
    const row = childRows[i];
    const off = (i + 1) * inStride;
    inFloats[off] = row[0];
    inFloats[off + 1] = row[1];
    inFloats[off + 2] = row[2];
    inFloats[off + 3] = row[3];
    inFloats[off + 4] = row[4];
    inFloats[off + 5] = row[5];
    inFloats[off + 6] = row[6];
    inFloats[off + 7] = 1;
  }
  const inBytes = inFloats.length * 4;
  const outOffset = (inBytes + 7) & ~7;
  const totalBytes = outOffset + outStride * 4;
  let basePtr = 0;
  try {
    basePtr = binding.exports[stagingName](totalBytes) >>> 0;
  } catch (err) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.KERNEL_ERROR,
      `${stagingName} threw: ${err && err.message ? err.message : String(err)}`,
      { cause: err, exportName: stagingName },
    );
  }
  if (basePtr === 0) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.STAGING_FAILED,
      `${stagingName} returned a null staging pointer for ${totalBytes} bytes`,
      { bytes: totalBytes },
    );
  }
  // Fresh views AFTER ensure_capacity: never cache a view across memory.grow.
  const buffer = binding.memory.buffer;
  if (!buffer || typeof buffer.byteLength !== 'number' || basePtr + totalBytes > buffer.byteLength) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.STAGING_FAILED,
      `${stagingName} staging span [${basePtr}, ${basePtr + totalBytes}) exceeds wasm memory ${buffer ? buffer.byteLength : 0}`,
      { basePtr, totalBytes },
    );
  }
  new Float32Array(buffer, basePtr, inFloats.length).set(inFloats);
  const outPtr = basePtr + outOffset;
  new Float32Array(buffer, outPtr, outStride).fill(7);
  const status = callKernelExport(
    binding,
    'air_render_group_bounds_compute',
    [basePtr, rowCount, outPtr],
    'air_render_group_bounds_compute',
  ) >>> 0;
  const out = new Float32Array(binding.memory.buffer, outPtr, outStride);
  if (status === 1) {
    // The kernel returns EMPTY both for a genuinely empty/degenerate union and
    // when its f32 output overflows (`out_f32` -> Infinity -> cleared row).
    // Mirror the kernel's exact f64 union over the staged f32 rows to tell
    // them apart: a non-empty finite union that the kernel could not encode
    // means the huge finite geometry overflowed f32 and must fail closed
    // instead of silently collapsing to a small base rect.
    const mirror = mirrorUnionFromStaged(inFloats, rowCount, inStride);
    if (![mirror.x0, mirror.y0, mirror.x1, mirror.y1].every(Number.isFinite)) {
      throw groupBoundsKernelError(
        GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
        'air_render_group_bounds_compute union is non-finite in f64',
        { union: mirror },
      );
    }
    if (mirror.x1 > mirror.x0 && mirror.y1 > mirror.y0) {
      throw groupBoundsKernelError(
        GROUP_BOUNDS_KERNEL_ERROR_CODE.OVERFLOW_SENTINEL,
        `air_render_group_bounds_compute reported EMPTY for a non-empty union [${mirror.x0}, ${mirror.y0}, ${mirror.x1}, ${mirror.y1}] (f32 output overflow)`,
        { union: mirror },
      );
    }
    return null;
  }
  if (status !== 0) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_STATUS,
      `air_render_group_bounds_compute returned status ${status}`,
      { status, out: Array.from(out) },
    );
  }
  if (out[4] !== GROUP_BOUNDS_KERNEL_OUT_FLAG_UNION) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_STATUS,
      `air_render_group_bounds_compute union flag mismatch: got ${String(out[4])}`,
      { flags: out[4] },
    );
  }
  const x = assertFiniteKernelResult(out[0], 'air_render_group_bounds_compute.x');
  const y = assertFiniteKernelResult(out[1], 'air_render_group_bounds_compute.y');
  const width = assertFiniteKernelResult(out[2], 'air_render_group_bounds_compute.width');
  const height = assertFiniteKernelResult(out[3], 'air_render_group_bounds_compute.height');
  if (!(width > 0 && height > 0)) return null;
  const decoded = decodeBoundsRowEdges(out);
  if (decoded === null) return null;
  // Safety net: the decoded rect must cover the exact f64 union of the staged
  // rows (the same computation the kernel performs). A kernel output that
  // under-covers it is a contract violation and fails closed.
  const mirror = mirrorUnionFromStaged(inFloats, rowCount, inStride);
  if (![mirror.x0, mirror.y0, mirror.x1, mirror.y1].every(Number.isFinite)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.NON_FINITE,
      'air_render_group_bounds_compute union is non-finite in f64',
      { union: mirror },
    );
  }
  if (decoded.x > Math.floor(mirror.x0) || decoded.y > Math.floor(mirror.y0)
    || decoded.x + decoded.width < Math.ceil(mirror.x1)
    || decoded.y + decoded.height < Math.ceil(mirror.y1)) {
    throw groupBoundsKernelError(
      GROUP_BOUNDS_KERNEL_ERROR_CODE.INVALID_STATUS,
      `air_render_group_bounds_compute output [${decoded.x}, ${decoded.y}, ${decoded.width}, ${decoded.height}] under-covers the staged union [${mirror.x0}, ${mirror.y0}, ${mirror.x1}, ${mirror.y1}]`,
      { decoded, union: mirror },
    );
  }
  return decoded;
}

function finiteOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function parseCssPxLength(token) {
  if (typeof token === 'number') return Number.isFinite(token) ? token : null;
  if (typeof token !== 'string') return null;
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(?:px)?$/i.exec(token.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

// M1045: one shadow's paint outset beyond its source rect. Outer box/text
// shadows spread by `abs(spread)` plus `blur/2*3` (= 3 * sigma for the
// usual sigma = blur/2 convention); drop-shadow()/blur() filters reach
// `3 * sigma` with sigma = blur/2, matching filter-exec's blur reach.
// Non-finite geometry reads as zero so a hostile declaration cannot poison
// the union bounds with NaN/Infinity.
// M524: when a group bounds kernel binding is installed (setGroupBoundsKernel
// or the optional second `{ groupBoundsKernel }` option), the reach comes
// from `air_render_group_shadow_outset` (f64 math inside the kernel, f32
// return widened by one ulp so a kernel-rounded outset never under-covers the
// JS f64 reach). `{ groupBoundsKernel: null }` explicitly forces the pure JS
// path for that call. Kernel errors / non-finite outputs / overflow sentinels
// throw GroupBoundsKernelError (fail-closed, no silent JS fallback).
export function shadowOutsetFor({ offsetX = 0, offsetY = 0, blur = 0, spread = 0 } = {}, options = {}) {
  const binding = resolveGroupBoundsKernel(options && options.groupBoundsKernel);
  const dx = finiteOrZero(offsetX);
  const dy = finiteOrZero(offsetY);
  const b = Math.max(0, finiteOrZero(blur));
  const s = finiteOrZero(spread);
  if (binding !== null) {
    return kernelShadowOutset(binding, { offsetX: dx, offsetY: dy, blur: b, spread: s }, 0);
  }
  const reach = (3 * b) / 2 + Math.abs(s) + Math.hypot(dx, dy);
  return Number.isFinite(reach) ? reach : GROUP_LAYER_MAX_DIMENSION;
}

export function filterBlurOutset(blur, options = {}) {
  const binding = resolveGroupBoundsKernel(options && options.groupBoundsKernel);
  const b = Math.max(0, finiteOrZero(blur));
  if (binding !== null) {
    return kernelBlurOutset(binding, b);
  }
  const reach = (3 * b) / 2;
  return Number.isFinite(reach) ? reach : GROUP_LAYER_MAX_DIMENSION;
}

// Parse a CSS shadow declaration string through the value-core kernel
// adapter's `parseShadowList(text, { strict: false })` (CSS Backgrounds 3 /
// Text Decoration 3 `<shadow>` grammar: 2-4 lengths, optional color and
// `inset` in any order, comma-separated layer lists preserved front-to-back).
// Returns the canonical layer list, or null for invalid/empty/`none`
// declarations (kernel status 1/2). Kernel-only fail-closed: an unbound value
// core adapter or a kernel fault throws `ValueCoreAdapterError` and is never
// swallowed into null or degraded to a JS `parseShadowList` fallback.
function parseShadowStringLayers(text) {
  const adapter = resolveValueCoreAdapter();
  if (!adapter) {
    throw new ValueCoreAdapterError(
      'group shadow string parsing requires a bound value core adapter (fail-closed, no JS parseShadowList fallback)',
      VALUE_CORE_ADAPTER_ERROR.MISSING_EXPORTS,
      { operation: 'parseShadowList', reason: 'value-core-adapter-unbound' },
    );
  }
  const parsed = adapter.parseShadowList(text, { strict: false });
  return Array.isArray(parsed) && parsed.length > 0 ? parsed : null;
}

// Adapt one canonical `parseShadowList` layer record
// (`{ offsetX, offsetY, blur, spread, color, inset }`) to the group-layer
// geometry record `{ offsetX, offsetY, blur, spread }` (blur clamped to >= 0,
// matching the legacy parser). Color/inset are not part of the outset contract.
function shadowGeometryFromCanonicalLayer(layer) {
  return {
    offsetX: finiteOrZero(layer.offsetX),
    offsetY: finiteOrZero(layer.offsetY),
    blur: Math.max(0, finiteOrZero(layer.blur)),
    spread: finiteOrZero(layer.spread),
  };
}

// Parse one CSS shadow value (`offsetX offsetY [blur [spread]] [color]` in
// any CSS-legal order) or a structured `{ offsetX|dx|x, offsetY|dy|y,
// blur|blurRadius, spread }` object / render-plan tuple. Returns null when
// the geometry is unreadable or invalid CSS; multi-layer CSS lists return
// null here (lists go through `parseShadowOutset`). CSS strings parse
// kernel-only through `parseShadowStringLayers` and require a bound value
// core adapter: an unbound adapter or a kernel fault throws
// `ValueCoreAdapterError` (fail-closed, never swallowed into null).
export function parseShadowOutsetInput(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && !Array.isArray(value) && !ArrayBuffer.isView(value)) {
    const offsetX = value.offsetX !== undefined ? value.offsetX : (value.dx !== undefined ? value.dx : value.x);
    const offsetY = value.offsetY !== undefined ? value.offsetY : (value.dy !== undefined ? value.dy : value.y);
    const blur = value.blur !== undefined ? value.blur : value.blurRadius;
    const spread = value.spread !== undefined ? value.spread : 0;
    const parsed = {
      offsetX: parseCssPxLength(offsetX),
      offsetY: parseCssPxLength(offsetY),
      blur: parseCssPxLength(blur),
      spread: parseCssPxLength(spread),
    };
    if (parsed.offsetX === null || parsed.offsetY === null) return null;
    return {
      offsetX: parsed.offsetX,
      offsetY: parsed.offsetY,
      blur: parsed.blur === null ? 0 : Math.max(0, parsed.blur),
      spread: parsed.spread === null ? 0 : parsed.spread,
    };
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    // M1262 r1 (P2-2): render-plan shadow tuple `[x, y, blur, spread, ...]`
    // (cf. `normalizeShadowLayer` in render-plan-style.mjs: non-finite slots read
    // as 0, blur clamps to >= 0). Accepts the flat tuple only — an array of
    // layer objects is handled one level up by `shadowListOutset`.
    if (value.length < 2) return null;
    const offsetX = parseCssPxLength(value[0]);
    const offsetY = parseCssPxLength(value[1]);
    const blur = value.length > 2 ? parseCssPxLength(value[2]) : 0;
    const spread = value.length > 3 ? parseCssPxLength(value[3]) : 0;
    if (offsetX === null || offsetY === null) return null;
    return {
      offsetX,
      offsetY,
      blur: blur === null ? 0 : Math.max(0, blur),
      spread: spread === null ? 0 : spread,
    };
  }
  if (typeof value !== 'string') return null;
  const layers = parseShadowStringLayers(value);
  if (!layers || layers.length !== 1) return null;
  return shadowGeometryFromCanonicalLayer(layers[0]);
}

// M1045: outset for one CSS shadow declaration (or a single shadow object).
// `boxShadow: true` treats `inset` as zero outset: inset shadows paint inside
// the element border box by CSS. Text-shadow and drop-shadow() have no inset.
// CSS strings (including comma-separated lists) parse kernel-only through
// the value core adapter's `parseShadowList(text, { strict: false })`; each
// non-inset layer contributes its outset and the list reduces by max reach.
// Only invalid CSS yields 0 outset: an unbound value core adapter or a kernel
// fault throws `ValueCoreAdapterError` (fail-closed, never swallowed to 0).
export function parseShadowOutset(value, { boxShadow = false, groupBoundsKernel } = {}) {
  const binding = resolveGroupBoundsKernel(groupBoundsKernel);
  return parseShadowOutsetWithBinding(binding, value, boxShadow);
}

// Binding-explicit core of `parseShadowOutset`: `binding` is either a
// validated kernel binding or `null` (pure JS, module provider never
// consulted). Callers that resolved `{ groupBoundsKernel: null }` pass `null`
// so the pure-JS branch cannot fall back to the ambient module provider.
function parseShadowOutsetWithBinding(binding, value, boxShadow) {
  if (boxShadow && value !== null && typeof value === 'object' && safeField(value, 'inset')) {
    if (binding !== null) {
      let parsed = null;
      try {
        parsed = parseShadowOutsetInput(value);
      } catch (err) {
        if (err instanceof ValueCoreAdapterError) throw err;
        parsed = null;
      }
      if (parsed) {
        // Exercise the kernel inset path (`inset_flag = 1` -> `-1` skip
        // sentinel -> 0 outset) so an installed kernel is actually used.
        kernelShadowOutset(binding, parsed, 1);
      }
    }
    return 0;
  }
  if (typeof value !== 'string') {
    const parsed = parseShadowOutsetInput(value);
    if (!parsed) return 0;
    if (binding !== null) return kernelShadowOutset(binding, parsed, 0);
    const jsReach = (3 * parsed.blur) / 2 + Math.abs(parsed.spread) + Math.hypot(parsed.offsetX, parsed.offsetY);
    return Number.isFinite(jsReach) ? jsReach : GROUP_LAYER_MAX_DIMENSION;
  }
  const layers = parseShadowStringLayers(value);
  if (!layers) return 0;
  let best = 0;
  for (let i = 0; i < layers.length; i += 1) {
    const layer = layers[i];
    const inset = boxShadow && layer.inset === true;
    let reach = 0;
    if (binding !== null) {
      reach = kernelShadowOutset(binding, shadowGeometryFromCanonicalLayer(layer), inset ? 1 : 0);
    } else if (!inset) {
      const dx = finiteOrZero(layer.offsetX);
      const dy = finiteOrZero(layer.offsetY);
      const b = Math.max(0, finiteOrZero(layer.blur));
      const s = finiteOrZero(layer.spread);
      const jsReach = (3 * b) / 2 + Math.abs(s) + Math.hypot(dx, dy);
      reach = Number.isFinite(jsReach) ? jsReach : GROUP_LAYER_MAX_DIMENSION;
    }
    if (reach > best) best = reach;
  }
  return best;
}

// Paren- and quote-aware CSS filter function splitter (same scanning rules as
// `tokenizeFunctions` in filters.mjs) so `drop-shadow(rgba(...) 0 10px 30px)`
// yields the complete inner argument instead of stopping at the color's `)`.
function tokenizeFilterFunctions(source) {
  const tokens = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    while (i < n && /\s/.test(source[i])) i += 1;
    if (i >= n) break;
    const nameStart = i;
    while (i < n && /[a-zA-Z0-9_-]/.test(source[i])) i += 1;
    if (i === nameStart) {
      i += 1;
      continue;
    }
    const name = source.slice(nameStart, i);
    while (i < n && /\s/.test(source[i])) i += 1;
    if (i >= n || source[i] !== '(') continue;
    i += 1;
    const argsStart = i;
    let depth = 1;
    let quote = null;
    while (i < n && depth > 0) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\') i += 1;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
      i += 1;
    }
    if (depth !== 0) break;
    tokens.push({ name: name.toLowerCase(), value: source.slice(argsStart, i).trim() });
    i += 1;
  }
  return tokens;
}

// M1045/M1477: union child rects with their shadow/filter outsets. Children
// are page-space `{ bounds|rect|x/y/width/height|[x,y,w,h], boxShadow,
// textShadow, filter }` entries (`drop-shadow(...)` / `blur(...)` parsed
// from filter strings or `{ functions: [{ name: 'drop-shadow', value }] }`
// descriptors). Unreadable children/shadows contribute only their base
// rect; non-finite geometry reads as zero reach (finiteOrZero), the union is
// floored/ceiled to integers and returned UNCLAMPED — `beginGroup` compares
// this exact desired rect against the effective device/pool limit and fails
// closed with RenderContractError instead of truncating the painted window
// (blueprint §4.3). Empty/all-unreadable input yields null.
function computeDesiredGroupPaintBounds(contentRect, children = [], options = {}) {
  const binding = resolveGroupBoundsKernel(options && options.groupBoundsKernel);
  return computeDesiredGroupPaintBoundsWithBinding(binding, contentRect, children);
}

// Binding-explicit core of `computeDesiredGroupPaintBounds`: `binding` is a
// validated kernel binding or `null` (pure JS). The pure-JS branch never
// re-consults the module provider, so `{ groupBoundsKernel: null }` really
// disables an ambient binding for that call.
function computeDesiredGroupPaintBoundsWithBinding(binding, contentRect, children = []) {
  const base = normalizePaintRect(contentRect);
  if (!base) return null;
  if (binding !== null) {
    return computeDesiredGroupPaintBoundsViaKernel(binding, base, children);
  }
  let x0 = base.x;
  let y0 = base.y;
  let x1 = base.x + base.width;
  let y1 = base.y + base.height;
  const list = Array.isArray(children) ? children : (children === null || children === undefined ? EMPTY_LIST : [children]);
  for (let ci = 0; ci < list.length; ci += 1) {
    const child = list[ci];
    const rect = normalizePaintRect(child);
    if (!rect) continue;
    const cx1 = rect.x + rect.width;
    const cy1 = rect.y + rect.height;
    try {
      const boxOutset = shadowListOutsetWithBinding(null, safeField(child, 'boxShadow'), BOX_SHADOW_OPTS);
      if (Number.isFinite(boxOutset) && boxOutset > 0) {
        x0 = Math.min(x0, rect.x - boxOutset);
        y0 = Math.min(y0, rect.y - boxOutset);
        x1 = Math.max(x1, cx1 + boxOutset);
        y1 = Math.max(y1, cy1 + boxOutset);
      }
      const textOutset = shadowListOutsetWithBinding(null, safeField(child, 'textShadow'), EMPTY_OPTS);
      if (Number.isFinite(textOutset) && textOutset > 0) {
        x0 = Math.min(x0, rect.x - textOutset);
        y0 = Math.min(y0, rect.y - textOutset);
        x1 = Math.max(x1, cx1 + textOutset);
        y1 = Math.max(y1, cy1 + textOutset);
      }
      const filterOutsets = filterOutsetsForWithBinding(null, child);
      for (let oi = 0; oi < filterOutsets.length; oi += 1) {
        const g = filterOutsets[oi];
        if (!Number.isFinite(g) || g <= 0) continue;
        x0 = Math.min(x0, rect.x - g);
        y0 = Math.min(y0, rect.y - g);
        x1 = Math.max(x1, cx1 + g);
        y1 = Math.max(y1, cy1 + g);
      }
    } catch (err) {
      if (err instanceof ValueCoreAdapterError) throw err;
      // Hostile child descriptors contribute only the base rects.
    }
    x0 = Math.min(x0, rect.x);
    y0 = Math.min(y0, rect.y);
    x1 = Math.max(x1, cx1);
    y1 = Math.max(y1, cy1);
  }
  if (![x0, y0, x1, y1].every(Number.isFinite)) return null;
  const ix0 = Math.floor(x0);
  const iy0 = Math.floor(y0);
  const ix1 = Math.ceil(x1);
  const iy1 = Math.ceil(y1);
  if (!(ix1 > ix0 && iy1 > iy0)) return null;
  return { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 };
}

// M524: kernel-backed desired bounds. Each readable child contributes one
// 8-f32 kernel row: its outward-staged rect plus the max box-shadow /
// text-shadow / filter outset columns evaluated through the kernel outset
// exports. An inset box-shadow uses the kernel inset sentinel (`-1`), which
// the kernel `grow` guard skips exactly like JS 0. Hostile child descriptors
// contribute only their base rect, matching the JS catch. Kernel errors and
// non-finite kernel outputs throw GroupBoundsKernelError (fail-closed), and
// value-core shadow parse faults / unbound adapter throw ValueCoreAdapterError.
function computeDesiredGroupPaintBoundsViaKernel(binding, base, children) {
  const list = Array.isArray(children) ? children : (children === null || children === undefined ? [] : [children]);
  const childRows = [];
  for (let ci = 0; ci < list.length; ci += 1) {
    const child = list[ci];
    const rect = normalizePaintRect(child);
    if (!rect) continue;
    const staged = stageBoundsRectOutward(rect);
    let boxOutset = 0;
    let textOutset = 0;
    let filterOutset = 0;
    try {
      const boxRaw = safeField(child, 'boxShadow');
      if (boxRaw !== undefined && boxRaw !== null) {
        boxOutset = shadowListOutsetWithBinding(binding, boxRaw, BOX_SHADOW_OPTS);
      }
      const textRaw = safeField(child, 'textShadow');
      if (textRaw !== undefined && textRaw !== null) {
        textOutset = shadowListOutsetWithBinding(binding, textRaw, EMPTY_OPTS);
      }
      const childFilterOutsets = filterOutsetsForWithBinding(binding, child);
      for (let oi = 0; oi < childFilterOutsets.length; oi += 1) {
        const outset = childFilterOutsets[oi];
        if (Number.isFinite(outset) && outset > filterOutset) filterOutset = outset;
      }
    } catch (err) {
      if (err instanceof GroupBoundsKernelError || err instanceof ValueCoreAdapterError) throw err;
      boxOutset = 0;
      textOutset = 0;
      filterOutset = 0;
    }
    childRows.push([
      staged[0], staged[1], staged[2], staged[3],
      boxOutset, textOutset, filterOutset, 1,
    ]);
  }
  return kernelBoundsCompute(binding, base, childRows);
}

// M1045 pure-geometry helper retained for standalone callers/tests: same
// union as `computeDesiredGroupPaintBounds`, capped to
// GROUP_LAYER_MAX_DIMENSION per axis with a midpoint-anchored window so a
// huge symmetric reach splits the leftover budget between both sides. The
// rendering path (`beginGroup`) does NOT use this cap: it throws
// RenderContractError(FBO_EXTENT_EXCEEDS_LIMIT) on overflow instead.
export function computeGroupPaintBounds(contentRect, children = [], options = {}) {
  const base = normalizePaintRect(contentRect);
  if (!base) return null;
  const desired = computeDesiredGroupPaintBounds(contentRect, children, options);
  if (!desired) return null;
  const max = GROUP_LAYER_MAX_DIMENSION;
  const fitAxis = (lo, hi, bLo, bSize) => {
    const mid = bLo + bSize / 2;
    let start = Math.floor(Math.max(lo, mid - max / 2));
    let end = Math.ceil(Math.min(hi, mid + max / 2));
    if (end - start > max) start = end - max;
    if (!(end > start)) end = start + 1;
    return [start, end];
  };
  const [ix0, ix1] = fitAxis(desired.x, desired.x + desired.width, base.x, base.width);
  const [iy0, iy1] = fitAxis(desired.y, desired.y + desired.height, base.y, base.height);
  if (!(ix1 > ix0 && iy1 > iy0)) return null;
  return { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 };
}

function resolveLayerDpr(value, label = 'dpr') {
  let raw;
  try {
    raw = value;
  } catch {
    throw new RangeError(`beginGroup: ${label} must be a positive finite number, got unreadable value`);
  }
  if (raw === undefined || raw === null) return 1;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new RangeError(`beginGroup: ${label} must be a positive finite number, got ${String(raw)}`);
  }
  return n;
}

function effectiveLayerLimits(gl, fboPool) {
  let maxWidth = GROUP_LAYER_MAX_DIMENSION;
  let maxHeight = GROUP_LAYER_MAX_DIMENSION;
  const poolMaxW = Number(safeField(fboPool, 'maxWidth'));
  const poolMaxH = Number(safeField(fboPool, 'maxHeight'));
  if (Number.isFinite(poolMaxW) && poolMaxW > 0) maxWidth = Math.min(maxWidth, poolMaxW);
  if (Number.isFinite(poolMaxH) && poolMaxH > 0) maxHeight = Math.min(maxHeight, poolMaxH);
  const glMax = Number(readTrackedMaxTextureSize(gl));
  if (Number.isFinite(glMax) && glMax > 0) {
    maxWidth = Math.min(maxWidth, glMax);
    maxHeight = Math.min(maxHeight, glMax);
  }
  return {
    maxWidth: Math.max(1, Math.floor(maxWidth)),
    maxHeight: Math.max(1, Math.floor(maxHeight)),
  };
}

function fboExtentExceedsLimitError({ requiredWidth, requiredHeight, maxWidth, maxHeight, contentRect }) {
  const rect = contentRect && typeof contentRect === 'object'
    ? Object.freeze({
      x: Number(contentRect.x), y: Number(contentRect.y),
      width: Number(contentRect.width), height: Number(contentRect.height),
    })
    : Object.freeze({ x: 0, y: 0, width: Number(requiredWidth), height: Number(requiredHeight) });
  const error = new RenderContractError([{
    index: null,
    nodeId: null,
    field: 'group.layerExtent',
    reason: `${GROUP_LAYER_EXTENT_ERROR_CODE}: required layer FBO extent ${requiredWidth}x${requiredHeight} exceeds effective limit ${maxWidth}x${maxHeight}`,
    valueSummary: `${requiredWidth}x${requiredHeight}`,
  }], 1);
  error.code = GROUP_LAYER_EXTENT_ERROR_CODE;
  error.contractCode = 'RENDER_CONTRACT_INVALID';
  error.requiredWidth = requiredWidth;
  error.requiredHeight = requiredHeight;
  error.maxWidth = maxWidth;
  error.maxHeight = maxHeight;
  error.contentRect = rect;
  error.context = Object.freeze({
    requiredWidth,
    requiredHeight,
    maxWidth,
    maxHeight,
    contentRect: rect,
  });
  return error;
}

// Blueprint §4.3 exact content-size discipline: the acquired layer FBO must
// cover contentW=ceil(R.w*dpr) x contentH=ceil(R.h*dpr) device pixels. When
// that exceeds the effective limit on either axis the group fails fast with
// RenderContractError BEFORE any pool acquire (never silently truncate the
// window and draw a clipped shadow/blur halo).
function assertLayerExtentWithinLimit(layerRect, dpr, limits) {
  const contentW = Math.ceil(layerRect.width * dpr);
  const contentH = Math.ceil(layerRect.height * dpr);
  if (!Number.isFinite(contentW) || !Number.isFinite(contentH) || contentW <= 0 || contentH <= 0) {
    throw new RangeError(
      `beginGroup: layer extent must be finite and positive, got ${String(layerRect.width)}x${String(layerRect.height)} at dpr ${String(dpr)}`,
    );
  }
  if (contentW > limits.maxWidth || contentH > limits.maxHeight) {
    throw fboExtentExceedsLimitError({
      requiredWidth: contentW,
      requiredHeight: contentH,
      maxWidth: limits.maxWidth,
      maxHeight: limits.maxHeight,
      contentRect: layerRect,
    });
  }
  return { contentW, contentH };
}

function safeField(obj, key) {
  try {
    return obj && typeof obj === 'object' ? obj[key] : undefined;
  } catch {
    return undefined;
  }
}

function normalizePaintRect(value) {
  if (value === null || value === undefined) return null;
  let raw;
  try {
    raw = safeField(value, 'bounds');
    if (raw === undefined || raw === null) raw = safeField(value, 'rect');
    if (raw === undefined || raw === null) raw = value;
    if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
      if (raw.length < 4) return null;
      const x = Number(raw[0]);
      const y = Number(raw[1]);
      const w = Number(raw[2]);
      const h = Number(raw[3]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return null;
      return { x, y, width: w, height: h };
    }
    if (raw && typeof raw === 'object') {
      const x = Number(raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : 0));
      const y = Number(raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : 0));
      const w = Number(raw.width !== undefined ? raw.width : raw.w);
      const h = Number(raw.height !== undefined ? raw.height : raw.h);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return null;
      return { x, y, width: w, height: h };
    }
  } catch {
    return null;
  }
  return null;
}

function blurOutsetReachWithBinding(binding, b) {
  if (binding !== null) return kernelBlurOutset(binding, b);
  const reach = (3 * b) / 2;
  return Number.isFinite(reach) ? reach : GROUP_LAYER_MAX_DIMENSION;
}

function pushFilterFnOutset(binding, fn, outsets) {
  if (!fn || typeof fn !== 'object') return false;
  let name;
  try {
    name = fn.name;
  } catch {
    return false;
  }
  if (typeof name !== 'string') return false;
  const key = name.trim().toLowerCase();
  if (key === 'blur') {
    const b = parseCssPxLength(safeField(fn, 'value'));
    if (b !== null) {
      outsets.push(blurOutsetReachWithBinding(binding, b));
      return true;
    }
  } else if (key === 'drop-shadow' || key === 'drop_shadow' || key === 'dropshadow') {
    const reach = parseShadowOutsetWithBinding(binding, safeField(fn, 'value'), false);
    if (reach > 0) {
      outsets.push(reach);
      return true;
    }
  }
  return false;
}

function collectFilterOutsets(binding, filter, outsets) {
  if (filter === null || filter === undefined) return outsets;
  if (typeof filter === 'string') {
    const tokens = tokenizeFilterFunctions(filter);
    for (let i = 0; i < tokens.length; i += 1) {
      pushFilterFnOutset(binding, tokens[i], outsets);
    }
    return outsets;
  }
  if (typeof filter === 'object') {
    const fns = safeField(filter, 'functions');
    if (Array.isArray(fns)) {
      for (let i = 0; i < fns.length; i += 1) pushFilterFnOutset(binding, fns[i], outsets);
    }
    const shadows = safeField(filter, 'shadows');
    if (Array.isArray(shadows)) {
      for (let i = 0; i < shadows.length; i += 1) {
        const reach = parseShadowOutsetWithBinding(binding, shadows[i], false);
        if (reach > 0) outsets.push(reach);
      }
    }
    const blurPx = safeField(filter, 'blurPx');
    if (blurPx !== undefined && blurPx !== null) {
      const b = parseCssPxLength(blurPx);
      if (b !== null && b > 0) {
        let hasBlurFn = false;
        if (Array.isArray(fns)) {
          for (let i = 0; i < fns.length; i += 1) {
            const fn = fns[i];
            if (fn && typeof fn === 'object' && String(safeField(fn, 'name') || '').trim().toLowerCase() === 'blur') {
              hasBlurFn = true;
              break;
            }
          }
        }
        if (!hasBlurFn) outsets.push(blurOutsetReachWithBinding(binding, b));
      }
    }
  }
  return outsets;
}

function filterHasOutsetsWithBinding(binding, filter) {
  if (filter === null || filter === undefined) return false;
  return collectFilterOutsets(binding, filter, []).length > 0;
}

function filterOutsetsForWithBinding(binding, child) {
  const filter = safeField(child, 'filter');
  if (filter === null || filter === undefined) return EMPTY_OUTSETS;
  return collectFilterOutsets(binding, filter, []);
}

function shadowListOutsetWithBinding(binding, value, { boxShadow = false } = {}) {
  if (value === undefined || value === null) return 0;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    const first = value.length > 0 ? value[0] : undefined;
    const second = value.length > 1 ? value[1] : undefined;
    if ((typeof first === 'number' || typeof first === 'string')
      && (typeof second === 'number' || typeof second === 'string')) {
      if (boxShadow && value.length > 5 && value[5] === true) return 0;
      return parseShadowOutsetWithBinding(binding, value, boxShadow);
    }
    let best = 0;
    for (let i = 0; i < value.length; i += 1) {
      const layer = value[i];
      if (boxShadow && layer && typeof layer === 'object' && !Array.isArray(layer) && !ArrayBuffer.isView(layer) && safeField(layer, 'inset')) continue;
      if (boxShadow && (Array.isArray(layer) || ArrayBuffer.isView(layer)) && layer.length > 5 && layer[5] === true) continue;
      const reach = parseShadowOutsetWithBinding(binding, layer, boxShadow);
      if (reach > best) best = reach;
    }
    return best;
  }
  return parseShadowOutsetWithBinding(binding, value, boxShadow);
}

// POLYGON CLIP CONTRACT (M1262 r1, P2-1): `normalizeClipPath` preserves the
// resolved polygon record (kind/type/fillRule/frozen [x,y] points, bounded
// by MAX_MASK_POINTS before any FBO acquire) and `buildCompositeParams`
// exposes it as `params.clipPath`, but the shipped group fragment
// (`GROUP_LAYER_FRAGMENT` in blur.mjs) declares no `u_mask*` uniforms and
// performs no point-in-polygon test — that path exists only in
// `BACKDROP_COMPOSITE_FRAGMENT`, whose polygon vertices live in an RGBA32F
// data texture with a MAX_MASK_POINTS = 4096 domain ceiling (M1476; no
// 64-slot uniform array). Polygon masking on the default composite
// path is therefore deferred/record-only: a polygon-clipped group
// composites as a border-box rounded-rect quad unless the host consumes
// `params.clipPath` via a custom `options.program` or renderer hook
// (`renderer.compositeLayer`/`compositeGroup`). `shouldAllocateGroupLayer`
// still forces an offscreen layer for a polygon clip so direct-draw
// callers never skip the mask entirely.
function normalizeClipPath(clipPath, width, height) {
  if (clipPath === undefined || clipPath === null) return null;
  if (typeof clipPath === 'object' && !Array.isArray(clipPath) && !ArrayBuffer.isView(clipPath)) {
    const kindRaw = clipPath.kind !== undefined ? String(clipPath.kind) : (clipPath.type !== undefined ? String(clipPath.type) : 'rounded-rect');
    const kind = kindRaw.trim().toLowerCase();
    const radiiSource = clipPath.radii !== undefined ? clipPath.radii : clipPath.radius;
    const radii = radiiSource !== undefined ? normalizeRadii(radiiSource, width, height) : [0, 0, 0, 0];
    const mode = clipPath.mode !== undefined ? String(clipPath.mode) : 'sdf';
    if (kind === 'polygon') {
      const rawPoints = clipPath.points;
      if (!Array.isArray(rawPoints) && !ArrayBuffer.isView(rawPoints)) {
        throw new TypeError('beginGroup: clipPath polygon points must be an array');
      }
      if (rawPoints.length < 3) {
        throw new RangeError(`beginGroup: clipPath polygon needs at least 3 points, got ${rawPoints.length}`);
      }
      // M1262 r1 (P2-1) / M1476: same fail-closed bound as the sibling mask
      // shader (`normalizeBackdropMask` / MAX_MASK_POINTS in blur.mjs), which
      // is texture-backed with a 4096-point domain ceiling (no 64-slot
      // uniform array). The built-in group fragment does not consume polygon
      // points yet (record-only on the default path, see the
      // drawCompositeQuad contract note), but a custom consumer forwarding
      // them to the mask shader must fail closed here instead of
      // truncating/clamping silently.
      if (rawPoints.length > MAX_MASK_POINTS) {
        throw new RangeError(`beginGroup: clipPath polygon has ${rawPoints.length} points, exceeding the ${MAX_MASK_POINTS} point mask domain ceiling`);
      }
      if (clipPath.fillRule !== undefined && clipPath.fillRule !== null
        && clipPath.fillRule !== 'evenodd' && clipPath.fillRule !== 'nonzero') {
        throw new TypeError(`beginGroup: clipPath polygon fillRule must be 'evenodd' or 'nonzero', got ${String(clipPath.fillRule)}`);
      }
      const fillRule = clipPath.fillRule === 'evenodd' ? 'evenodd' : 'nonzero';
      const points = Array.from(rawPoints, (point, i) => {
        let px;
        let py;
        if (Array.isArray(point) || ArrayBuffer.isView(point)) {
          if (point.length < 2) throw new RangeError(`beginGroup: clipPath polygon point ${i} needs 2 entries`);
          px = point[0];
          py = point[1];
        } else if (point && typeof point === 'object') {
          px = point.x !== undefined ? point.x : point.left;
          py = point.y !== undefined ? point.y : point.top;
          if (px === undefined || py === undefined) {
            throw new TypeError(`beginGroup: clipPath polygon point ${i} requires x and y`);
          }
        } else {
          throw new TypeError(`beginGroup: clipPath polygon point ${i} must be { x, y } or [x, y]`);
        }
        const nx = Number(px);
        const ny = Number(py);
        if (!Number.isFinite(nx) || !Number.isFinite(ny)) {
          throw new RangeError(`beginGroup: clipPath polygon point ${i} must be finite, got [${String(px)}, ${String(py)}]`);
        }
        return Object.freeze([nx, ny]);
      });
      return Object.freeze({
        kind: 'polygon',
        type: 'polygon',
        fillRule,
        points: Object.freeze(points),
        radii,
        mode,
      });
    }
    return Object.freeze({
      kind: kindRaw,
      radii,
      mode,
    });
  }
  const radii = normalizeRadii(clipPath, width, height);
  return Object.freeze({ kind: 'rounded-rect', radii, mode: 'sdf' });
}

// M1262: whether a `beginGroup` options object needs its own offscreen layer
// FBO (group opacity isolation, filter/shadow halo capture, clip mask, CSS
// blend backdrop, or an explicit extended window). Pure predicate over the
// same option shapes `beginGroup` accepts — no GL state is touched — so
// direct-draw callers can skip the allocation entirely for `opacity: 1`
// without effects. Identity filters (`filter: 'brightness(1)'`, `none`,
// absent) do not force a layer; a group filter beyond the colour window
// (blur / drop-shadow) does so via its outset or normalized blur.
export function shouldAllocateGroupLayer(groupOptions, options = {}) {
  const opts = groupOptions && typeof groupOptions === 'object' ? groupOptions : {};
  const binding = resolveGroupBoundsKernel(options && options.groupBoundsKernel);
  const rethrowKernel = (err) => {
    if (err instanceof GroupBoundsKernelError || err instanceof ValueCoreAdapterError) throw err;
  };
  let opacityRaw;
  try {
    opacityRaw = opts.opacity !== undefined && opts.opacity !== null ? opts.opacity : opts.alpha;
  } catch {
    return true;
  }
  let opacity = 1;
  try {
    opacity = normalizeGroupOpacity(opacityRaw);
  } catch {
    return true;
  }
  if (opacity < 1) return true;
  if (opts.blend !== undefined && opts.blend !== null) return true;
  const blendRaw = opts.blendMode !== undefined && opts.blendMode !== null ? opts.blendMode : opts.mixBlendMode;
  if (blendRaw !== undefined && blendRaw !== null && !(typeof blendRaw === 'string' && blendRaw.trim() === '')) {
    const key = String(blendRaw).trim().toLowerCase();
    const identity = key === '' || key === 'normal' || key === 'over' || key === 'premult-over'
      || key === 'premultiplied' || key === 'premult' || key === 'straight-alpha' || key === 'straight'
      || key === 'src-alpha' || key === 'none' || key === 'off' || key === 'disabled' || key === '0' || key === '1' || key === '2';
    if (!identity) return true;
    if (typeof blendRaw === 'number' && blendRaw !== 0 && blendRaw !== 1 && blendRaw !== 2) return true;
  }
  if (opts.isolated === true) return true;
  // M1262 r1 (P2-2): mirror `hasIndependentGroupLayerReason` (filters.mjs) so
  // the predicate never disagrees with the established sibling helper on the
  // CSS-string `isolation: 'isolate'` form or the renderer-capture hook.
  // (`beginGroup` itself honors only the boolean `isolated`; the string form
  // forces allocation here so a direct-draw caller cannot silently skip a
  // boundary the sibling helper would keep.)
  if (typeof opts.isolation === 'string' && opts.isolation.trim().toLowerCase() === 'isolate') return true;
  if (opts.rendererCapture === true) return true;
  if (opts.extent !== undefined && opts.extent !== null) return true;
  if (opts.contentOffsetPx !== undefined && opts.contentOffsetPx !== null) {
    const off = opts.contentOffsetPx;
    if (!(Array.isArray(off) && off.length === 2 && Number(off[0]) === 0 && Number(off[1]) === 0)) return true;
  }
  if (opts.clipRect !== undefined && opts.clipRect !== null) return true;
  if (opts.clip !== undefined && opts.clip !== null) return true;
  if (opts.clipPath !== undefined && opts.clipPath !== null) return true;
  if (opts.stencil !== undefined && opts.stencil !== null) return true;
  if (opts.mask !== undefined && opts.mask !== null) return true;
  if (opts.needsOffscreenPass === true || opts.forceOffscreen === true) return true;
  if (opts.needDepth === true) return true;
  if (opts.backdropFilter !== undefined && opts.backdropFilter !== null && opts.backdropFilter !== '') return true;
  try {
    if (filterHasOutsetsWithBinding(binding, opts.filter)) return true;
    if (normalizeGroupFilter(opts.filter) !== null) return true;
  } catch (err) {
    rethrowKernel(err);
    return true;
  }
  const allocBoxShadow = safeField(opts, 'boxShadow');
  const allocTextShadow = safeField(opts, 'textShadow');
  const allocBackdropFilter = safeField(opts, 'backdropFilter');
  try {
    if (shadowListOutsetWithBinding(binding, allocBoxShadow, BOX_SHADOW_OPTS) > 0) return true;
    if (shadowListOutsetWithBinding(binding, allocTextShadow, EMPTY_OPTS) > 0) return true;
    if (filterHasOutsetsWithBinding(binding, allocBackdropFilter)) return true;
  } catch (err) {
    rethrowKernel(err);
    return true;
  }
  let childrenRaw;
  try {
    childrenRaw = opts.children;
  } catch {
    return true;
  }
  if (childrenRaw !== undefined && childrenRaw !== null) {
    const list = Array.isArray(childrenRaw) ? childrenRaw : [childrenRaw];
    for (const child of list) {
      try {
        if (shadowListOutsetWithBinding(binding, safeField(child, 'boxShadow'), BOX_SHADOW_OPTS) > 0) return true;
        if (shadowListOutsetWithBinding(binding, safeField(child, 'textShadow'), EMPTY_OPTS) > 0) return true;
        if (filterOutsetsForWithBinding(binding, child).length > 0) return true;
        if (child && typeof child === 'object' && child.filter !== undefined && child.filter !== null && child.filter !== '') {
          if (normalizeGroupFilter(child.filter) !== null) return true;
        }
      } catch (err) {
        rethrowKernel(err);
        return true;
      }
    }
  }
  return false;
}

const FILTER_UNIFORM_MAX_STEPS = 8;
// M87 r3: shared read-only zero uniforms for the no-filter upload path
// (WebGL uploads never mutate the source; the mock records a copy).
const EMPTY_FILTER_MATRICES = new Float32Array(FILTER_UNIFORM_MAX_STEPS * 9);
const EMPTY_FILTER_OFFSETS = new Float32Array(FILTER_UNIFORM_MAX_STEPS * 3);

/**
 * M872: normalize a group `filter` option into the stepwise descriptor the
 * default groupLayer shader consumes (`u_filterStepCount` /
 * `u_filterMatrixData[72]` / `u_filterOffsetData[24]` / `u_filterAlpha`), or
 * `null` when absent/empty. Accepted inputs mirror `buildFilterMatrix`:
 * CSS chain strings, `buildFilterState` states, stepwise descriptors,
 * `{ matrix, offset, alpha }` objects, the M851 `item.filter` alias
 * (`{ steps, alpha, state }` — the nested `state` wins when present so
 * blur/drop-shadow metadata survives), and single-function forms. Hostile or
 * non-finite step data fails closed (TypeError/RangeError from
 * `buildFilterMatrix`) BEFORE any FBO is acquired, exactly like
 * `normalizeBlendHook`. Steps beyond the 8-slot shader bound fail closed
 * instead of truncating silently (the builder already caps at
 * `FILTER_MAX_OPS` for string inputs; hand-built descriptors are checked).
 *
 * Fail-closed classification (M872 P2-A, mirroring the element-filter pass):
 * a descriptor the builder marks `supported: false` with any unsupported
 * entry other than `drop-shadow` throws a RangeError instead of returning
 * an executable descriptor — `url(...)` and unknown function names must not
 * composite their surviving steps. A truncated chain (`truncated: true`, a
 * `chain>8` unsupported entry, or more steps than the 8-slot bound) throws
 * the same RangeError so the first-8 steps never silently run as the whole
 * chain. One deliberate exception: `drop-shadow` is reported unsupported by
 * `filters.mjs` (no colour step executes for it in this shader), so a
 * drop-shadow-only descriptor still normalizes (shadow geometry remains a
 * filter-exec concern); `supported: false` is blocked unless the unsupported
 * list is drop-shadow-only.
 *
 * Identity collapse (M958): after all fail-closed checks above, a descriptor
 * with zero blur, alpha 1, and steps whose matrices/offsets are ALL exact
 * identity (tolerance 0 — brightness(1), contrast(1), saturate(1), sepia(0),
 * grayscale(0), hue-rotate(0), invert(0), or any chain of exact identity steps)
 * normalizes to `null` just like `filter: 'none'`. Filter-specific work (filter
 * isolation flag and non-zero `u_filterStepCount`) is skipped for such groups,
 * while the group's own layer FBO is still opened normally so group opacity,
 * blend mode, or explicit `isolated` isolation semantics are untouched.
 */
// M750: CSS filter strings are immutable, so normalized descriptors are a pure
// function of the string. Memoize them (bounded) so per-frame beginGroup calls
// with the same filter string reuse one frozen descriptor instead of
// re-parsing and allocating fresh Float32Arrays every frame.
const FILTER_STRING_CACHE_LIMIT = 64;
const FILTER_STRING_CACHE = new Map();

export function normalizeGroupFilter(filter) {
  if (filter === undefined || filter === null) return null;
  if (typeof filter === 'string') {
    if (filter.trim() === '') return null;
    const cached = FILTER_STRING_CACHE.get(filter);
    if (cached !== undefined) return cached;
    const normalized = normalizeGroupFilterSource(filter);
    if (FILTER_STRING_CACHE.size >= FILTER_STRING_CACHE_LIMIT) FILTER_STRING_CACHE.clear();
    FILTER_STRING_CACHE.set(filter, normalized);
    return normalized;
  }
  return normalizeGroupFilterSource(filter);
}

function normalizeGroupFilterSource(filter) {
  let source = filter;
  if (source && typeof source === 'object' && !Array.isArray(source)
    && source.state && typeof source.state === 'object' && Array.isArray(source.state.steps)) {
    source = source.state;
  }
  const descriptor = buildFilterMatrix(source);
  const rawSteps = Array.isArray(descriptor.steps) ? descriptor.steps : [];
  if (rawSteps.length > FILTER_UNIFORM_MAX_STEPS) {
    throw new RangeError(
      `beginGroup: filter steps (${rawSteps.length}) exceed the group shader bound (${FILTER_UNIFORM_MAX_STEPS})`,
    );
  }
  // M872 P2-A: fail closed on unsupported/truncated descriptors (same
  // classification as the element-filter pass). The drop-shadow-only case is
  // allowed through: no colour step executes for drop-shadow in this shader
  // (shadow geometry is a filter-exec concern), so nothing runs silently.
  const rawUnsupported = Array.isArray(descriptor.unsupported) ? descriptor.unsupported : EMPTY_LIST;
  const blockingUnsupported = [];
  let hasChainPrefix = false;
  let onlyDropShadowUnsupported = rawUnsupported.length > 0;
  for (let ui = 0; ui < rawUnsupported.length; ui += 1) {
    const entry = rawUnsupported[ui];
    if (entry !== 'drop-shadow') {
      blockingUnsupported.push(entry);
      onlyDropShadowUnsupported = false;
    }
    if (typeof entry === 'string' && entry.startsWith('chain>')) hasChainPrefix = true;
  }
  if (descriptor.truncated || hasChainPrefix) {
    throw new RangeError(
      'beginGroup: filter chain exceeds the 8-step group shader bound (truncated steps never run)',
    );
  }
  if (blockingUnsupported.length > 0
    || (descriptor.supported === false && !onlyDropShadowUnsupported)) {
    throw new RangeError(
      `beginGroup: unsupported filter function(s) [${blockingUnsupported.join(', ')}] fail closed`,
    );
  }
  const matrices = new Float32Array(FILTER_UNIFORM_MAX_STEPS * 9);
  const offsets = new Float32Array(FILTER_UNIFORM_MAX_STEPS * 3);
  const steps = [];
  let allIdentity = true;
  for (let index = 0; index < rawSteps.length; index += 1) {
    const step = rawSteps[index];
    const rawMatrix = step.matrix;
    const matrix = [];
    for (let entryIndex = 0; entryIndex < rawMatrix.length; entryIndex += 1) {
      const rawEntry = rawMatrix[entryIndex];
      const n = Number(rawEntry);
      if (!Number.isFinite(n)) {
        throw new RangeError(`beginGroup: filter.steps[${index}].matrix[${entryIndex}] must be finite, got ${String(rawEntry)}`);
      }
      matrix.push(n);
    }
    const offsetRaw = Array.isArray(step.offset) ? step.offset : [0, 0, 0];
    const offset = [];
    for (let entryIndex = 0; entryIndex < 3; entryIndex += 1) {
      const rawEntry = offsetRaw[entryIndex];
      const n = Number(rawEntry === undefined ? 0 : rawEntry);
      if (!Number.isFinite(n)) {
        throw new RangeError(`beginGroup: filter.steps[${index}].offset[${entryIndex}] must be finite, got ${String(rawEntry)}`);
      }
      offset.push(n);
    }
    const base = index * 9;
    for (let i = 0; i < 9; i += 1) matrices[base + i] = matrix[i];
    const offBase = index * 3;
    for (let i = 0; i < 3; i += 1) offsets[offBase + i] = offset[i];
    steps.push(Object.freeze({
      name: step.name || 'step',
      value: step.value,
      matrix: Object.freeze(matrix),
      offset: Object.freeze(offset),
      alpha: 1,
    }));
    if (allIdentity && !isIdentityColorMatrix(matrix, offset)) allIdentity = false;
  }
  const alphaRaw = descriptor.alpha !== undefined && descriptor.alpha !== null ? Number(descriptor.alpha) : 1;
  if (!Number.isFinite(alphaRaw)) {
    throw new RangeError(`beginGroup: filter alpha must be finite, got ${String(descriptor.alpha)}`);
  }
  const alpha = alphaRaw < 0 ? 0 : alphaRaw > 1 ? 1 : alphaRaw;
  const blurRaw = descriptor.blurPx !== undefined && descriptor.blurPx !== null ? Number(descriptor.blurPx) : 0;
  const blurPx = Number.isFinite(blurRaw) && blurRaw > 0 ? blurRaw : 0;
  // M958: collapse provably exact identity descriptors (brightness(1),
  // contrast(1), saturate(1), sepia(0), grayscale(0), hue-rotate(0), invert(0),
  // all-noop step lists with zero blur and alpha 1) to `null` AFTER all
  // fail-closed unsupported/truncated/finite checks above. Non-identity steps
  // or alpha != 1 still return a descriptor; `blurPx > 0` still returns a
  // descriptor for filter-exec (group-layer only uploads colour uniforms, and
  // callers decide blur passes separately).
  if (alpha === 1 && blurPx <= 0 && allIdentity) return null;
  let needsBlurOrDrop = blurPx > 0;
  if (!needsBlurOrDrop && Array.isArray(descriptor.functions)) {
    const fns = descriptor.functions;
    for (let fi = 0; fi < fns.length; fi += 1) {
      const fn = fns[fi];
      if (fn && (fn.name === 'blur' || fn.name === 'drop-shadow')) {
        needsBlurOrDrop = true;
        break;
      }
    }
  }
  return Object.freeze({
    kind: 'filter-steps',
    steps: Object.freeze(steps),
    clampEachStep: true,
    stepCount: steps.length,
    alpha,
    filterAlpha: alpha,
    blurPx,
    needsOffscreenPass: Boolean(descriptor.needsOffscreenPass) || needsBlurOrDrop,
    supported: descriptor.supported !== false,
    unsupported: Object.freeze(rawUnsupported.slice()),
    truncated: Boolean(descriptor.truncated),
    functions: Array.isArray(descriptor.functions) ? descriptor.functions : [],
    matrices,
    offsets,
  });
}

// M872: upload the normalized stepwise filter (normalizeGroupFilter) to the
// bound group program. Uniforms the program does not declare (custom
// programs, renderer hooks) resolve to null and are skipped silently, matching
// the u_matrix/u_opacity contract. Absent filters upload the identity
// defaults (stepCount 0, alpha 1, zero content offset, legacy quad size) so a
// stale value from a previous filtered draw on the same program can never
// tint an unfiltered group.
//
// CUSTOM-PROGRAM CONTRACT (M872 P2-4): hosts passing `options.program`
// compiled from `shaderSources.groupLayerFragment` MUST upload
// `u_filterAlpha` themselves on every composite (1 for identity) — WebGL
// defaults it to 0.0, which blanks the group, and `opacity(0)` being valid
// forbids a 0-as-1 sentinel. This helper uploads it on the built-in path
// (and for custom programs too, when the uniform is declared on the bound
// program); hosts that bypass the compositor's upload entirely (own draw
// loop) own the `u_filterAlpha = 1` identity upload. See the contract note
// above `GROUP_LAYER_FRAGMENT` in `blur.mjs`.
function uploadGroupFilterUniforms(gl, program, locateUniform, filter, contentOffsetPx, quadSizePx) {
  const stepCountLoc = locateUniform(program, 'u_filterStepCount');
  if (stepCountLoc !== null && stepCountLoc !== undefined && typeof gl.uniform1i === 'function') {
    gl.uniform1i(stepCountLoc, filter ? filter.stepCount : 0);
  }
  const alphaLoc = locateUniform(program, 'u_filterAlpha');
  if (alphaLoc !== null && alphaLoc !== undefined && typeof gl.uniform1f === 'function') {
    gl.uniform1f(alphaLoc, filter ? filter.alpha : 1);
  }
  const matrixLoc = locateUniform(program, 'u_filterMatrixData');
  if (matrixLoc !== null && matrixLoc !== undefined && typeof gl.uniform1fv === 'function') {
    gl.uniform1fv(matrixLoc, filter ? filter.matrices : EMPTY_FILTER_MATRICES);
  }
  const offsetLoc = locateUniform(program, 'u_filterOffsetData');
  if (offsetLoc !== null && offsetLoc !== undefined && typeof gl.uniform1fv === 'function') {
    gl.uniform1fv(offsetLoc, filter ? filter.offsets : EMPTY_FILTER_OFFSETS);
  }
  const contentLoc = locateUniform(program, 'u_contentOffsetPx');
  if (contentLoc !== null && contentLoc !== undefined && typeof gl.uniform2f === 'function') {
    const off = contentOffsetPx || ZERO_PAIR;
    gl.uniform2f(contentLoc, off[0] || 0, off[1] || 0);
  }
  const quadLoc = locateUniform(program, 'u_quadSizePx');
  if (quadLoc !== null && quadLoc !== undefined && typeof gl.uniform2f === 'function') {
    const size = quadSizePx || ZERO_PAIR;
    gl.uniform2f(quadLoc, size[0] || 0, size[1] || 0);
  }
}

// M1045: enforce clipRect at composite time via the parent target's GL scissor
// (`entry.clipScissor` is precomputed in parent framebuffer window coords using
// the exact `win` mapping of GROUP_LAYER_VERTEX for `entry.parentViewport`).
// Intersects with an already-active caller scissor instead of widening it.
// endGroup restores the caller's scissor box + enable bit via savedState.
function applyCompositeScissor(gl, entry) {
  const box = entry.clipScissor;
  if (!box) {
    callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
    return;
  }
  let x0 = box[0];
  let y0 = box[1];
  let x1 = box[0] + box[2];
  let y1 = box[1] + box[3];
  if (entry.parentScissorEnabled && entry.parentScissorBox) {
    const ps = entry.parentScissorBox;
    x0 = Math.max(x0, ps[0]);
    y0 = Math.max(y0, ps[1]);
    x1 = Math.min(x1, ps[0] + ps[2]);
    y1 = Math.min(y1, ps[1] + ps[3]);
  }
  const sx = Math.floor(x0);
  const sy = Math.floor(y0);
  const sw = Math.max(0, Math.ceil(x1) - sx);
  const sh = Math.max(0, Math.ceil(y1) - sy);
  callIf(gl, 'scissor', sx, sy, sw, sh);
  callIf(gl, 'enable', enumOf(gl, 'SCISSOR_TEST'));
}

// The FBO pool does not clear on acquire (`clearOnAcquire` defaults to false),
// so a recycled snapshot attachment still holds pixels from its previous
// lease. Clear the whole bucket attachment to transparent black before the
// copy/blit so bucket padding rows outside the captured content can never be
// sampled as stale backdrop pixels. `clear` ignores the viewport but honors
// the scissor test, so bind the target, disable scissor, and restore the
// caller's draw binding / clear color / scissor enable bit afterwards.
function clearSnapshotTarget(gl, framebuffer) {
  const trackedDraw = readTrackedDrawFramebuffer(gl);
  const prevDraw = trackedDraw === undefined ? null : trackedDraw;
  const prevClear = readTrackedClearColor(gl);
  const scissorWasEnabled = readTrackedCapEnabled(gl, 'SCISSOR_TEST');
  bindDrawFramebuffer(gl, framebuffer);
  callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
  if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
  callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT'));
  if (prevClear && typeof gl.clearColor === 'function') {
    gl.clearColor(prevClear[0], prevClear[1], prevClear[2], prevClear[3]);
  }
  if (scissorWasEnabled) callIf(gl, 'enable', enumOf(gl, 'SCISSOR_TEST'));
  bindDrawFramebuffer(gl, prevDraw);
}

// M1477 (blueprint §4.3): clear only the bucket padding strips of a freshly
// acquired group FBO — the right strip [contentW, bucketW) x [0, bucketH)
// and the top strip [0, contentW) x [contentH, bucketH) in bottom-up GL
// texel coordinates — to transparent black. Used when `opts.clear === false`
// so the content region keeps caller intent while padding can never leak
// stale pool pixels. Restores the caller's clear color, scissor box and
// scissor enable bit.
function clearLayerPadding(gl, width, height, contentW, contentH, depthStencil, savedState) {
  const bucketW = Math.max(0, Math.floor(Number(width)));
  const bucketH = Math.max(0, Math.floor(Number(height)));
  const cw = Math.min(bucketW, Math.max(0, Math.floor(Number(contentW))));
  const ch = Math.min(bucketH, Math.max(0, Math.floor(Number(contentH))));
  const padRight = bucketW - cw;
  const padTop = bucketH - ch;
  if (!(padRight > 0 || padTop > 0)) return false;
  const prevClear = readTrackedClearColor(gl);
  const mask = enumOf(gl, 'COLOR_BUFFER_BIT')
    | (depthStencil ? enumOf(gl, 'DEPTH_BUFFER_BIT') | enumOf(gl, 'STENCIL_BUFFER_BIT') : 0);
  callIf(gl, 'enable', enumOf(gl, 'SCISSOR_TEST'));
  if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
  if (padRight > 0) {
    callIf(gl, 'scissor', cw, 0, padRight, bucketH);
    callIf(gl, 'clear', mask);
  }
  if (padTop > 0) {
    callIf(gl, 'scissor', 0, ch, cw, padTop);
    callIf(gl, 'clear', mask);
  }
  if (prevClear && typeof gl.clearColor === 'function') {
    gl.clearColor(prevClear[0], prevClear[1], prevClear[2], prevClear[3]);
  }
  const scissorWasEnabled = savedState && savedState.caps ? savedState.caps.SCISSOR_TEST === true : false;
  if (scissorWasEnabled) callIf(gl, 'enable', enumOf(gl, 'SCISSOR_TEST'));
  else callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
  if (savedState && savedState.scissorBox) {
    callIf(gl, 'scissor', savedState.scissorBox[0], savedState.scissorBox[1], savedState.scissorBox[2], savedState.scissorBox[3]);
  }
  return true;
}

const INTERIOR_BLEND_CACHE = new WeakMap();

function interiorBlendFactors(gl, premultiplied) {
  // M588: cache the fixed-function interior blend factor tuple per context so
  // every beginGroup does not allocate a fresh 4-element array on the hot path.
  let cache = INTERIOR_BLEND_CACHE.get(gl);
  if (!cache) {
    cache = { premultiplied: null, straight: null };
    INTERIOR_BLEND_CACHE.set(gl, cache);
  }
  if (premultiplied) {
    if (!cache.premultiplied) {
      cache.premultiplied = Object.freeze([
        enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'),
        enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'),
      ]);
    }
    return cache.premultiplied;
  }
  if (!cache.straight) {
    cache.straight = Object.freeze([
      enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'),
      enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'),
    ]);
  }
  return cache.straight;
}

const COMPOSITE_BLEND_CACHE = new WeakMap();

function compositeBlendFactors(gl, mode) {
  // Static constant-table lift: the factor tuples depend only on (gl, mode),
  // so cache them per context instead of allocating a fresh 4-element array
  // on every composite draw of every frame.
  let cache = COMPOSITE_BLEND_CACHE.get(gl);
  if (!cache) {
    cache = Object.create(null);
    COMPOSITE_BLEND_CACHE.set(gl, cache);
  }
  const key = typeof mode === 'string' ? mode : 'default';
  const hit = cache[key];
  if (hit) return hit;
  let factors;
  switch (mode) {
    case 'straight-alpha':
      factors = [enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
      break;
    case 'plus-lighter':
      factors = [enumOf(gl, 'ONE'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE')];
      break;
    case 'none':
      factors = [enumOf(gl, 'ONE'), enumOf(gl, 'ZERO'), enumOf(gl, 'ONE'), enumOf(gl, 'ZERO')];
      break;
    default: {
      const id = LINEAR_BLEND_ID_BY_MODE[mode];
      if (id !== undefined && id > 0) {
        // Shader blend path: the fragment outputs the fully composited premultiplied
        // result, so fixed-function blending must replace (ONE, ZERO), not over-blend.
        factors = [enumOf(gl, 'ONE'), enumOf(gl, 'ZERO'), enumOf(gl, 'ONE'), enumOf(gl, 'ZERO')];
      } else {
        factors = [enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
      }
    }
  }
  cache[key] = factors;
  return factors;
}

// Upload blend state, preferring the Separate entry points and falling back to the
// non-separate WebGL1-era forms when a (mock/partial) context lacks them, so a requested
// hook/mode is never silently dropped in favour of stale caller blend state. When the RGB
// and alpha channels differ the non-separate fallback cannot express the request: apply the
// RGB channel and leave alpha untouched rather than failing the draw.
function applyBlendFuncSeparate(gl, factors) {
  if (typeof gl.blendFuncSeparate === 'function') {
    gl.blendFuncSeparate(factors[0], factors[1], factors[2], factors[3]);
  } else if (typeof gl.blendFunc === 'function') {
    gl.blendFunc(factors[0], factors[1]);
  }
}

function applyBlendEquationSeparate(gl, equationRgb, equationAlpha) {
  if (typeof gl.blendEquationSeparate === 'function') {
    gl.blendEquationSeparate(equationRgb, equationAlpha);
  } else if (typeof gl.blendEquation === 'function') {
    gl.blendEquation(equationRgb);
  }
}

export const groupLayerShaderSources = Object.freeze({
  vertex: shaderSources.groupLayerVertex,
  fragment: shaderSources.groupLayerFragment,
});

// Cross-function bind dedupe: the shared per-context tracker observes every
// wrapped bindFramebuffer/useProgram write, so binding the already-bound
// framebuffer/program is a no-op and skipped. Contexts without a getParameter
// channel cannot be tracked (raw writes would go unseen), so they keep the
// unconditional bind path.
function trackerAuthoritative(gl) {
  return Boolean(gl && typeof gl.getParameter === 'function');
}

function bindDrawFramebuffer(gl, framebuffer) {
  const target = framebuffer === undefined ? null : framebuffer;
  if (trackerAuthoritative(gl)) {
    const tracked = readTrackedDrawFramebuffer(gl);
    if (tracked !== undefined && tracked === target) return;
  }
  callIf(gl, 'bindFramebuffer', enumOf(gl, 'DRAW_FRAMEBUFFER'), target);
}

function bindReadFramebuffer(gl, framebuffer) {
  const target = framebuffer === undefined ? null : framebuffer;
  if (trackerAuthoritative(gl)) {
    const tracked = readTrackedReadFramebuffer(gl);
    if (tracked !== undefined && tracked === target) return;
  }
  callIf(gl, 'bindFramebuffer', enumOf(gl, 'READ_FRAMEBUFFER'), target);
}

function bindProgram(gl, program) {
  const target = program || null;
  if (trackerAuthoritative(gl)) {
    const tracked = readTrackedCurrentProgram(gl);
    if (tracked !== undefined && tracked === target) return;
  }
  callIf(gl, 'useProgram', target);
}

function restoreState(gl, saved) {
  if (!saved) return;
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  bindDrawFramebuffer(gl, saved.drawFb || null);
  if (saved.readFb !== undefined) bindReadFramebuffer(gl, saved.readFb);
  if (saved.viewport) {
    callIf(gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.scissorBox) {
    callIf(gl, 'scissor', saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
  }
  bindProgram(gl, saved.prog || null);
  if (typeof gl.bindVertexArray === 'function' && saved.vao !== undefined) {
    callIf(gl, 'bindVertexArray', saved.vao || null);
  }
  if (saved.clearColor) {
    if (typeof gl.clearColor === 'function') {
      gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
    }
  }
  const savedCaps = saved.caps;
  for (let i = 0; i < RESTORE_CAP_NAMES.length; i += 1) {
    const key = RESTORE_CAP_NAMES[i];
    const enabled = savedCaps[key];
    if (enabled === undefined) continue;
    if (enabled) callIf(gl, 'enable', enumOf(gl, key));
    else callIf(gl, 'disable', enumOf(gl, key));
  }
  const b = saved.blend;
  const rgbSrc = b[0];
  const rgbDst = b[1];
  if (rgbSrc !== undefined && rgbSrc !== null && rgbDst !== undefined && rgbDst !== null) {
    const srcAlpha = b[2] === undefined || b[2] === null ? rgbSrc : b[2];
    const dstAlpha = b[3] === undefined || b[3] === null ? rgbDst : b[3];
    if (typeof gl.blendFuncSeparate === 'function') {
      callIf(gl, 'blendFuncSeparate', rgbSrc, rgbDst, srcAlpha, dstAlpha);
    } else if (typeof gl.blendFunc === 'function') {
      // Non-separate fallback mirrors applyBlendFuncSeparate: RGB channel only.
      gl.blendFunc(rgbSrc, rgbDst);
    }
  }
  if (b[4] !== undefined && b[4] !== null) {
    if (typeof gl.blendEquationSeparate === 'function') {
      callIf(gl, 'blendEquationSeparate', b[4], b[5] === undefined || b[5] === null ? b[4] : b[5]);
    } else if (typeof gl.blendEquation === 'function') {
      gl.blendEquation(b[4]);
    }
  }
  callIf(gl, 'activeTexture', texture0);
  callIf(gl, 'bindTexture', textureTarget, saved.unit0Binding);
  if (saved.activeTex !== undefined && saved.activeTex !== texture0) {
    callIf(gl, 'activeTexture', saved.activeTex);
    callIf(gl, 'bindTexture', textureTarget, saved.activeBinding);
  }
  if (saved.activeTex !== undefined) callIf(gl, 'activeTexture', saved.activeTex);
}

// Per-program uniform location cache: WeakMap keyed by the program object (the
// entry dies with the program, so a deleted/recreated program object is
// re-queried) -> Map(name -> location | null). Null results (inactive uniforms)
// are cached too; the names queried by this module are a fixed set, so each
// map stays bounded. Locations are opaque GL objects and are never mutated.
const UNIFORM_LOCATIONS = new WeakMap();

export function createLayerCompositor(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('createLayerCompositor: options object is required');
  }
  const { gl, fboPool, renderer = null } = options;
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw new TypeError('createLayerCompositor: gl is required');
  }
  if (!fboPool || typeof fboPool.acquire !== 'function' || typeof fboPool.release !== 'function') {
    throw new TypeError('createLayerCompositor: fboPool with acquire/release is required');
  }

  const defaultViewport = Array.isArray(options.viewport) && options.viewport.length >= 4
    ? options.viewport.slice(0, 4)
    : null;
  const clampToViewport = options.clampToViewport !== false;
  const groupBoundsKernelOption = options.groupBoundsKernel;
  const defaultDpr = options.dpr === undefined || options.dpr === null ? 1 : Number(options.dpr);
  if (!Number.isFinite(defaultDpr) || defaultDpr <= 0) {
    throw new RangeError(`createLayerCompositor: dpr must be a positive finite number, got ${String(options.dpr)}`);
  }

  // M476: gl.getError() is a synchronous pipeline query. Polling it before and
  // after every CSS-blend backdrop snapshot stalled the shared WebGL context on
  // the composite hot path, so the default is a sampled check: the GL error
  // flag is sticky until read, so an error still surfaces at the next poll.
  // `glErrorCheck: 'strict'` (or `strictGlError: true`) restores the
  // per-snapshot drain; `'off'` disables polling entirely.
  const glErrorCheckOption = options.glErrorCheck !== undefined ? options.glErrorCheck : options.strictGlError;
  const glErrorCheckMode = glErrorCheckOption === true || glErrorCheckOption === 'strict' || glErrorCheckOption === 'on'
    ? 'strict'
    : (glErrorCheckOption === false || glErrorCheckOption === 'off' || glErrorCheckOption === 'none' ? 'off' : 'throttled');
  const glErrorCheckIntervalRaw = options.glErrorCheckInterval === undefined || options.glErrorCheckInterval === null
    ? 32
    : Number(options.glErrorCheckInterval);
  const glErrorCheckInterval = Number.isInteger(glErrorCheckIntervalRaw) && glErrorCheckIntervalRaw > 0
    ? glErrorCheckIntervalRaw
    : 32;

  const stack = [];
  const handleEntries = new WeakMap();
  let nextGroupId = 1;
  let openedCount = 0;
  let closedCount = 0;
  let compositeDraws = 0;
  let glErrorSnapshotCount = 0;
  let filteredGroupCount = 0;
  let skippedDraws = 0;
  let skippedGroupCount = 0;
  let acquireCount = 0;
  // Reused across every composite draw (WebGL copies uniform data synchronously),
  // so per-frame group compositing does not allocate a fresh Float32Array(9) per group.
  const matrix3Scratch = new Float32Array(9);
  let releaseCount = 0;
  let disposed = false;
  const blendModesUsed = new Set();

  let resolvedDefaultProgram = null;
  let defaultProgramResolved = false;
  let defaultVao = null;
  let defaultVaoResolved = false;

  function resolveProgram() {
    if (options.program) return options.program;
    if (!defaultProgramResolved) {
      defaultProgramResolved = true;
      const programs = options.programs || createCompositePrograms(gl);
      resolvedDefaultProgram = programs && programs.groupLayer ? programs.groupLayer : null;
    }
    if (!resolvedDefaultProgram) {
      throw new Error('createLayerCompositor: default group layer program could not be created; pass options.program');
    }
    return resolvedDefaultProgram;
  }

  function resolveDefaultVao() {
    if (!defaultVaoResolved) {
      defaultVaoResolved = true;
      defaultVao = typeof gl.createVertexArray === 'function' ? callIf(gl, 'createVertexArray') : null;
    }
    return defaultVao;
  }

  function uniformLocation(program, name) {
    let map = UNIFORM_LOCATIONS.get(program);
    if (!map) {
      map = new Map();
      UNIFORM_LOCATIONS.set(program, map);
    }
    const hit = map.get(name);
    if (hit !== undefined) return hit;
    const loc = typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, name) : null;
    map.set(name, loc);
    return loc;
  }

  function currentViewport() {
    const raw = readTrackedViewport(gl);
    if (raw) return raw;
    if (defaultViewport) return defaultViewport.slice();
    if (fboPool.maxWidth && fboPool.maxHeight) return [0, 0, fboPool.maxWidth, fboPool.maxHeight];
    return [0, 0, 1024, 1024];
  }

  function currentFramebuffer() {
    return readTrackedDrawFramebuffer(gl);
  }

  function computeTargetRect(bounds, frameW, frameH) {
    let x;
    let y;
    let w;
    let h;
    if (bounds === undefined || bounds === null) {
      x = 0;
      y = 0;
      w = frameW;
      h = frameH;
    } else if (Array.isArray(bounds) || ArrayBuffer.isView(bounds)) {
      x = Number(bounds[0]);
      y = Number(bounds[1]);
      w = Number(bounds[2]);
      h = Number(bounds[3]);
    } else {
      x = Number(bounds.x !== undefined ? bounds.x : (bounds.left !== undefined ? bounds.left : 0));
      y = Number(bounds.y !== undefined ? bounds.y : (bounds.top !== undefined ? bounds.top : 0));
      w = Number(bounds.width !== undefined ? bounds.width : bounds.w);
      h = Number(bounds.height !== undefined ? bounds.height : bounds.h);
    }
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) {
      throw new RangeError(`beginGroup: bounds must be finite numbers, got [${[x, y, w, h].join(', ')}]`);
    }
    if (w <= 0 || h <= 0) {
      throw new RangeError(`beginGroup: bounds width/height must be > 0, got ${w}x${h}`);
    }
    if (clampToViewport && frameW > 0 && frameH > 0) {
      const x0 = Math.max(0, Math.min(frameW, Math.floor(x)));
      const y0 = Math.max(0, Math.min(frameH, Math.floor(y)));
      const x1 = Math.max(x0, Math.min(frameW, Math.ceil(x + w)));
      const y1 = Math.max(y0, Math.min(frameH, Math.ceil(y + h)));
      const clipped = x0 !== Math.floor(x) || y0 !== Math.floor(y) || x1 - x0 !== w || y1 - y0 !== h;
      return { x: x0, y: y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0), clipped };
    }
    return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(w), height: Math.ceil(h), clipped: false };
  }

  function transformRectBoundsArray(rect, matrix, out) {
    const a = matrix[0];
    const b = matrix[1];
    const c = matrix[2];
    const d = matrix[3];
    const tx = matrix[4];
    const ty = matrix[5];
    if (a === 1 && b === 0 && c === 0 && d === 1 && tx === 0 && ty === 0) {
      out[0] = rect.x;
      out[1] = rect.y;
      out[2] = rect.width;
      out[3] = rect.height;
      return out;
    }
    const x0 = rect.x;
    const y0 = rect.y;
    const x1 = rect.x + rect.width;
    const y1 = rect.y + rect.height;
    const qx0 = a * x0 + c * y0 + tx;
    const qy0 = b * x0 + d * y0 + ty;
    const qx1 = a * x1 + c * y0 + tx;
    const qy1 = b * x1 + d * y0 + ty;
    const qx2 = a * x0 + c * y1 + tx;
    const qy2 = b * x0 + d * y1 + ty;
    const qx3 = a * x1 + c * y1 + tx;
    const qy3 = b * x1 + d * y1 + ty;
    const minX = Math.min(qx0, qx1, qx2, qx3);
    const maxX = Math.max(qx0, qx1, qx2, qx3);
    const minY = Math.min(qy0, qy1, qy2, qy3);
    const maxY = Math.max(qy0, qy1, qy2, qy3);
    out[0] = minX;
    out[1] = minY;
    out[2] = maxX - minX;
    out[3] = maxY - minY;
    return out;
  }

  // Column-major 3x3 affine mapping layer-local pixel coordinates to parent-target page
  // coordinates. Layer-local pixels have origin at the rect top-left with y down
  // (0..rect.width, 0..rect.height), matching the attributeless quad in GROUP_LAYER_VERTEX:
  //   parentPage = localMatrix * (rect.x + localX, rect.y + localY)
  // => [a, b, 0, c, d, 0, a*rect.x + c*rect.y + tx, b*rect.x + d*rect.y + ty, 1].
  function layerQuadMatrix(rect, matrix) {
    const a = matrix[0]; const b = matrix[1]; const c = matrix[2]; const d = matrix[3]; const tx = matrix[4]; const ty = matrix[5];
    return [
      a, b, 0,
      c, d, 0,
      a * rect.x + c * rect.y + tx,
      b * rect.x + d * rect.y + ty,
      1,
    ];
  }

  function buildCompositeParams(entry) {
    const rect = entry.rect;
    // M872 extended quads: the layer FBO covers layerRect (the extent), so
    // the sampled uv spans the whole attachment; content-local coordinates in
    // the shader come from subtracting contentOffsetPx (u_contentOffsetPx).
    const layerRect = entry.layerRect || rect;
    // M1477 (blueprint §4.3): explicit contentRect UV mapping. The pooled
    // attachment is a 32px bucket (bucketW x bucketH) while the rendered
    // content occupies exactly [0, contentW) x [0, contentH) bottom-up
    // texels, so [0, 1] maps onto [0, contentW/allocW] x [0, contentH/allocH].
    // Bucket padding never enters the UV rect; content pixels map 1:1.
    const entryDpr = Number.isFinite(entry.dpr) && entry.dpr > 0 ? entry.dpr : 1;
    const contentW = Number.isFinite(entry.contentW) && entry.contentW > 0
      ? entry.contentW
      : Math.ceil(layerRect.width * entryDpr);
    const contentH = Number.isFinite(entry.contentH) && entry.contentH > 0
      ? entry.contentH
      : Math.ceil(layerRect.height * entryDpr);
    const uvRect = [0, 0, contentW / entry.fboHandle.width, contentH / entry.fboHandle.height];
    // Composite contract (vertex-stage affine transform, arbitrary 2D affine matrices):
    // - Each group's layer is rasterized in page coordinates inside rect (layer FBO).
    // - The composite draws a unit quad whose layer-local pixels (top-left origin, y down) are
    //   transformed by the group's own localMatrix (via u_matrix, column-major 3x3) into
    //   parent-target page coordinates. Ancestors apply their own localMatrix once when they
    //   composite, matching world = parent * local; nested transforms never accumulate twice.
    // - The GL viewport is fixed to the parent target viewport (entry.parentViewport), and the
    //   vertex shader projects parent page coordinates through u_viewport (same page->window
    //   mapping the parent target uses to capture content). Rotation, mirroring, skew,
    //   translate and scale all work through this single vertex transform for both the
    //   default groupLayer program and caller-supplied custom programs.
    const placementRect = transformRectBoundsArray(rect, entry.localMatrix, [0, 0, 0, 0]);
    const drawViewport = entry.parentViewport.slice();
    // Vertex quad spans the layer (extent) rect: layer-local pixels are
    // extent-local, and layerQuadMatrix anchors them at the extent origin.
    // Content placement (placementRect) above stays on the content rect.
    const quadMatrix = layerQuadMatrix(layerRect, entry.localMatrix);
    // Content-origin matrix: maps content-local shader coords (localPos) to
    // parent page = localMatrix * (rect + localPos). Exposed for hosts/custom
    // programs that composite in their own draw loop; the built-in blend path
    // does NOT upload it to the shared u_matrix (the vertex stage needs
    // quadMatrix - see drawCompositeQuad, P2-1 r4). It equals quadMatrix
    // byte-identically when contentOffsetPx is [0, 0].
    const contentMatrix = layerQuadMatrix(rect, entry.localMatrix);
    const layerSize = entry.quadSizePx ? entry.quadSizePx.slice() : [rect.width, rect.height];
    const params = {
      groupId: entry.groupId,
      texture: entry.fboHandle.texture,
      framebuffer: entry.fboHandle.framebuffer,
      layerWidth: entry.fboHandle.width,
      layerHeight: entry.fboHandle.height,
      contentWidth: rect.width,
      contentHeight: rect.height,
      contentW,
      contentH,
      contentRect: [0, 0, uvRect[2], uvRect[3]],
      dpr: entryDpr,
      uvRect,
      opacity: entry.opacity,
      alpha: entry.opacity,
      matrix: entry.matrix,
      localMatrix: entry.localMatrix,
      quadMatrix,
      contentMatrix,
      matrix3: quadMatrix,
      layerSize,
      frameSize: entry.frameSize,
      blendMode: entry.blendMode,
      cssBlendMode: entry.cssBlendMode,
      premultiplied: entry.premultiplied,
      rect: [rect.x, rect.y, rect.width, rect.height],
      placementRect,
      viewport: drawViewport,
      drawViewport,
      layerViewport: entry.layerViewport,
      parentAttachmentSize: entry.parentAttachmentSize || null,
      filter: entry.filter || null,
      isolated: Boolean(entry.isolated),
      contentOffsetPx: entry.contentOffsetPx,
      quadSizePx: entry.quadSizePx || null,
      radii: entry.radii || ZERO_RADII,
      clipPath: entry.clipPath || null,
      clipRect: entry.clipRect ? { ...entry.clipRect } : null,
      stencil: entry.stencil || null,
      blendHook: entry.blendHook || null,
      blendId: entry.blendId,
      backdropRect: entry.backdropRect ? entry.backdropRect.slice() : null,
      backdropTexture: entry.backdropTexture || null,
      backdropFrameWidth: entry.backdropRect ? entry.backdropRect[2] : 0,
      backdropFrameHeight: entry.backdropRect ? entry.backdropRect[3] : 0,
      backdropSampleRect: null,
      mixBlendMode: entry.cssBlendMode,
      targetFramebuffer: entry.parentFramebuffer,
      targetViewport: drawViewport,
    };
    if (entry.clipScissor) params.clipScissor = entry.clipScissor;
    return params;
  }

  function drawCompositeQuad(entry) {
    const params = buildCompositeParams(entry);
    entry.compositeParams = params;

    if (entry.opacity <= 0) {
      params.skipped = true;
      params.transparent = true;
      skippedDraws += 1;
      return params;
    }

    const { drawViewport, uvRect, quadMatrix, layerSize } = params;
    const parentDpr = Number.isFinite(entry.parentDpr) && entry.parentDpr > 0 ? entry.parentDpr : 1;
    // M1477: when compositing into a dpr-scaled parent layer FBO the GL
    // viewport is the device-scaled parent viewport; the uploaded u_viewport
    // stays the logical parent viewport (NDC is resolution-independent).
    const deviceVpX = drawViewport[0] * parentDpr;
    const deviceVpY = drawViewport[1] * parentDpr;
    const deviceVpW = drawViewport[2] * parentDpr;
    const deviceVpH = drawViewport[3] * parentDpr;
    const blendId = entry.blendId || 0;
    const wantsShaderBlend = blendId > 0 && !entry.blendHook
      && !(renderer && (typeof renderer.compositeLayer === 'function' || typeof renderer.compositeGroup === 'function'))
      && !options.program;

    if (renderer && typeof renderer.compositeLayer === 'function') {
      renderer.compositeLayer(params);
      compositeDraws += 1;
      return params;
    }
    if (renderer && typeof renderer.compositeGroup === 'function') {
      renderer.compositeGroup(params);
      compositeDraws += 1;
      return params;
    }

    // Opacity-group isolation contract (exactly one group-alpha multiply):
    // `entry.opacity` is consumed here — uploaded once as `u_opacity` and
    // applied by the group fragment as `src * (u_opacity * coverage *
    // u_filterAlpha)` — and is never folded into the interior child state
    // set by beginGroup (clear + premultiplied-over accumulation at full
    // child alpha, exposed as `interiorBlend` on the entry). The compositor
    // keeps no ambient "current group opacity" for children to multiply by,
    // so overlapping children accumulate at full strength inside the FBO and
    // dim exactly once, when the finished group texture composites. Nested
    // groups compose the same way per level: each level's alpha applies
    // only when that level's texture composites into its parent.

    if (wantsShaderBlend) {
      // Fail closed when the backdrop snapshot cannot be produced: copyTexSubImage2D or
      // blitFramebuffer missing, or the parent target is the default framebuffer (no
      // FBO attachment to copy from). An FBO parent snapshots via copy; a null (default)
      // parent snapshots via blit into a fresh FBO whose texture is sampled instead.
      // plain drawArrays groups never entered this branch, so normal groups keep flowing.
      if (typeof gl.copyTexSubImage2D !== 'function' && typeof gl.blitFramebuffer !== 'function') {
        throw new Error(`drawCompositeQuad: CSS blend mode '${entry.cssBlendMode}' (group ${entry.groupId}) requires copyTexSubImage2D or blitFramebuffer for the backdrop snapshot`);
      }
      const contentRectBox = entry.rect;
      // Snapshot the drawn quad's placed footprint (layerRect under
      // localMatrix), not only the content box, so halo pixels outside the
      // border-box blend against the backdrop actually beneath them
      // instead of clamped edge texels (P2-2). For non-expanded groups
      // layerRect == rect and this is byte-identical to placement.
      const quadSourceRect = entry.layerRect || contentRectBox;
      const lmQuad = entry.localMatrix;
      const ma = lmQuad[0]; const mb = lmQuad[1]; const mc = lmQuad[2]; const md = lmQuad[3]; const mtx = lmQuad[4]; const mty = lmQuad[5];
      let footX0; let footY0; let footX1; let footY1;
      if (ma === 1 && mb === 0 && mc === 0 && md === 1 && mtx === 0 && mty === 0) {
        footX0 = Math.min(contentRectBox.x, quadSourceRect.x);
        footY0 = Math.min(contentRectBox.y, quadSourceRect.y);
        footX1 = Math.max(contentRectBox.x + contentRectBox.width, quadSourceRect.x + quadSourceRect.width);
        footY1 = Math.max(contentRectBox.y + contentRectBox.height, quadSourceRect.y + quadSourceRect.height);
      } else {
        const cx0 = contentRectBox.x;
        const cy0 = contentRectBox.y;
        const cx1 = cx0 + contentRectBox.width;
        const cy1 = cy0 + contentRectBox.height;
        const cqx0 = ma * cx0 + mc * cy0 + mtx;
        const cqy0 = mb * cx0 + md * cy0 + mty;
        const cqx1 = ma * cx1 + mc * cy0 + mtx;
        const cqy1 = mb * cx1 + md * cy0 + mty;
        const cqx2 = ma * cx0 + mc * cy1 + mtx;
        const cqy2 = mb * cx0 + md * cy1 + mty;
        const cqx3 = ma * cx1 + mc * cy1 + mtx;
        const cqy3 = mb * cx1 + md * cy1 + mty;
        const qx0 = quadSourceRect.x;
        const qy0 = quadSourceRect.y;
        const qx1 = qx0 + quadSourceRect.width;
        const qy1 = qy0 + quadSourceRect.height;
        const qqx0 = ma * qx0 + mc * qy0 + mtx;
        const qqy0 = mb * qx0 + md * qy0 + mty;
        const qqx1 = ma * qx1 + mc * qy0 + mtx;
        const qqy1 = mb * qx1 + md * qy0 + mty;
        const qqx2 = ma * qx0 + mc * qy1 + mtx;
        const qqy2 = mb * qx0 + md * qy1 + mty;
        const qqx3 = ma * qx1 + mc * qy1 + mtx;
        const qqy3 = mb * qx1 + md * qy1 + mty;
        footX0 = Math.min(Math.min(cqx0, cqx1, cqx2, cqx3), Math.min(qqx0, qqx1, qqx2, qqx3));
        footY0 = Math.min(Math.min(cqy0, cqy1, cqy2, cqy3), Math.min(qqy0, qqy1, qqy2, qqy3));
        footX1 = Math.max(Math.max(cqx0, cqx1, cqx2, cqx3), Math.max(qqx0, qqx1, qqx2, qqx3));
        footY1 = Math.max(Math.max(cqy0, cqy1, cqy2, cqy3), Math.max(qqy0, qqy1, qqy2, qqy3));
      }
      const bx0 = Math.floor(footX0);
      const by0 = Math.floor(footY0);
      const bw = Math.max(1, Math.ceil(footX1) - bx0);
      const bh = Math.max(1, Math.ceil(footY1) - by0);
      // Intersect the placement with the parent attachment before snapshotting:
      // rotated/scaled/partially offscreen placements would otherwise hand
      // copyTexSubImage2D/blitFramebuffer source rects outside the parent FBO
      // (INVALID_VALUE) and blend against an unwritten backdrop (fail-open). An
      // empty intersection fails closed; otherwise the shader (u_backdropRect)
      // samples only the valid region and texel-clamps the offscreen remainder.
      // The parent attachment is the root frame [0, 0, frameW, frameH] for a
      // top-level group, but a nested group's snapshot source is the parent
      // layer FBO: page coords map to attachment window coords through
      // `parentViewport` (a root-sized negative-offset viewport over the
      // parent layer's bucket-rounded attachment), i.e. winX = pv.x + pageX
      // and winY = pv.y + pv.h - pageY must stay inside
      // [0, 0, parentAttachW, parentAttachH]. Inverting gives the valid page
      // region below. `beginGroup` records the parent attachment size on the
      // entry (`parentAttachmentSize`); without a parent entry the clip falls
      // back to the root frame.
      const frameW = entry.frameSize[0];
      const frameH = entry.frameSize[1];
      let clipX0 = 0;
      let clipY0 = 0;
      let clipX1 = frameW;
      let clipY1 = frameH;
      const parentAttachmentSize = entry.parentAttachmentSize;
      if (parentAttachmentSize) {
        const pv = entry.parentViewport;
        clipX0 = -pv[0];
        clipX1 = parentAttachmentSize[0] - pv[0];
        clipY1 = pv[1] + pv[3];
        clipY0 = pv[1] + pv[3] - parentAttachmentSize[1];
      }
      const ix0 = Math.max(clipX0, bx0);
      const iy0 = Math.max(clipY0, by0);
      const ix1 = Math.min(clipX1, bx0 + bw);
      const iy1 = Math.min(clipY1, by0 + bh);
      if (!(ix1 > ix0 && iy1 > iy0)) {
        throw new Error(`drawCompositeQuad: CSS blend mode '${entry.cssBlendMode}' (group ${entry.groupId}) has no visible backdrop region; placement [${bx0}, ${by0}, ${bw}, ${bh}] does not intersect the parent attachment page region [${clipX0}, ${clipY0}, ${clipX1}, ${clipY1}]`);
      }
      const backdropRect = [ix0, iy0, ix1 - ix0, iy1 - iy0];
      const blitMask = enumOf(gl, 'COLOR_BUFFER_BIT');
      const blitFilter = gl.NEAREST !== undefined ? gl.NEAREST : 0x2600;
      let backdropHandle = null;
      let backdropTexture = null;
      let backdropFrameWidth = backdropRect[2];
      let backdropFrameHeight = backdropRect[3];
      params.backdropRect = backdropRect;
      params.blendId = blendId;
      let checkSnapshotGlError = false;
      if (glErrorCheckMode === 'strict') {
        drainGlError(gl);
        checkSnapshotGlError = true;
      } else if (glErrorCheckMode === 'throttled') {
        glErrorSnapshotCount += 1;
        checkSnapshotGlError = glErrorSnapshotCount % glErrorCheckInterval === 0;
      }
      let snapshotKind = null;
      try {
        if (entry.parentFramebuffer !== null && entry.parentFramebuffer !== undefined) {
          backdropHandle = fboPool.acquire({ width: backdropRect[2], height: backdropRect[3], needDepth: false });
          acquireCount += 1;
          backdropTexture = backdropHandle.texture;
          backdropFrameWidth = backdropHandle.width;
          backdropFrameHeight = backdropHandle.height;
          clearSnapshotTarget(gl, backdropHandle.framebuffer);
          const x0 = backdropRect[0];
          const y0 = backdropRect[1];
          const x1 = x0 + backdropRect[2];
          const y1 = y0 + backdropRect[3];
          const textureTarget = enumOf(gl, 'TEXTURE_2D');
          const texture0 = enumOf(gl, 'TEXTURE0');
          const srcWinY0 = entry.parentViewport[1] + entry.parentViewport[3] - y1;
          const srcWinY1 = entry.parentViewport[1] + entry.parentViewport[3] - y0;
          if (typeof gl.copyTexSubImage2D === 'function') {
            bindReadFramebuffer(gl, entry.parentFramebuffer);
            callIf(gl, 'activeTexture', texture0);
            callIf(gl, 'bindTexture', textureTarget, backdropTexture);
            gl.copyTexSubImage2D(
              textureTarget, 0, 0, 0,
              entry.parentViewport[0] + x0, srcWinY0,
              backdropRect[2], backdropRect[3],
            );
            snapshotKind = 'copyTexSubImage2D';
            if (checkSnapshotGlError) {
              assertNoGlError(gl, `CSS blend backdrop snapshot via copyTexSubImage2D (group ${entry.groupId})`);
            }
            callIf(gl, 'bindTexture', textureTarget, null);
          } else {
            bindReadFramebuffer(gl, entry.parentFramebuffer);
            bindDrawFramebuffer(gl, backdropHandle.framebuffer);
            callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
            gl.blitFramebuffer(
              entry.parentViewport[0] + x0, srcWinY0,
              entry.parentViewport[0] + x1, srcWinY1,
              0, 0,
              backdropRect[2], backdropRect[3],
              blitMask, blitFilter,
            );
            snapshotKind = 'blitFramebuffer';
            if (checkSnapshotGlError) {
              assertNoGlError(gl, `CSS blend backdrop snapshot via blitFramebuffer (group ${entry.groupId})`);
            }
          }
        } else {
          // Default framebuffer parent: blit the placement region into a fresh FBO.
          if (typeof gl.blitFramebuffer !== 'function') {
            throw new Error(`drawCompositeQuad: CSS blend mode '${entry.cssBlendMode}' (group ${entry.groupId}) over the default framebuffer requires blitFramebuffer for the backdrop snapshot`);
          }
          backdropHandle = fboPool.acquire({ width: backdropRect[2], height: backdropRect[3], needDepth: false });
          acquireCount += 1;
          backdropTexture = backdropHandle.texture;
          backdropFrameWidth = backdropHandle.width;
          backdropFrameHeight = backdropHandle.height;
          clearSnapshotTarget(gl, backdropHandle.framebuffer);
          const x0 = backdropRect[0];
          const y0 = backdropRect[1];
          const x1 = x0 + backdropRect[2];
          const y1 = y0 + backdropRect[3];
          const srcWinY0 = entry.parentViewport[1] + entry.parentViewport[3] - y1;
          const srcWinY1 = entry.parentViewport[1] + entry.parentViewport[3] - y0;
          bindReadFramebuffer(gl, null);
          bindDrawFramebuffer(gl, backdropHandle.framebuffer);
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          gl.blitFramebuffer(
            entry.parentViewport[0] + x0, srcWinY0,
            entry.parentViewport[0] + x1, srcWinY1,
            0, 0,
            backdropRect[2], backdropRect[3],
            blitMask, blitFilter,
          );
          snapshotKind = 'blitFramebuffer';
          if (checkSnapshotGlError) {
            assertNoGlError(gl, `CSS blend backdrop snapshot via blitFramebuffer over the default framebuffer (group ${entry.groupId})`);
          }
        }
        if (!snapshotKind) {
          throw new Error(`drawCompositeQuad: CSS blend mode '${entry.cssBlendMode}' (group ${entry.groupId}) did not produce a backdrop snapshot`);
        }
        const program = resolveProgram();
        bindDrawFramebuffer(gl, entry.parentFramebuffer === undefined ? null : entry.parentFramebuffer);
        callIf(gl, 'viewport', deviceVpX, deviceVpY, deviceVpW, deviceVpH);
        applyCompositeScissor(gl, entry);
        callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'CULL_FACE'));
        callIf(gl, 'disable', enumOf(gl, 'BLEND'));
        applyBlendFuncSeparate(gl, compositeBlendFactors(gl, entry.blendMode));
        applyBlendEquationSeparate(gl, enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));
        bindProgram(gl, program);
        if (!options.program && typeof gl.bindVertexArray === 'function') {
          const vao = resolveDefaultVao();
          callIf(gl, 'bindVertexArray', vao || null);
        }
        callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
        callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), entry.fboHandle.texture);
        const texLoc = uniformLocation(program, 'u_texture');
        if (texLoc !== null && texLoc !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(texLoc, 0);
        callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE1') !== undefined ? enumOf(gl, 'TEXTURE1') : 0x84c1);
        callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), backdropTexture);
        const bdLoc = uniformLocation(program, 'u_backdrop');
        if (bdLoc !== null && bdLoc !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(bdLoc, 1);
        callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
        const opLoc = uniformLocation(program, 'u_opacity');
        if (opLoc !== null && opLoc !== undefined && typeof gl.uniform1f === 'function') gl.uniform1f(opLoc, entry.opacity);
        const uvLoc = uniformLocation(program, 'u_uvRect');
        if (uvLoc !== null && uvLoc !== undefined && typeof gl.uniform4f === 'function') {
          gl.uniform4f(uvLoc, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
        }
        const matLoc = uniformLocation(program, 'u_matrix');
        if (matLoc !== null && matLoc !== undefined && typeof gl.uniformMatrix3fv === 'function') {
          // One u_matrix serves both stages in blur.mjs: the vertex stage maps
          // the window-local quad vertex (windowPos) through it, and the blend
          // fragment maps content-local localPos = windowPos - offset through
          // the same matrix. Uploading the content-anchored matrix (whose
          // fragment page is correct) shifts the drawn quad by +offset, so the
          // vertex stage must win: upload quadMatrix (correct footprint) and
          // let the fragment re-add the offset to its page (u_backdropPageShift
          // = localMatrix_linear * contentOffsetPx, see upload below). For
          // programs without that uniform (custom/mocked) the legacy
          // quadMatrix-only behaviour applies (P2-1 r4).
          for (let i = 0; i < 9; i += 1) matrix3Scratch[i] = quadMatrix[i];
          gl.uniformMatrix3fv(matLoc, false, matrix3Scratch);
        }
        const shiftLoc = uniformLocation(program, 'u_backdropPageShift');
        if (shiftLoc !== null && shiftLoc !== undefined && typeof gl.uniform2f === 'function') {
          const off = entry.contentOffsetPx || [0, 0];
          const lm = entry.localMatrix;
          gl.uniform2f(shiftLoc, lm[0] * off[0] + lm[2] * off[1], lm[1] * off[0] + lm[3] * off[1]);
        }
        const sizeLoc = uniformLocation(program, 'u_layerSizePx');
        if (sizeLoc !== null && sizeLoc !== undefined && typeof gl.uniform2f === 'function') {
          gl.uniform2f(sizeLoc, params.contentWidth, params.contentHeight);
        }
        const layerSizeLoc = uniformLocation(program, 'u_layerSize');
        if (layerSizeLoc !== null && layerSizeLoc !== undefined && typeof gl.uniform2f === 'function') {
          gl.uniform2f(layerSizeLoc, layerSize[0], layerSize[1]);
        }
        const vpLoc = uniformLocation(program, 'u_viewport');
        if (vpLoc !== null && vpLoc !== undefined && typeof gl.uniform4f === 'function') {
          gl.uniform4f(vpLoc, drawViewport[0], drawViewport[1], drawViewport[2], drawViewport[3]);
        }
        const radiusLoc = uniformLocation(program, 'u_radius');
        if (radiusLoc !== null && radiusLoc !== undefined && typeof gl.uniform4f === 'function') {
          const radii = entry.radii || ZERO_RADII;
          gl.uniform4f(radiusLoc, radii[0] || 0, radii[1] || 0, radii[2] || 0, radii[3] || 0);
        }
        // Both snapshot paths (copyTexSubImage2D and blitFramebuffer) write the
        // captured rect bottom-left anchored at texel (0, 0) with the same
        // orientation, so content spans u in [0, W/frameW] and v in [0, H/frameH]
        // (page bottom row y1 lands at v = 0, page top row y0 at v = H/frameH).
        // The fragment shader computes u = (page.x - u_backdropRect.x) / frame.x,
        // v = 1 - (page.y - u_backdropRect.y) / frame.y with frame =
        // u_backdropFrameSize (the bucket dims). Uploading the literal placement
        // y0 samples v in [1 - H/frameH, 1], shifted up by bucket padding into
        // stale rows; uploading y = y1 - frameH (the rect origin in bucket
        // top-down space) yields v = (y1 - page.y) / frameH, i.e. the exact
        // copied content texel 1:1 with the captured page pixel. Only the
        // uniform changes: params.backdropRect stays the true placement rect.
        const backdropUniformRectY = backdropRect[1] + backdropRect[3] - backdropFrameHeight;
        const bdRectLoc = uniformLocation(program, 'u_backdropRect');
        if (bdRectLoc !== null && bdRectLoc !== undefined && typeof gl.uniform4f === 'function') {
          gl.uniform4f(bdRectLoc, backdropRect[0], backdropUniformRectY, backdropRect[2], backdropRect[3]);
        }
        const bdFrameLoc = uniformLocation(program, 'u_backdropFrameSize');
        if (bdFrameLoc !== null && bdFrameLoc !== undefined && typeof gl.uniform2f === 'function') {
          gl.uniform2f(bdFrameLoc, backdropFrameWidth, backdropFrameHeight);
        }
        const blendIdLoc = uniformLocation(program, 'u_blendId');
        if (blendIdLoc !== null && blendIdLoc !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(blendIdLoc, blendId);
        const premultLoc = uniformLocation(program, 'u_premult');
        if (premultLoc !== null && premultLoc !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(premultLoc, entry.premultiplied ? 1 : 0);
        const backdropPremultLoc = uniformLocation(program, 'u_backdropPremult');
        if (backdropPremultLoc !== null && backdropPremultLoc !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(backdropPremultLoc, 1);
        uploadGroupFilterUniforms(gl, program, uniformLocation, entry.filter, entry.contentOffsetPx, entry.quadSizePx);
        callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
        params.backdropTexture = backdropTexture;
        params.backdropFrameWidth = backdropFrameWidth;
        params.backdropFrameHeight = backdropFrameHeight;
        params.backdropSampleRect = [backdropRect[0], backdropUniformRectY, backdropRect[2], backdropRect[3]];
        compositeDraws += 1;
        return params;
      } finally {
        if (backdropHandle) {
          try {
            fboPool.release(backdropHandle);
            releaseCount += 1;
          } catch {
            // ignore release failure during teardown
          }
        }
      }
    }

    bindDrawFramebuffer(gl, entry.parentFramebuffer === undefined ? null : entry.parentFramebuffer);
    callIf(gl, 'viewport', deviceVpX, deviceVpY, deviceVpW, deviceVpH);
    applyCompositeScissor(gl, entry);
    callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
    callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
    callIf(gl, 'disable', enumOf(gl, 'CULL_FACE'));
    if (entry.blendMode === 'none' && !entry.blendHook) {
      callIf(gl, 'disable', enumOf(gl, 'BLEND'));
    } else {
      callIf(gl, 'enable', enumOf(gl, 'BLEND'));
    }
    {
      const factors = entry.blendHook
        ? entry.blendHook.factors
        : compositeBlendFactors(gl, entry.blendMode);
      applyBlendFuncSeparate(gl, factors);
    }
    if (entry.blendHook && entry.blendHook.equation !== null) {
      applyBlendEquationSeparate(gl, entry.blendHook.equation, entry.blendHook.equationAlpha);
    } else {
      applyBlendEquationSeparate(gl, enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));
    }

    const program = resolveProgram();
    bindProgram(gl, program);
    if (!options.program && typeof gl.bindVertexArray === 'function') {
      const vao = resolveDefaultVao();
      callIf(gl, 'bindVertexArray', vao || null);
    }
    callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
    callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), entry.fboHandle.texture);

    const texLoc = uniformLocation(program, 'u_texture');
    if (texLoc !== null && texLoc !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(texLoc, 0);
    const opLoc = uniformLocation(program, 'u_opacity');
    if (opLoc !== null && opLoc !== undefined && typeof gl.uniform1f === 'function') gl.uniform1f(opLoc, entry.opacity);
    const uvLoc = uniformLocation(program, 'u_uvRect');
    if (uvLoc !== null && uvLoc !== undefined && typeof gl.uniform4f === 'function') {
      gl.uniform4f(uvLoc, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
    }
    const matLoc = uniformLocation(program, 'u_matrix');
    if (matLoc !== null && matLoc !== undefined && typeof gl.uniformMatrix3fv === 'function') {
      for (let i = 0; i < 9; i += 1) matrix3Scratch[i] = quadMatrix[i];
      gl.uniformMatrix3fv(matLoc, false, matrix3Scratch);
    }
    const sizeLoc = uniformLocation(program, 'u_layerSize');
    if (sizeLoc !== null && sizeLoc !== undefined && typeof gl.uniform2f === 'function') {
      gl.uniform2f(sizeLoc, layerSize[0], layerSize[1]);
    }
    const vpLoc = uniformLocation(program, 'u_viewport');
    if (vpLoc !== null && vpLoc !== undefined && typeof gl.uniform4f === 'function') {
      gl.uniform4f(vpLoc, drawViewport[0], drawViewport[1], drawViewport[2], drawViewport[3]);
    }
    const radiusLoc = uniformLocation(program, 'u_radius');
    if (radiusLoc !== null && radiusLoc !== undefined && typeof gl.uniform4f === 'function') {
      const radii = entry.radii || ZERO_RADII;
      gl.uniform4f(radiusLoc, radii[0] || 0, radii[1] || 0, radii[2] || 0, radii[3] || 0);
    }
    const sizePxLoc = uniformLocation(program, 'u_layerSizePx');
    if (sizePxLoc !== null && sizePxLoc !== undefined && typeof gl.uniform2f === 'function') {
      // Fragment SDF box is content-local (windowPos - u_contentOffsetPx), so
      // u_layerSizePx must be the content size; u_quadSizePx (uploaded below)
      // carries the expanded window size (filter-exec.mjs convention, P2-1).
      gl.uniform2f(sizePxLoc, params.contentWidth, params.contentHeight);
    }
    uploadGroupFilterUniforms(gl, program, uniformLocation, entry.filter, entry.contentOffsetPx, entry.quadSizePx);

    callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
    compositeDraws += 1;
    return params;
  }

  function beginGroup(groupOptions = {}) {
    if (disposed) throw new Error('createLayerCompositor: compositor has been disposed');
    const opts = typeof groupOptions === 'number' ? { opacity: groupOptions } : groupOptions || {};
    // `alpha` is the alias the composite params expose (`params.alpha`), so
    // accept it when `opacity` is absent instead of silently compositing the
    // group at full strength (group alpha applied zero times). Explicit
    // `opacity` wins when both are present. Each option is read once, before
    // any FBO acquire; finite values clamp to [0, 1] and non-finite values
    // fail closed (RangeError) exactly like the pinned opacity contract.
    let opacityRaw;
    try {
      opacityRaw = opts.opacity;
    } catch {
      throw new RangeError('beginGroup: opacity must be finite, got unreadable opacity');
    }
    if (opacityRaw === undefined || opacityRaw === null) {
      try {
        opacityRaw = opts.alpha;
      } catch {
        throw new RangeError('beginGroup: opacity must be finite, got unreadable alpha');
      }
    }
    let opacity;
    try {
      opacity = normalizeGroupOpacity(opacityRaw);
    } catch {
      throw new RangeError(`beginGroup: opacity must be finite, got ${String(opacityRaw)}`);
    }

    // M1477 (blueprint §4.3): per-group dpr override over the compositor
    // default. Layer FBO content size is exact device pixels
    // contentW=ceil(R.w*dpr), contentH=ceil(R.h*dpr). Non-finite/non-positive
    // dpr fails closed before any acquire.
    const isZeroOpacity = opacity === 0;

    let dprRaw;
    try {
      dprRaw = opts.dpr !== undefined && opts.dpr !== null ? opts.dpr : defaultDpr;
    } catch {
      throw new RangeError('beginGroup: dpr must be a positive finite number, got unreadable value');
    }
    const dpr = resolveLayerDpr(dprRaw);

    const rawBlendMode = opts.blendMode !== undefined && opts.blendMode !== null && !(typeof opts.blendMode === 'string' && opts.blendMode.trim() === '') ? opts.blendMode : opts.mixBlendMode;
    const blendHook = normalizeBlendHook(gl, opts.blend);
    const hasRendererHook = Boolean(renderer && (typeof renderer.compositeLayer === 'function' || typeof renderer.compositeGroup === 'function'));
    const hasShaderPath = !options.program && !hasRendererHook;
    const blendInfo = classifyLayerBlendMode(rawBlendMode, {
      hasProgrammableHook: blendHook !== null || hasRendererHook,
      hasProgrammableShaderPath: hasShaderPath,
    });
    if (!blendInfo.supported) {
      const err = new Error(`beginGroup: unsupported blendMode '${blendInfo.requested}': ${blendInfo.reason}`);
      err.code = 'ERR_UNSUPPORTED_BLEND_MODE';
      err.blendMode = blendInfo.requested;
      err.unsupported = true;
      throw err;
    }

    const isCssBlend = (LINEAR_BLEND_ID_BY_MODE[blendInfo.cssBlendMode] || 0) > 0;
    const isHooked = blendHook !== null && isCssBlend;
    const effectiveBlendMode = isHooked ? 'hook' : blendInfo.mode;
    const blendId = blendHook ? 0 : (LINEAR_BLEND_ID_BY_MODE[blendInfo.cssBlendMode] || 0);
    const backdropRect = null;

    const parentEntry = stack.length > 0 ? stack[stack.length - 1] : null;
    const baseViewport = parentEntry ? parentEntry.baseViewport.slice() : currentViewport();
    const frameW = baseViewport[2];
    const frameH = baseViewport[3];
    const parentViewport = parentEntry ? parentEntry.layerViewport.slice() : baseViewport.slice();
    const currentFb = currentFramebuffer();
    const parentFramebuffer = parentEntry
      ? parentEntry.fboHandle.framebuffer
      : (opts.parentFramebuffer !== undefined ? opts.parentFramebuffer : (currentFb === undefined ? null : currentFb));

    // M1262: derive omitted bounds from declared children instead of falling
    // back to the full frame. `computeTargetRect(undefined)` spans the whole
    // viewport, so a small badge opened as `{ opacity, children: [...] }`
    // would allocate (and, for CSS blends, snapshot) a fullscreen layer and
    // grey-veil the scene. Union the readable child rects, fail closed when
    // none is readable, and clamp through the same target-rect path.
    let boundsSource = opts.bounds;
    if (boundsSource === undefined || boundsSource === null) {
      let derivedChildren;
      try {
        derivedChildren = opts.children;
      } catch {
        derivedChildren = undefined;
      }
      const derivedList = Array.isArray(derivedChildren)
        ? derivedChildren
        : (derivedChildren === undefined || derivedChildren === null ? EMPTY_LIST : [derivedChildren]);
      let derived = null;
      for (let di = 0; di < derivedList.length; di += 1) {
        const derivedChild = derivedList[di];
        const childRect = normalizePaintRect(derivedChild);
        if (!childRect) continue;
        if (!derived) {
          derived = { x: childRect.x, y: childRect.y, width: childRect.width, height: childRect.height };
        } else {
          const x1 = Math.max(derived.x + derived.width, childRect.x + childRect.width);
          const y1 = Math.max(derived.y + derived.height, childRect.y + childRect.height);
          derived.x = Math.min(derived.x, childRect.x);
          derived.y = Math.min(derived.y, childRect.y);
          derived.width = x1 - derived.x;
          derived.height = y1 - derived.y;
        }
      }
      if (!derived) {
        throw new RangeError('beginGroup: bounds must be a finite [x, y, width, height] rect (no readable child rect to derive bounds from)');
      }
      boundsSource = derived;
    }
    const rect = computeTargetRect(boundsSource, frameW, frameH);
    // M872: filter normalization is fail-closed BEFORE any FBO acquire (same
    // ordering as normalizeBlendHook above). `isolated` records the CSS
    // `isolation: isolate` group boundary (G18): members composite inside this
    // layer FBO first, so a nested CSS-blend snapshot reads only this group's
    // accumulation (parent layer FBO) instead of the root backdrop. The flag
    // is metadata today (the offscreen capture already isolates by
    // construction); it is surfaced on params/stack snapshots so hosts can
    // assert the boundary held.
    let rawGroupFilter;
    try {
      rawGroupFilter = opts.filter;
    } catch {
      rawGroupFilter = undefined;
    }
    const groupFilter = normalizeGroupFilter(rawGroupFilter);
    const isolated = Boolean(opts.isolated) || groupFilter !== null;
    const premultiplied = opts.premultiplied !== undefined && opts.premultiplied !== null ? Boolean(opts.premultiplied) : true;
    const localMatrix = normalizeMatrix2D(opts.matrix);
    const parentMatrix = parentEntry ? parentEntry.matrix : IDENTITY_MATRIX_2D;
    const worldMatrix = multiplyAffine2D(parentMatrix, localMatrix);

    // Opacity groups must start fully transparent: the group texture is the
    // premultiplied accumulation of the children, and the single group-alpha
    // multiply at composite time is only correct against `(0, 0, 0, 0)`.
    // A caller-supplied non-transparent clearColor would bake strength into
    // every pixel (ghosts / squares outside the children), so the default
    // transparent clear is enforced for opacity groups (`opacity < 1`), and
    // clear-validated but ignored for every other group — the same isolation
    // a `filter`-driven group relies on. Read once, before any acquire.
    const rawClearColor = opts.clearColor === undefined || opts.clearColor === null
      ? [0, 0, 0, 0]
      : opts.clearColor;
    if (!Array.isArray(rawClearColor) && !ArrayBuffer.isView(rawClearColor)) {
      throw new TypeError('beginGroup: clearColor must be an [r, g, b, a] array');
    }
    if (rawClearColor.length !== 4) {
      throw new RangeError('beginGroup: clearColor must have exactly 4 finite components [r, g, b, a]');
    }
    const clearColor = [0, 0, 0, 0];
    for (let i = 0; i < 4; i += 1) {
      const n = Number(rawClearColor[i]);
      if (!Number.isFinite(n)) {
        throw new RangeError('beginGroup: clearColor must have exactly 4 finite components [r, g, b, a]');
      }
      clearColor[i] = opacity < 1 ? 0 : n;
    }

    // M872 extended quad: callers (element-filter execution) may rasterize a
    // window larger than the element content rect (blur/drop-shadow reach).
    // `opts.extent` is the full axis-aligned window in page coords; the layer
    // FBO covers the extent while `rect`/uvRect/radii keep describing the
    // content rect, and the composite uploads the content offset so the
    // default shader maps window pixels back to content-local coordinates.
    // Full rects are clamped exactly like computeTargetRect (fail-closed on
    // non-finite / non-positive sizes, before any acquire). Without `extent`
    // this is the legacy single-rect path, byte-identical.
    let layerRect = rect;
    let contentOffsetPx = [0, 0];
    let quadSizePx = null;
    const hasExtent = opts.extent !== undefined && opts.extent !== null;
    const hasContentOffset = opts.contentOffsetPx !== undefined && opts.contentOffsetPx !== null
      && !(Array.isArray(opts.contentOffsetPx) && opts.contentOffsetPx.length === 2
        && Number(opts.contentOffsetPx[0]) === 0 && Number(opts.contentOffsetPx[1]) === 0);
    if (hasExtent || hasContentOffset) {
      const extentSrc = hasExtent ? opts.extent : opts.bounds;
      const extentRect = computeTargetRect(extentSrc, frameW, frameH);
      const lockedOffset = hasContentOffset
        ? [Number(opts.contentOffsetPx[0]), Number(opts.contentOffsetPx[1])]
        : [rect.x - extentRect.x, rect.y - extentRect.y];
      if (!Number.isFinite(lockedOffset[0]) || !Number.isFinite(lockedOffset[1])) {
        throw new RangeError(`beginGroup: contentOffsetPx must be finite numbers, got [${lockedOffset.join(', ')}]`);
      }
      if (lockedOffset[0] < 0 || lockedOffset[1] < 0
        || lockedOffset[0] + rect.width > extentRect.width + 0.5
        || lockedOffset[1] + rect.height > extentRect.height + 0.5) {
        throw new RangeError(
          `beginGroup: content rect [${rect.x}, ${rect.y}, ${rect.width}, ${rect.height}] does not fit inside extent [${extentRect.x}, ${extentRect.y}, ${extentRect.width}, ${extentRect.height}] at offset [${lockedOffset.join(', ')}]`,
        );
      }
      layerRect = extentRect;
      contentOffsetPx = lockedOffset;
      quadSizePx = [extentRect.width, extentRect.height];
    }

    // M1045: auto-expanded layer bounds. Callers that did not pass an
    // explicit `extent` may declare child paint outsets (`opts.children`
    // with boxShadow/textShadow/filter drop-shadow()/blur(), or the
    // group's own `opts.filter` blur/drop-shadow) so the layer FBO covers
    // the full halo instead of hard-clipping at the parent border-box.
    // `opts.clipRect` (ancestor overflow / element clip) is a page-space rect in
    // the parent target (same space as `placementRect` = localMatrix * rect and
    // `backdropRect`). For backing-store sizing it is mapped into local capture
    // space via inv(localMatrix) so `layerRect` stays a local-space capture window
    // (matching `layerQuadMatrix(layerRect, localMatrix)`), and is also enforced
    // at composite time via `entry.clipScissor` (GL scissor in parent-target
    // window coords). A clip that fails to intersect the placed content fails
    // closed before any acquire.
    // Explicit `extent` always wins for layer sizing. M1477 (blueprint §4.3):
    // the exact desired paint rect (content box + outsets) is computed
    // WITHOUT clamping and intersected with `opts.clipRect`; the resulting
    // layer rect is then checked against the effective device/pool limit and
    // fails closed with RenderContractError(FBO_EXTENT_EXCEEDS_LIMIT) before
    // any acquire instead of silently truncating the halo to a window.
    // Unreadable `opts.filter` / `opts.children` degrade to legacy sizing;
    // malformed / hostile `opts.clipRect` fails closed with RangeError
    // (never silently unclipped).
    let paintBounds = layerRect;
    let clipRectBounds = null;
    let clipLocalBounds = null;
    {
      let childList;
      try {
        childList = opts.children;
      } catch {
        childList = undefined;
      }
      const optFilter = rawGroupFilter;
      const binding = resolveGroupBoundsKernel(groupBoundsKernelOption);
      let sawSources = false;
      if (childList !== undefined && childList !== null) sawSources = true;
      // The group's own filter counts even when normalizeGroupFilter
      // collapses a drop-shadow-only chain to `null` (no colour step):
      // the shadow geometry still paints past the border-box.
      if (optFilter !== undefined && optFilter !== null
        && filterHasOutsetsWithBinding(binding, optFilter)) sawSources = true;
      if (groupFilter !== null && groupFilter.blurPx > 0) sawSources = true;
      if (groupFilter !== null && Array.isArray(groupFilter.functions)) {
        const fns = groupFilter.functions;
        for (let fi = 0; fi < fns.length; fi += 1) {
          const fn = fns[fi];
          if (fn && (fn.name === 'blur' || fn.name === 'drop-shadow')) {
            sawSources = true;
            break;
          }
        }
      }
      // M1262: top-level shadow declarations on the group options paint the
      // same halo children declare — an element opened with its own
      // `boxShadow`/`textShadow` must not hard-clip at the border-box.
      const topBoxShadow = safeField(opts, 'boxShadow');
      const topTextShadow = safeField(opts, 'textShadow');
      const topBackdropFilter = safeField(opts, 'backdropFilter');
      if (shadowListOutsetWithBinding(binding, topBoxShadow, BOX_SHADOW_OPTS) > 0) sawSources = true;
      if (shadowListOutsetWithBinding(binding, topTextShadow, EMPTY_OPTS) > 0) sawSources = true;
      if (topBackdropFilter !== undefined && topBackdropFilter !== null
        && filterHasOutsetsWithBinding(binding, topBackdropFilter)) sawSources = true;

      let rawClip;
      try {
        rawClip = opts.clipRect !== undefined ? opts.clipRect : opts.clip;
      } catch {
        throw new RangeError('beginGroup: clipRect must be a finite [x, y, width, height] rect (unreadable clipRect)');
      }
      if (rawClip !== undefined && rawClip !== null) {
        sawSources = true;
        const clip = normalizePaintRect(rawClip);
        if (!clip) {
          throw new RangeError('beginGroup: clipRect must be a finite [x, y, width, height] rect');
        }
        clipRectBounds = {
          x: Math.floor(clip.x), y: Math.floor(clip.y),
          width: Math.ceil(clip.width), height: Math.ceil(clip.height),
        };
        if (clipRectBounds.width <= 0 || clipRectBounds.height <= 0) {
          throw new RangeError('beginGroup: clipRect width/height must be > 0');
        }
      }
      if (clipRectBounds) {
        const placedContent = transformRectAABB(rect, localMatrix);
        if (placedContent) {
          const pcx0 = Math.max(clipRectBounds.x, placedContent.x);
          const pcy0 = Math.max(clipRectBounds.y, placedContent.y);
          const pcx1 = Math.min(clipRectBounds.x + clipRectBounds.width, placedContent.x + placedContent.width);
          const pcy1 = Math.min(clipRectBounds.y + clipRectBounds.height, placedContent.y + placedContent.height);
          if (!(pcx1 > pcx0 && pcy1 > pcy0)) {
            throw new RangeError(
              `beginGroup: clipRect [${clipRectBounds.x}, ${clipRectBounds.y}, ${clipRectBounds.width}, ${clipRectBounds.height}] does not intersect content rect [${rect.x}, ${rect.y}, ${rect.width}, ${rect.height}]`,
            );
          }
        }
        const invLocal = invertAffine2D(localMatrix);
        const localClip = invLocal ? transformRectAABB(clipRectBounds, invLocal) : null;
        if (localClip) {
          const lx0 = Math.floor(localClip.x);
          const ly0 = Math.floor(localClip.y);
          clipLocalBounds = {
            x: lx0,
            y: ly0,
            width: Math.max(1, Math.ceil(localClip.x + localClip.width) - lx0),
            height: Math.max(1, Math.ceil(localClip.y + localClip.height) - ly0),
          };
        }
      }
      if (sawSources && !hasExtent && !hasContentOffset) {
        const children = [];
        if (Array.isArray(childList)) {
          for (let ci = 0; ci < childList.length; ci += 1) children.push(childList[ci]);
        }
        else if (childList !== undefined && childList !== null) children.push(childList);
        if (groupFilter !== null || (optFilter !== undefined && optFilter !== null)) {
          children.push({ x: rect.x, y: rect.y, width: rect.width, height: rect.height, filter: optFilter });
        }
        if (topBoxShadow !== undefined && topBoxShadow !== null
          || topTextShadow !== undefined && topTextShadow !== null
          || topBackdropFilter !== undefined && topBackdropFilter !== null) {
          children.push({
            x: rect.x,
            y: rect.y,
            width: rect.width,
            height: rect.height,
            boxShadow: topBoxShadow,
            textShadow: topTextShadow,
            filter: topBackdropFilter,
          });
        }
        // M1477: exact desired paint rect (unclamped) — overflow is rejected
        // before acquire by assertLayerExtentWithinLimit below, never capped
        // to a clipped window here.
        const desired = computeDesiredGroupPaintBoundsWithBinding(
          binding,
          { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
          children,
        ) || { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
        let target = desired;
        if (clipLocalBounds) {
          const ix0 = Math.max(target.x, clipLocalBounds.x);
          const iy0 = Math.max(target.y, clipLocalBounds.y);
          const ix1 = Math.min(target.x + target.width, clipLocalBounds.x + clipLocalBounds.width);
          const iy1 = Math.min(target.y + target.height, clipLocalBounds.y + clipLocalBounds.height);
          target = { x: ix0, y: iy0, width: ix1 - ix0, height: iy1 - iy0 };
        }
        paintBounds = target;
      }
      const differs = !hasExtent && !hasContentOffset
        && (paintBounds.x !== rect.x || paintBounds.y !== rect.y
          || paintBounds.width !== rect.width || paintBounds.height !== rect.height);
      if (differs && paintBounds.width > 0 && paintBounds.height > 0) {
        layerRect = { x: paintBounds.x, y: paintBounds.y, width: paintBounds.width, height: paintBounds.height };
        contentOffsetPx = [rect.x - layerRect.x, rect.y - layerRect.y];
        quadSizePx = [layerRect.width, layerRect.height];
      }
    }

    // Page coordinates map into the layer FBO through a negative-offset viewport (docs/03 6.2):
    // layer-local x = pageX - rect.x, layer-local y (GL, bottom-up) = rect.y + rect.height - pageY.
    // With an extended quad the negative offset anchors on the EXTENT origin so
    // the whole window rasterizes into the layer FBO; content pixels land at
    // `(page - extentOrigin)` and the shader subtracts `contentOffsetPx`.
    const coordOffX = layerRect.x === 0 ? 0 : -layerRect.x;
    const coordOffY = layerRect.y + layerRect.height;
    const layerViewport = [coordOffX, coordOffY - frameH, frameW, frameH];
    // M1477: gl.viewport is scaled by the group's dpr so page-space CSS
    // coordinates rasterize into the exact device-pixel content region
    // contentW x contentH (identity at dpr=1, preserving legacy behavior).
    const layerVpX = layerViewport[0] * dpr;
    const layerVpY = layerViewport[1] * dpr;
    const layerVpW = layerViewport[2] * dpr;
    const layerVpH = layerViewport[3] * dpr;

    let clipScissor = null;
    if (clipRectBounds) {
      const parentDpr = parentEntry ? parentEntry.dpr : 1;
      const wx0 = (parentViewport[0] + clipRectBounds.x) * parentDpr;
      const wy1 = (parentViewport[1] + parentViewport[3] - clipRectBounds.y) * parentDpr;
      const wy0 = (parentViewport[1] + parentViewport[3] - (clipRectBounds.y + clipRectBounds.height)) * parentDpr;
      const sx = Math.floor(wx0);
      const sy = Math.floor(wy0);
      clipScissor = [
        sx,
        sy,
        Math.max(0, Math.ceil(wx0 + clipRectBounds.width * parentDpr) - sx),
        Math.max(0, Math.ceil(wy1) - sy),
      ];
    }

    const clipPathRecord = normalizeClipPath(opts.clipPath, rect.width, rect.height);
    // M1477 (blueprint §4.3): effective device/pool limit and exact content
    // size contentW=ceil(R.w*dpr) x contentH=ceil(R.h*dpr). Fail-closed
    // BEFORE snapshotState/acquire so an over-limit group leaves caller GL
    // state intact and never touches the pool.
    const layerLimits = effectiveLayerLimits(gl, fboPool);
    const { contentW, contentH } = assertLayerExtentWithinLimit(layerRect, dpr, layerLimits);
    // Zero-opacity groups composite as fully transparent: no GL state is
    // snapshotted, bound, cleared, blended or restored for them.
    const savedState = isZeroOpacity ? null : snapshotState(gl);
    let fboHandle = null;
    let entry = null;
    let pushed = false;
    try {
      // M1477: lease carries the exact device-pixel content size explicitly
      // (contentW/contentH passed additively alongside width/height; the pool
      // only reads width/height/needDepth). UV sampling uses contentRect
      // mapped from contentW/contentH — bucket padding never enters UVs.
      fboHandle = fboPool.acquire({
        width: contentW,
        height: contentH,
        contentW,
        contentH,
        needDepth: opts.needDepth !== undefined && opts.needDepth !== null ? Boolean(opts.needDepth) : true,
      });
      acquireCount += 1;

      const groupId = nextGroupId++;
      const interiorBlend = interiorBlendFactors(gl, premultiplied);
      entry = {
        groupId,
        kind: opts.kind || 'opacity',
        opacity,
        blendMode: effectiveBlendMode,
        cssBlendMode: blendInfo.cssBlendMode,
        requestedBlendMode: blendInfo.requested,
        premultiplied,
        interiorBlend,
        matrix: worldMatrix,
        localMatrix,
        bounds: opts.bounds !== undefined && opts.bounds !== null ? opts.bounds : [rect.x, rect.y, rect.width, rect.height],
        extent: hasExtent ? opts.extent : null,
        clipRect: clipRectBounds ? { ...clipRectBounds } : null,
        clipScissor,
        parentScissorBox: savedState && savedState.scissorBox ? savedState.scissorBox.slice() : null,
        parentScissorEnabled: savedState ? savedState.caps.SCISSOR_TEST === true : false,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        layerRect: { x: layerRect.x, y: layerRect.y, width: layerRect.width, height: layerRect.height },
        contentOffsetPx,
        quadSizePx,
        dpr,
        contentW,
        contentH,
        contentRect: [0, 0, contentW / fboHandle.width, contentH / fboHandle.height],
        parentDpr: parentEntry ? parentEntry.dpr : 1,
        frameSize: [frameW, frameH],
        layerViewport,
        coordOffX,
        coordOffY,
        fboHandle,
        framebuffer: fboHandle.framebuffer,
        texture: fboHandle.texture,
        width: fboHandle.width,
        height: fboHandle.height,
        slotId: fboHandle.slotId,
        parentFramebuffer,
        parentViewport,
        parentAttachmentSize: parentEntry ? [parentEntry.fboHandle.width, parentEntry.fboHandle.height] : null,
        baseViewport,
        parentGroupId: parentEntry ? parentEntry.groupId : null,
        depth: stack.length + 1,
        filter: groupFilter,
        isolated,
        // M1262: normalize the clip mask once, before the FBO acquire, so a
        // malformed polygon fails closed with zero acquires and the same
        // frozen record is reused for params (points/fillRule preserved).
        clipPath: clipPathRecord,
        radii: normalizeRadii(
          opts.radii !== undefined
            ? opts.radii
            : (clipPathRecord ? clipPathRecord.radii : undefined),
          rect.width,
          rect.height,
        ),
        stencil: opts.stencil !== undefined ? opts.stencil : null,
        blendHook,
        blendId,
        backdropRect,
        backdropTexture: null,
        closed: false,
        cleared: false,
        paddingCleared: false,
        savedState,
        userData: opts.userData,
      };
      if (isZeroOpacity) {
        entry.skipped = true;
        entry.transparent = true;
      }
      handleEntries.set(fboHandle, entry);
      handleEntries.set(entry, entry);

      if (!isZeroOpacity) {
        bindDrawFramebuffer(gl, fboHandle.framebuffer);
        callIf(gl, 'viewport', layerVpX, layerVpY, layerVpW, layerVpH);

        if (opts.clear !== false) {
          // M588: skip redundant cap disables when the shared tracker already
          // knows the cap is off; the clear contract only requires SCISSOR_TEST
          // and STENCIL_TEST disabled, so an already-disabled cap needs no call.
          if (readTrackedCapEnabled(gl, 'SCISSOR_TEST') !== false) {
            callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          }
          if (readTrackedCapEnabled(gl, 'STENCIL_TEST') !== false) {
            callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
          }
          if (typeof gl.clearColor === 'function') {
            gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
          }
          callIf(
            gl,
            'clear',
            enumOf(gl, 'COLOR_BUFFER_BIT') | (fboHandle.depthStencil ? enumOf(gl, 'DEPTH_BUFFER_BIT') | enumOf(gl, 'STENCIL_BUFFER_BIT') : 0),
          );
          entry.cleared = true;
          entry.paddingCleared = true;
        } else {
          // M1477 (blueprint §4.3): padding mandatory clear. The pool never
          // clears on acquire (clearOnAcquire defaults false), so a recycled
          // bucket keeps stale pixels in the [contentW, bucketW) x
          // [contentH, bucketH) padding strips. Even when the caller opts out
          // of clearing the content region (clear: false), the padding is
          // cleared to transparent black under scissor so linear edge sampling
          // can never bleed stale pool pixels into the composite.
          clearLayerPadding(
            gl,
            fboHandle.width,
            fboHandle.height,
            contentW,
            contentH,
            Boolean(fboHandle.depthStencil),
            savedState,
          );
          entry.paddingCleared = true;
        }

        callIf(gl, 'enable', enumOf(gl, 'BLEND'));
        applyBlendFuncSeparate(gl, interiorBlend);
        applyBlendEquationSeparate(gl, enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));
      }

      // Interior child state is deliberately alpha-neutral: no group-opacity
      // multiplier is installed for the children to pick up (see the
      // opacity-group isolation contract in drawCompositeQuad). The blend
      // set above is the plain premultiplied-over (default) or
      // straight-alpha accumulation for `premultiplied: false`.
      blendModesUsed.add(blendInfo.cssBlendMode);
      if (groupFilter !== null) filteredGroupCount += 1;
      stack.push(entry);
      pushed = true;
      if (renderer && typeof renderer.onBeginGroup === 'function') {
        renderer.onBeginGroup(entry);
      }
      if (isZeroOpacity) skippedGroupCount += 1;
      openedCount += 1;
      return entry;
    } catch (err) {
      if (pushed && entry) {
        const idx = stack.indexOf(entry);
        if (idx !== -1) stack.splice(idx, 1);
      }
      if (entry) {
        handleEntries.delete(entry);
        handleEntries.delete(fboHandle);
      }
      if (fboHandle) {
        try {
          fboPool.release(fboHandle);
          releaseCount += 1;
        } catch {
          // ignore release failure during rollback
        }
      }
      restoreState(gl, savedState);
      throw err;
    }
  }

  function endGroup(handle) {
    if (stack.length === 0) {
      throw new Error('endGroup: no open group (unbalanced endGroup)');
    }
    const top = stack[stack.length - 1];
    if (handle !== undefined && handle !== null) {
      const resolved = handleEntries.get(handle);
      if (resolved !== top || top.closed) {
        throw new Error(
          `endGroup: handle mismatch (expected group ${String(top.groupId)}, got ${String(resolved ? resolved.groupId : handle && handle.groupId)})`,
        );
      }
    }

    stack.pop();
    top.closed = true;
    const savedState = top.savedState;

    let failure = null;
    try {
      drawCompositeQuad(top);
      if (renderer && typeof renderer.onEndGroup === 'function') {
        renderer.onEndGroup(top);
      }
    } catch (err) {
      failure = err;
    }

    let releaseError = null;
    try {
      fboPool.release(top.fboHandle);
      releaseCount += 1;
    } catch (err) {
      releaseError = err;
    }
    handleEntries.delete(top.fboHandle);
    handleEntries.delete(top);
    closedCount += 1;
    top.savedState = null;
    restoreState(gl, savedState);

    if (failure) throw failure;
    if (releaseError) throw releaseError;
    return top.compositeParams;
  }

  function unwind(reason = 'unwind') {
    const results = [];
    let finalState = null;
    let firstFailure = null;
    while (stack.length > 0) {
      const top = stack[stack.length - 1];
      stack.pop();
      top.closed = true;
      top.unwindReason = reason;
      handleEntries.delete(top.fboHandle);
      handleEntries.delete(top);
      closedCount += 1;
      if (top.savedState) finalState = top.savedState;
      top.savedState = null;
      results.push(top.groupId);
      try {
        fboPool.release(top.fboHandle);
        releaseCount += 1;
      } catch (err) {
        if (firstFailure === null) {
          firstFailure = new Error(`unwind: failed to release group ${String(top.groupId)} FBO`, { cause: err });
        }
      }
    }
    if (finalState) restoreState(gl, finalState);
    if (firstFailure) throw firstFailure;
    return results;
  }

  // Idempotent teardown: unwinds any still-open groups (releasing their FBOs and restoring
  // the root saved GL state) and rejects later beginGroup calls. The caller-owned fboPool
  // is never disposed here. endGroup/unwind stay callable after disposal (no-ops on an
  // empty stack) so cleanup code can run in any order.
  function dispose() {
    if (disposed) return;
    disposed = true;
    unwind('dispose');
  }

  function getStackDepth() {
    return stack.length;
  }

  function getStackSnapshot() {
    return stack.map((entry) => ({
      groupId: entry.groupId,
      opacity: entry.opacity,
      blendMode: entry.blendMode,
      depth: entry.depth,
      rect: { ...entry.rect },
      layerRect: entry.layerRect ? { ...entry.layerRect } : { ...entry.rect },
      contentOffsetPx: entry.contentOffsetPx ? entry.contentOffsetPx.slice() : [0, 0],
      quadSizePx: entry.quadSizePx ? entry.quadSizePx.slice() : null,
      clipRect: entry.clipRect ? { ...entry.clipRect } : null,
      slotId: entry.slotId,
      parentGroupId: entry.parentGroupId,
      isolated: Boolean(entry.isolated),
      filter: entry.filter || null,
    }));
  }

  function getStats() {
    const poolStats = typeof fboPool.getStats === 'function' ? fboPool.getStats() : null;
    return {
      stackDepth: stack.length,
      openGroups: stack.length,
      opened: openedCount,
      closed: closedCount,
      drawCalls: compositeDraws,
      compositeDraws,
      drawCount: compositeDraws,
      skippedDraws,
      skippedGroups: skippedGroupCount,
      acquireCount,
      releaseCount,
      leaked: acquireCount - releaseCount,
      blendModes: Array.from(blendModesUsed),
      filteredGroups: filteredGroupCount,
      disposed,
      poolInUse: poolStats ? poolStats.inUse : null,
      poolAllocated: poolStats ? poolStats.allocated : null,
    };
  }

  return {
    beginGroup,
    endGroup,
    unwind,
    dispose,
    getStackDepth,
    getStackSnapshot,
    getStats,
    get stats() {
      return getStats();
    },
    get disposed() {
      return disposed;
    },
    get openGroups() {
      return stack.slice();
    },
  };
}
