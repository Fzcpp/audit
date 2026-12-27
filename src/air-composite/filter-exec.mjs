/**
 * Element `filter` execution pass for M851 `LAYER_QUAD` role `'filter'`
 * render-plan items (M872).
 *
 * Factory: `createElementFilterPass({ gl, fboPool?, viewport?, algorithm?,
 * levels?, dpr?, scale?, blurScale?, throwOnError? / errorMode: 'return' })`.
 * The handle mirrors the backdrop-blur pass surface (`apply` / `applyPlan` /
 * `applyItems` / `run` / `process` / `composite` / `present` / `snapshot` /
 * `getStats` / `dispose`) so the composite pipeline can wire it as an internal
 * phase exactly like backdrop blur.
 *
 * Execution contract (per filter item, sequentially in plan paint order —
 * never re-sorted, mirroring `createBackdropBlurPass`): snapshot the element
 * extent region (content rect expanded by blur reach and every
 * `drop-shadow()` footprint) from the current DRAW framebuffer (or sample the
 * pre-captured `sourceTexture` in snapshot-present mode), paint each
 * `drop-shadow()` below the content (blurred alpha silhouette in the shadow
 * colour, offset by dx/dy), blur the snapshot when the chain carries
 * `blur(...)`, then composite it back over the target through the group-layer
 * shader with the stepwise colour matrices from `filters.mjs`
 * (`buildFilterState` / `buildFilterMatrix`: clamp after every step,
 * `opacity()` folded into `filterAlpha`, at most `FILTER_MAX_OPS` steps).
 * Element opacity (`item.opacity`) and filter alpha multiply exactly once
 * each (`u_opacity` x `u_filterAlpha` in the shader).
 *
 * PASS ORDER vs CSS chain order (M872 P2-1, pinned — read before relying on
 * positional semantics): colour-matrix steps (`brightness` / `contrast` /
 * `saturate` / `sepia` / `hue-rotate` / `invert` / `grayscale`, plus
 * `opacity()` folded once into `filterAlpha`) run in `functions[]` order
 * inside the composite shader. The remaining stages run in the FIXED order
 * `ELEMENT_FILTER_PASS_ORDER` = snapshot -> drop-shadows -> content blur ->
 * colour composite, regardless of where `blur()` / `drop-shadow()` sit in
 * the chain. Two deviations from strict CSS ordering follow, both pinned
 * by tests so M851/M871 can rely on the exact behaviour today:
 * (a) `blur(Npx) brightness(2)` and `brightness(2) blur(Npx)` execute
 * identically (shadows, then blur, then colour); the second `blur()` after
 * a colour step is NOT applied after it. (b) Multiple `blur()` functions
 * collapse into the single `blurPx` sum from `filters.mjs` and run as one
 * blur stage (sum composition, not CSS variance composition — see the
 * M872 REPORT gap G-E for M871). Executing blur/shadow stages at their
 * `functions[]` positions would require re-snapshotting between stages;
 * that is deliberately deferred until M871 needs positional fidelity.
 *
 * Fail-closed policies pinned alongside (M872 P2-2): an item whose
 * descriptor reports `supported: false` (including any `url()` function or
 * any other unsupported function name) is skipped with reason
 * `'unsupported-filter'` BEFORE any FBO work and never composited with its
 * surviving steps. One deliberate exception: `drop-shadow` is reported
 * unsupported by `filters.mjs` (`parseCssFilter` cannot execute it) but IS
 * executed here from its structured/CSS geometry, so a state whose only
 * unsupported entries are `drop-shadow` still runs (and still records
 * `unsupportedFilter` / `unsupported` on the item result). A colour chain
 * longer than `FILTER_MAX_OPS` (8 steps) is likewise skipped with reason
 * `'filter-chain-too-long'` — the truncated first-8 steps are never
 * silently executed as if they were the whole chain.
 *
 * Item shape (M851 emission, `air-runtime/render-plan.mjs`): `kind =
 * RENDER_KIND.LAYER_QUAD (9)`, `role: 'filter'`, `bounds`/`rect` = element
 * screen rect, `radius`, `matrix` = element local affine, `clipRect`,
 * `extra = [blurPx, 0, 0, 0]`, `blur = blurPx`, `opacity`, plus a
 * `filterState` descriptor (raw `buildFilterState` output) and a `filter`
 * alias (`{ blur, blurPx, steps, alpha, filterAlpha, needsOffscreenPass,
 * supported, unsupported, state }`). Bare `plan.filters` mirrors
 * (`{ nodeId, itemIndex, bounds, rect, radius, blur, opacity, filterAlpha,
 * alpha, supported, needsOffscreenPass }`) are accepted too; they carry no
 * steps/shadows, so only opacity/blur fields survive (documented degrade —
 * always prefer `plan.items`).
 *
 * Coordinates: CSS logical page pixels (top-left origin), scaled by
 * `scale`/`dpr` into framebuffer pixels exactly like the backdrop pass.
 * The snapshot content rect is the axis-aligned bounding box of
 * `bounds` under the item `matrix` (render-plan emits no transformed
 * placement rect today — see the M872 report for the M871 follow-up);
 * rotation/skew therefore filter the already-rasterized screen pixels
 * inside that box instead of inverse-transforming the subtree.
 * `clipRect` intersects in CSS space before scaling; resolved mask
 * geometry is not consumed by filter items (radius SDF coverage comes
 * from the group-layer shader).
 *
 * Fail-closed structured errors: every failure throws
 * `ElementFilterPassError` (`err.code` in `ELEMENT_FILTER_ERROR_CODES`)
 * unless `throwOnError: false` / `errorMode: 'return'` is set, in which
 * case `{ ok: false, code, ... }` is returned. Item geometry and filter
 * descriptors are pre-validated before any GL work. GL state is
 * snapshotted/restored per item and for the whole call; every pooled FBO
 * handle is released on success and failure. Empty/clipped-out items are
 * skipped per-item (like backdrop blur), never fatal.
 *
 * Pure browser/WeChat-safe JS: zero `node:` imports, zero host globals,
 * zero eval, LF endings.
 */
import {
  createCompositePrograms,
  buildSeparableKernel,
  buildDualKawasePasses,
  normalizeRadii,
  normalizeTintColor,
} from './blur.mjs';
import { createFboPool } from './fbo-pool.mjs';
import { buildFilterMatrix, buildFilterState, FILTER_MAX_OPS } from './filters.mjs';
import { normalizeGroupFilter, normalizeMatrix2D } from './group-layer.mjs';

const LAYER_QUAD_KIND = 9;

const GL_FALLBACK = Object.freeze({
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
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  SCISSOR_BOX: 0x0c10,
  ONE: 1,
  ZERO: 0,
  FUNC_ADD: 0x8006,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE1: 0x84c1,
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
});

export const ELEMENT_FILTER_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'ERR_AIR_ELEMENT_FILTER_INVALID_OPTIONS',
  GL_REQUIRED: 'ERR_AIR_ELEMENT_FILTER_GL_REQUIRED',
  FBO_POOL_REQUIRED: 'ERR_AIR_ELEMENT_FILTER_FBO_POOL_REQUIRED',
  FBO_UNAVAILABLE: 'ERR_AIR_ELEMENT_FILTER_FBO_UNAVAILABLE',
  FBO_ACQUIRE_FAILED: 'ERR_AIR_ELEMENT_FILTER_FBO_ACQUIRE_FAILED',
  INVALID_VIEWPORT: 'ERR_AIR_ELEMENT_FILTER_INVALID_VIEWPORT',
  INVALID_PLAN: 'ERR_AIR_ELEMENT_FILTER_INVALID_PLAN',
  INVALID_BOUNDS: 'ERR_AIR_ELEMENT_FILTER_INVALID_BOUNDS',
  INVALID_ITEM: 'ERR_AIR_ELEMENT_FILTER_INVALID_ITEM',
  INVALID_ALGORITHM: 'ERR_AIR_ELEMENT_FILTER_INVALID_ALGORITHM',
  PASS_FAILED: 'ERR_AIR_ELEMENT_FILTER_PASS_FAILED',
  DISPOSED: 'ERR_AIR_ELEMENT_FILTER_DISPOSED',
});

// M872 P2-1: FIXED stage order, independent of the position of `blur()` /
// `drop-shadow()` inside the CSS chain (colour steps keep `functions`
// order inside the final composite). See the module header for the two
// pinned deviations and the positional pinning tests in
// `test/air-composite/m872-filter-exec.test.mjs`.
export const ELEMENT_FILTER_PASS_ORDER = Object.freeze([
  'snapshot-element-region',
  'drop-shadow-composite',
  'blur-chain',
  'filter-color-composite',
]);

// M872 P2-2: per-item skip reasons for fail-closed unsupported chains.
// Kept as exported constants so pipeline/hosts can switch on them without
// string matching against prose.
export const ELEMENT_FILTER_SKIP_REASONS = Object.freeze({
  UNSUPPORTED_FILTER: 'unsupported-filter',
  FILTER_CHAIN_TOO_LONG: 'filter-chain-too-long',
});

