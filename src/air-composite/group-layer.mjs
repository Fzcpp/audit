import { createCompositePrograms, normalizeRadii, shaderSources } from './blur.mjs';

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

const SUPPORTED_BLEND_ALIASES = Object.freeze({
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
});

const UNSUPPORTED_CSS_BLEND_MODES = new Set([
  'multiply',
  'screen',
  'overlay',
  'darken',
  'lighten',
  'color-dodge',
  'color-burn',
  'hard-light',
  'soft-light',
  'difference',
  'exclusion',
  'hue',
  'saturation',
  'color',
  'luminosity',
]);

/**
 * Classifies a layer blend mode. WebGL2 fixed-function blending cannot express CSS separable /
 * non-separable blend modes (multiply, screen, overlay, ...); those are reported as
 * `supported: false` with `mode: 'unsupported'` instead of silently degrading to premult-over.
 * Supported modes: premult-over (default), straight-alpha, plus-lighter, none.
 * A caller blend hook (`hasProgrammableHook`) only satisfies a mode from
 * `UNSUPPORTED_CSS_BLEND_MODES`; unrecognized mode names stay unsupported.
 */
export function classifyLayerBlendMode(blendMode, options = {}) {
  const hasHook = Boolean(options && options.hasProgrammableHook);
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
  if (UNSUPPORTED_CSS_BLEND_MODES.has(key)) {
    return {
      mode: 'unsupported',
      requested: key,
      cssBlendMode: key,
      supported: hasHook,
      reason: hasHook ? null : `CSS blend mode '${key}' requires programmable blending and is not supported by WebGL2 fixed-function blending`,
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
    case 'premult-over':
    default:
      return [enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA')];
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
    const uvRect = [0, 0, rect.width / entry.fboHandle.width, rect.height / entry.fboHandle.height];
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
    const quadMatrix = layerQuadMatrix(rect, entry.localMatrix);
    const layerSize = [rect.width, rect.height];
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
      filter: entry.filter || null,
      radii: entry.radii || [0, 0, 0, 0],
      clipPath: entry.clipPath || null,
      stencil: entry.stencil || null,
      blendHook: entry.blendHook || null,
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

    callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
    compositeDraws += 1;
    return params;
  }

  function beginGroup(groupOptions = {}) {
    if (disposed) throw new Error('createLayerCompositor: compositor has been disposed');
    const opts = typeof groupOptions === 'number' ? { opacity: groupOptions } : groupOptions || {};
    let opacity = opts.opacity === undefined || opts.opacity === null ? 1 : Number(opts.opacity);
    if (!Number.isFinite(opacity)) {
      throw new RangeError(`beginGroup: opacity must be finite, got ${String(opts.opacity)}`);
    }
    opacity = opacity < 0 ? 0 : opacity > 1 ? 1 : opacity;

    const blendHook = normalizeBlendHook(gl, opts.blend);
    const blendInfo = classifyLayerBlendMode(opts.blendMode, { hasProgrammableHook: blendHook !== null });
    if (!blendInfo.supported) {
      const err = new Error(`beginGroup: unsupported blendMode '${blendInfo.requested}': ${blendInfo.reason}`);
      err.code = 'ERR_UNSUPPORTED_BLEND_MODE';
      err.blendMode = blendInfo.requested;
      err.unsupported = true;
      throw err;
    }

    const effectiveBlendMode = blendHook !== null && blendInfo.mode === 'unsupported' ? 'hook' : blendInfo.mode;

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
    const premultiplied = opts.premultiplied !== undefined && opts.premultiplied !== null ? Boolean(opts.premultiplied) : true;
    const localMatrix = normalizeMatrix2D(opts.matrix);
    const parentMatrix = parentEntry ? parentEntry.matrix : IDENTITY_MATRIX_2D;
    const worldMatrix = multiplyAffine2D(parentMatrix, localMatrix);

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
    });

    // Page coordinates map into the layer FBO through a negative-offset viewport (docs/03 6.2):
    // layer-local x = pageX - rect.x, layer-local y (GL, bottom-up) = rect.y + rect.height - pageY.
    const coordOffX = rect.x === 0 ? 0 : -rect.x;
    const coordOffY = rect.y + rect.height;
    const layerViewport = [coordOffX, coordOffY - frameH, frameW, frameH];

    const savedState = snapshotState(gl);
    let fboHandle = null;
    let entry = null;
    let pushed = false;
    try {
      fboHandle = fboPool.acquire({
        width: rect.width,
        height: rect.height,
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
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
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
        baseViewport,
        parentGroupId: parentEntry ? parentEntry.groupId : null,
        depth: stack.length + 1,
        filter: opts.filter !== undefined ? opts.filter : null,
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

      blendModesUsed.add(blendInfo.cssBlendMode);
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
      slotId: entry.slotId,
      parentGroupId: entry.parentGroupId,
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
