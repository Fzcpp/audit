import { createCompositePrograms, normalizeRadii, shaderSources } from './blur.mjs';
import { buildFilterMatrix, isIdentityColorMatrix } from './filters.mjs';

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

function enumOf(gl, key) {
  const v = gl[key];
  return v === undefined || v === null ? GL_FALLBACK[key] : v;
}

function callIf(gl, method, ...args) {
  if (typeof gl[method] === 'function') return gl[method](...args);
  return undefined;
}

function drainGlError(gl) {
  if (typeof gl.getError !== 'function') return 0;
  let code = 0;
  try {
    code = gl.getError() || 0;
  } catch {
    return 0;
  }
  return code;
}

function assertNoGlError(gl, context) {
  const code = drainGlError(gl);
  if (code !== 0) {
    throw new Error(`drawCompositeQuad: GL error 0x${code.toString(16)} during ${context}`);
  }
}

function safeGetParameter(gl, pname) {
  if (typeof gl.getParameter !== 'function' || pname === undefined) return undefined;
  try {
    return gl.getParameter(pname);
  } catch {
    return undefined;
  }
}

export const IDENTITY_MATRIX_2D = Object.freeze([1, 0, 0, 1, 0, 0]);

function finiteMatrixElement(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) throw new RangeError('normalizeMatrix2D: non-finite matrix element');
  return n;
}