function enumOf(gl, key) {
  const value = gl ? gl[key] : undefined;
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

function callIf(gl, method, ...args) {
  if (gl && typeof gl[method] === 'function') return gl[method](...args);
  return undefined;
}

function safeGetParameter(gl, pname) {
  if (!gl || typeof gl.getParameter !== 'function' || pname === undefined || pname === null) return undefined;
  try {
    return gl.getParameter(pname);
  } catch {
    return undefined;
  }
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isArrayLike4(value) {
  return (Array.isArray(value) || ArrayBuffer.isView(value)) && value.length >= 4;
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function isValidFboPool(pool) {
  return isObjectLike(pool)
    && typeof pool.acquire === 'function'
    && typeof pool.release === 'function';
}

function canCreatePoolFor(gl) {
  return typeof gl.createFramebuffer === 'function'
    && typeof gl.createTexture === 'function'
    && typeof gl.bindFramebuffer === 'function'
    && typeof gl.bindTexture === 'function'
    && typeof gl.framebufferTexture2D === 'function';
}

export function createElementFilterPassError(code, message, details = undefined, cause = undefined, Ctor = Error) {
  const ErrCtor = typeof Ctor === 'function' ? Ctor : Error;
  const err = new ErrCtor(message);
  err.name = 'ElementFilterPassError';
  err.code = code;
  err.details = details && typeof details === 'object' ? { ...details } : {};
  if (details && typeof details === 'object') {
    for (const [key, value] of Object.entries(details)) {
      if (err[key] === undefined) err[key] = value;
    }
  }
  if (cause !== undefined) err.cause = cause;
  return err;
}

function isFilterPassError(err) {
  return isObjectLike(err) && err.name === 'ElementFilterPassError' && typeof err.code === 'string';
}

function fail(code, message, details, cause, Ctor) {
  return createElementFilterPassError(code, message, details, cause, Ctor || Error);
}

function classifyStageError(err, stage, context) {
  if (isFilterPassError(err)) return err;
  const rawMessage = err && typeof err.message === 'string' ? err.message : String(err);
  const causeCode = err && typeof err.code === 'string' ? err.code : undefined;
  let code = ELEMENT_FILTER_ERROR_CODES.PASS_FAILED;
  if (/createFboPool|pool\.acquire|exceeds pool max|fboPool/i.test(rawMessage)) {
    code = ELEMENT_FILTER_ERROR_CODES.FBO_ACQUIRE_FAILED;
  } else if (/copyTexSubImage2D|blitFramebuffer|framebuffer|incomplete|snapshot/i.test(rawMessage)) {
    code = ELEMENT_FILTER_ERROR_CODES.FBO_UNAVAILABLE;
  }
  return fail(
    code,
    `createElementFilterPass: ${stage} failed: ${rawMessage}`,
    { stage, ...(causeCode ? { causeCode } : {}), ...context },
    err,
    Error,
  );
}

function snapshotGLState(gl) {
  const drawRaw = safeGetParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
  const mergedDraw = drawRaw !== undefined ? drawRaw : safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING'));
  const drawFb = mergedDraw !== undefined ? mergedDraw : null;
  const readRaw = safeGetParameter(gl, enumOf(gl, 'READ_FRAMEBUFFER_BINDING'));
  const readFb = readRaw !== undefined ? readRaw : drawFb;
  const vpRaw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  const viewport = vpRaw && typeof vpRaw.length === 'number' && vpRaw.length >= 4
    ? [Number(vpRaw[0]), Number(vpRaw[1]), Number(vpRaw[2]), Number(vpRaw[3])]
    : null;
  const scissorRaw = safeGetParameter(gl, enumOf(gl, 'SCISSOR_BOX'));
  const scissorBox = scissorRaw && typeof scissorRaw.length === 'number' && scissorRaw.length >= 4
    ? [Number(scissorRaw[0]), Number(scissorRaw[1]), Number(scissorRaw[2]), Number(scissorRaw[3])]
    : null;
  const activeRaw = safeGetParameter(gl, enumOf(gl, 'ACTIVE_TEXTURE'));
  const texture0 = enumOf(gl, 'TEXTURE0');
  const activeTex = activeRaw === undefined || activeRaw === null ? texture0 : activeRaw;

  callIf(gl, 'activeTexture', texture0);
  const unit0Raw = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  let activeBinding;
  if (activeTex !== texture0) {
    callIf(gl, 'activeTexture', activeTex);
    activeBinding = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  }
  callIf(gl, 'activeTexture', activeTex);

  const clearRaw = safeGetParameter(gl, enumOf(gl, 'COLOR_CLEAR_VALUE'));
  const clearColor = clearRaw && clearRaw.length >= 4
    ? [Number(clearRaw[0]), Number(clearRaw[1]), Number(clearRaw[2]), Number(clearRaw[3])]
    : null;
  const caps = {};
  if (typeof gl.isEnabled === 'function') {
    for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']) {
      caps[key] = Boolean(callIf(gl, 'isEnabled', enumOf(gl, key)));
    }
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
    hasStateQuery: typeof gl.getParameter === 'function',
    drawFb: drawFb || null,
    readFb: readFb === undefined ? (drawFb || null) : readFb,
    viewport,
    scissorBox,
    activeTex,
    unit0Binding: unit0Raw === undefined ? null : unit0Raw,
    activeBinding: activeBinding === undefined ? null : activeBinding,
    prog: safeGetParameter(gl, enumOf(gl, 'CURRENT_PROGRAM')) || null,
    vao: safeGetParameter(gl, enumOf(gl, 'VERTEX_ARRAY_BINDING')),
    clearColor,
    caps,
    blend,
  };
}

function restoreGLState(gl, saved) {
  if (!saved || !saved.hasStateQuery) return;
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  callIf(gl, 'bindFramebuffer', drawTarget, saved.drawFb);
  callIf(gl, 'bindFramebuffer', readTarget, saved.readFb);
  if (saved.viewport) {
    callIf(gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.scissorBox) {
    callIf(gl, 'scissor', saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
  }
  callIf(gl, 'useProgram', saved.prog || null);
  if (saved.vao !== undefined && typeof gl.bindVertexArray === 'function') {
    callIf(gl, 'bindVertexArray', saved.vao || null);
  }
  if (saved.clearColor && typeof gl.clearColor === 'function') {
    gl.clearColor(saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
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
  if (saved.activeTex !== texture0) {
    callIf(gl, 'activeTexture', saved.activeTex);
    callIf(gl, 'bindTexture', textureTarget, saved.activeBinding);
  }
  callIf(gl, 'activeTexture', saved.activeTex);
}

function parseRect(raw, label, code) {
  let x;
  let y;
  let w;
  let h;
  if (isArrayLike4(raw)) {
    x = Number(raw[0]);
    y = Number(raw[1]);
    w = Number(raw[2]);
    h = Number(raw[3]);
  } else if (raw && typeof raw === 'object') {
    const rx = raw.x !== undefined ? raw.x : (raw.left !== undefined ? raw.left : raw[0]);
    const ry = raw.y !== undefined ? raw.y : (raw.top !== undefined ? raw.top : raw[1]);
    const rw = raw.width !== undefined ? raw.width : (raw.w !== undefined ? raw.w : raw[2]);
    const rh = raw.height !== undefined ? raw.height : (raw.h !== undefined ? raw.h : raw[3]);
    if (rx === undefined || ry === undefined || rw === undefined || rh === undefined) {
      throw fail(code, `${label}: rect requires x, y, width, height`, { value: raw }, undefined, TypeError);
    }
    x = Number(rx);
    y = Number(ry);
    w = Number(rw);
    h = Number(rh);
  } else {
    throw fail(code, `${label}: expected [x, y, width, height] or rect object`, { value: raw }, undefined, TypeError);
  }
  if (![x, y, w, h].every(Number.isFinite) || w < 0 || h < 0) {
    throw fail(
      code,
      `${label}: rect components must be finite with width/height >= 0, got [${[x, y, w, h].join(', ')}]`,
      { x, y, width: w, height: h },
      undefined,
      RangeError,
    );
  }
  return [x, y, w, h];
}

function parseClipRect(raw, label) {
  if (raw === undefined || raw === null) return null;
  if (isArrayLike4(raw) || (raw && typeof raw === 'object')) {
    const arr = isArrayLike4(raw) ? raw : [raw.x, raw.y, raw.width !== undefined ? raw.width : raw.w, raw.height !== undefined ? raw.height : raw.h];
    if (Number(arr[2]) < 0 || Number(arr[3]) < 0) return null;
    return parseRect(raw, label, ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS);
  }
  throw fail(
    ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS,
    `${label}: clipRect must be an array/rect object or null`,
    { clipRect: raw },
    undefined,
    TypeError,
  );
}

function intersectRects(a, b) {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.min(a[1] + a[3], b[1] + b[3]);
  return [x0, y0, Math.max(0, x1 - x0), Math.max(0, y1 - y0)];
}

function rectScale(rect, sx, sy) {
  return [rect[0] * sx, rect[1] * sy, rect[2] * sx, rect[3] * sy];
}

function normalizeAlgorithm(value) {
  if (value === undefined || value === null || value === '') return 'kawase';
  const name = String(value).trim().toLowerCase();
  if (name === 'gaussian') return 'gaussian';
  if (name === 'kawase' || name === 'dual-kawase' || name === 'dualkawase') return 'kawase';
  throw fail(
    ELEMENT_FILTER_ERROR_CODES.INVALID_ALGORITHM,
    `algorithm must be 'kawase' or 'gaussian', got ${String(value)}`,
    { algorithm: value },
    undefined,
    RangeError,
  );
}

function normalizeLevels(value) {
  if (value === undefined || value === null) return 2;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_OPTIONS,
      `levels must be a non-negative integer, got ${String(value)}`,
      { levels: value },
      undefined,
      RangeError,
    );
  }
  return n;
}

function normalizeBlurScale(value, label, fallback) {
  if (value === undefined || value === null) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_OPTIONS,
      `${label} must be a positive finite number, got ${String(value)}`,
      { value },
      undefined,
      RangeError,
    );
  }
  return n;
}

function resolveDprAndScales(callOpts, factoryOpts) {
  const vp = callOpts.viewport && typeof callOpts.viewport === 'object' && !Array.isArray(callOpts.viewport)
    ? callOpts.viewport
    : (factoryOpts.viewport && typeof factoryOpts.viewport === 'object' && !Array.isArray(factoryOpts.viewport)
      ? factoryOpts.viewport
      : null);
  const dprRaw = callOpts.dpr !== undefined
    ? callOpts.dpr
    : (vp && vp.dpr !== undefined ? vp.dpr : (factoryOpts.dpr !== undefined ? factoryOpts.dpr : 1));
  const dpr = normalizeBlurScale(dprRaw, 'dpr', 1);
  const scale = normalizeBlurScale(
    callOpts.scale !== undefined ? callOpts.scale : (callOpts.pixelScale !== undefined ? callOpts.pixelScale : (factoryOpts.scale !== undefined ? factoryOpts.scale : dpr)),
    'scale',
    dpr,
  );
  const blurScaleRaw = callOpts.blurScale !== undefined
    ? callOpts.blurScale
    : (factoryOpts.blurScale !== undefined ? factoryOpts.blurScale : scale);
  const blurScale = normalizeBlurScale(blurScaleRaw, 'blurScale', scale);
  return { dpr, scale, blurScale };
}

function resolveTargetViewport(gl, viewportInput, scale, label) {
  if (viewportInput !== undefined && viewportInput !== null) {
    if (Array.isArray(viewportInput) || ArrayBuffer.isView(viewportInput)) {
      if (viewportInput.length >= 4) {
        const vx = Number(viewportInput[0]);
        const vy = Number(viewportInput[1]);
        const vw = Number(viewportInput[2]);
        const vh = Number(viewportInput[3]);
        if (![vx, vy, vw, vh].every(Number.isFinite) || vw <= 0 || vh <= 0) {
          throw fail(
            ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
            `${label}: viewport [x, y, w, h] must be finite with w/h > 0, got [${Array.from(viewportInput.slice(0, 4)).join(', ')}]`,
            { viewport: Array.from(viewportInput.slice(0, 4)) },
            undefined,
            RangeError,
          );
        }
        return { viewport: [vx, vy, vw, vh], width: vw, height: vh, explicit: true };
      }
      if (viewportInput.length === 2) {
        const lw = Number(viewportInput[0]);
        const lh = Number(viewportInput[1]);
        if (![lw, lh].every(Number.isFinite) || lw <= 0 || lh <= 0) {
          throw fail(
            ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
            `${label}: viewport [width, height] must be positive finite numbers`,
            { viewport: Array.from(viewportInput) },
            undefined,
            RangeError,
          );
        }
        return { viewport: [0, 0, lw * scale, lh * scale], width: lw * scale, height: lh * scale, explicit: true };
      }
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
        `${label}: viewport array must have 2 or 4 entries`,
        { viewport: Array.from(viewportInput) },
        undefined,
        RangeError,
      );
    }
    if (typeof viewportInput === 'object') {
      if (Array.isArray(viewportInput.value) || ArrayBuffer.isView(viewportInput.value)) {
        return resolveTargetViewport(gl, viewportInput.value, scale, label);
      }
      const lwRaw = viewportInput.width !== undefined ? viewportInput.width : (viewportInput.w !== undefined ? viewportInput.w : undefined);
      const lhRaw = viewportInput.height !== undefined ? viewportInput.height : (viewportInput.h !== undefined ? viewportInput.height : undefined);
      if (lwRaw === undefined || lhRaw === undefined) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
          `${label}: viewport object requires width and height`,
          { viewport: viewportInput },
          undefined,
          TypeError,
        );
      }
      const lw = Number(lwRaw);
      const lh = Number(lhRaw);
      if (![lw, lh].every(Number.isFinite) || lw <= 0 || lh <= 0) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
          `${label}: viewport width/height must be positive finite numbers, got ${String(lwRaw)}x${String(lhRaw)}`,
          { width: lw, height: lh },
          undefined,
          RangeError,
        );
      }
      const vx = viewportInput.x !== undefined ? Number(viewportInput.x) : 0;
      const vy = viewportInput.y !== undefined ? Number(viewportInput.y) : 0;
      const pw = viewportInput.pixelWidth !== undefined ? Number(viewportInput.pixelWidth) : lw * scale;
      const ph = viewportInput.pixelHeight !== undefined ? Number(viewportInput.pixelHeight) : lh * scale;
      if (![vx, vy, pw, ph].every(Number.isFinite) || pw <= 0 || ph <= 0) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
          `${label}: viewport pixel dimensions must be positive finite numbers`,
          { pixelWidth: pw, pixelHeight: ph },
          undefined,
          RangeError,
        );
      }
      return { viewport: [vx, vy, pw, ph], width: pw, height: ph, explicit: true };
    }
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
      `${label}: unsupported viewport value ${String(viewportInput)}`,
      { viewport: viewportInput },
      undefined,
      TypeError,
    );
  }

  const raw = safeGetParameter(gl, enumOf(gl, 'VIEWPORT'));
  if (raw && typeof raw.length === 'number' && raw.length >= 4) {
    const vx = Number(raw[0]);
    const vy = Number(raw[1]);
    const vw = Number(raw[2]);
    const vh = Number(raw[3]);
    if ([vx, vy, vw, vh].every(Number.isFinite) && vw > 0 && vh > 0) {
      return { viewport: [vx, vy, vw, vh], width: vw, height: vh, explicit: false };
    }
  }
  const bw = gl && Number(gl.drawingBufferWidth);
  const bh = gl && Number(gl.drawingBufferHeight);
  if (Number.isFinite(bw) && Number.isFinite(bh) && bw > 0 && bh > 0) {
    return { viewport: [0, 0, bw, bh], width: bw, height: bh, explicit: false };
  }
  return { viewport: null, width: 0, height: 0, explicit: false };
}

export function isElementFilterItem(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return false;
  // Bare `plan.filters` mirrors carry no role/kind — only the mirror marker
  // fields M851 emits ({ nodeId, itemIndex, bounds/rect, filterAlpha, ... }).
  if (item.role === undefined && item.kind === undefined
    && Number.isInteger(item.itemIndex)
    && (item.filterAlpha !== undefined || item.needsOffscreenPass !== undefined)
    && (item.bounds !== undefined || item.rect !== undefined)) return true;
  if (item.role === 'filter' || item.role === 'FILTER_FILTER') {
    if (item.filterState && typeof item.filterState === 'object') return true;
    const state = item.filter;
    if (state && typeof state === 'object' && !Array.isArray(state)
      && (Array.isArray(state.steps) || state.state !== undefined)) return true;
    if (Array.isArray(item.steps)) return true;
    if (item.itemIndex !== undefined && (item.filterAlpha !== undefined || item.needsOffscreenPass !== undefined)) return true;
    return item.kind === LAYER_QUAD_KIND || item.kind === undefined || item.kind === null;
  }
  if (item.kind !== undefined && item.kind !== null) {
    return item.kind === 'filter' || item.kind === 'FILTER' || item.kind === 'element-filter';
  }
  return false;
}

function itemRawBounds(item) {
  if (item.bounds !== undefined && item.bounds !== null) return item.bounds;
  if (item.rect !== undefined && item.rect !== null) return item.rect;
  if (item.x !== undefined || item.left !== undefined) {
    return {
      x: item.x !== undefined ? item.x : item.left,
      y: item.y !== undefined ? item.y : item.top,
      width: item.width !== undefined ? item.width : item.w,
      height: item.height !== undefined ? item.height : item.h,
    };
  }
  return undefined;
}

export function extractFilterSegmentItems(ctx, callOpts = {}) {
  const callItems = callOpts && typeof callOpts === 'object' ? callOpts.filterItems : undefined;
  const callFilters = callOpts && typeof callOpts === 'object' ? callOpts.filters : undefined;
  const fromCall = callItems !== undefined && callItems !== null ? callItems : callFilters;
  if (fromCall !== undefined && fromCall !== null) {
    if (!Array.isArray(fromCall)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
        'apply: filterItems must be an array when provided',
        { type: typeof fromCall },
        undefined,
        TypeError,
      );
    }
    return fromCall.map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry)).filter(Boolean);
  }
  const ctxItems = ctx && typeof ctx === 'object' ? ctx.filterItems : undefined;
  if (ctxItems !== undefined && ctxItems !== null) {
    if (!Array.isArray(ctxItems)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
        'apply: filterItems must be an array when provided',
        { type: typeof ctxItems },
        undefined,
        TypeError,
      );
    }
    return ctxItems.map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry)).filter(Boolean);
  }
  const ctxFilters = ctx && typeof ctx === 'object' ? ctx.filters : undefined;
  if (ctxFilters !== undefined && ctxFilters !== null) {
    if (!Array.isArray(ctxFilters)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
        'apply: filters must be an array when provided',
        { type: typeof ctxFilters },
        undefined,
        TypeError,
      );
    }
    // A full plan also carries `filters` mirrors next to `items`; when the
    // ctx IS the plan (apply(plan) path), mirrors must not shadow the real
    // items — segment extraction is only for segment-shaped ctxs (no items).
    if (ctx && Array.isArray(ctx.items)) return null;
    return ctxFilters.filter(Boolean);
  }
  return null;
}

function extractItemList(input) {
  if (input === undefined || input === null) return { list: [], viewport: undefined };
  if (Array.isArray(input)) return { list: input, viewport: undefined };
  if (typeof input === 'object') {
    if (input.items !== undefined && input.items !== null) {
      if (!Array.isArray(input.items)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
          'apply: plan.items must be an array when provided',
          { itemsType: typeof input.items },
          undefined,
          TypeError,
        );
      }
      return { list: input.items, viewport: input.viewport };
    }
    if (input.filters !== undefined && input.filters !== null) {
      if (!Array.isArray(input.filters)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
          'apply: plan.filters must be an array when provided',
          { type: typeof input.filters },
          undefined,
          TypeError,
        );
      }
      return { list: input.filters, viewport: input.viewport };
    }
    if (isElementFilterItem(input) && (input.bounds !== undefined || input.rect !== undefined)) {
      return { list: [input], viewport: input.viewport };
    }
  }
  throw fail(
    ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
    'apply: expected a RenderPlan ({ items }), a filters array, or an element-filter item',
    { input },
    undefined,
    TypeError,
  );
}

export function collectFilterItems(planOrItems) {
  const { list } = extractItemList(planOrItems);
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (item === null || item === undefined) continue;
    if (isElementFilterItem(item)) out.push({ item, itemIndex: i });
  }
  return out;
}

function strictNum(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : NaN;
  if (typeof value === 'string') {
    const t = value.trim();
    if (t === '') return NaN;
    const n = Number(t);
    return Number.isFinite(n) ? n : NaN;
  }
  return NaN;
}

function parseRadiiTarget(rawRadius, width, height, scale) {
  if (rawRadius === undefined || rawRadius === null) return [0, 0, 0, 0];
  const value = rawRadius;
  if (typeof value === 'string' || typeof value === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `radius must be finite, got ${String(rawRadius)}`,
        { radius: rawRadius },
        undefined,
        RangeError,
      );
    }
    return normalizeRadii(Math.max(0, n) * scale, width, height);
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 1 && value.length <= 4) {
      const list = Array.from(value, (entry, i) => {
        const n = Number(entry);
        if (!Number.isFinite(n)) {
          throw fail(
            ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
            `radius[${i}] must be finite, got ${String(entry)}`,
            { radius: Array.from(value) },
            undefined,
            RangeError,
          );
        }
        return Math.max(0, n) * scale;
      });
      return normalizeRadii(list, width, height);
    }
  }
  if (typeof value === 'object') {
    const keys = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
    const aliases = ['tl', 'tr', 'br', 'bl'];
    const scaled = keys.map((key, i) => {
      const rawVal = value[key] !== undefined ? value[key] : value[aliases[i]];
      const n = Number(rawVal);
      if (!Number.isFinite(n)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `radius.${key} must be finite, got ${String(rawVal)}`,
          { radius: rawRadius },
          undefined,
          RangeError,
        );
      }
      return Math.max(0, n) * scale;
    });
    return normalizeRadii(scaled, width, height);
  }
  throw fail(
    ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
    `unsupported radius format: ${String(rawRadius)}`,
    { radius: rawRadius },
    undefined,
    TypeError,
  );
}

function itemOpacityFilter(item, label) {
  let raw = item.opacity;
  if (raw === undefined || raw === null) {
    if (item.color && (Array.isArray(item.color) || ArrayBuffer.isView(item.color)) && item.color.length >= 4 && item.color[3] !== undefined) {
      raw = item.color[3];
    } else {
      raw = 1;
    }
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: opacity must be finite, got ${String(raw)}`,
      { opacity: raw },
      undefined,
      RangeError,
    );
  }
  return clamp01(n);
}

const NAMED_SHADOW_COLORS = Object.freeze({
  transparent: [0, 0, 0, 0],
  black: [0, 0, 0, 1],
  white: [1, 1, 1, 1],
  red: [1, 0, 0, 1],
  green: [0, 0.502, 0, 1],
  lime: [0, 1, 0, 1],
  blue: [0, 0, 1, 1],
  yellow: [1, 1, 0, 1],
  cyan: [0, 1, 1, 1],
  aqua: [0, 1, 1, 1],
  magenta: [1, 0, 1, 1],
  fuchsia: [1, 0, 1, 1],
  gray: [0.502, 0.502, 0.502, 1],
  grey: [0.502, 0.502, 0.502, 1],
  silver: [0.753, 0.753, 0.753, 1],
  maroon: [0.502, 0, 0, 1],
  olive: [0.502, 0.502, 0, 1],
  navy: [0, 0, 0.502, 1],
  purple: [0.502, 0, 0.502, 1],
  teal: [0, 0.502, 0.502, 1],
  orange: [1, 0.647, 0, 1],
});

function parseColorToken(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim();
  const named = NAMED_SHADOW_COLORS[t.toLowerCase()];
  if (named) return named.slice();
  const fn = /^rgba?\((.*)\)$/i.exec(t);
  if (fn) {
    const parts = fn[1].split(/[\s,/]+/).filter((p) => p !== '' && p.toLowerCase() !== 'none');
    if (parts.length < 3) return null;
    const chan = (p, isAlpha) => {
      if (p.endsWith('%')) {
        const n = Number(p.slice(0, -1));
        if (!Number.isFinite(n)) return null;
        return clamp01(isAlpha ? n / 100 : n / 100);
      }
      const n = Number(p);
      if (!Number.isFinite(n)) return null;
      return clamp01(isAlpha ? n : n / 255);
    };
    const r = chan(parts[0], false);
    const g = chan(parts[1], false);
    const b = chan(parts[2], false);
    const a = parts.length >= 4 ? chan(parts[3], true) : 1;
    if (r === null || g === null || b === null || a === null) return null;
    return [r, g, b, a];
  }
  try {
    return normalizeTintColor(t);
  } catch {
    return null;
  }
}

function normalizeShadowColor(raw, label) {
  if (raw === undefined || raw === null) return [0, 0, 0, 1];
  if (typeof raw === 'string') {
    const parsed = parseColorToken(raw);
    if (parsed) return parsed;
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: unsupported drop-shadow color '${raw}'`,
      { color: raw },
      undefined,
      RangeError,
    );
  }
  try {
    return normalizeTintColor(raw);
  } catch (err) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: invalid drop-shadow color: ${err && err.message ? err.message : String(err)}`,
      { color: raw },
      err,
      RangeError,
    );
  }
}

function tokenizeShadowArgs(text) {
  const out = [];
  let depth = 0;
  let cur = '';
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '(') depth += 1;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && /\s/.test(ch)) {
      if (cur !== '') { out.push(cur); cur = ''; }
    } else {
      cur += ch;
    }
  }
  if (cur !== '') out.push(cur);
  return out;
}

function parseShadowValue(value, label) {
  let dx;
  let dy;
  let blur = 0;
  let colorRaw;
  if (typeof value === 'string') {
    const tokens = tokenizeShadowArgs(value.trim());
    const lengths = [];
    let color = null;
    for (const tok of tokens) {
      const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(px)?$/i.exec(tok);
      if (m && color === null && lengths.length < 4 && !/^[#a-zA-Z]/.test(tok.replace(/^[+-]/, ''))) {
        lengths.push(Number(m[1]));
        continue;
      }
      if (color !== null) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `${label}: drop-shadow has multiple colors in '${value}'`,
          { shadow: value },
          undefined,
          RangeError,
        );
      }
      color = parseColorToken(tok);
      if (!color) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `${label}: unsupported drop-shadow token '${tok}' in '${value}'`,
          { shadow: value },
          undefined,
          RangeError,
        );
      }
    }
    if (lengths.length < 2 || lengths.length > 3) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: drop-shadow needs offset-x/offset-y[/blur]: '${value}'`,
        { shadow: value },
        undefined,
        RangeError,
      );
    }
    dx = lengths[0];
    dy = lengths[1];
    blur = lengths.length === 3 ? lengths[2] : 0;
    colorRaw = color;
  } else if (value && typeof value === 'object') {
    dx = strictNum(value.offsetX !== undefined ? value.offsetX : (value.dx !== undefined ? value.dx : value.x));
    dy = strictNum(value.offsetY !== undefined ? value.offsetY : (value.dy !== undefined ? value.dy : value.y));
    blur = strictNum(value.blur !== undefined ? value.blur : (value.blurRadius !== undefined ? value.blurRadius : 0));
    if (Number.isNaN(dx)) dx = 0;
    if (Number.isNaN(dy)) dy = 0;
    if (Number.isNaN(blur)) blur = 0;
    colorRaw = value.color !== undefined ? value.color : value.shadowColor;
  } else {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: drop-shadow value must be an object or string`,
      { shadow: value },
      undefined,
      TypeError,
    );
  }
  if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(blur) || blur < 0) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: drop-shadow geometry must be finite with blur >= 0, got dx=${String(dx)} dy=${String(dy)} blur=${String(blur)}`,
      { shadow: value },
      undefined,
      RangeError,
    );
  }
  return { dx, dy, blur, color: normalizeShadowColor(colorRaw, label) };
}

function transformRectAabb(rect, matrix) {
  const [a, b, c, d, tx, ty] = matrix;
  if (a === 1 && b === 0 && c === 0 && d === 1 && tx === 0 && ty === 0) return rect.slice();
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const px = rect[0] + u * rect[2];
    const py = rect[1] + v * rect[3];
    const qx = a * px + c * py + tx;
    const qy = b * px + d * py + ty;
    if (qx < minX) minX = qx;
    if (qx > maxX) maxX = qx;
    if (qy < minY) minY = qy;
    if (qy > maxY) maxY = qy;
  }
  return [minX, minY, maxX - minX, maxY - minY];
}