export function normalizeMatrix2D(matrix) {
  if (matrix === undefined || matrix === null) return Array.from(IDENTITY_MATRIX_2D);
  if (Array.isArray(matrix) || ArrayBuffer.isView(matrix)) {
    if (matrix.length === 6) {
      return Array.from(matrix, finiteMatrixElement);
    }
    if (matrix.length === 16) {
      return [
        finiteMatrixElement(matrix[0]), finiteMatrixElement(matrix[1]),
        finiteMatrixElement(matrix[4]), finiteMatrixElement(matrix[5]),
        finiteMatrixElement(matrix[12]), finiteMatrixElement(matrix[13]),
      ];
    }
    if (matrix.length === 9) {
      return [0, 1, 3, 4, 6, 7].map((i) => finiteMatrixElement(matrix[i]));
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

function normalizeClipPath(clipPath, width, height) {
  if (clipPath === undefined || clipPath === null) return null;
  if (typeof clipPath === 'object' && !Array.isArray(clipPath) && !ArrayBuffer.isView(clipPath)) {
    const radiiSource = clipPath.radii !== undefined ? clipPath.radii : clipPath.radius;
    const radii = radiiSource !== undefined ? normalizeRadii(radiiSource, width, height) : [0, 0, 0, 0];
    return Object.freeze({
      kind: clipPath.kind !== undefined ? String(clipPath.kind) : 'rounded-rect',
      radii,
      mode: clipPath.mode !== undefined ? String(clipPath.mode) : 'sdf',
    });
  }
  const radii = normalizeRadii(clipPath, width, height);
  return Object.freeze({ kind: 'rounded-rect', radii, mode: 'sdf' });
}

const FILTER_UNIFORM_MAX_STEPS = 8;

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
export function normalizeGroupFilter(filter) {
  if (filter === undefined || filter === null) return null;
  if (typeof filter === 'string' && filter.trim() === '') return null;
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
  const descriptorUnsupported = Array.isArray(descriptor.unsupported) ? descriptor.unsupported : [];
  const blockingUnsupported = descriptorUnsupported.filter((entry) => entry !== 'drop-shadow');
  const chainTooLong = Boolean(descriptor.truncated)
    || descriptorUnsupported.some((entry) => typeof entry === 'string' && entry.startsWith('chain>'));
  if (chainTooLong) {
    throw new RangeError(
      'beginGroup: filter chain exceeds the 8-step group shader bound (truncated steps never run)',
    );
  }
  const onlyDropShadowUnsupported = descriptorUnsupported.length > 0
    && descriptorUnsupported.every((entry) => entry === 'drop-shadow');
  if (blockingUnsupported.length > 0
    || (descriptor.supported === false && !onlyDropShadowUnsupported)) {
    throw new RangeError(
      `beginGroup: unsupported filter function(s) [${blockingUnsupported.join(', ')}] fail closed`,
    );
  }
  const matrices = new Float32Array(FILTER_UNIFORM_MAX_STEPS * 9);
  const offsets = new Float32Array(FILTER_UNIFORM_MAX_STEPS * 3);
  const steps = rawSteps.map((step, index) => {
    const matrix = Array.from(step.matrix, (entry, entryIndex) => {
      const n = Number(entry);
      if (!Number.isFinite(n)) {
        throw new RangeError(`beginGroup: filter.steps[${index}].matrix[${entryIndex}] must be finite, got ${String(entry)}`);
      }
      return n;
    });
    const offsetRaw = Array.isArray(step.offset) ? step.offset : [0, 0, 0];
    const offset = [0, 1, 2].map((entryIndex) => {
      const n = Number(offsetRaw[entryIndex] === undefined ? 0 : offsetRaw[entryIndex]);
      if (!Number.isFinite(n)) {
        throw new RangeError(`beginGroup: filter.steps[${index}].offset[${entryIndex}] must be finite, got ${String(offsetRaw[entryIndex])}`);
      }
      return n;
    });
    for (let i = 0; i < 9; i += 1) matrices[index * 9 + i] = matrix[i];
    for (let i = 0; i < 3; i += 1) offsets[index * 3 + i] = offset[i];
    return { name: step.name || 'step', value: step.value, matrix, offset, alpha: 1 };
  });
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
  if (alpha === 1 && blurPx <= 0 && steps.every((step) => isIdentityColorMatrix(step.matrix, step.offset))) return null;
  return Object.freeze({
    kind: 'filter-steps',
    steps: Object.freeze(steps.map((step) => Object.freeze({
      name: step.name,
      value: step.value,
      matrix: Object.freeze(step.matrix.slice()),
      offset: Object.freeze(step.offset.slice()),
      alpha: 1,
    }))),
    clampEachStep: true,
    stepCount: steps.length,
    alpha,
    filterAlpha: alpha,
    blurPx,
    needsOffscreenPass: Boolean(descriptor.needsOffscreenPass) || blurPx > 0
      || (Array.isArray(descriptor.functions)
        && descriptor.functions.some((fn) => fn && (fn.name === 'blur' || fn.name === 'drop-shadow'))),
    supported: descriptor.supported !== false,
    unsupported: Array.isArray(descriptor.unsupported) ? Object.freeze(descriptor.unsupported.slice()) : Object.freeze([]),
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
function uploadGroupFilterUniforms(gl, getLocation, filter, contentOffsetPx, quadSizePx) {
  const stepCountLoc = getLocation('u_filterStepCount');
  if (stepCountLoc !== null && stepCountLoc !== undefined && typeof gl.uniform1i === 'function') {
    gl.uniform1i(stepCountLoc, filter ? filter.stepCount : 0);
  }
  const alphaLoc = getLocation('u_filterAlpha');
  if (alphaLoc !== null && alphaLoc !== undefined && typeof gl.uniform1f === 'function') {
    gl.uniform1f(alphaLoc, filter ? filter.alpha : 1);
  }
  const matrixLoc = getLocation('u_filterMatrixData');
  if (matrixLoc !== null && matrixLoc !== undefined && typeof gl.uniform1fv === 'function') {
    gl.uniform1fv(matrixLoc, filter ? filter.matrices : new Float32Array(FILTER_UNIFORM_MAX_STEPS * 9));
  }
  const offsetLoc = getLocation('u_filterOffsetData');
  if (offsetLoc !== null && offsetLoc !== undefined && typeof gl.uniform1fv === 'function') {
    gl.uniform1fv(offsetLoc, filter ? filter.offsets : new Float32Array(FILTER_UNIFORM_MAX_STEPS * 3));
  }
  const contentLoc = getLocation('u_contentOffsetPx');
  if (contentLoc !== null && contentLoc !== undefined && typeof gl.uniform2f === 'function') {
    const off = contentOffsetPx || [0, 0];
    gl.uniform2f(contentLoc, off[0] || 0, off[1] || 0);
  }
  const quadLoc = getLocation('u_quadSizePx');
  if (quadLoc !== null && quadLoc !== undefined && typeof gl.uniform2f === 'function') {
    const size = quadSizePx || [0, 0];
    gl.uniform2f(quadLoc, size[0] || 0, size[1] || 0);
  }
}

function interiorBlendFactors(gl, premultiplied) {
  if (premultiplied) {
    return [enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
  }
  return [enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
}

function compositeBlendFactors(gl, mode) {
  switch (mode) {
    case 'straight-alpha':
      return [enumOf(gl, 'SRC_ALPHA'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
    case 'plus-lighter':
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE')];
    case 'none':
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ZERO'), enumOf(gl, 'ONE'), enumOf(gl, 'ZERO')];
    default: {
      const id = LINEAR_BLEND_ID_BY_MODE[mode];
      if (id !== undefined && id > 0) {
        // Shader blend path: the fragment outputs the fully composited premultiplied
        // result, so fixed-function blending must replace (ONE, ZERO), not over-blend.
        return [enumOf(gl, 'ONE'), enumOf(gl, 'ZERO'), enumOf(gl, 'ONE'), enumOf(gl, 'ZERO')];
      }
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
    }
  }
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

function snapshotState(gl) {
  const drawRaw = safeGetParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
  const merged = drawRaw !== undefined ? drawRaw : safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING'));
  const drawFb = merged === undefined ? null : merged;
  const readRaw = safeGetParameter(gl, enumOf(gl, 'READ_FRAMEBUFFER_BINDING'));
  const readFb = readRaw === undefined ? drawFb : readRaw;
  const vpRaw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  const viewport = vpRaw && vpRaw.length >= 4 ? [Number(vpRaw[0]), Number(vpRaw[1]), Number(vpRaw[2]), Number(vpRaw[3])] : null;
  const scissorRaw = safeGetParameter(gl, enumOf(gl, 'SCISSOR_BOX'));
  const scissorBox = scissorRaw && scissorRaw.length >= 4
    ? [Number(scissorRaw[0]), Number(scissorRaw[1]), Number(scissorRaw[2]), Number(scissorRaw[3])]
    : null;
  const activeRaw = safeGetParameter(gl, enumOf(gl, 'ACTIVE_TEXTURE'));
  const texture0 = enumOf(gl, 'TEXTURE0');
  const activeTex = activeRaw === undefined ? texture0 : activeRaw;

  callIf(gl, 'activeTexture', texture0);
  const unit0Raw = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  let activeBindingRaw;
  if (activeTex !== texture0) {
    callIf(gl, 'activeTexture', activeTex);
    activeBindingRaw = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  }
  callIf(gl, 'activeTexture', activeTex);

  const progRaw = safeGetParameter(gl, enumOf(gl, 'CURRENT_PROGRAM'));
  const vaoRaw = safeGetParameter(gl, enumOf(gl, 'VERTEX_ARRAY_BINDING'));
  const clearRaw = safeGetParameter(gl, enumOf(gl, 'COLOR_CLEAR_VALUE'));
  const clearColor = clearRaw && clearRaw.length >= 4
    ? [Number(clearRaw[0]), Number(clearRaw[1]), Number(clearRaw[2]), Number(clearRaw[3])]
    : null;
  const caps = {};
  const canQueryCaps = typeof gl.isEnabled === 'function';
  for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']) {
    caps[key] = canQueryCaps ? Boolean(callIf(gl, 'isEnabled', enumOf(gl, key))) : undefined;
  }
  const blend = [
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_EQUATION_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_EQUATION_ALPHA')),
  ];
  return {
    drawFb,
    readFb,
    viewport,
    scissorBox,
    activeTex,
    unit0Binding: unit0Raw === undefined ? null : unit0Raw,
    activeBinding: activeBindingRaw === undefined ? null : activeBindingRaw,
    prog: progRaw === undefined ? null : progRaw,
    vao: vaoRaw === undefined ? null : vaoRaw,
    clearColor,
    caps,
    blend,
  };
}

function restoreState(gl, saved) {
  if (!saved) return;
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  callIf(gl, 'bindFramebuffer', drawTarget, saved.drawFb || null);
  if (saved.readFb !== undefined) callIf(gl, 'bindFramebuffer', readTarget, saved.readFb);
  if (saved.viewport) {
    callIf(gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.scissorBox) {
    callIf(gl, 'scissor', saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
  }
  callIf(gl, 'useProgram', saved.prog || null);
  if (typeof gl.bindVertexArray === 'function' && saved.vao !== undefined) {
    callIf(gl, 'bindVertexArray', saved.vao || null);
  }
  if (saved.clearColor) {
    if (typeof gl.clearColor === 'function') {
      gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
    }
  }
  for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']) {
    if (saved.caps[key] === undefined) continue;
    if (saved.caps[key]) callIf(gl, 'enable', enumOf(gl, key));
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

  const stack = [];
  const handleEntries = new WeakMap();
  let nextGroupId = 1;
  let openedCount = 0;
  let closedCount = 0;
  let compositeDraws = 0;
  let filteredGroupCount = 0;
  let skippedDraws = 0;
  let acquireCount = 0;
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
    if (map.has(name)) return map.get(name);
    const loc = typeof gl.getUniformLocation === 'function' ? gl.getUniformLocation(program, name) : null;
    map.set(name, loc);
    return loc;
  }

  function currentViewport() {
    const raw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
    if (raw && typeof raw.length === 'number' && raw.length >= 4) {
      return [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])];
    }
    if (defaultViewport) return defaultViewport.slice();
    if (fboPool.maxWidth && fboPool.maxHeight) return [0, 0, fboPool.maxWidth, fboPool.maxHeight];
    return [0, 0, 1024, 1024];
  }

  function currentFramebuffer() {
    const v = safeGetParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
    const merged = v !== undefined ? v : safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING'));
    return merged === undefined ? undefined : merged;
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
    if (![x, y, w, h].every(Number.isFinite)) {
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

  // Axis-aligned bounding box of `rect` after applying the 2D affine `matrix`
  // ([a, b, c, d, tx, ty]: x' = a*x + c*y + tx, y' = b*x + d*y + ty). Identity returns rect verbatim.
  // Informational only (`placementRect` metadata); the draw itself uses layerQuadMatrix in the
  // vertex stage, which preserves rotation, mirroring and skew.
  function transformRectBounds(rect, matrix) {
    if (matrix[0] === 1 && matrix[1] === 0 && matrix[2] === 0 && matrix[3] === 1 && matrix[4] === 0 && matrix[5] === 0) {
      return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
    }
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const px = rect.x + u * rect.width;
      const py = rect.y + v * rect.height;
      const qx = matrix[0] * px + matrix[2] * py + matrix[4];
      const qy = matrix[1] * px + matrix[3] * py + matrix[5];
      if (qx < minX) minX = qx;
      if (qx > maxX) maxX = qx;
      if (qy < minY) minY = qy;
      if (qy > maxY) maxY = qy;
    }
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  // Column-major 3x3 affine mapping layer-local pixel coordinates to parent-target page
  // coordinates. Layer-local pixels have origin at the rect top-left with y down
  // (0..rect.width, 0..rect.height), matching the attributeless quad in GROUP_LAYER_VERTEX:
  //   parentPage = localMatrix * (rect.x + localX, rect.y + localY)
  // => [a, b, 0, c, d, 0, a*rect.x + c*rect.y + tx, b*rect.x + d*rect.y + ty, 1].
  function layerQuadMatrix(rect, matrix) {
    const [a, b, c, d, tx, ty] = matrix;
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
    // M872 extended quads: the layer FBO covers `layerRect` (the extent), so
    // the sampled uv spans the whole attachment; content-local coordinates in
    // the shader come from subtracting `contentOffsetPx` (u_contentOffsetPx).
    const layerRect = entry.layerRect || rect;
    const uvRect = [0, 0, layerRect.width / entry.fboHandle.width, layerRect.height / entry.fboHandle.height];
    // Composite contract (vertex-stage affine transform, arbitrary 2D affine matrices):
    // - Each group's layer is rasterized in page coordinates inside `rect` (layer FBO).
    // - The composite draws a unit quad whose layer-local pixels (top-left origin, y down) are
    //   transformed by the group's own localMatrix (via `u_matrix`, column-major 3x3) into
    //   parent-target page coordinates. Ancestors apply their own localMatrix once when they
    //   composite, matching world = parent * local; nested transforms never accumulate twice.
    // - The GL viewport is fixed to the parent target viewport (`entry.parentViewport`), and
    //   the vertex shader projects parent page coordinates through `u_viewport` (same
    //   page->window mapping the parent target uses to capture content). Rotation, mirroring,
    //   skew, translate and scale all work through this single vertex transform for both the
    //   default groupLayer program and caller-supplied custom programs.
    const placement = transformRectBounds(rect, entry.localMatrix);
    const drawViewport = entry.parentViewport.slice();
    // Vertex quad spans the layer (extent) rect: layer-local pixels are
    // extent-local, and `layerQuadMatrix` anchors them at the extent origin.
    // Content placement (placementRect) above stays on the content rect.
    const quadMatrix = layerQuadMatrix(layerRect, entry.localMatrix);
    const layerSize = entry.quadSizePx ? entry.quadSizePx.slice() : [rect.width, rect.height];
    const params = {
      groupId: entry.groupId,
      texture: entry.fboHandle.texture,
      framebuffer: entry.fboHandle.framebuffer,
      layerWidth: entry.fboHandle.width,
      layerHeight: entry.fboHandle.height,
      contentWidth: rect.width,
      contentHeight: rect.height,
      uvRect,
      opacity: entry.opacity,
      alpha: entry.opacity,
      matrix: entry.matrix.slice(),
      localMatrix: entry.localMatrix.slice(),
      quadMatrix: quadMatrix.slice(),
      matrix3: quadMatrix.slice(),
      layerSize: layerSize.slice(),
      frameSize: entry.frameSize.slice(),
      blendMode: entry.blendMode,
      cssBlendMode: entry.cssBlendMode,
      premultiplied: entry.premultiplied,
      rect: [rect.x, rect.y, rect.width, rect.height],
      placementRect: [placement.x, placement.y, placement.width, placement.height],
      viewport: drawViewport.slice(),
      drawViewport,
      layerViewport: entry.layerViewport.slice(),
      parentAttachmentSize: entry.parentAttachmentSize ? entry.parentAttachmentSize.slice() : null,
      filter: entry.filter || null,
      isolated: Boolean(entry.isolated),
      contentOffsetPx: entry.contentOffsetPx ? entry.contentOffsetPx.slice() : [0, 0],
      quadSizePx: entry.quadSizePx ? entry.quadSizePx.slice() : null,
      radii: entry.radii || [0, 0, 0, 0],
      clipPath: entry.clipPath || null,
      stencil: entry.stencil || null,
      blendHook: entry.blendHook || null,
      blendId: entry.blendId,
      backdropRect: entry.backdropRect ? entry.backdropRect.slice() : null,
      backdropTexture: entry.backdropTexture || null,
      backdropFrameWidth: entry.backdropRect ? entry.backdropRect[2] : 0,
      backdropFrameHeight: entry.backdropRect ? entry.backdropRect[3] : 0,
      mixBlendMode: entry.cssBlendMode,
      targetFramebuffer: entry.parentFramebuffer,
      targetViewport: drawViewport.slice(),
    };
    return params;
  }

  function drawCompositeQuad(entry) {
    const params = buildCompositeParams(entry);
    entry.compositeParams = params;

    if (entry.opacity <= 0) {
      params.skipped = true;
      skippedDraws += 1;
      return params;
    }

    const { drawViewport, uvRect, quadMatrix, layerSize } = params;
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
      const placement = transformRectBounds(entry.rect, entry.localMatrix);
      const boundsRect = [
        Math.floor(placement.x), Math.floor(placement.y),
        Math.max(1, Math.ceil(placement.width)), Math.max(1, Math.ceil(placement.height)),
      ];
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
      const ix0 = Math.max(clipX0, boundsRect[0]);
      const iy0 = Math.max(clipY0, boundsRect[1]);
      const ix1 = Math.min(clipX1, boundsRect[0] + boundsRect[2]);
      const iy1 = Math.min(clipY1, boundsRect[1] + boundsRect[3]);
      if (!(ix1 > ix0 && iy1 > iy0)) {
        throw new Error(`drawCompositeQuad: CSS blend mode '${entry.cssBlendMode}' (group ${entry.groupId}) has no visible backdrop region; placement [${boundsRect.join(', ')}] does not intersect the parent attachment page region [${[clipX0, clipY0, clipX1, clipY1].join(', ')}]`);
      }
      const backdropRect = [ix0, iy0, ix1 - ix0, iy1 - iy0];
      const blitMask = enumOf(gl, 'COLOR_BUFFER_BIT');
      const blitFilter = gl.NEAREST !== undefined ? gl.NEAREST : 0x2600;
      let backdropHandle = null;
      let backdropTexture = null;
      let backdropFrameWidth = backdropRect[2];
      let backdropFrameHeight = backdropRect[3];
      params.backdropRect = backdropRect.slice();
      params.blendId = blendId;
      drainGlError(gl);
      let snapshotKind = null;
      try {
        if (entry.parentFramebuffer !== null && entry.parentFramebuffer !== undefined) {
          backdropHandle = fboPool.acquire({ width: backdropRect[2], height: backdropRect[3], needDepth: false });
          acquireCount += 1;
          backdropTexture = backdropHandle.texture;
          backdropFrameWidth = backdropHandle.width;
          backdropFrameHeight = backdropHandle.height;
          const x0 = backdropRect[0];
          const y0 = backdropRect[1];
          const x1 = x0 + backdropRect[2];
          const y1 = y0 + backdropRect[3];
          const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
          const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
          const textureTarget = enumOf(gl, 'TEXTURE_2D');
          const texture0 = enumOf(gl, 'TEXTURE0');
          const srcWinY0 = entry.parentViewport[1] + entry.parentViewport[3] - y1;
          const srcWinY1 = entry.parentViewport[1] + entry.parentViewport[3] - y0;
          if (typeof gl.copyTexSubImage2D === 'function') {
            callIf(gl, 'bindFramebuffer', readTarget, entry.parentFramebuffer);
            callIf(gl, 'activeTexture', texture0);
            callIf(gl, 'bindTexture', textureTarget, backdropTexture);
            gl.copyTexSubImage2D(
              textureTarget, 0, 0, 0,
              entry.parentViewport[0] + x0, srcWinY0,
              backdropRect[2], backdropRect[3],
            );
            snapshotKind = 'copyTexSubImage2D';
            assertNoGlError(gl, `CSS blend backdrop snapshot via copyTexSubImage2D (group ${entry.groupId})`);
            callIf(gl, 'bindTexture', textureTarget, null);
          } else {
            callIf(gl, 'bindFramebuffer', readTarget, entry.parentFramebuffer);
            callIf(gl, 'bindFramebuffer', drawTarget, backdropHandle.framebuffer);
            callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
            gl.blitFramebuffer(
              entry.parentViewport[0] + x0, srcWinY0,
              entry.parentViewport[0] + x1, srcWinY1,
              0, 0,
              backdropRect[2], backdropRect[3],
              blitMask, blitFilter,
            );
            snapshotKind = 'blitFramebuffer';
            assertNoGlError(gl, `CSS blend backdrop snapshot via blitFramebuffer (group ${entry.groupId})`);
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
          const x0 = backdropRect[0];
          const y0 = backdropRect[1];
          const x1 = x0 + backdropRect[2];
          const y1 = y0 + backdropRect[3];
          const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
          const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
          const srcWinY0 = entry.parentViewport[1] + entry.parentViewport[3] - y1;
          const srcWinY1 = entry.parentViewport[1] + entry.parentViewport[3] - y0;
          callIf(gl, 'bindFramebuffer', readTarget, null);
          callIf(gl, 'bindFramebuffer', drawTarget, backdropHandle.framebuffer);
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          gl.blitFramebuffer(
            entry.parentViewport[0] + x0, srcWinY0,
            entry.parentViewport[0] + x1, srcWinY1,
            0, 0,
            backdropRect[2], backdropRect[3],
            blitMask, blitFilter,
          );
          snapshotKind = 'blitFramebuffer';
          assertNoGlError(gl, `CSS blend backdrop snapshot via blitFramebuffer over the default framebuffer (group ${entry.groupId})`);
        }
        if (!snapshotKind) {
          throw new Error(`drawCompositeQuad: CSS blend mode '${entry.cssBlendMode}' (group ${entry.groupId}) did not produce a backdrop snapshot`);
        }
        const program = resolveProgram();
        const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
        callIf(gl, 'bindFramebuffer', drawTarget, entry.parentFramebuffer === undefined ? null : entry.parentFramebuffer);
        callIf(gl, 'viewport', drawViewport[0], drawViewport[1], drawViewport[2], drawViewport[3]);
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'CULL_FACE'));
        callIf(gl, 'disable', enumOf(gl, 'BLEND'));
        applyBlendFuncSeparate(gl, compositeBlendFactors(gl, entry.blendMode));
        applyBlendEquationSeparate(gl, enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));
        callIf(gl, 'useProgram', program);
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
          gl.uniformMatrix3fv(matLoc, false, new Float32Array(quadMatrix));
        }
        const sizeLoc = uniformLocation(program, 'u_layerSizePx');
        if (sizeLoc !== null && sizeLoc !== undefined && typeof gl.uniform2f === 'function') {
          gl.uniform2f(sizeLoc, layerSize[0], layerSize[1]);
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
          const radii = entry.radii || [0, 0, 0, 0];
          gl.uniform4f(radiusLoc, radii[0] || 0, radii[1] || 0, radii[2] || 0, radii[3] || 0);
        }
        const bdRectLoc = uniformLocation(program, 'u_backdropRect');
        if (bdRectLoc !== null && bdRectLoc !== undefined && typeof gl.uniform4f === 'function') {
          gl.uniform4f(bdRectLoc, backdropRect[0], backdropRect[1], backdropRect[2], backdropRect[3]);
        }
        const bdFrameLoc = uniformLocation(program, 'u_backdropFrameSize');
        if (bdFrameLoc !== null && bdFrameLoc !== undefined && typeof gl.uniform2f === 'function') {
          gl.uniform2f(bdFrameLoc, backdropFrameWidth, backdropFrameHeight);
        }
        ((uniformLocation(program, 'u_blendId') !== null && uniformLocation(program, 'u_blendId') !== undefined && typeof gl.uniform1i === 'function') && gl.uniform1i(uniformLocation(program, 'u_blendId'), blendId));
        ((uniformLocation(program, 'u_premult') !== null && uniformLocation(program, 'u_premult') !== undefined && typeof gl.uniform1i === 'function') && gl.uniform1i(uniformLocation(program, 'u_premult'), entry.premultiplied ? 1 : 0));
        ((uniformLocation(program, 'u_backdropPremult') !== null && uniformLocation(program, 'u_backdropPremult') !== undefined && typeof gl.uniform1i === 'function') && gl.uniform1i(uniformLocation(program, 'u_backdropPremult'), 1));
        uploadGroupFilterUniforms(gl, (name) => uniformLocation(program, name), entry.filter, entry.contentOffsetPx, entry.quadSizePx);
        callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
        params.backdropTexture = backdropTexture;
        params.backdropFrameWidth = backdropFrameWidth;
        params.backdropFrameHeight = backdropFrameHeight;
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

    const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
    callIf(gl, 'bindFramebuffer', drawTarget, entry.parentFramebuffer === undefined ? null : entry.parentFramebuffer);
    callIf(gl, 'viewport', drawViewport[0], drawViewport[1], drawViewport[2], drawViewport[3]);
    callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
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
    callIf(gl, 'useProgram', program);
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
      gl.uniformMatrix3fv(matLoc, false, new Float32Array(quadMatrix));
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
      const radii = entry.radii || [0, 0, 0, 0];
      gl.uniform4f(radiusLoc, radii[0] || 0, radii[1] || 0, radii[2] || 0, radii[3] || 0);
    }
    const sizePxLoc = uniformLocation(program, 'u_layerSizePx');
    if (sizePxLoc !== null && sizePxLoc !== undefined && typeof gl.uniform2f === 'function') {
      gl.uniform2f(sizePxLoc, layerSize[0], layerSize[1]);
    }
    uploadGroupFilterUniforms(gl, (name) => uniformLocation(program, name), entry.filter, entry.contentOffsetPx, entry.quadSizePx);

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

    const rect = computeTargetRect(opts.bounds, frameW, frameH);
    // M872: filter normalization is fail-closed BEFORE any FBO acquire (same
    // ordering as normalizeBlendHook above). `isolated` records the CSS
    // `isolation: isolate` group boundary (G18): members composite inside this
    // layer FBO first, so a nested CSS-blend snapshot reads only this group's
    // accumulation (parent layer FBO) instead of the root backdrop. The flag
    // is metadata today (the offscreen capture already isolates by
    // construction); it is surfaced on params/stack snapshots so hosts can
    // assert the boundary held.
    const groupFilter = normalizeGroupFilter(opts.filter);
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
    const clearColor = [0, 1, 2, 3].map((i) => {
      const n = Number(rawClearColor[i]);
      if (!Number.isFinite(n)) {
        throw new RangeError('beginGroup: clearColor must have exactly 4 finite components [r, g, b, a]');
      }
      return n;
    }).map((n) => (opacity < 1 ? 0 : n));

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
      if (!lockedOffset.every(Number.isFinite)) {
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

    // Page coordinates map into the layer FBO through a negative-offset viewport (docs/03 6.2):
    // layer-local x = pageX - rect.x, layer-local y (GL, bottom-up) = rect.y + rect.height - pageY.
    // With an extended quad the negative offset anchors on the EXTENT origin so
    // the whole window rasterizes into the layer FBO; content pixels land at
    // `(page - extentOrigin)` and the shader subtracts `contentOffsetPx`.
    const coordOffX = layerRect.x === 0 ? 0 : -layerRect.x;
    const coordOffY = layerRect.y + layerRect.height;
    const layerViewport = [coordOffX, coordOffY - frameH, frameW, frameH];

    const savedState = snapshotState(gl);
    let fboHandle = null;
    let entry = null;
    let pushed = false;
    try {
      fboHandle = fboPool.acquire({
        width: layerRect.width,
        height: layerRect.height,
        needDepth: opts.needDepth !== undefined && opts.needDepth !== null ? Boolean(opts.needDepth) : true,
      });
      acquireCount += 1;

      const groupId = nextGroupId++;
      entry = {
        groupId,
        kind: opts.kind || 'opacity',
        opacity,
        blendMode: effectiveBlendMode,
        cssBlendMode: blendInfo.cssBlendMode,
        requestedBlendMode: blendInfo.requested,
        premultiplied,
        interiorBlend: interiorBlendFactors(gl, premultiplied),
        matrix: worldMatrix,
        localMatrix,
        bounds: opts.bounds !== undefined ? opts.bounds : null,
        extent: hasExtent ? opts.extent : null,
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
        layerRect: { x: layerRect.x, y: layerRect.y, width: layerRect.width, height: layerRect.height },
        contentOffsetPx,
        quadSizePx,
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
        radii: normalizeRadii(
          opts.radii !== undefined
            ? opts.radii
            : (opts.clipPath && typeof opts.clipPath === 'object' && !Array.isArray(opts.clipPath)
                ? (opts.clipPath.radii !== undefined ? opts.clipPath.radii : opts.clipPath.radius)
                : undefined),
          rect.width,
          rect.height,
        ),
        clipPath: normalizeClipPath(opts.clipPath, rect.width, rect.height),
        stencil: opts.stencil !== undefined ? opts.stencil : null,
        blendHook,
        blendId,
        backdropRect,
        backdropTexture: null,
        closed: false,
        cleared: false,
        savedState,
        userData: opts.userData,
      };
      handleEntries.set(fboHandle, entry);
      handleEntries.set(entry, entry);

      callIf(gl, 'bindFramebuffer', enumOf(gl, 'DRAW_FRAMEBUFFER'), fboHandle.framebuffer);
      callIf(gl, 'viewport', layerViewport[0], layerViewport[1], layerViewport[2], layerViewport[3]);

      if (opts.clear !== false) {
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
        callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
        if (typeof gl.clearColor === 'function') {
          gl.clearColor(clearColor[0], clearColor[1], clearColor[2], clearColor[3]);
        }
        callIf(
          gl,
          'clear',
          enumOf(gl, 'COLOR_BUFFER_BIT') | (fboHandle.depthStencil ? enumOf(gl, 'DEPTH_BUFFER_BIT') | enumOf(gl, 'STENCIL_BUFFER_BIT') : 0),
        );
        entry.cleared = true;
      }

      callIf(gl, 'enable', enumOf(gl, 'BLEND'));
      applyBlendFuncSeparate(gl, interiorBlendFactors(gl, premultiplied));
      applyBlendEquationSeparate(gl, enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));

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
      finalState = top.savedState;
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