function finiteOrZero(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function resolveItemFilter(item, label) {
  let source = null;
  if (item.filterState && typeof item.filterState === 'object') {
    source = item.filterState;
  } else if (item.filter && typeof item.filter === 'object' && !Array.isArray(item.filter)) {
    source = item.filter.state && typeof item.filter.state === 'object' ? item.filter.state : item.filter;
  } else if (Array.isArray(item.filter)) {
    source = item.filter;
  } else if (Array.isArray(item.steps)) {
    source = item;
  } else if (typeof item.filter === 'string') {
    source = item.filter;
  }
  let functions = [];
  let blurPxRaw = 0;
  let alphaRaw = 1;
  let unsupported = [];
  let supported = true;
  if (source !== null) {
    const state = (source && typeof source === 'object' && !Array.isArray(source)
      && !Array.isArray(source.functions) && !Array.isArray(source.steps))
      ? buildFilterState(source)
      : source;
    if (Array.isArray(state.functions)) functions = state.functions;
    if (typeof state.blurPx === 'number' && Number.isFinite(state.blurPx)) blurPxRaw = state.blurPx;
    else if (typeof state.blur === 'number' && Number.isFinite(state.blur)) blurPxRaw = state.blur;
    else if (typeof item.blur === 'number' && Number.isFinite(item.blur)) blurPxRaw = item.blur;
    else if (typeof item.blurPx === 'number' && Number.isFinite(item.blurPx)) blurPxRaw = item.blurPx;
    else if (item.extra && item.extra[0] !== undefined && item.extra[0] !== null) {
      const n = Number(item.extra[0]);
      if (Number.isFinite(n)) blurPxRaw = n;
    }
    if (typeof state.alpha === 'number' && Number.isFinite(state.alpha)) alphaRaw = state.alpha;
    else if (typeof state.filterAlpha === 'number' && Number.isFinite(state.filterAlpha)) alphaRaw = state.filterAlpha;
    else if (typeof item.filterAlpha === 'number' && Number.isFinite(item.filterAlpha)) alphaRaw = item.filterAlpha;
    else if (typeof item.alpha === 'number' && Number.isFinite(item.alpha)) alphaRaw = item.alpha;
    if (Array.isArray(state.unsupported)) unsupported = state.unsupported.slice();
    if (state.supported !== undefined) supported = state.supported !== false;
  } else {
    if (typeof item.filterAlpha === 'number' && Number.isFinite(item.filterAlpha)) alphaRaw = item.filterAlpha;
    else if (typeof item.alpha === 'number' && Number.isFinite(item.alpha)) alphaRaw = item.alpha;
    if (typeof item.blur === 'number' && Number.isFinite(item.blur)) blurPxRaw = item.blur;
    else if (typeof item.blurPx === 'number' && Number.isFinite(item.blurPx)) blurPxRaw = item.blurPx;
    else if (item.extra && item.extra[0] !== undefined && item.extra[0] !== null) {
      const n = Number(item.extra[0]);
      if (Number.isFinite(n)) blurPxRaw = n;
    }
    // M872 P2-B: bare `plan.filters` mirrors self-declare support. Seed the
    // classification from the mirror fields so a mirror that declares itself
    // unsupported (e.g. mixed url()+brightness chains, or chain>8) is skipped
    // fail-closed by the shared blocked check below instead of blur-
    // compositing as identity.
    if (Array.isArray(item.unsupported)) unsupported = item.unsupported.slice();
    if (typeof item.supported === 'boolean') supported = item.supported;
    else if (item.supported !== undefined) supported = item.supported !== false;
  }
  let blurPx = blurPxRaw > 0 ? blurPxRaw : 0;
  for (const fn of functions) {
    if (fn && fn.name === 'blur' && typeof fn.value === 'number' && fn.value > 0 && blurPx <= 0) {
      blurPx = fn.value;
    }
  }
  const shadows = [];
  for (const fn of functions) {
    if (!fn || fn.name !== 'drop-shadow') continue;
    shadows.push(parseShadowValue(fn.value, label));
  }
  if (Array.isArray(item.filter)) {
    for (const entry of item.filter) {
      if (!entry || typeof entry !== 'object') continue;
      const type = typeof entry.type === 'string' ? entry.type.trim().toLowerCase() : '';
      if (type === 'drop-shadow' || type === 'drop_shadow' || type === 'dropshadow') {
        shadows.push(parseShadowValue(entry, label));
      }
    }
  }
  let groupFilter = null;
  let normalizeError = null;
  try {
    groupFilter = normalizeGroupFilter(source !== null ? source : ({ alpha: alphaRaw, blurPx }));
  } catch (err) {
    normalizeError = err;
  }
  if (normalizeError) {
    // P2-A: when the group-layer normalizer refused an unsupported/truncated
    // chain, convert the refusal into the pass's structured per-item skip
    // instead of a hard INVALID_ITEM failure. The blocked classification
    // below (seeded from state/mirror `supported`/`unsupported`) already
    // distinguishes url/unknown vs chain-too-long and the drop-shadow-only
    // exception, so only genuinely malformed/hostile descriptors throw.
    const message = normalizeError && normalizeError.message ? normalizeError.message : String(normalizeError);
    const isClassificationRefusal = /unsupported filter function/.test(message)
      || /chain exceeds the 8-step/.test(message)
      || /exceed the group shader bound/.test(message);
    if (!isClassificationRefusal) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: invalid filter descriptor: ${message}`,
        { item },
        normalizeError,
        normalizeError && normalizeError.name === 'TypeError' ? TypeError : RangeError,
      );
    }
  }
  const alpha = groupFilter ? groupFilter.alpha : clamp01(alphaRaw);
  const effectiveBlurPx = groupFilter && groupFilter.blurPx > 0 ? groupFilter.blurPx : blurPx;
  const hasColorSteps = Boolean(groupFilter && groupFilter.stepCount > 0);
  const unsupportedFilter = unsupported.includes('url');
  // M872 P2-2: fail-closed classification. `supported` from filters.mjs is
  // false for `url()`, unknown functions AND for `drop-shadow` (which this
  // pass DOES execute from geometry — see module header). The executor must
  // therefore distinguish: block when the descriptor says unsupported for
  // anything other than drop-shadow, or when `url()` is present; allow the
  // drop-shadow-only case through. Chains past the 8-step shader bound are
  // classified separately so the truncated steps never run silently.
  const onlyDropShadowUnsupported = unsupported.length > 0
    && unsupported.every((entry) => entry === 'drop-shadow');
  const hasBlockingUnsupported = unsupported.some((entry) => entry !== 'drop-shadow');
  const chainTooLong = Boolean(
    (groupFilter && groupFilter.truncated)
    || unsupported.includes(`chain>${FILTER_MAX_OPS}`),
  );
  const blocked = hasBlockingUnsupported
    || unsupportedFilter
    || (supported === false && !onlyDropShadowUnsupported)
    || chainTooLong;
  return {
    groupFilter,
    functions,
    shadows,
    blurPx: effectiveBlurPx,
    alpha,
    hasColorSteps,
    unsupportedFilter,
    supported: supported && !unsupportedFilter,
    unsupported,
    chainTooLong,
    blocked: Boolean(blocked || chainTooLong),
  };
}

function computeFilterRegion(item, context) {
  const {
    scale = 1,
    blurScale = scale,
    viewport = null,
    viewportWidth = 0,
    viewportHeight = 0,
    algorithm = 'kawase',
    levels = 2,
  } = context || {};
  if (!item || typeof item !== 'object') {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      'element filter item must be an object',
      { item },
      undefined,
      TypeError,
    );
  }
  const label = `item${item.nodeId !== undefined ? `(nodeId=${String(item.nodeId)})` : ''}`;
  const rawBounds = itemRawBounds(item);
  if (rawBounds === undefined) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS,
      `${label}: element filter item is missing bounds/rect`,
      { item },
      undefined,
      TypeError,
    );
  }
  const boundsCss = parseRect(rawBounds, `${label}.bounds`, ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS);
  const opacity = itemOpacityFilter(item, label);
  const filter = resolveItemFilter(item, label);

  let matrix = null;
  if (item.matrix !== undefined && item.matrix !== null) {
    try {
      matrix = normalizeMatrix2D(item.matrix);
    } catch (err) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: invalid matrix: ${err && err.message ? err.message : String(err)}`,
        { item },
        err,
        err && err.name === 'TypeError' ? TypeError : RangeError,
      );
    }
  }
  const contentCss = matrix ? transformRectAabb(boundsCss, matrix) : boundsCss.slice();
  if (!contentCss.every(Number.isFinite)) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS,
      `${label}: transformed content rect must be finite, got [${contentCss.join(', ')}]`,
      { item },
      undefined,
      RangeError,
    );
  }

  const blurCss = Math.max(0, filter.blurPx);

  let extentCss = [contentCss[0], contentCss[1], contentCss[2], contentCss[3]];
  const growBy = (dx0, dy0, dx1, dy1) => {
    const x0 = Math.min(extentCss[0], extentCss[0] + dx0);
    const y0 = Math.min(extentCss[1], extentCss[1] + dy0);
    const x1 = Math.max(extentCss[0] + extentCss[2], extentCss[0] + extentCss[2] + dx1);
    const y1 = Math.max(extentCss[1] + extentCss[3], extentCss[1] + extentCss[3] + dy1);
    extentCss = [x0, y0, x1 - x0, y1 - y0];
  };
  if (blurCss > 0) {
    const reach = Math.ceil(blurCss * 1.5) + 2;
    growBy(-reach, -reach, reach, reach);
  }
  for (const shadow of filter.shadows) {
    const reach = Math.ceil(shadow.blur * 1.5) + 2;
    const sx0 = contentCss[0] + shadow.dx - reach;
    const sy0 = contentCss[1] + shadow.dy - reach;
    const sx1 = contentCss[0] + contentCss[2] + shadow.dx + reach;
    const sy1 = contentCss[1] + contentCss[3] + shadow.dy + reach;
    growBy(sx0 - extentCss[0], sy0 - extentCss[1],
      sx1 - (extentCss[0] + extentCss[2]), sy1 - (extentCss[1] + extentCss[3]));
  }

  const scaledExtentRaw = rectScale(extentCss, scale, scale);
  const scaledExtent = [
    Math.floor(scaledExtentRaw[0]),
    Math.floor(scaledExtentRaw[1]),
    Math.ceil(scaledExtentRaw[0] + scaledExtentRaw[2]) - Math.floor(scaledExtentRaw[0]),
    Math.ceil(scaledExtentRaw[1] + scaledExtentRaw[3]) - Math.floor(scaledExtentRaw[1]),
  ];
  const scaledContentRaw = rectScale(contentCss, scale, scale);
  const scaledContent = [
    Math.floor(scaledContentRaw[0]),
    Math.floor(scaledContentRaw[1]),
    Math.ceil(scaledContentRaw[0] + scaledContentRaw[2]) - Math.floor(scaledContentRaw[0]),
    Math.ceil(scaledContentRaw[1] + scaledContentRaw[3]) - Math.floor(scaledContentRaw[1]),
  ];
  let region = scaledExtent.slice();
  let clipRectTarget = parseClipRect(item.clipRect !== undefined ? item.clipRect : item.clip, `${label}.clipRect`);
  const clipIntersected = Boolean(clipRectTarget);
  if (clipRectTarget) {
    clipRectTarget = rectScale(clipRectTarget, scale, scale);
    region = intersectRects(region, clipRectTarget);
  }
  let reason = null;
  if (boundsCss[2] <= 0 || boundsCss[3] <= 0) {
    reason = 'empty-bounds';
  } else if (clipIntersected && (region[2] <= 0 || region[3] <= 0)) {
    reason = 'clipped-out';
  } else if (filter.blocked) {
    // M872 P2-2: fail-closed skip BEFORE any FBO/snapshot work. Chain-length
    // truncation is distinguished so hosts can tell "never runs truncated
    // steps" apart from a genuinely unsupported function (url() etc.).
    reason = filter.chainTooLong
      ? ELEMENT_FILTER_SKIP_REASONS.FILTER_CHAIN_TOO_LONG
      : ELEMENT_FILTER_SKIP_REASONS.UNSUPPORTED_FILTER;
  }

  const viewportBox = viewport || (viewportWidth > 0 && viewportHeight > 0 ? [0, 0, viewportWidth, viewportHeight] : null);
  if (viewportBox) {
    const before = region;
    region = intersectRects(region, [0, 0, viewportBox[2], viewportBox[3]]);
    region = [
      Math.floor(region[0]),
      Math.floor(region[1]),
      Math.ceil(region[0] + region[2]) - Math.floor(region[0]),
      Math.ceil(region[1] + region[3]) - Math.floor(region[1]),
    ];
    if (!reason && (region[2] <= 0 || region[3] <= 0 || before[2] <= 0 || before[3] <= 0)) {
      reason = before[2] <= 0 || before[3] <= 0 ? 'clipped-out' : 'outside-viewport';
    }
  }

  const skipped = Boolean(reason);
  const radiiRefW = skipped ? Math.max(0, scaledContent[2]) : Math.max(0, scaledContent[2]);
  const radiiRefH = skipped ? Math.max(0, scaledContent[3]) : Math.max(0, scaledContent[3]);
  const rawRadius = item.radius !== undefined && item.radius !== null ? item.radius : 0;
  const radii = parseRadiiTarget(rawRadius, radiiRefW, radiiRefH, scale);
  const blurPx = blurCss * blurScale;

  return {
    bounds: boundsCss,
    content: contentCss,
    contentTarget: scaledContent,
    extent: extentCss,
    boundsTarget: scaledExtent,
    clipRect: clipRectTarget,
    region: skipped ? [0, 0, 0, 0] : region,
    rect: skipped ? [0, 0, 0, 0] : region.slice(),
    radius: radii,
    radii: radii.slice(),
    blurCss,
    blurPx,
    blur: blurPx,
    opacity,
    filterAlpha: filter.alpha,
    matrix,
    groupFilter: filter.groupFilter,
    functions: filter.functions,
    shadows: filter.shadows,
    unsupportedFilter: filter.unsupportedFilter,
    supported: filter.supported,
    unsupported: filter.unsupported,
    chainTooLong: filter.chainTooLong,
    blocked: filter.blocked,
    algorithm: normalizeAlgorithm(item.algorithm !== undefined ? item.algorithm : algorithm),
    levels: normalizeLevels(item.levels !== undefined ? item.levels : levels),
    skipped,
    reason,
  };
}

export function computeElementFilterRegion(item, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const scale = normalizeBlurScale(opts.scale !== undefined ? opts.scale : (opts.dpr !== undefined ? opts.dpr : 1), 'scale', 1);
  const blurScale = normalizeBlurScale(opts.blurScale, 'blurScale', scale);
  const vpInput = opts.viewport;
  const parseViewportDimension = (raw, label) => {
    if (raw === undefined || raw === null) return 0;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
        `computeElementFilterRegion: ${label} must be a non-negative finite number, got ${String(raw)}`,
        { value: raw },
        undefined,
        RangeError,
      );
    }
    return n;
  };
  const vw = parseViewportDimension(opts.viewportWidth, 'viewportWidth');
  const vh = parseViewportDimension(opts.viewportHeight, 'viewportHeight');
  let viewport = null;
  let vpW = vw;
  let vpH = vh;
  if (opts.clampToViewport !== false) {
    if (vpInput !== undefined && vpInput !== null) {
      const resolved = resolveTargetViewport(null, vpInput, scale, 'computeElementFilterRegion');
      viewport = [0, 0, resolved.width, resolved.height];
      vpW = resolved.width;
      vpH = resolved.height;
    } else if (vw > 0 && vh > 0) {
      viewport = [0, 0, vw, vh];
    }
  }
  const geo = computeFilterRegion(item, {
    scale,
    blurScale,
    viewport,
    viewportWidth: vpW,
    viewportHeight: vpH,
    algorithm: opts.algorithm !== undefined ? opts.algorithm : 'kawase',
    levels: opts.levels !== undefined ? opts.levels : 2,
  });
  return {
    bounds: geo.bounds.slice(),
    content: geo.content.slice(),
    scaledContent: geo.contentTarget.slice(),
    extent: geo.extent.slice(),
    scaledBounds: geo.boundsTarget.slice(),
    clipRect: geo.clipRect ? geo.clipRect.slice() : null,
    region: geo.region.slice(),
    rect: geo.region.slice(),
    clampedRect: geo.region.slice(),
    radius: geo.radius.slice(),
    radii: geo.radius.slice(),
    blurPx: geo.blurPx,
    blur: geo.blurPx,
    blurCss: geo.blurCss,
    opacity: geo.opacity,
    filterAlpha: geo.filterAlpha,
    matrix: geo.matrix ? geo.matrix.slice() : null,
    algorithm: geo.algorithm,
    levels: geo.levels,
    skipped: geo.skipped,
    reason: geo.reason,
    shadows: geo.shadows.map((s) => ({ dx: s.dx, dy: s.dy, blur: s.blur, color: s.color.slice() })),
    unsupportedFilter: geo.unsupportedFilter,
    supported: geo.supported,
    unsupported: geo.unsupported ? geo.unsupported.slice() : [],
    chainTooLong: Boolean(geo.chainTooLong),
    blocked: Boolean(geo.blocked),
  };
}

function makeUniformSetter(gl) {
  const cache = new WeakMap();
  const loc = (program, name) => {
    if (!program || typeof gl.getUniformLocation !== 'function') return null;
    let map = cache.get(program);
    if (!map) { map = new Map(); cache.set(program, map); }
    if (map.has(name)) return map.get(name);
    const found = gl.getUniformLocation(program, name);
    map.set(name, found === undefined ? null : found);
    return map.get(name);
  };
  return {
    loc,
    i1(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && typeof gl.uniform1i === 'function') gl.uniform1i(l, v); },
    f1(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && typeof gl.uniform1f === 'function') gl.uniform1f(l, v); },
    f2(program, name, x, y) { const l = loc(program, name); if (l !== null && l !== undefined && typeof gl.uniform2f === 'function') gl.uniform2f(l, x, y); },
    f4(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && typeof gl.uniform4f === 'function') gl.uniform4f(l, v[0], v[1], v[2], v[3]); },
    fv1(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && typeof gl.uniform1fv === 'function') gl.uniform1fv(l, v); },
    m3(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && typeof gl.uniformMatrix3fv === 'function') gl.uniformMatrix3fv(l, false, v instanceof Float32Array ? v : new Float32Array(v)); },
  };
}

function windowUvClampFor(contentTarget, region) {
  const w = Math.max(1, region[2]);
  const h = Math.max(1, region[3]);
  return [
    (contentTarget[0] - region[0]) / w,
    1 - (contentTarget[1] + contentTarget[3] - region[1]) / h,
    (contentTarget[0] + contentTarget[2] - region[0]) / w,
    1 - (contentTarget[1] - region[1]) / h,
  ];
}

function runBlurChain(a) {
  const { gl, programs, setU, acquireTracked, releaseTracked, state, blurPx, algorithm, levels, windowUvClamp, earlyRelease } = a;
  let working = a.working;
  let passCount = 0;
  let draws = 0;
  const passes = [];
  if (!(blurPx > 0)) return { working, passCount, draws, passes };
  if (a.customBlur) {
    const res = a.customBlur({
      ...a.baseOpts,
      sourceTexture: working.texture,
      uvRect: working.uvRect.slice(),
      logicalWidth: working.logicalW,
      logicalHeight: working.logicalH,
    });
    if (res && (typeof res === 'object' || typeof res === 'function') && typeof res.then === 'function') {
      try { Promise.resolve(res).catch(() => {}); } catch { /* best-effort */ }
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.PASS_FAILED,
        'createElementFilterPass: blur executor returned a thenable; blur executors must be synchronous',
        { blurPx },
        undefined,
        Error,
      );
    }
    if (res === false) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.PASS_FAILED,
        'createElementFilterPass: blur executor returned false',
        { blurPx },
        undefined,
        Error,
      );
    }
    passCount += res && Number.isFinite(res.passCount) ? res.passCount : 0;
    draws += res && Number.isFinite(res.drawCalls) ? res.drawCalls : passCount;
    state.drawCalls += draws;
    if (res && res.texture) {
      working = {
        handle: res.handle || null,
        texture: res.texture,
        uvRect: res.uvRect ? Array.from(res.uvRect) : working.uvRect.slice(),
        logicalW: res.logicalWidth || working.logicalW,
        logicalH: res.logicalHeight || working.logicalH,
      };
    }
    return { working, passCount, draws, passes };
  }
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  const drawTo = (key, dstW, dstH, srcTex, uniforms) => {
    const dst = acquireTracked(dstW, dstH);
    callIf(gl, 'bindFramebuffer', drawTarget, dst.framebuffer);
    callIf(gl, 'viewport', 0, 0, dstW, dstH);
    callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
    callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
    callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
    callIf(gl, 'disable', enumOf(gl, 'BLEND'));
    callIf(gl, 'useProgram', programs[key]);
    callIf(gl, 'activeTexture', texture0);
    callIf(gl, 'bindTexture', textureTarget, srcTex);
    setU.i1(programs[key], 'u_texture', 0);
    setU.f4(programs[key], 'u_uvRect', uniforms.uvRect);
    if (uniforms.uvClamp) setU.f4(programs[key], 'u_uvClamp', uniforms.uvClamp);
    if (uniforms.texelSize) setU.f2(programs[key], 'u_texelSize', uniforms.texelSize[0], uniforms.texelSize[1]);
    if (uniforms.offset !== undefined) setU.f1(programs[key], 'u_offset', uniforms.offset);
    if (uniforms.weights) {
      setU.fv1(programs[key], 'u_weights', uniforms.weights);
      setU.i1(programs[key], 'u_radius', uniforms.radius);
      setU.f2(programs[key], 'u_step', uniforms.step[0], uniforms.step[1]);
    }
    callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
    state.drawCalls += 1;
    draws += 1;
    passCount += 1;
    passes.push({ kind: key, width: dstW, height: dstH, target: dst });
    return dst;
  };
  const advance = (dst, dstW, dstH) => {
    const consumed = working.handle || null;
    working = {
      handle: dst,
      texture: dst.texture,
      uvRect: [0, 0, dstW / dst.width, dstH / dst.height],
      logicalW: dstW,
      logicalH: dstH,
    };
    if (earlyRelease && consumed) releaseTracked(consumed);
  };
  if (algorithm === 'gaussian') {
    const sigma = blurPx / 2;
    const radiusCap = Math.min(64, Math.ceil(sigma * 3));
    const kernel = buildSeparableKernel(sigma, radiusCap);
    const kernelRadius = Math.min(64, Math.max(1, (kernel.length - 1) >> 1));
    for (const key of ['gaussianH', 'gaussianV']) {
      const dstW = working.logicalW;
      const dstH = working.logicalH;
      const dst = drawTo(key, dstW, dstH, working.texture, {
        uvRect: working.uvRect.slice(),
        uvClamp: windowUvClamp,
        texelSize: [1 / Math.max(1, working.logicalW), 1 / Math.max(1, working.logicalH)],
        weights: new Float32Array(kernel),
        radius: kernelRadius,
        step: key === 'gaussianH' ? [1, 0] : [0, 1],
      });
      advance(dst, dstW, dstH);
    }
  } else {
    const halfW = Math.max(1, Math.ceil(working.logicalW / 2));
    const halfH = Math.max(1, Math.ceil(working.logicalH / 2));
    const halfDst = drawTo('copy', halfW, halfH, working.texture, { uvRect: working.uvRect.slice() });
    advance(halfDst, halfW, halfH);
    const chain = buildDualKawasePasses(blurPx, levels, { width: halfW, height: halfH });
    for (const step of chain) {
      const dstW = Math.max(1, step.width !== undefined ? step.width : Math.ceil(halfW * step.scale));
      const dstH = Math.max(1, step.height !== undefined ? step.height : Math.ceil(halfH * step.scale));
      const key = step.kind === 'down' ? 'down' : 'up';
      const dst = drawTo(key, dstW, dstH, working.texture, {
        uvRect: working.uvRect.slice(),
        uvClamp: windowUvClamp,
        texelSize: [1 / Math.max(1, working.logicalW), 1 / Math.max(1, working.logicalH)],
        offset: step.offset,
      });
      advance(dst, dstW, dstH);
    }
  }
  return { working, passCount, draws, passes };
}

function resolveBlurExecutor(value, label) {
  if (value === undefined || value === null || typeof value === 'string') return null;
  if (typeof value === 'function') return value;
  if (typeof value === 'object') {
    if (typeof value.runBackdropPass === 'function') return (opts) => value.runBackdropPass(opts);
    if (typeof value.apply === 'function') return (opts) => value.apply(opts);
    if (typeof value.run === 'function') return (opts) => value.run(opts);
    if (typeof value.pass === 'function') return (opts) => value.pass(opts);
    if ('algorithm' in Object(value) || 'levels' in Object(value) || 'blurScale' in Object(value)) return null;
  }
  throw fail(
    ELEMENT_FILTER_ERROR_CODES.INVALID_OPTIONS,
    `createElementFilterPass: ${label} must be a function, a blur executor object ({ runBackdropPass }), or a config { algorithm, levels }`,
    {},
    undefined,
    TypeError,
  );
}

function makeSkippedItemResult(item, itemIndex, order, geo) {
  return {
    order,
    itemIndex,
    planItemIndex: item.itemIndex !== undefined ? item.itemIndex : itemIndex,
    nodeId: item.nodeId !== undefined ? item.nodeId : null,
    bounds: geo.bounds.slice(),
    region: geo.region.slice(),
    rect: geo.region.slice(),
    radius: geo.radius.slice(),
    blurPx: geo.blurPx,
    blur: geo.blurPx,
    blurCss: geo.blurCss,
    opacity: geo.opacity,
    filterAlpha: geo.filterAlpha,
    algorithm: geo.algorithm,
    skipped: geo.skipped,
    reason: geo.reason,
    result: null,
    passCount: 0,
    drawCalls: 0,
    shadowsApplied: 0,
    unsupportedFilter: geo.unsupportedFilter,
    supported: geo.supported,
    unsupported: geo.unsupported ? geo.unsupported.slice() : [],
  };
}

export function createElementFilterPass(options = {}) {
  if (!isObjectLike(options) || Array.isArray(options)) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_OPTIONS,
      'createElementFilterPass: options object is required',
      { options },
      undefined,
      TypeError,
    );
  }
  const { gl } = options;
  if (!isObjectLike(gl)) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.GL_REQUIRED,
      'createElementFilterPass: gl (WebGL2 context or compatible mock) is required',
      {},
      undefined,
      TypeError,
    );
  }
  const hasExplicitPool = options.fboPool !== undefined && options.fboPool !== null;
  if (hasExplicitPool && !isValidFboPool(options.fboPool)) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.FBO_POOL_REQUIRED,
      'createElementFilterPass: fboPool must expose acquire(options) and release(handle)',
      {},
      undefined,
      TypeError,
    );
  }
  const factoryOptions = {
    viewport: options.viewport,
    dpr: options.dpr,
    scale: options.scale,
    blurScale: options.blurScale,
  };
  if (options.viewport !== undefined && options.viewport !== null) {
    const initialScales = resolveDprAndScales({}, factoryOptions);
    resolveTargetViewport(gl, options.viewport, initialScales.scale, 'createElementFilterPass');
  }
  const blurConfig = options.blur && typeof options.blur === 'object' ? options.blur : null;
  const factoryAlgorithm = normalizeAlgorithm(
    options.algorithm !== undefined
      ? options.algorithm
      : (typeof options.blur === 'string' ? options.blur : (blurConfig ? blurConfig.algorithm : undefined)),
  );
  const factoryLevels = normalizeLevels(
    options.levels !== undefined ? options.levels : (blurConfig ? blurConfig.levels : undefined),
  );
  if (blurConfig && blurConfig.blurScale !== undefined && factoryOptions.blurScale === undefined) {
    factoryOptions.blurScale = normalizeBlurScale(blurConfig.blurScale, 'blur.blurScale', 1);
  }
  const factoryCustomBlur = resolveBlurExecutor(
    options.blur !== undefined && options.blur !== null && typeof options.blur !== 'string' ? options.blur : null,
    'blur',
  );

  let ownedPool = null;
  let disposed = false;
  let defaultVao = null;
  let defaultVaoResolved = false;
  const setU = makeUniformSetter(gl);
  const stats = {
    runs: 0,
    applied: 0,
    skipped: 0,
    itemsSeen: 0,
    blurCalls: 0,
    passCount: 0,
    drawCalls: 0,
    failures: 0,
    lastError: null,
  };

  function resolvePoolForCall(useDefaultExecutor) {
    if (hasExplicitPool) {
      if (options.fboPool.disposed === true) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.FBO_POOL_REQUIRED,
          'createElementFilterPass: fboPool has been disposed',
          { reason: 'pool-disposed' },
          undefined,
          Error,
        );
      }
      if (!isValidFboPool(options.fboPool)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.FBO_POOL_REQUIRED,
          'createElementFilterPass: fboPool lost its acquire/release methods',
          {},
          undefined,
          Error,
        );
      }
      return options.fboPool;
    }
    if (ownedPool && !ownedPool.disposed) return ownedPool;
    if (canCreatePoolFor(gl)) {
      try {
        ownedPool = createFboPool({ gl });
        return ownedPool;
      } catch (err) {
        if (!useDefaultExecutor) return undefined;
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.FBO_UNAVAILABLE,
          `createElementFilterPass: failed to create internal FBO pool: ${err && err.message ? err.message : String(err)}`,
          {},
          err,
          Error,
        );
      }
    }
    if (useDefaultExecutor) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.FBO_POOL_REQUIRED,
        'createElementFilterPass: no fboPool provided and gl lacks FBO creation methods required for the element snapshot',
        {},
        undefined,
        Error,
      );
    }
    return undefined;
  }

  function resolveDefaultVao() {
    if (!defaultVaoResolved) {
      defaultVaoResolved = true;
      defaultVao = typeof gl.createVertexArray === 'function' ? callIf(gl, 'createVertexArray') : null;
    }
    return defaultVao;
  }

  function apply(input, callOptions = {}) {
    if (disposed) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.DISPOSED,
        'createElementFilterPass.apply: pass has been disposed',
        {},
        undefined,
        Error,
      );
    }
    const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const throwOnError = callOpts.throwOnError !== undefined
      ? Boolean(callOpts.throwOnError)
      : (callOpts.errorMode === 'return' ? false : options.throwOnError !== false && options.errorMode !== 'return');

    const result = {
      ok: true,
      appliedCount: 0,
      skippedCount: 0,
      itemCount: 0,
      count: 0,
      passCount: 0,
      drawCalls: 0,
      items: [],
      results: [],
      errors: [],
      algorithm: factoryAlgorithm,
      passOrder: ELEMENT_FILTER_PASS_ORDER.slice(),
      liveCanvas: true,
      liveCanvasItems: 0,
      flushedSnapshots: 0,
      snapshotSources: [],
    };

    let outerSaved = null;
    const ensureOuterSaved = () => {
      if (!outerSaved) outerSaved = snapshotGLState(gl);
      return outerSaved;
    };
    let currentItemIndex = null;

    try {
      const segmentItems = extractFilterSegmentItems(input, callOpts);
      const extracted = segmentItems === null
        ? extractItemList(input)
        : { list: segmentItems, viewport: input && typeof input === 'object' ? input.viewport : undefined };
      const matched = [];
      for (let i = 0; i < extracted.list.length; i += 1) {
        const candidate = extracted.list[i];
        if (candidate === null || candidate === undefined) continue;
        const wrappedIndex = candidate && typeof candidate === 'object' && 'item' in candidate && candidate.item && Number.isInteger(candidate.itemIndex)
          ? candidate.itemIndex
          : i;
        const bare = candidate && typeof candidate === 'object' && 'item' in candidate ? candidate.item : candidate;
        if (bare && isElementFilterItem(bare)) matched.push({ item: bare, itemIndex: wrappedIndex });
      }

      result.itemCount = matched.length;
      result.count = matched.length;

      if (matched.length === 0) {
        stats.runs += 1;
        return result;
      }

      const extractedVpUsable = (() => {
        const ev = extracted.viewport;
        if (ev === undefined || ev === null) return false;
        if (ev && typeof ev === 'object' && !Array.isArray(ev) && !ArrayBuffer.isView(ev)) {
          const w = Number(ev.width !== undefined ? ev.width : ev.w);
          const h = Number(ev.height !== undefined ? ev.height : ev.h);
          if (w === 0 && h === 0) return false;
        }
        return true;
      })();
      const vpInput = callOpts.viewport !== undefined
        ? callOpts.viewport
        : (extractedVpUsable ? extracted.viewport : factoryOptions.viewport);
      const scales = resolveDprAndScales({ ...callOpts, viewport: vpInput }, factoryOptions);
      const algorithm = normalizeAlgorithm(callOpts.algorithm !== undefined ? callOpts.algorithm : factoryAlgorithm);
      const levels = normalizeLevels(callOpts.levels !== undefined ? callOpts.levels : factoryLevels);
      const customBlur = callOpts.blur !== undefined && callOpts.blur !== null && typeof callOpts.blur !== 'string'
        ? resolveBlurExecutor(callOpts.blur, 'blur')
        : factoryCustomBlur;
      const callAlgorithm = typeof callOpts.blur === 'string' ? normalizeAlgorithm(callOpts.blur) : algorithm;
      const useDefaultExecutor = customBlur === null;

      result.algorithm = callAlgorithm;

      const globalClip = parseClipRect(
        callOpts.clipRect !== undefined ? callOpts.clipRect : callOpts.clip,
        'options.clipRect',
      );

      const prepared = [];
      for (let idx = 0; idx < matched.length; idx += 1) {
        const { item, itemIndex } = matched[idx];
        const itemForRegion = globalClip
          ? {
            ...item,
            clipRect: (() => {
              const own = parseClipRect(item.clipRect !== undefined ? item.clipRect : item.clip, `item[${itemIndex}].clipRect`);
              const mergedCss = own ? intersectRects(own, globalClip) : globalClip;
              return mergedCss.slice();
            })(),
          }
          : item;
        prepared.push({ item, itemIndex, itemForRegion });
      }

      const hasNonSkippedCandidate = prepared.some(({ itemForRegion }) => {
        const b = parseRect(itemRawBounds(itemForRegion), 'bounds', ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS);
        if (b[2] <= 0 || b[3] <= 0) return false;
        return true;
      });
      const needsGlViewport = hasNonSkippedCandidate
        && vpInput === undefined
        && !(callOpts.targetViewport !== undefined && callOpts.targetViewport !== null);
      if (needsGlViewport) ensureOuterSaved();

      const vpInfo = callOpts.targetViewport !== undefined && callOpts.targetViewport !== null
        ? resolveTargetViewport(gl, callOpts.targetViewport, scales.scale, 'apply.targetViewport')
        : resolveTargetViewport(gl, vpInput, scales.scale, 'apply');
      result.viewport = vpInfo.viewport ? vpInfo.viewport.slice() : null;

      const geos = prepared.map(({ itemForRegion }) => computeFilterRegion(itemForRegion, {
        scale: scales.scale,
        blurScale: scales.blurScale,
        viewport: vpInfo.viewport,
        viewportWidth: vpInfo.width,
        viewportHeight: vpInfo.height,
        algorithm: callAlgorithm,
        levels,
      }));

      if (geos.every((geo) => geo.skipped)) {
        for (let idx = 0; idx < prepared.length; idx += 1) {
          stats.skipped += 1;
          const itemResult = makeSkippedItemResult(prepared[idx].item, prepared[idx].itemIndex, result.items.length, geos[idx]);
          result.skippedCount += 1;
          result.results.push(itemResult);
          result.items.push(itemResult);
        }
        stats.runs += 1;
        return result;
      }

      ensureOuterSaved();
      const callPool = callOpts.fboPool !== undefined && callOpts.fboPool !== null ? callOpts.fboPool : undefined;
      if (callPool !== undefined && !isValidFboPool(callPool)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.FBO_POOL_REQUIRED,
          'createElementFilterPass: call-site fboPool must expose acquire/release',
          {},
          undefined,
          TypeError,
        );
      }
      const pool = callPool || resolvePoolForCall(useDefaultExecutor);

      const targetFramebuffer = callOpts.targetFramebuffer !== undefined
        ? callOpts.targetFramebuffer
        : (input && typeof input === 'object' && input.targetFramebuffer !== undefined ? input.targetFramebuffer : undefined);
      const sourceTexture = callOpts.sourceTexture !== undefined
        ? callOpts.sourceTexture
        : (input && typeof input === 'object' && input.sourceTexture !== undefined ? input.sourceTexture : undefined);
      result.liveCanvas = sourceTexture === undefined || sourceTexture === null;
      const earlyRelease = Boolean(callOpts.earlyRelease);
      const programs = options.programs || createCompositePrograms(gl);
      const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
      const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
      const textureTarget = enumOf(gl, 'TEXTURE_2D');
      const texture0 = enumOf(gl, 'TEXTURE0');

      for (let order = 0; order < prepared.length; order += 1) {
        const { item, itemIndex } = prepared[order];
        const geo = geos[order];
        currentItemIndex = itemIndex;
        stats.itemsSeen += 1;

        const itemResult = {
          order,
          itemIndex,
          planItemIndex: item.itemIndex !== undefined ? item.itemIndex : itemIndex,
          nodeId: item.nodeId !== undefined ? item.nodeId : null,
          bounds: geo.bounds.slice(),
          region: geo.region.slice(),
          rect: geo.region.slice(),
          radius: geo.radius.slice(),
          blurPx: geo.blurPx,
          blur: geo.blurPx,
          blurCss: geo.blurCss,
          opacity: geo.opacity,
          filterAlpha: geo.filterAlpha,
          algorithm: geo.algorithm,
          skipped: geo.skipped,
          reason: geo.reason,
          result: null,
          passCount: 0,
          drawCalls: 0,
          shadowsApplied: 0,
          unsupportedFilter: geo.unsupportedFilter,
          supported: geo.supported,
          unsupported: geo.unsupported ? geo.unsupported.slice() : [],
          liveCanvas: sourceTexture === undefined || sourceTexture === null,
          snapshotFlushed: false,
          snapshotSource: sourceTexture !== undefined && sourceTexture !== null ? 'sourceTexture' : 'live-canvas',
        };

        if (geo.skipped) {
          result.skippedCount += 1;
          stats.skipped += 1;
          result.results.push(itemResult);
          result.items.push(itemResult);
          continue;
        }

        const region = geo.region;
        const rw = region[2];
        const rh = region[3];
        const state = { drawCalls: 0 };
        const acquiredHandles = new Set();
        let acquired = 0;
        let releasedCount = 0;
        let peakInUse = 0;
        const acquireTracked = (w, h) => {
          const handle = pool.acquire({ width: w, height: h, needDepth: false });
          acquiredHandles.add(handle);
          acquired += 1;
          if (acquired - releasedCount > peakInUse) peakInUse = acquired - releasedCount;
          return handle;
        };
        const releaseTracked = (handle) => {
          try {
            pool.release(handle);
            releasedCount += 1;
          } catch {
            // pool may have been resized/disposed externally
          }
          acquiredHandles.delete(handle);
        };
        const itemSaved = snapshotGLState(gl);
        let itemPassCount = 0;
        let shadowsApplied = 0;
        let snapshotFlushed = false;
        try {
          if (!programs) throw new Error('createElementFilterPass: composite programs are unavailable');
          if (!programs.groupLayer) throw new Error('createElementFilterPass: groupLayer program is unavailable');

          let working;
          if (sourceTexture !== undefined && sourceTexture !== null) {
            const srcW = callOpts.sourceWidth !== undefined ? Number(callOpts.sourceWidth) : (input && input.sourceWidth !== undefined ? Number(input.sourceWidth) : vpInfo.width);
            const srcH = callOpts.sourceHeight !== undefined ? Number(callOpts.sourceHeight) : (input && input.sourceHeight !== undefined ? Number(input.sourceHeight) : vpInfo.height);
            const vw = srcW > 0 ? srcW : Math.max(1, rw);
            const vh = srcH > 0 ? srcH : Math.max(1, rh);
            working = {
              handle: null,
              texture: sourceTexture,
              uvRect: [
                region[0] / vw,
                1 - (region[1] + region[3]) / vh,
                (region[0] + region[2]) / vw,
                1 - region[1] / vh,
              ],
              logicalW: vw,
              logicalH: vh,
            };
          } else {
            const snapHandle = acquireTracked(rw, rh);
            const savedVp = itemSaved.viewport || [0, 0, vpInfo.width || rw, vpInfo.height || rh];
            const boundsX0 = callOpts.sourceBounds !== undefined ? Number((Array.isArray(callOpts.sourceBounds) || ArrayBuffer.isView(callOpts.sourceBounds)) ? callOpts.sourceBounds[0] : savedVp[0]) : savedVp[0];
            let bX0 = savedVp[0];
            let bY0 = savedVp[1];
            let bX1 = savedVp[0] + savedVp[2];
            let bY1 = savedVp[1] + savedVp[3];
            const srcBounds = callOpts.sourceBounds !== undefined ? callOpts.sourceBounds : (input && typeof input === 'object' ? input.sourceBounds : undefined);
            if (srcBounds !== undefined && srcBounds !== null) {
              if (!Array.isArray(srcBounds) && !ArrayBuffer.isView(srcBounds)) {
                throw new TypeError('createElementFilterPass: sourceBounds must be [x0, y0, x1, y1]');
              }
              if (srcBounds.length < 4) {
                throw new RangeError('createElementFilterPass: sourceBounds must have 4 entries [x0, y0, x1, y1]');
              }
              bX0 = Number(srcBounds[0]);
              bY0 = Number(srcBounds[1]);
              bX1 = Number(srcBounds[2]);
              bY1 = Number(srcBounds[3]);
            } else if (callOpts.sourceWidth !== undefined || callOpts.sourceHeight !== undefined
              || (input && typeof input === 'object' && (input.sourceWidth !== undefined || input.sourceHeight !== undefined))) {
              const sw = callOpts.sourceWidth !== undefined ? Number(callOpts.sourceWidth) : Number(input.sourceWidth);
              const sh = callOpts.sourceHeight !== undefined ? Number(callOpts.sourceHeight) : Number(input.sourceHeight);
              bX0 = 0;
              bY0 = 0;
              bX1 = Number.isFinite(sw) ? sw : savedVp[2];
              bY1 = Number.isFinite(sh) ? sh : savedVp[3];
            }
            if (![boundsX0, bX0, bY0, bX1, bY1].every(Number.isFinite)) {
              throw new RangeError('createElementFilterPass: sourceBounds/sourceWidth/sourceHeight must be finite numbers');
            }
            const srcX0 = savedVp[0] + region[0];
            const srcY0 = savedVp[1] + savedVp[3] - (region[1] + rh);
            const copyX0 = Math.max(srcX0, bX0);
            const copyY0 = Math.max(srcY0, bY0);
            const copyX1 = Math.min(srcX0 + rw, bX1);
            const copyY1 = Math.min(srcY0 + rh, bY1);
            const copyW = Math.max(0, copyX1 - copyX0);
            const copyH = Math.max(0, copyY1 - copyY0);
            const dstX = copyX0 - srcX0;
            const dstY = copyY0 - srcY0;
            callIf(gl, 'bindFramebuffer', drawTarget, snapHandle.framebuffer);
            callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
            if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
            callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT'));
            const canCopy = typeof gl.copyTexSubImage2D === 'function';
            const canBlit = typeof gl.blitFramebuffer === 'function';
            if (!canCopy && !canBlit) {
              throw new Error('createElementFilterPass: gl.copyTexSubImage2D or gl.blitFramebuffer is required for element snapshots');
            }
            if (copyW > 0 && copyH > 0) {
              callIf(gl, 'flush');
              snapshotFlushed = true;
              if (canCopy) {
                callIf(gl, 'bindFramebuffer', readTarget, itemSaved.drawFb || null);
                callIf(gl, 'activeTexture', texture0);
                callIf(gl, 'bindTexture', textureTarget, snapHandle.texture);
                gl.copyTexSubImage2D(textureTarget, 0, dstX, dstY, copyX0, copyY0, copyW, copyH);
                callIf(gl, 'bindTexture', textureTarget, null);
              } else {
                callIf(gl, 'bindFramebuffer', readTarget, itemSaved.drawFb || null);
                callIf(gl, 'bindFramebuffer', drawTarget, snapHandle.framebuffer);
                callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
                gl.blitFramebuffer(
                  copyX0, copyY0, copyX0 + copyW, copyY0 + copyH,
                  dstX, dstY, dstX + copyW, dstY + copyH,
                  enumOf(gl, 'COLOR_BUFFER_BIT'), enumOf(gl, 'NEAREST'),
                );
              }
            }
            working = {
              handle: snapHandle,
              texture: snapHandle.texture,
              uvRect: [0, 0, rw / snapHandle.width, rh / snapHandle.height],
              logicalW: rw,
              logicalH: rh,
            };
          }

          const contentTarget = geo.contentTarget;
          const windowUvClamp = windowUvClampFor(contentTarget, region);
          const targetFb = targetFramebuffer !== undefined ? targetFramebuffer : (itemSaved.drawFb || null);
          let parentViewport;
          let subViewport;
          {
            let tv;
            if (targetFb) {
              if (callOpts.targetViewport !== undefined && callOpts.targetViewport !== null) {
                tv = resolveTargetViewport(gl, callOpts.targetViewport, scales.scale, 'apply.targetViewport').viewport;
              } else if (itemSaved.drawFb === targetFb && itemSaved.viewport) {
                tv = itemSaved.viewport.slice();
              } else if (vpInfo.viewport) {
                tv = vpInfo.viewport.slice();
              } else {
                tv = [0, 0, vpInfo.width || rw, vpInfo.height || rh];
              }
            } else {
              tv = itemSaved.viewport || [0, 0, vpInfo.width || rw, vpInfo.height || rh];
            }
            const originX = callOpts.targetOriginX !== undefined ? Number(callOpts.targetOriginX) : 0;
            const originY = callOpts.targetOriginY !== undefined ? Number(callOpts.targetOriginY) : 0;
            if (!Number.isFinite(originX) || !Number.isFinite(originY)) {
              throw new RangeError(`createElementFilterPass: targetOriginX/targetOriginY must be finite, got ${String(originX)}/${String(originY)}`);
            }
            parentViewport = tv.slice();
            subViewport = [
              tv[0] + region[0] - originX,
              tv[1] + tv[3] - (region[1] - originY) - rh,
              rw,
              rh,
            ];
          }
          const compViewport = parentViewport;
          const bindTarget = () => {
            callIf(gl, 'bindFramebuffer', drawTarget, targetFb || null);
            callIf(gl, 'viewport', parentViewport[0], parentViewport[1], parentViewport[2], parentViewport[3]);
          };
          bindTarget();
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          callIf(gl, 'disable', enumOf(gl, 'STENCIL_TEST'));
          callIf(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
          callIf(gl, 'disable', enumOf(gl, 'CULL_FACE'));
          callIf(gl, 'enable', enumOf(gl, 'BLEND'));
          if (typeof gl.blendEquationSeparate === 'function') {
            gl.blendEquationSeparate(enumOf(gl, 'FUNC_ADD'), enumOf(gl, 'FUNC_ADD'));
          } else if (typeof gl.blendEquation === 'function') {
            gl.blendEquation(enumOf(gl, 'FUNC_ADD'));
          }
          if (typeof gl.blendFuncSeparate === 'function') {
            gl.blendFuncSeparate(enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'));
          } else if (typeof gl.blendFunc === 'function') {
            gl.blendFunc(enumOf(gl, 'ONE'), enumOf(gl, 'ONE_MINUS_SRC_ALPHA'));
          }

          // M872 P2-5: the previous shadow's blurred handle is released
          // explicitly at the top of each iteration (before the next
          // `shadowWorking` is computed/reassigned), and the final shadow's
          // handle right after the loop. The main content `working.handle`
          // is never released here — the colour composite below still
          // samples it; blur-chain intermediates stay tracked and are
          // released by the per-item `finally`.
          let priorShadowHandle = null;
          for (const shadow of geo.shadows) {
            if (priorShadowHandle && priorShadowHandle !== working.handle) {
              releaseTracked(priorShadowHandle);
              priorShadowHandle = null;
            }
            const blurPxShadow = shadow.blur * scales.blurScale;
            let shadowWorking = { ...working, uvRect: working.uvRect.slice() };
            shadowWorking.handle = working.handle;
            if (blurPxShadow > 0) {
              const chained = runBlurChain({
                gl,
                programs,
                setU,
                acquireTracked,
                releaseTracked,
                state,
                working: shadowWorking,
                blurPx: blurPxShadow,
                algorithm: geo.algorithm,
                levels: geo.levels,
                windowUvClamp,
                // Shadow blur must never early-release the snapshot handle:
                // the main content composite below still samples it.
                earlyRelease: false,
                customBlur: null,
                baseOpts: {},
              });
              shadowWorking = chained.working;
              itemPassCount += chained.passCount;
            }
            const dxPx = Math.round(shadow.dx * scales.scale);
            const dyPx = Math.round(shadow.dy * scales.scale);
            bindTarget();
            callIf(gl, 'viewport',
              subViewport[0] + dxPx, subViewport[1] + dyPx, rw, rh);
            callIf(gl, 'useProgram', programs.shadow);
            callIf(gl, 'activeTexture', texture0);
            callIf(gl, 'bindTexture', textureTarget, shadowWorking.texture);
            setU.i1(programs.shadow, 'u_texture', 0);
            setU.f4(programs.shadow, 'u_uvRect', shadowWorking.uvRect);
            setU.f4(programs.shadow, 'u_shadowColor', shadow.color);
            setU.f1(programs.shadow, 'u_shadowAlpha', geo.opacity * shadow.color[3]);
            if (typeof gl.bindVertexArray === 'function') {
              const vao = resolveDefaultVao();
              callIf(gl, 'bindVertexArray', vao || null);
            }
            callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
            state.drawCalls += 1;
            itemPassCount += 1;
            shadowsApplied += 1;
            // Defer release to the next iteration's prologue (or the
            // post-loop release below): the blurred silhouette handle is
            // pinned as `priorShadowHandle`, never the shared snapshot.
            if (shadowWorking.handle && shadowWorking.handle !== working.handle) {
              priorShadowHandle = shadowWorking.handle;
            }
          }
          if (priorShadowHandle && priorShadowHandle !== working.handle) {
            releaseTracked(priorShadowHandle);
            priorShadowHandle = null;
          }
          bindTarget();

          if (geo.blurPx > 0) {
            stats.blurCalls += 1;
            const chained = runBlurChain({
              gl,
              programs,
              setU,
              acquireTracked,
              releaseTracked,
              state,
              working,
              blurPx: geo.blurPx,
              algorithm: geo.algorithm,
              levels: geo.levels,
              windowUvClamp,
              earlyRelease,
              customBlur,
              baseOpts: {
                region: region.slice(),
                radius: geo.radius.slice(),
                blurPx: geo.blurPx,
                blurCss: geo.blurCss,
                opacity: geo.opacity,
                filterAlpha: geo.filterAlpha,
                algorithm: geo.algorithm,
                levels: geo.levels,
                viewportWidth: vpInfo.width,
                viewportHeight: vpInfo.height,
                item,
                itemIndex,
                order,
                nodeId: itemResult.nodeId,
                earlyRelease,
                targetFramebuffer: targetFb,
              },
            });
            working = chained.working;
            itemPassCount += chained.passCount;
          }

          const groupProgram = programs.groupLayer;
          bindTarget();
          callIf(gl, 'useProgram', groupProgram);
          if (typeof gl.bindVertexArray === 'function') {
            const vao = resolveDefaultVao();
            callIf(gl, 'bindVertexArray', vao || null);
          }
          callIf(gl, 'activeTexture', texture0);
          callIf(gl, 'bindTexture', textureTarget, working.texture);
          setU.i1(groupProgram, 'u_texture', 0);
          setU.f4(groupProgram, 'u_uvRect', working.uvRect);
          setU.f1(groupProgram, 'u_opacity', geo.opacity);
          setU.f2(groupProgram, 'u_layerSizePx', geo.contentTarget[2], geo.contentTarget[3]);
          setU.f2(groupProgram, 'u_layerSize', geo.contentTarget[2], geo.contentTarget[3]);
          setU.f4(groupProgram, 'u_viewport', parentViewport);
          setU.f4(groupProgram, 'u_radius', geo.radius);
          setU.i1(groupProgram, 'u_blendId', 0);
          setU.i1(groupProgram, 'u_premult', 1);
          setU.i1(groupProgram, 'u_backdropPremult', 1);

          const contentOffsetPx = [
            contentTarget[0] - region[0],
            contentTarget[1] - region[1],
          ];
          const quadSizePx = [rw, rh];
          const quadMatrix = [
            1, 0, 0,
            0, 1, 0,
            region[0], region[1], 1,
          ];
          setU.m3(groupProgram, 'u_matrix', new Float32Array(quadMatrix));
          setU.f2(groupProgram, 'u_contentOffsetPx', contentOffsetPx[0], contentOffsetPx[1]);
          setU.f2(groupProgram, 'u_quadSizePx', quadSizePx[0], quadSizePx[1]);

          const gf = geo.groupFilter;
          setU.i1(groupProgram, 'u_filterStepCount', gf ? gf.stepCount : 0);
          setU.f1(groupProgram, 'u_filterAlpha', gf ? gf.alpha : geo.filterAlpha);
          setU.fv1(groupProgram, 'u_filterMatrixData', gf ? gf.matrices : new Float32Array(FILTER_MAX_OPS * 9));
          setU.fv1(groupProgram, 'u_filterOffsetData', gf ? gf.offsets : new Float32Array(FILTER_MAX_OPS * 3));

          callIf(gl, 'drawArrays', enumOf(gl, 'TRIANGLE_STRIP'), 0, 4);
          state.drawCalls += 1;
          itemPassCount += 1;

          itemResult.result = {
            passCount: itemPassCount,
            drawCalls: state.drawCalls,
            blurPx: geo.blurPx,
            region: region.slice(),
            contentRect: geo.content.slice(),
            extent: geo.extent.slice(),
            acquired,
            released: releasedCount,
            peakInUse,
            earlyRelease,
            liveCanvas: sourceTexture === undefined || sourceTexture === null,
            snapshotFlushed,
            snapshotSource: sourceTexture !== undefined && sourceTexture !== null ? 'sourceTexture' : 'live-canvas',
            compositeViewport: subViewport.slice(),
            parentViewport: parentViewport.slice(),
            targetFramebuffer: targetFb,
          };
          itemResult.passCount = itemPassCount;
          itemResult.drawCalls = state.drawCalls;
          itemResult.shadowsApplied = shadowsApplied;
          itemResult.snapshotFlushed = snapshotFlushed;
          if (itemResult.liveCanvas) result.liveCanvasItems += 1;
          if (snapshotFlushed) result.flushedSnapshots += 1;
          result.snapshotSources.push(itemResult.snapshotSource);
          result.passCount += itemPassCount;
          result.drawCalls += state.drawCalls;
          result.appliedCount += 1;
          stats.applied += 1;
          stats.passCount += itemPassCount;
          stats.drawCalls += state.drawCalls;
        } finally {
          for (const handle of Array.from(acquiredHandles)) releaseTracked(handle);
          restoreGLState(gl, itemSaved);
        }
        result.results.push(itemResult);
        result.items.push(itemResult);
      }

      stats.runs += 1;
      return result;
    } catch (err) {
      const wrapped = classifyStageError(err, 'element-filter-pass', {
        itemIndex: currentItemIndex,
        appliedCount: result.appliedCount,
      });
      stats.failures += 1;
      stats.lastError = wrapped;
      result.ok = false;
      result.applied = false;
      result.code = wrapped.code;
      result.reasonCode = wrapped.code;
      result.message = wrapped.message;
      result.error = wrapped;
      result.failedItemIndex = currentItemIndex;
      result.errors.push(wrapped);
      if (throwOnError) throw wrapped;
      return result;
    } finally {
      restoreGLState(gl, outerSaved);
    }
  }

  function composite(ctxOrPlan, callOptions = {}) {
    const ctx = ctxOrPlan && typeof ctxOrPlan === 'object' ? ctxOrPlan : {};
    const mergedOpts = { ...callOptions };
    const plan = ctx.plan !== undefined ? ctx.plan : ctx;
    if (ctx.viewport !== undefined && mergedOpts.viewport === undefined) mergedOpts.viewport = ctx.viewport;
    if (ctx.targetFramebuffer !== undefined && mergedOpts.targetFramebuffer === undefined) {
      mergedOpts.targetFramebuffer = ctx.targetFramebuffer;
    }
    if (ctx.sourceTexture !== undefined && mergedOpts.sourceTexture === undefined) {
      mergedOpts.sourceTexture = ctx.sourceTexture;
    }
    if (ctx.clipRect !== undefined && mergedOpts.clipRect === undefined && mergedOpts.clip === undefined) {
      mergedOpts.clipRect = ctx.clipRect;
    }
    if (mergedOpts.clipRect === undefined && mergedOpts.clip === undefined && ctx.clip !== undefined) {
      mergedOpts.clipRect = ctx.clip;
    }
    for (const key of ['sourceBounds', 'sourceWidth', 'sourceHeight', 'targetOriginX', 'targetOriginY']) {
      if (ctx[key] !== undefined && mergedOpts[key] === undefined) mergedOpts[key] = ctx[key];
    }
    for (const key of ['earlyRelease', 'levels', 'algorithm']) {
      if (ctx[key] !== undefined && mergedOpts[key] === undefined) mergedOpts[key] = ctx[key];
    }
    if (mergedOpts.filterItems === undefined && ctx.filterItems !== undefined) mergedOpts.filterItems = ctx.filterItems;
    if (mergedOpts.filters === undefined && ctx.filters !== undefined) mergedOpts.filters = ctx.filters;
    return apply(plan, mergedOpts);
  }

  function snapshot(ctxOrPlan, callOptions = {}) {
    if (disposed) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.DISPOSED,
        'createElementFilterPass.snapshot: pass has been disposed',
        {},
        undefined,
        Error,
      );
    }
    const ctx = ctxOrPlan && typeof ctxOrPlan === 'object' ? ctxOrPlan : {};
    const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const segmentItems = extractFilterSegmentItems(ctx, callOpts);
    if (segmentItems === null) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_PLAN,
        'snapshot: filterItems segment is required (full-plan snapshots are the legacy present path, not pre-draw)',
        {},
        undefined,
        TypeError,
      );
    }
    const pool = resolvePoolForCall(true);
    const vpInput = callOpts.viewport !== undefined ? callOpts.viewport : ctx.viewport;
    const scales = resolveDprAndScales({ ...callOpts, viewport: vpInput }, factoryOptions);
    const vpInfo = resolveTargetViewport(gl, vpInput, scales.scale, 'snapshot');
    if (!vpInfo.viewport || vpInfo.width <= 0 || vpInfo.height <= 0) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_VIEWPORT,
        'createElementFilterPass.snapshot: a positive target viewport is required',
        { viewport: vpInfo.viewport },
        undefined,
        RangeError,
      );
    }
    const saved = snapshotGLState(gl);
    try {
      callIf(gl, 'flush');
      const handle = pool.acquire({ width: Math.ceil(vpInfo.width), height: Math.ceil(vpInfo.height), needDepth: false });
      try {
        callIf(gl, 'bindFramebuffer', enumOf(gl, 'DRAW_FRAMEBUFFER'), handle.framebuffer);
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
        if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
        callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT'));
        callIf(gl, 'bindFramebuffer', enumOf(gl, 'READ_FRAMEBUFFER'), saved.drawFb || null);
        if (typeof gl.blitFramebuffer === 'function' && typeof gl.copyTexSubImage2D !== 'function') {
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          gl.blitFramebuffer(
            vpInfo.viewport[0], vpInfo.viewport[1], vpInfo.viewport[0] + vpInfo.width, vpInfo.viewport[1] + vpInfo.height,
            0, 0, handle.width, handle.height,
            enumOf(gl, 'COLOR_BUFFER_BIT'), enumOf(gl, 'NEAREST'),
          );
        } else if (typeof gl.copyTexSubImage2D === 'function') {
          callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
          callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), handle.texture);
          gl.copyTexSubImage2D(
            enumOf(gl, 'TEXTURE_2D'), 0, 0, 0,
            vpInfo.viewport[0], vpInfo.viewport[1], Math.ceil(vpInfo.width), Math.ceil(vpInfo.height),
          );
          callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), null);
        } else {
          throw fail(
            ELEMENT_FILTER_ERROR_CODES.FBO_UNAVAILABLE,
            'createElementFilterPass.snapshot: gl.copyTexSubImage2D or gl.blitFramebuffer is required',
            {},
            undefined,
            Error,
          );
        }
      } catch (err) {
        try { pool.release(handle); } catch { /* best-effort */ }
        throw err;
      }
      const sourceTexture = handle.texture;
      const sourceWidth = handle.width;
      const sourceHeight = handle.height;
      const releaseSnapshot = () => {
        try { pool.release(handle); } catch { /* best-effort */ }
      };
      const presentSegment = (presentCtx, presentOpts = {}) => {
        const presentCallOpts = presentOpts && typeof presentOpts === 'object' ? presentOpts : {};
        const segItems = extractFilterSegmentItems(presentCtx, presentCallOpts) || segmentItems;
        const fullPlan = presentCtx && typeof presentCtx === 'object' && presentCtx.plan !== undefined ? presentCtx.plan : presentCtx;
        const mergedOpts = { ...presentCallOpts, sourceTexture, sourceWidth, sourceHeight, earlyRelease: false };
        if (mergedOpts.viewport === undefined && presentCtx && presentCtx.viewport !== undefined) mergedOpts.viewport = presentCtx.viewport;
        if (mergedOpts.filterItems === undefined && presentCtx && presentCtx.filterItems !== undefined) mergedOpts.filterItems = presentCtx.filterItems;
        if (mergedOpts.filters === undefined && presentCtx && presentCtx.filters !== undefined) mergedOpts.filters = presentCtx.filters;
        if (mergedOpts.phase === undefined && presentCtx && presentCtx.phase !== undefined) mergedOpts.phase = presentCtx.phase;
        for (const key of ['levels', 'algorithm', 'targetViewport', 'targetOriginX', 'targetOriginY',
          'sourceBounds', 'sourceWidth', 'sourceHeight']) {
          if (mergedOpts[key] === undefined && presentCtx && presentCtx[key] !== undefined) mergedOpts[key] = presentCtx[key];
        }
        if (mergedOpts.clipRect === undefined && mergedOpts.clip === undefined && presentCtx && presentCtx.clipRect !== undefined) {
          mergedOpts.clipRect = presentCtx.clipRect;
        }
        if (mergedOpts.clipRect === undefined && mergedOpts.clip === undefined && presentCtx && presentCtx.clip !== undefined) {
          mergedOpts.clipRect = presentCtx.clip;
        }
        let result = null;
        let caught = null;
        try {
          result = apply(fullPlan, { ...mergedOpts, filterItems: segItems });
        } catch (err) {
          caught = err;
        }
        releaseSnapshot();
        if (caught) throw caught;
        return { ...result, segmentAppliedCount: result ? result.appliedCount || 0 : 0, snapshotTexture: sourceTexture };
      };
      return {
        ok: true,
        phase: 'pre-draw-snapshot',
        segmentIndex: ctx.segmentIndex !== undefined ? ctx.segmentIndex : null,
        backdropHover: ctx.backdropHover !== undefined ? ctx.backdropHover : null,
        itemCount: segmentItems.length,
        sourceTexture,
        sourceWidth,
        sourceHeight,
        viewport: vpInfo.viewport.slice(),
        snapshotFlushed: true,
        liveCanvas: true,
        present: presentSegment,
        release: releaseSnapshot,
      };
    } finally {
      restoreGLState(gl, saved);
    }
  }

  function getStats() {
    return {
      ...stats,
      disposed,
      ownsFboPool: !hasExplicitPool && ownedPool !== null,
      poolInUse: hasExplicitPool && typeof options.fboPool.getStats === 'function'
        ? options.fboPool.getStats().inUse
        : (ownedPool && !ownedPool.disposed ? ownedPool.getStats().inUse : null),
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (ownedPool) {
      try {
        ownedPool.dispose();
      } catch {
        // best-effort teardown of pass-owned pool
      }
      ownedPool = null;
    }
  }

  return {
    gl,
    apply,
    applyPlan: apply,
    applyItems: apply,
    run: apply,
    process: apply,
    composite,
    present: composite,
    snapshot,
    getStats,
    get stats() {
      return getStats();
    },
    dispose,
    get disposed() {
      return disposed;
    },
    algorithm: factoryAlgorithm,
    passOrder: ELEMENT_FILTER_PASS_ORDER.slice(),
  };
}
