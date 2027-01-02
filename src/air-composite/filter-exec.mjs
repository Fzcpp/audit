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
 * Identity fast path (M958): an item whose filter is provably identity (no
 * shadows, blurPx <= 0, alpha === 1, every colour step exactly identity 3x3 +
 * zero offset with tolerance 0, `supported` and not blocked/truncated, no
 * backdrop flag and no independent `needsOffscreenPass` reason) skips ALL
 * offscreen FBO allocation, snapshot copies, blur/shadow passes and group-layer
 * snapshot composites. It draws the item quad once directly on the target with
 * its original item opacity (`u_opacity = item.opacity`, `u_filterAlpha = 1`,
 * `u_filterStepCount = 0`), marked `identity: true` / `result.identity: true`
 * and counted in `result.identityCount`. Fail-closed `geo.skipped` items (e.g.
 * `url(...)`, `chain>8`) are classified and skipped BEFORE the identity check
 * and never take this path. In pre-draw `snapshot()` segments made up entirely
 * of identity filters, no viewport snapshot FBO is acquired either
 * (`snapshotFlushed: false`, `sourceTexture: null`, `identityFastPath: true`).
 *
 * Fail-closed policies pinned alongside (M872 P2-2): an item whose
 * descriptor reports `supported: false` (including any `url()` function or
 * any other unsupported function name) is skipped with reason
 * `'unsupported-filter'` BEFORE any FBO work and never composited with its
 * surviving steps. Canonical CSS parsing (M1454) now reports `drop-shadow` as
 * supported and maps it to a structured shadow record; legacy structured seats
 * (e.g. render-plan `buildElementFilterState`) may still carry
 * `unsupported: ['drop-shadow']` beside shadow geometry, so a state whose only
 * unsupported entries are `drop-shadow` still runs (and still records
 * `unsupportedFilter` / `unsupported` on the item result). A colour chain
 * longer than `FILTER_MAX_OPS` (8 steps) is likewise skipped with reason
 * `'filter-chain-too-long'` — the truncated first-8 steps are never
 * silently executed as if they were the whole chain.
 *
 * Item shape (M851 emission, `air-runtime/render-plan-core.mjs`): `kind =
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
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  createCompositePrograms,
  buildSeparableKernelUpload,
  buildDualKawasePasses,
  normalizeRadii,
  normalizeTintColor,
  parseColorStringViaValueCore,
  shaderSources,
} from './blur.mjs';
import { ValueCoreAdapterError } from '../air-style/value-core-adapter.mjs';
import { createFboPool } from './fbo-pool.mjs';
import {
  getSnapshotSourceMeta,
  registerSnapshotSourceMeta,
  unregisterSnapshotSourceMeta,
} from './backdrop-blur-pass.mjs';
import {
  buildFilterState,
  FILTER_MAX_OPS,
  isIdentityColorMatrix,
  isIdentityFilterDescriptor,
  isIdentityFilterPlan,
} from './filters.mjs';
import { normalizeGroupFilter, normalizeMatrix2D } from './group-layer.mjs';
import {
  readTrackedDrawFramebuffer,
  readTrackedViewport,
  snapshotTrackedGLState,
} from './gl-state-tracker.mjs';

const FILTER_CAP_NAMES = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']);
const GAUSSIAN_PASS_KEYS = Object.freeze(['gaussianH', 'gaussianV']);
const IDENTITY_UV_RECT = Object.freeze([0, 0, 1, 1]);
const RADIUS_KEYS = Object.freeze(['topLeft', 'topRight', 'bottomRight', 'bottomLeft']);
const RADIUS_ALIASES = Object.freeze(['tl', 'tr', 'br', 'bl']);
const COMPOSITE_DIRECT_COPY_KEYS = Object.freeze(['sourceBounds', 'sourceWidth', 'sourceHeight', 'targetOriginX', 'targetOriginY']);
const COMPOSITE_PASSTHROUGH_KEYS = Object.freeze(['earlyRelease', 'levels', 'algorithm']);
const PRESENT_CALL_COPY_KEYS = Object.freeze(['levels', 'algorithm', 'targetViewport', 'targetOriginX', 'targetOriginY', 'sourceBounds', 'sourceWidth', 'sourceHeight']);
const IDENTITY_PROBE_KEYS = Object.freeze([
  'role', 'kind', 'itemIndex', 'filterState', 'filter', 'steps', 'functions', 'color',
  'alpha', 'filterAlpha', 'blur', 'blurPx', 'extra', 'unsupported', 'supported',
  'truncated', 'shadow', 'shadows', 'backdropBlur', 'backdropFilter', 'backdrop',
  'needsBackdrop', 'needsOffscreenPass', 'textureRef', 'texture', 'uvRect', 'uv',
  'matrix', 'clipRect', 'clip', 'radius',
]);
const SHADOW_DX_KEYS = Object.freeze(['offsetX', 'dx', 'x']);
const SHADOW_DY_KEYS = Object.freeze(['offsetY', 'dy', 'y']);
const SHADOW_BLUR_KEYS = Object.freeze(['blur', 'blurRadius']);
const SHADOW_COLOR_KEYS = Object.freeze(['color', 'shadowColor']);
const EMPTY_READONLY_LIST = Object.freeze([]);

export { isIdentityFilterDescriptor, isIdentityFilterPlan };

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

// WebGL constants are fixed for a context, but mock objects in tests are often
// mutable plain objects whose constants change between calls. Cache a key only
// when the descriptor on the context (or its prototype chain) proves it is an
// immutable non-configurable data property; mutable mocks keep reading gl[key]
// on every call (split constant vs direct-read sentinel per key).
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
  if (table === undefined) {
    table = Object.create(null);
    GL_ENUM_CACHE.set(gl, table);
  } else {
    const cached = table[key];
    if (cached !== undefined) {
      if (cached !== GL_ENUM_DIRECT) return cached;
      return readEnumDirectly(gl, key);
    }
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
  if (!gl) return undefined;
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

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isArrayLike4(value) {
  return (Array.isArray(value) || ArrayBuffer.isView(value)) && value.length >= 4;
}

function clamp01(value) {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

const READ_THREW_VALUE = Symbol('filter-exec.safeGet');
let lastSafeGetError = null;

function safeGet(obj, key) {
  try {
    return obj != null ? obj[key] : undefined;
  } catch (err) {
    lastSafeGetError = err;
    return READ_THREW_VALUE;
  }
}

function invalidItemFromCaught(label, what, err, item) {
  return fail(
    ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
    `${label}: ${what} could not be read: ${err && err.message ? err.message : String(err)}`,
    { item },
    err,
    RangeError,
  );
}

function requireItemField(item, key, label) {
  const value = safeGet(item, key);
  if (value === READ_THREW_VALUE) throw invalidItemFromCaught(label, `item field '${key}'`, lastSafeGetError, item);
  return value;
}

function mergedClipRectForItem(item, globalClip, itemIndex) {
  const label = `item[${itemIndex}]`;
  const ownClip = safeGet(item, 'clipRect');
  if (ownClip === READ_THREW_VALUE) throw invalidItemFromCaught(label, "item field 'clipRect'", lastSafeGetError, item);
  let clipRaw = ownClip;
  if (clipRaw === undefined) {
    clipRaw = safeGet(item, 'clip');
    if (clipRaw === READ_THREW_VALUE) throw invalidItemFromCaught(label, "item field 'clip'", lastSafeGetError, item);
  }
  const own = parseClipRect(clipRaw, `${label}.clipRect`);
  const mergedCss = own ? intersectRects(own, globalClip) : globalClip;
  return mergedCss.slice();
}

function collectionLengthOrThrow(collection, label) {
  const rawLen = safeGet(collection, 'length');
  if (rawLen === READ_THREW_VALUE) {
    const err = lastSafeGetError;
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: drop-shadow collection could not be read: ${err && err.message ? err.message : String(err)}`,
      { shadow: collection },
      err,
      RangeError,
    );
  }
  const lenNum = Number(rawLen);
  if (!Number.isFinite(lenNum) || lenNum < 0) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: drop-shadow collection length must be finite, got ${String(rawLen)}`,
      { shadow: collection },
      undefined,
      RangeError,
    );
  }
  return Math.floor(lenNum);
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
  const detailObj = details && typeof details === 'object' ? { ...details } : {};
  const field = typeof detailObj.stage === 'string' && detailObj.stage.length > 0
    ? detailObj.stage
    : (typeof detailObj.phase === 'string' && detailObj.phase.length > 0 ? detailObj.phase : 'ElementFilterPassError');
  const index = Number.isInteger(detailObj.failedItemIndex) ? detailObj.failedItemIndex : null;
  const err = new RenderContractError([{
    index,
    nodeId: typeof detailObj.nodeId === 'number' || typeof detailObj.nodeId === 'string' ? detailObj.nodeId : null,
    field,
    reason: String(message),
    valueSummary: code,
  }], 1);
  // Preserve the structured pass-error surface while staying an instance of RenderContractError.
  err.name = 'ElementFilterPassError';
  err.message = String(message);
  err.code = code;
  err.details = detailObj;
  for (const [key, value] of Object.entries(detailObj)) {
    if (err[key] === undefined) err[key] = value;
  }
  if (cause !== undefined) err.cause = cause;
  if (Ctor && Ctor !== Error && err instanceof Ctor === false) {
    // Keep constructor compatibility for callers passing TypeError/RangeError.
    try { Object.setPrototypeOf(err, Ctor.prototype); } catch { /* keep RenderContractError */ }
    // Restore RenderContractError identity fields after prototype swap.
    err.name = 'ElementFilterPassError';
    err.code = code;
    err.details = detailObj;
    if (cause !== undefined) err.cause = cause;
  }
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

// M36: tracked entry-state read (see backdrop-blur-pass.mjs snapshotGLState);
// FILTER_CAP_NAMES adds CULL_FACE, which this pass snapshots and restores.
function snapshotGLState(gl) {
  return snapshotTrackedGLState(gl, { capNames: FILTER_CAP_NAMES });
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
  for (let i = 0; i < FILTER_CAP_NAMES.length; i += 1) {
    const key = FILTER_CAP_NAMES[i];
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
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) {
    throw fail(
      code,
      `${label}: rect components must be finite with width/height >= 0, got [${x}, ${y}, ${w}, ${h}]`,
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

function resolveDprAndScales(callOpts, factoryOpts, viewportOverride, hasViewportOverride = false) {
  const callViewport = hasViewportOverride ? viewportOverride : callOpts.viewport;
  const vp = callViewport && typeof callViewport === 'object' && !Array.isArray(callViewport)
    ? callViewport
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

  const raw = readTrackedViewport(gl);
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

// Allocation-free safe field read: READ_THREW marks a throwing getter without
// allocating a result wrapper per read.
const READ_THREW = Object.freeze({});
// geo.mask is always an inset shape whose fields are finite numbers (built by
// computeFilterRegion), so structural cloning is identical to JSON round-trip.
function verticalRadiiEqual(verticalRadii, radii) {
  for (let i = 0; i < verticalRadii.length; i += 1) {
    if (verticalRadii[i] !== radii[i]) return false;
  }
  return true;
}

function cloneFilterGeoMask(mask) {
  if (!mask) return null;
  const round = mask.round;
  return {
    type: 'inset',
    rect: [mask.rect[0], mask.rect[1], mask.rect[2], mask.rect[3]],
    round: round ? {
      radii: [round.radii[0], round.radii[1], round.radii[2], round.radii[3]],
      verticalRadii: round.verticalRadii
        ? [round.verticalRadii[0], round.verticalRadii[1], round.verticalRadii[2], round.verticalRadii[3]]
        : null,
    } : null,
  };
}

function readFieldOrThrew(obj, key) {
  try {
    return obj[key];
  } catch {
    return READ_THREW;
  }
}

export function isElementFilterItem(item) {
  try {
    if (!item || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return false;
    const role = readFieldOrThrew(item, 'role');
    if (role === READ_THREW) return true;
    const kind = readFieldOrThrew(item, 'kind');
    if (kind === READ_THREW) return true;
    // Bare `plan.filters` mirrors carry no role/kind — only the mirror marker
    // fields M851 emits ({ nodeId, itemIndex, bounds/rect, filterAlpha, ... }).
    if (role === undefined && kind === undefined) {
      const itemIndex = readFieldOrThrew(item, 'itemIndex');
      const filterAlpha = readFieldOrThrew(item, 'filterAlpha');
      const needsOffscreen = readFieldOrThrew(item, 'needsOffscreenPass');
      const bounds = readFieldOrThrew(item, 'bounds');
      const rect = readFieldOrThrew(item, 'rect');
      if (itemIndex === READ_THREW || filterAlpha === READ_THREW || needsOffscreen === READ_THREW
        || bounds === READ_THREW || rect === READ_THREW) return false;
      if (Number.isInteger(itemIndex)
        && (filterAlpha !== undefined || needsOffscreen !== undefined)
        && (bounds !== undefined || rect !== undefined)) return true;
    }
    if (role === 'filter' || role === 'FILTER_FILTER') {
      const filterState = readFieldOrThrew(item, 'filterState');
      if (filterState === READ_THREW) return true;
      if (filterState && typeof filterState === 'object') return true;
      const state = readFieldOrThrew(item, 'filter');
      if (state === READ_THREW) return true;
      if (state && typeof state === 'object' && !Array.isArray(state)) {
        const stateSteps = readFieldOrThrew(state, 'steps');
        const stateState = readFieldOrThrew(state, 'state');
        if (stateSteps !== READ_THREW && Array.isArray(stateSteps)) return true;
        if (stateState !== READ_THREW && stateState !== undefined) return true;
      }
      const steps = readFieldOrThrew(item, 'steps');
      if (steps !== READ_THREW && Array.isArray(steps)) return true;
      const itemIndex = readFieldOrThrew(item, 'itemIndex');
      const filterAlpha = readFieldOrThrew(item, 'filterAlpha');
      const needsOffscreen = readFieldOrThrew(item, 'needsOffscreenPass');
      if (itemIndex !== READ_THREW && filterAlpha !== READ_THREW && needsOffscreen !== READ_THREW
        && itemIndex !== undefined && (filterAlpha !== undefined || needsOffscreen !== undefined)) return true;
      return kind === LAYER_QUAD_KIND || kind === undefined || kind === null;
    }
    if (kind !== undefined && kind !== null) {
      return kind === 'filter' || kind === 'FILTER' || kind === 'element-filter';
    }
    return false;
  } catch {
    return false;
  }
}

function readFieldThrow(label, what, item) {
  throw invalidItemFromCaught(label, what, lastSafeGetError, item);
}

function itemRawBounds(item) {
  const bounds = safeGet(item, 'bounds');
  if (bounds === READ_THREW_VALUE) readFieldThrow('item', "item field 'bounds'", item);
  if (bounds !== undefined && bounds !== null) return bounds;
  const rect = safeGet(item, 'rect');
  if (rect === READ_THREW_VALUE) readFieldThrow('item', "item field 'rect'", item);
  if (rect !== undefined && rect !== null) return rect;
  const x = safeGet(item, 'x');
  if (x === READ_THREW_VALUE) readFieldThrow('item', "item field 'x'", item);
  const left = safeGet(item, 'left');
  if (left === READ_THREW_VALUE) readFieldThrow('item', "item field 'left'", item);
  const y = safeGet(item, 'y');
  if (y === READ_THREW_VALUE) readFieldThrow('item', "item field 'y'", item);
  const top = safeGet(item, 'top');
  if (top === READ_THREW_VALUE) readFieldThrow('item', "item field 'top'", item);
  const width = safeGet(item, 'width');
  if (width === READ_THREW_VALUE) readFieldThrow('item', "item field 'width'", item);
  const w = safeGet(item, 'w');
  if (w === READ_THREW_VALUE) readFieldThrow('item', "item field 'w'", item);
  const height = safeGet(item, 'height');
  if (height === READ_THREW_VALUE) readFieldThrow('item', "item field 'height'", item);
  const h = safeGet(item, 'h');
  if (h === READ_THREW_VALUE) readFieldThrow('item', "item field 'h'", item);
  return {
    x: x !== undefined ? x : left,
    y: y !== undefined ? y : top,
    width: width !== undefined ? width : w,
    height: height !== undefined ? height : h,
  };
}

function unwrapFilterList(list) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const value = entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry;
    if (value) out.push(value);
  }
  return out;
}

function filterTruthyList(list) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const value = list[i];
    if (value) out.push(value);
  }
  return out;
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
    return unwrapFilterList(fromCall);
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
    return unwrapFilterList(ctxItems);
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
    return filterTruthyList(ctxFilters);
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
    if (isElementFilterItem(input)) {
      const b = safeGet(input, 'bounds');
      const r = safeGet(input, 'rect');
      if ((b !== READ_THREW_VALUE && b !== undefined) || (r !== READ_THREW_VALUE && r !== undefined)) {
        const vp = safeGet(input, 'viewport');
        return { list: [input], viewport: vp !== READ_THREW_VALUE ? vp : undefined };
      }
      if (b === READ_THREW_VALUE || r === READ_THREW_VALUE) return { list: [input], viewport: undefined };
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

function clampRadiusValue(v, maxR, w, h, width, height) {
  if (!Number.isFinite(w) || !Number.isFinite(h)) {
    throw new RangeError(`normalizeRadii: width/height must be finite, got ${String(width)}x${String(height)}`);
  }
  if (v === undefined || v === null) return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) {
    throw new RangeError(`normalizeRadii: radius must be finite, got ${String(v)}`);
  }
  return Math.max(0, Math.min(maxR, n));
}

function parseRadiiTarget(rawRadius, width, height, scale) {
  if (rawRadius === undefined || rawRadius === null) return [0, 0, 0, 0];
  const value = rawRadius;
  const w = Number(width);
  const h = Number(height);
  const maxR = Math.max(0, Math.min(w, h) / 2);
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
    const r = clampRadiusValue(Math.max(0, n) * scale, maxR, w, h, width, height);
    return [r, r, r, r];
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length >= 1 && value.length <= 4) {
      const len = value.length;
      const v0 = value[0];
      let s0 = Number(v0);
      if (!Number.isFinite(s0)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `radius[0] must be finite, got ${String(v0)}`,
          { radius: Array.from(value) },
          undefined,
          RangeError,
        );
      }
      s0 = Math.max(0, s0) * scale;
      if (len === 1) {
        const r = clampRadiusValue(s0, maxR, w, h, width, height);
        return [r, r, r, r];
      }
      const v1 = value[1];
      let s1 = Number(v1);
      if (!Number.isFinite(s1)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `radius[1] must be finite, got ${String(v1)}`,
          { radius: Array.from(value) },
          undefined,
          RangeError,
        );
      }
      s1 = Math.max(0, s1) * scale;
      if (len === 2) {
        const a = clampRadiusValue(s0, maxR, w, h, width, height);
        const b = clampRadiusValue(s1, maxR, w, h, width, height);
        return [a, b, a, b];
      }
      const v2 = value[2];
      let s2 = Number(v2);
      if (!Number.isFinite(s2)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `radius[2] must be finite, got ${String(v2)}`,
          { radius: Array.from(value) },
          undefined,
          RangeError,
        );
      }
      s2 = Math.max(0, s2) * scale;
      if (len === 3) {
        const a = clampRadiusValue(s0, maxR, w, h, width, height);
        const b = clampRadiusValue(s1, maxR, w, h, width, height);
        const c = clampRadiusValue(s2, maxR, w, h, width, height);
        return [a, b, c, b];
      }
      const v3 = value[3];
      let s3 = Number(v3);
      if (!Number.isFinite(s3)) {
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `radius[3] must be finite, got ${String(v3)}`,
          { radius: Array.from(value) },
          undefined,
          RangeError,
        );
      }
      s3 = Math.max(0, s3) * scale;
      return [
        clampRadiusValue(s0, maxR, w, h, width, height),
        clampRadiusValue(s1, maxR, w, h, width, height),
        clampRadiusValue(s2, maxR, w, h, width, height),
        clampRadiusValue(s3, maxR, w, h, width, height),
      ];
    }
  }
  if (typeof value === 'object') {
    const key0 = RADIUS_KEYS[0];
    const raw0 = value[key0] !== undefined ? value[key0] : value[RADIUS_ALIASES[0]];
    const n0 = Number(raw0);
    if (!Number.isFinite(n0)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `radius.${key0} must be finite, got ${String(raw0)}`,
        { radius: rawRadius },
        undefined,
        RangeError,
      );
    }
    const key1 = RADIUS_KEYS[1];
    const raw1 = value[key1] !== undefined ? value[key1] : value[RADIUS_ALIASES[1]];
    const n1 = Number(raw1);
    if (!Number.isFinite(n1)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `radius.${key1} must be finite, got ${String(raw1)}`,
        { radius: rawRadius },
        undefined,
        RangeError,
      );
    }
    const key2 = RADIUS_KEYS[2];
    const raw2 = value[key2] !== undefined ? value[key2] : value[RADIUS_ALIASES[2]];
    const n2 = Number(raw2);
    if (!Number.isFinite(n2)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `radius.${key2} must be finite, got ${String(raw2)}`,
        { radius: rawRadius },
        undefined,
        RangeError,
      );
    }
    const key3 = RADIUS_KEYS[3];
    const raw3 = value[key3] !== undefined ? value[key3] : value[RADIUS_ALIASES[3]];
    const n3 = Number(raw3);
    if (!Number.isFinite(n3)) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `radius.${key3} must be finite, got ${String(raw3)}`,
        { radius: rawRadius },
        undefined,
        RangeError,
      );
    }
    return [
      clampRadiusValue(Math.max(0, n0) * scale, maxR, w, h, width, height),
      clampRadiusValue(Math.max(0, n1) * scale, maxR, w, h, width, height),
      clampRadiusValue(Math.max(0, n2) * scale, maxR, w, h, width, height),
      clampRadiusValue(Math.max(0, n3) * scale, maxR, w, h, width, height),
    ];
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
  let raw = safeGet(item, 'opacity');
  if (raw === READ_THREW_VALUE) readFieldThrow(label, "item field 'opacity'", item);
  if (raw === undefined || raw === null) {
    const color = safeGet(item, 'color');
    if (color === READ_THREW_VALUE) readFieldThrow(label, "item field 'color'", item);
    if (color && (Array.isArray(color) || ArrayBuffer.isView(color))) {
      const len = safeGet(color, 'length');
      if (len === READ_THREW_VALUE) readFieldThrow(label, "item color field 'length'", item);
      let alpha;
      if (Number(len) >= 4) {
        alpha = safeGet(color, 3);
        if (alpha === READ_THREW_VALUE) readFieldThrow(label, "item color field '[3]'", item);
      }
      raw = alpha !== undefined ? alpha : 1;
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

// M141: drop-shadow color strings are parsed kernel-only through the shared
// value-core helper (`air_style_value_parse_color` via
// `parseColorStringViaValueCore`). The old 20-entry JS named-color table and
// the hand-written rgba()/hex parsers are deleted; an unbound provider or
// kernel fault throws `ValueCoreAdapterError` and never falls back to JS.
function parseColorToken(token) {
  if (typeof token !== 'string') return null;
  const t = token.trim();
  if (t === '') return null;
  return parseColorStringViaValueCore(t);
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
    dx = strictNum(readShadowAliasField(value, SHADOW_DX_KEYS, undefined, label));
    dy = strictNum(readShadowAliasField(value, SHADOW_DY_KEYS, undefined, label));
    blur = strictNum(readShadowAliasField(value, SHADOW_BLUR_KEYS, 0, label));
    if (Number.isNaN(dx)) dx = 0;
    if (Number.isNaN(dy)) dy = 0;
    if (Number.isNaN(blur)) blur = 0;
    colorRaw = readShadowAliasField(value, SHADOW_COLOR_KEYS, undefined, label);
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

function parseShadowValueForItem(value, label, item) {
  try {
    return parseShadowValue(value, label);
  } catch (err) {
    if (err instanceof ValueCoreAdapterError) throw err;
    if (err && typeof err === 'object' && err.code === ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM) throw err;
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
      `${label}: invalid drop-shadow: ${err && err.message ? err.message : String(err)}`,
      { item },
      err,
      RangeError,
    );
  }
}

function readShadowAliasField(value, keys, fallback, label) {
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const fieldValue = safeGet(value, key);
    if (fieldValue === READ_THREW_VALUE) {
      const err = lastSafeGetError;
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: drop-shadow field '${key}' could not be read: ${err && err.message ? err.message : String(err)}`,
        { shadow: value },
        err,
        RangeError,
      );
    }
    if (fieldValue !== undefined) return fieldValue;
  }
  return fallback;
}

function transformRectAabb(rect, matrix) {
  const a = matrix[0];
  const b = matrix[1];
  const c = matrix[2];
  const d = matrix[3];
  const tx = matrix[4];
  const ty = matrix[5];
  const rx = rect[0];
  const ry = rect[1];
  const rw = rect[2];
  const rh = rect[3];
  if (a === 1 && b === 0 && c === 0 && d === 1 && tx === 0 && ty === 0) return [rx, ry, rw, rh];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < 4; i += 1) {
    const px = rx + (i & 1) * rw;
    const py = ry + (i >> 1) * rh;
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

function hasDeclaredFilterSeats(item, label, seatCache = null) {
  const entryFor = (key) => {
    if (seatCache && seatCache.has(key)) return seatCache.get(key);
    const res = requireItemField(item, key, label);
    if (seatCache) seatCache.set(key, res);
    return res;
  };
  const filterState = entryFor('filterState');
  if (filterState && typeof filterState === 'object') return true;
  const filter = entryFor('filter');
  if (filter && typeof filter === 'object') return true;
  if (Array.isArray(filter)) return true;
  if (typeof filter === 'string') return true;
  if (Array.isArray(entryFor('steps'))) return true;
  return false;
}

function guardedIdentityFilterPlan(item, label) {
  for (let i = 0; i < IDENTITY_PROBE_KEYS.length; i += 1) {
    const key = IDENTITY_PROBE_KEYS[i];
    const value = safeGet(item, key);
    if (value === READ_THREW_VALUE) readFieldThrow(label, `item field '${key}'`, item);
  }
  return isIdentityFilterPlan(item);
}

function numericFieldOf(owner, key, label, item) {
  const value = safeGet(owner, key);
  if (value === READ_THREW_VALUE) {
    throw invalidItemFromCaught(label, `field '${key}'`, lastSafeGetError, item);
  }
  return value;
}

function extraBlurOf(owner, label, item) {
  const extra = safeGet(owner, 'extra');
  if (extra === READ_THREW_VALUE) throw invalidItemFromCaught(label, "field 'extra'", lastSafeGetError, item);
  if (!extra) return undefined;
  const first = safeGet(extra, 0);
  if (first === READ_THREW_VALUE) throw invalidItemFromCaught(label, "extra field '[0]'", lastSafeGetError, item);
  if (first === undefined || first === null) return undefined;
  const n = Number(first);
  return Number.isFinite(n) ? n : undefined;
}

function itemBlurPxOf(item, label) {
  const blur = numericFieldOf(item, 'blur', label, item);
  if (typeof blur === 'number' && Number.isFinite(blur)) return blur;
  const blurPx = numericFieldOf(item, 'blurPx', label, item);
  if (typeof blurPx === 'number' && Number.isFinite(blurPx)) return blurPx;
  return extraBlurOf(item, label, item);
}

function itemFilterAlphaOf(item, label) {
  const filterAlpha = numericFieldOf(item, 'filterAlpha', label, item);
  if (typeof filterAlpha === 'number' && Number.isFinite(filterAlpha)) return filterAlpha;
  const alpha = numericFieldOf(item, 'alpha', label, item);
  if (typeof alpha === 'number' && Number.isFinite(alpha)) return alpha;
  return undefined;
}

function sameValueZero(a, b) {
  return a === b || (a !== a && b !== b);
}

function listHasEntry(list, value) {
  for (let i = 0; i < list.length; i += 1) {
    if (sameValueZero(list[i], value)) return true;
  }
  return false;
}

function listHasOtherThan(list, allowed) {
  for (let i = 0; i < list.length; i += 1) {
    if (!sameValueZero(list[i], allowed)) return true;
  }
  return false;
}

function listAllEqual(list, expected) {
  if (list.length === 0) return false;
  for (let i = 0; i < list.length; i += 1) {
    if (!sameValueZero(list[i], expected)) return false;
  }
  return true;
}

function pushUniqueEntries(target, source) {
  for (let i = 0; i < source.length; i += 1) {
    const entry = source[i];
    if (!listHasEntry(target, entry)) target.push(entry);
  }
}

function hasNonIdentityColorStep(groupFilter) {
  if (!groupFilter || !(groupFilter.stepCount > 0)) return false;
  const steps = groupFilter.steps;
  for (let i = 0; i < steps.length; i += 1) {
    const s = steps[i];
    if (!isIdentityColorMatrix(s.matrix, s.offset)) return true;
  }
  return false;
}

function allColorStepsIdentity(groupFilter) {
  if (!groupFilter || groupFilter.alpha !== 1 || !(groupFilter.blurPx <= 0) || !Array.isArray(groupFilter.steps)) {
    return groupFilter === null;
  }
  const steps = groupFilter.steps;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!isIdentityColorMatrix(step.matrix, step.offset)) return false;
  }
  return true;
}

function resolveItemFilter(item, label) {
  const filterStateSeat = requireItemField(item, 'filterState', label);
  const filterSeat = requireItemField(item, 'filter', label);
  const stepsSeat = requireItemField(item, 'steps', label);
  let source = null;
  if (filterStateSeat && typeof filterStateSeat === 'object') {
    source = filterStateSeat;
  } else if (filterSeat && typeof filterSeat === 'object' && !Array.isArray(filterSeat)) {
    const nestedState = safeGet(filterSeat, 'state');
    if (nestedState === READ_THREW_VALUE) throw invalidItemFromCaught(label, "filter field 'state'", lastSafeGetError, item);
    source = nestedState && typeof nestedState === 'object' ? nestedState : filterSeat;
  } else if (Array.isArray(filterSeat)) {
    source = filterSeat;
  } else if (Array.isArray(stepsSeat)) {
    source = item;
  } else if (typeof filterSeat === 'string') {
    source = filterSeat;
  }
  let functions = null;
  let blurPxRaw = 0;
  let alphaRaw = 1;
  let unsupported = [];
  let supported = true;
  let parsedStringState = null;
  if (source !== null) {
    const sourceFunctions = typeof source === 'object' && source !== null && !Array.isArray(source) ? safeGet(source, 'functions') : undefined;
    const sourceSteps = typeof source === 'object' && source !== null && !Array.isArray(source) ? safeGet(source, 'steps') : undefined;
    // M1454: a string `filter` seat is parsed through canonical buildFilterState
    // so its functions (blur/drop-shadow records), alpha, blurPx and
    // unsupported classification are all available to the pass, not just the
    // colour steps resolved later by normalizeGroupFilter.
    let state;
    if (typeof source === 'string') {
      parsedStringState = buildFilterState(source);
      state = parsedStringState;
    } else if (source && typeof source === 'object' && !Array.isArray(source)
      && !Array.isArray(sourceFunctions) && !Array.isArray(sourceSteps)) {
      state = buildFilterState(source);
    } else {
      state = source;
    }
    const stateFunctions = safeGet(state, 'functions');
    if (stateFunctions === READ_THREW_VALUE) throw invalidItemFromCaught(label, "state field 'functions'", lastSafeGetError, item);
    if (Array.isArray(stateFunctions)) functions = stateFunctions;
    const stateBlurPx = numericFieldOf(state, 'blurPx', label, item);
    if (typeof stateBlurPx === 'number' && Number.isFinite(stateBlurPx)) blurPxRaw = stateBlurPx;
    else if (typeof numericFieldOf(state, 'blur', label, item) === 'number' && Number.isFinite(numericFieldOf(state, 'blur', label, item))) blurPxRaw = numericFieldOf(state, 'blur', label, item);
    else {
      const fallback = itemBlurPxOf(item, label);
      if (fallback !== undefined) blurPxRaw = fallback;
    }
    const stateAlpha = numericFieldOf(state, 'alpha', label, item);
    if (typeof stateAlpha === 'number' && Number.isFinite(stateAlpha)) alphaRaw = stateAlpha;
    else if (typeof numericFieldOf(state, 'filterAlpha', label, item) === 'number' && Number.isFinite(numericFieldOf(state, 'filterAlpha', label, item))) alphaRaw = numericFieldOf(state, 'filterAlpha', label, item);
    else {
      const fallback = itemFilterAlphaOf(item, label);
      if (fallback !== undefined) alphaRaw = fallback;
    }
    const stateUnsupported = safeGet(state, 'unsupported');
    if (stateUnsupported === READ_THREW_VALUE) throw invalidItemFromCaught(label, "state field 'unsupported'", lastSafeGetError, item);
    if (Array.isArray(stateUnsupported)) unsupported = stateUnsupported.slice();
    const stateSupported = numericFieldOf(state, 'supported', label, item);
    if (stateSupported !== undefined) supported = stateSupported !== false;
  } else {
    const fa = itemFilterAlphaOf(item, label);
    if (fa !== undefined) alphaRaw = fa;
    const bl = itemBlurPxOf(item, label);
    if (bl !== undefined) blurPxRaw = bl;
    // M872 P2-B: bare `plan.filters` mirrors self-declare support. Seed the
    // classification from the mirror fields so a mirror that declares itself
    // unsupported (e.g. mixed url()+brightness chains, or chain>8) is skipped
    // fail-closed by the shared blocked check below instead of blur-
    // compositing as identity.
    const itemUnsupported = safeGet(item, 'unsupported');
    if (itemUnsupported === READ_THREW_VALUE) throw invalidItemFromCaught(label, "item field 'unsupported'", lastSafeGetError, item);
    if (Array.isArray(itemUnsupported)) unsupported = itemUnsupported.slice();
    const itemSupported = numericFieldOf(item, 'supported', label, item);
    if (typeof itemSupported === 'boolean') supported = itemSupported;
    else if (itemSupported !== undefined) supported = itemSupported !== false;
  }
  const fnList = functions !== null ? functions : EMPTY_READONLY_LIST;
  let blurPx = blurPxRaw > 0 ? blurPxRaw : 0;
  for (let fi = 0; fi < fnList.length; fi += 1) {
    const fn = fnList[fi];
    if (!fn || typeof fn !== 'object') continue;
    const nameValue = safeGet(fn, 'name');
    if (nameValue === READ_THREW_VALUE) {
      const err = lastSafeGetError;
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: filter function field 'name' could not be read: ${err && err.message ? err.message : String(err)}`,
        { item },
        err,
        RangeError,
      );
    }
    if (nameValue === 'blur' && blurPx <= 0) {
      const value = safeGet(fn, 'value');
      if (value !== READ_THREW_VALUE && typeof value === 'number' && value > 0) {
        blurPx = value;
      }
    }
  }
  const shadows = [];
  for (let fi = 0; fi < fnList.length; fi += 1) {
    const fn = fnList[fi];
    if (!fn || typeof fn !== 'object') continue;
    const nameValue = safeGet(fn, 'name');
    if (nameValue === READ_THREW_VALUE) {
      const err = lastSafeGetError;
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: filter function field 'name' could not be read: ${err && err.message ? err.message : String(err)}`,
        { item },
        err,
        RangeError,
      );
    }
    if (nameValue !== 'drop-shadow') continue;
    const value = safeGet(fn, 'value');
    if (value === READ_THREW_VALUE) {
      const err = lastSafeGetError;
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: drop-shadow field 'value' could not be read: ${err && err.message ? err.message : String(err)}`,
        { item },
        err,
        RangeError,
      );
    }
    shadows.push(parseShadowValueForItem(value, label, item));
  }
  if (Array.isArray(filterSeat)) {
    const chain = filterSeat;
    const chainLen = collectionLengthOrThrow(chain, label);
    for (let i = 0; i < chainLen; i += 1) {
      const entry = safeGet(chain, i);
      if (entry === READ_THREW_VALUE) {
        const err = lastSafeGetError;
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `${label}: filter chain entry ${i} could not be read: ${err && err.message ? err.message : String(err)}`,
          { item },
          err,
          RangeError,
        );
      }
      if (!entry || typeof entry !== 'object') continue;
      const typeValue = safeGet(entry, 'type');
      if (typeValue === READ_THREW_VALUE) {
        const err = lastSafeGetError;
        throw fail(
          ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
          `${label}: filter chain entry ${i} field 'type' could not be read: ${err && err.message ? err.message : String(err)}`,
          { item },
          err,
          RangeError,
        );
      }
      const type = typeof typeValue === 'string' ? typeValue.trim().toLowerCase() : '';
      if (type === 'drop-shadow' || type === 'drop_shadow' || type === 'dropshadow') {
        shadows.push(parseShadowValueForItem(entry, label, item));
      }
    }
  }
  // M958-r2 (P1): every declared filter seat must agree on fail-closed
  // classification. The normalizer below refuses unsupported/truncated chains
  // by throwing; that refusal is only converted into the structured per-item
  // skip when the classification seeded from the declared state supports it.
  // Seeding `unsupported`/`supported` from ALL seats (item.filterState, the
  // item.filter object alias, a bare mirror's self-declaration, and a CSS
  // string `filter` parsed via buildFilterState) closes the hole where a
  // string-form `url(...)` item had no seeded evidence, ran the full
  // offscreen path pre-M958, and became an identity pass-through post-M958.
  // `blocked` is then guaranteed to fire for any classification refusal, and
  // `identity` (checked after `blocked`) can never approve it.
  let declaredSeats = null;
  if (filterStateSeat && typeof filterStateSeat === 'object') {
    declaredSeats = [filterStateSeat];
  }
  if (filterSeat && typeof filterSeat === 'object' && !Array.isArray(filterSeat)) {
    const nested = safeGet(filterSeat, 'state');
    if (nested === READ_THREW_VALUE) throw invalidItemFromCaught(label, "filter field 'state'", lastSafeGetError, item);
    if (declaredSeats === null) declaredSeats = [];
    declaredSeats.push(nested && typeof nested === 'object' ? nested : filterSeat);
  }
  if (typeof filterSeat === 'string') {
    if (parsedStringState) {
      if (declaredSeats === null) declaredSeats = [];
      declaredSeats.push(parsedStringState);
    } else {
      try {
        const built = buildFilterState(filterSeat);
        if (declaredSeats === null) declaredSeats = [];
        declaredSeats.push(built);
      } catch {
        // A throwing parse of a declared string filter will surface through the
        // normalizer below as a hard INVALID_ITEM; keep the structured seats.
      }
    }
  }
  let refusalBlocked = false;
  if (declaredSeats !== null) {
    for (let di = 0; di < declaredSeats.length; di += 1) {
      const seat = declaredSeats[di];
      if (!seat || typeof seat !== 'object') continue;
      const seatUnsupported = safeGet(seat, 'unsupported');
      if (seatUnsupported === READ_THREW_VALUE) throw invalidItemFromCaught(label, "seat field 'unsupported'", lastSafeGetError, item);
      if (Array.isArray(seatUnsupported)) {
        pushUniqueEntries(unsupported, seatUnsupported);
      }
      const seatSupported = safeGet(seat, 'supported');
      if (seatSupported === READ_THREW_VALUE) throw invalidItemFromCaught(label, "seat field 'supported'", lastSafeGetError, item);
      if (seatSupported !== undefined && seatSupported === false) supported = false;
      const seatTruncated = safeGet(seat, 'truncated');
      if (seatTruncated === READ_THREW_VALUE) throw invalidItemFromCaught(label, "seat field 'truncated'", lastSafeGetError, item);
      if (seatTruncated === true && !listHasEntry(unsupported, `chain>${FILTER_MAX_OPS}`)) {
        unsupported.push(`chain>${FILTER_MAX_OPS}`);
      }
    }
  }
  {
    const itemUnsupported = safeGet(item, 'unsupported');
    if (itemUnsupported === READ_THREW_VALUE) throw invalidItemFromCaught(label, "item field 'unsupported'", lastSafeGetError, item);
    if (Array.isArray(itemUnsupported)) {
      pushUniqueEntries(unsupported, itemUnsupported);
    }
    const itemSupported = safeGet(item, 'supported');
    if (itemSupported === READ_THREW_VALUE) throw invalidItemFromCaught(label, "item field 'supported'", lastSafeGetError, item);
    if (itemSupported !== undefined && itemSupported === false) supported = false;
  }

  let groupFilter = null;
  let normalizeError = null;
  try {
    groupFilter = normalizeGroupFilter(parsedStringState !== null
      ? parsedStringState
      : (source !== null ? source : { alpha: alphaRaw, blurPx }));
  } catch (err) {
    normalizeError = err;
  }
  if (normalizeError) {
    if (normalizeError instanceof ValueCoreAdapterError) throw normalizeError;
    // P2-A: when the group-layer normalizer refused an unsupported/truncated
    // chain, convert the refusal into the pass's structured per-item skip
    // instead of a hard INVALID_ITEM failure. The blocked classification
    // below (seeded from every declared seat above) distinguishes
    // url/unknown vs chain-too-long and the drop-shadow-only exception, so
    // only genuinely malformed/hostile descriptors throw — and a refusal
    // with NO blocking classification is malformed, never a pass-through.
    const message = normalizeError && normalizeError.message ? normalizeError.message : String(normalizeError);
    const isUnsupportedRefusal = /unsupported filter function/.test(message);
    const isChainRefusal = /chain exceeds the 8-step/.test(message)
      || /exceed the group shader bound/.test(message);
    const isClassificationRefusal = isUnsupportedRefusal || isChainRefusal;
    if (!isClassificationRefusal) {
      throw fail(
        ELEMENT_FILTER_ERROR_CODES.INVALID_ITEM,
        `${label}: invalid filter descriptor: ${message}`,
        { item },
        normalizeError,
        normalizeError && normalizeError.name === 'TypeError' ? TypeError : RangeError,
      );
    }
    const onlyDropShadowUnsupportedSeeded = listAllEqual(unsupported, 'drop-shadow');
    const hasBlockingSeeded = listHasOtherThan(unsupported, 'drop-shadow')
      || listHasEntry(unsupported, `chain>${FILTER_MAX_OPS}`)
      || (supported === false && !onlyDropShadowUnsupportedSeeded);
    if (isUnsupportedRefusal && !hasBlockingSeeded) {
      // The normalizer refused a chain no declared seat classifies as
      // blocking (e.g. a string filter beside structured seats that declare
      // nothing): fail closed as a structured skip, never as pass-through.
      // Seeded seats above already include the parsed string state, so this
      // is the belt-and-suspenders branch; marking blocked here guarantees
      // `geo.skipped` with 'unsupported-filter' before any identity check.
      refusalBlocked = true;
      if (supported !== false) supported = false;
      if (!listHasEntry(unsupported, 'url')) unsupported.push('url');
    }
    if (isChainRefusal) {
      refusalBlocked = true;
      if (!listHasEntry(unsupported, `chain>${FILTER_MAX_OPS}`)) unsupported.push(`chain>${FILTER_MAX_OPS}`);
    }
  }
  const alpha = groupFilter ? groupFilter.alpha : clamp01(alphaRaw);
  const effectiveBlurPx = groupFilter && groupFilter.blurPx > 0 ? groupFilter.blurPx : blurPx;
  const hasColorSteps = hasNonIdentityColorStep(groupFilter);
  const unsupportedFilter = listHasEntry(unsupported, 'url');
  // M872 P2-2: fail-closed classification. `supported` from filters.mjs is
  // false for `url()`, unknown functions AND for `drop-shadow` (which this
  // pass DOES execute from geometry — see module header). The executor must
  // therefore distinguish: block when the descriptor says unsupported for
  // anything other than drop-shadow, or when `url()` is present; allow the
  // drop-shadow-only case through. Chains past the 8-step shader bound are
  // classified separately so the truncated steps never run silently.
  const onlyDropShadowUnsupported = listAllEqual(unsupported, 'drop-shadow');
  const hasBlockingUnsupported = listHasOtherThan(unsupported, 'drop-shadow');
  const chainTooLong = Boolean(
    (groupFilter && groupFilter.truncated)
    || listHasEntry(unsupported, `chain>${FILTER_MAX_OPS}`),
  );
  const blocked = hasBlockingUnsupported
    || unsupportedFilter
    || (supported === false && !onlyDropShadowUnsupported)
    || chainTooLong
    || refusalBlocked;
  // M958: exact identity filter predicate — fail-closed `blocked` is checked
  // FIRST so url()/unknown/chain>8 items never become identity pass-throughs.
  // Item-level offscreen flags (backdropBlur/backdropFilter/needsOffscreenPass
  // outside blur(0)) also disqualify identity.
  const colorStepsIdentity = allColorStepsIdentity(groupFilter);
  const identity = !blocked
    && !chainTooLong
    && shadows.length === 0
    && !(effectiveBlurPx > 0)
    && Number.isFinite(effectiveBlurPx)
    && alpha === 1
    && colorStepsIdentity
    // M958-r2: `isIdentityFilterPlan` is the pure helper gate (string
    // parsing, vacuity, item-form). For a bare mirror (no declared filter
    // seats — `source === null`) the helper's item-form guard must not veto
    // the pass's own degraded mirror path: mirrors carry no
    // texture/uv/matrix/colour by contract, and the conjunction above plus
    // the seeded `blocked` classification gate them. Any declared seat
    // (filterState / filter object / filter string / steps array) is always
    // gated by the helper.
    && (source === null ? (guardedIdentityFilterPlan(item, label), true) : guardedIdentityFilterPlan(item, label));
  return {
    groupFilter,
    shadows,
    blurPx: effectiveBlurPx,
    alpha,
    hasColorSteps,
    identity: Boolean(identity),
    unsupportedFilter,
    supported: supported && !unsupportedFilter,
    unsupported,
    chainTooLong,
    blocked: Boolean(blocked || chainTooLong),
  };
}

function blurReachCssValue(blurValue) {
  const b = Number.isFinite(blurValue) && blurValue > 0 ? blurValue : 0;
  if (b <= 0) return 2;
  const sigma = b / 2;
  const kernelRadius = Math.min(64, Math.ceil(sigma * 3));
  const kawaseFootprint = Math.ceil(b * 1.5);
  return Math.max(kernelRadius, kawaseFootprint) + 2;
}

function growExtentCss(extent, dx0, dy0, dx1, dy1) {
  const x0 = Math.min(extent[0], extent[0] + dx0);
  const y0 = Math.min(extent[1], extent[1] + dy0);
  const x1 = Math.max(extent[0] + extent[2], extent[0] + extent[2] + dx1);
  const y1 = Math.max(extent[1] + extent[3], extent[1] + extent[3] + dy1);
  extent[0] = x0;
  extent[1] = y0;
  extent[2] = x1 - x0;
  extent[3] = y1 - y0;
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
  const nodeId = safeGet(item, 'nodeId');
  if (nodeId === READ_THREW_VALUE) readFieldThrow('item', "item field 'nodeId'", item);
  const label = `item${nodeId !== undefined ? `(nodeId=${String(nodeId)})` : ''}`;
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
  const matrixRaw = safeGet(item, 'matrix');
  if (matrixRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'matrix'", item);
  if (matrixRaw !== undefined && matrixRaw !== null) {
    try {
      matrix = normalizeMatrix2D(matrixRaw);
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
  if (!Number.isFinite(contentCss[0]) || !Number.isFinite(contentCss[1]) || !Number.isFinite(contentCss[2]) || !Number.isFinite(contentCss[3])) {
    throw fail(
      ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS,
      `${label}: transformed content rect must be finite, got [${contentCss.join(', ')}]`,
      { item },
      undefined,
      RangeError,
    );
  }

  const blurCss = Math.max(0, filter.blurPx);

  const extentCss = contentCss.slice();
  if (blurCss > 0) {
    const reach = blurReachCssValue(blurCss);
    growExtentCss(extentCss, -reach, -reach, reach, reach);
  }
  const shadows = filter.shadows;
  for (let si = 0; si < shadows.length; si += 1) {
    const shadow = shadows[si];
    const reach = blurReachCssValue(shadow.blur);
    const sx0 = contentCss[0] + shadow.dx - reach;
    const sy0 = contentCss[1] + shadow.dy - reach;
    const sx1 = contentCss[0] + contentCss[2] + shadow.dx + reach;
    const sy1 = contentCss[1] + contentCss[3] + shadow.dy + reach;
    growExtentCss(extentCss, sx0 - extentCss[0], sy0 - extentCss[1],
      sx1 - (extentCss[0] + extentCss[2]), sy1 - (extentCss[1] + extentCss[3]));
  }

  const extentX = extentCss[0] * scale;
  const extentY = extentCss[1] * scale;
  const extentFloorX = Math.floor(extentX);
  const extentFloorY = Math.floor(extentY);
  const scaledExtent = [
    extentFloorX,
    extentFloorY,
    Math.ceil(extentX + extentCss[2] * scale) - extentFloorX,
    Math.ceil(extentY + extentCss[3] * scale) - extentFloorY,
  ];
  const contentX = contentCss[0] * scale;
  const contentY = contentCss[1] * scale;
  const contentFloorX = Math.floor(contentX);
  const contentFloorY = Math.floor(contentY);
  const scaledContent = [
    contentFloorX,
    contentFloorY,
    Math.ceil(contentX + contentCss[2] * scale) - contentFloorX,
    Math.ceil(contentY + contentCss[3] * scale) - contentFloorY,
  ];
  let region = scaledExtent.slice();
  const clipRectRaw = safeGet(item, 'clipRect');
  if (clipRectRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'clipRect'", item);
  const clipRaw = clipRectRaw !== undefined ? clipRectRaw : safeGet(item, 'clip');
  if (clipRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'clip'", item);
  const clipRectTarget = parseClipRect(clipRaw, `${label}.clipRect`);
  const clipIntersected = Boolean(clipRectTarget);
  if (clipRectTarget) {
    clipRectTarget[0] *= scale;
    clipRectTarget[1] *= scale;
    clipRectTarget[2] *= scale;
    clipRectTarget[3] *= scale;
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

  const hasViewportBox = Boolean(viewport) || (viewportWidth > 0 && viewportHeight > 0);
  if (hasViewportBox) {
    const vpRight = viewport ? viewport[2] : viewportWidth;
    const vpBottom = viewport ? viewport[3] : viewportHeight;
    const before = region;
    const vx0 = Math.max(before[0], 0);
    const vy0 = Math.max(before[1], 0);
    const vx1 = Math.min(before[0] + before[2], vpRight);
    const vy1 = Math.min(before[1] + before[3], vpBottom);
    const floorX = Math.floor(vx0);
    const floorY = Math.floor(vy0);
    region = [
      floorX,
      floorY,
      Math.ceil(vx0 + Math.max(0, vx1 - vx0)) - floorX,
      Math.ceil(vy0 + Math.max(0, vy1 - vy0)) - floorY,
    ];
    if (!reason && (region[2] <= 0 || region[3] <= 0 || before[2] <= 0 || before[3] <= 0)) {
      reason = before[2] <= 0 || before[3] <= 0 ? 'clipped-out' : 'outside-viewport';
    }
  }

  const skipped = Boolean(reason);
  const radiiRefW = Math.max(0, scaledContent[2]);
  const radiiRefH = Math.max(0, scaledContent[3]);
  const radiusRaw = safeGet(item, 'radius');
  if (radiusRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'radius'", item);
  const rawRadius = radiusRaw !== undefined && radiusRaw !== null ? radiusRaw : 0;
  const radii = parseRadiiTarget(rawRadius, radiiRefW, radiiRefH, scale);
  // M1492: vertical elliptical radii paired with horizontal `radii` (TRBL
  // order). Absent / uniform vertical radii preserve the legacy circle shape
  // and object fields byte-identically.
  const radiusYRaw = safeGet(item, 'radiusY');
  if (radiusYRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'radiusY'", item);
  let rawRadiusY = radiusYRaw !== undefined && radiusYRaw !== null ? radiusYRaw : null;
  if (rawRadiusY === null) {
    const verticalRaw = safeGet(item, 'verticalRadii');
    if (verticalRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'verticalRadii'", item);
    if (verticalRaw !== undefined && verticalRaw !== null) rawRadiusY = verticalRaw;
  }
  const parsedVerticalRadii = rawRadiusY !== null
    ? parseRadiiTarget(rawRadiusY, radiiRefW, radiiRefH, scale)
    : null;
  let verticalRadii = null;
  if (parsedVerticalRadii !== null) {
    let matchesRadii = true;
    for (let i = 0; i < 4; i += 1) {
      if (parsedVerticalRadii[i] !== radii[i]) { matchesRadii = false; break; }
    }
    if (!matchesRadii) verticalRadii = parsedVerticalRadii;
  }
  // Mask metadata in the blur.mjs inset shape (round.radii horizontal +
  // round.verticalRadii vertical; content rect page px) so downstream mask
  // consumers receive the same horizontal/vertical pairing.
  const ellipticalMask = verticalRadii !== null
    ? {
      type: 'inset',
      rect: [scaledContent[0], scaledContent[1], scaledContent[2], scaledContent[3]],
      round: { radii: radii.slice(), verticalRadii: verticalRadii.slice() },
    }
    : null;
  const blurPx = blurCss * blurScale;

  const identityFilter = !skipped && filter.identity === true;
  const algorithmRaw = safeGet(item, 'algorithm');
  if (algorithmRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'algorithm'", item);
  const itemAlgorithm = normalizeAlgorithm(algorithmRaw !== undefined ? algorithmRaw : algorithm);
  const levelsRaw = safeGet(item, 'levels');
  if (levelsRaw === READ_THREW_VALUE) readFieldThrow(label, "item field 'levels'", item);
  const itemLevelsExplicit = levelsRaw !== undefined && levelsRaw !== null;
  const itemLevels = normalizeLevels(itemLevelsExplicit ? levelsRaw : levels);
  if (skipped) {
    region[0] = 0;
    region[1] = 0;
    region[2] = 0;
    region[3] = 0;
  }

  const geo = {
    bounds: boundsCss,
    content: contentCss,
    contentTarget: scaledContent,
    extent: extentCss,
    boundsTarget: scaledExtent,
    clipRect: clipRectTarget,
    region,
    radius: radii,
    blurCss,
    blurPx,
    blur: blurPx,
    opacity,
    filterAlpha: filter.alpha,
    identityFilter,
    identity: identityFilter,
    matrix,
    groupFilter: filter.groupFilter,
    shadows: filter.shadows,
    unsupportedFilter: filter.unsupportedFilter,
    supported: filter.supported,
    unsupported: filter.unsupported,
    chainTooLong: filter.chainTooLong,
    blocked: filter.blocked,
    algorithm: itemAlgorithm,
    levels: itemLevels,
    levelsExplicit: itemLevelsExplicit || context?.levelsExplicit === true,
    skipped,
    reason,
  };
  if (verticalRadii !== null) geo.verticalRadii = verticalRadii;
  if (ellipticalMask !== null) geo.mask = ellipticalMask;
  return geo;
}

function parseViewportDimension(raw, label) {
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
}

export function computeElementFilterRegion(item, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const scale = normalizeBlurScale(opts.scale !== undefined ? opts.scale : (opts.dpr !== undefined ? opts.dpr : 1), 'scale', 1);
  const blurScale = normalizeBlurScale(opts.blurScale, 'blurScale', scale);
  const vpInput = opts.viewport;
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
  const shadowsOut = new Array(geo.shadows.length);
  for (let i = 0; i < geo.shadows.length; i += 1) {
    const s = geo.shadows[i];
    shadowsOut[i] = { dx: s.dx, dy: s.dy, blur: s.blur, color: s.color.slice() };
  }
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
    ...(geo.verticalRadii ? { verticalRadii: geo.verticalRadii.slice() } : {}),
    ...(geo.mask ? { mask: cloneFilterGeoMask(geo.mask) } : {}),
    blurPx: geo.blurPx,
    blur: geo.blurPx,
    blurCss: geo.blurCss,
    opacity: geo.opacity,
    filterAlpha: geo.filterAlpha,
    identityFilter: Boolean(geo.identityFilter && !geo.skipped),
    matrix: geo.matrix ? geo.matrix.slice() : null,
    algorithm: geo.algorithm,
    levels: geo.levels,
    skipped: geo.skipped,
    reason: geo.reason,
    shadows: shadowsOut,
    unsupportedFilter: geo.unsupportedFilter,
    supported: geo.supported,
    unsupported: geo.unsupported ? geo.unsupported.slice() : [],
    chainTooLong: Boolean(geo.chainTooLong),
    blocked: Boolean(geo.blocked),
  };
}

// M87 r3: shared read-only zero uniforms for the no-group-filter upload
// (WebGL uploads never mutate the source; the mock records a copy).
const EMPTY_GROUP_FILTER_MATRICES = new Float32Array(FILTER_MAX_OPS * 9);
const EMPTY_GROUP_FILTER_OFFSETS = new Float32Array(FILTER_MAX_OPS * 3);

const UNIFORM_LOCATION_CACHE_LIMIT = 256;

function makeUniformSetter(gl) {
  const cache = new WeakMap();
  const m3Scratch = new Float32Array(9);
  const hasGetUniformLocation = typeof gl.getUniformLocation === 'function';
  const hasU1i = typeof gl.uniform1i === 'function';
  const hasU1f = typeof gl.uniform1f === 'function';
  const hasU2f = typeof gl.uniform2f === 'function';
  const hasU4f = typeof gl.uniform4f === 'function';
  const hasU1fv = typeof gl.uniform1fv === 'function';
  const hasUM3fv = typeof gl.uniformMatrix3fv === 'function';
  let lastProgram = null;
  let lastMap = null;
  const loc = (program, name) => {
    if (!program || !hasGetUniformLocation) return null;
    let map;
    if (program === lastProgram) {
      map = lastMap;
    } else {
      map = cache.get(program);
      if (map === undefined) { map = new Map(); cache.set(program, map); }
      lastProgram = program;
      lastMap = map;
    }
    let found = map.get(name);
    if (found !== undefined) return found;
    found = gl.getUniformLocation(program, name);
    if (found === undefined) found = null;
    if (map.size >= UNIFORM_LOCATION_CACHE_LIMIT) map.clear();
    map.set(name, found);
    return found;
  };
  return {
    loc,
    i1(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && hasU1i) gl.uniform1i(l, v); },
    f1(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && hasU1f) gl.uniform1f(l, v); },
    f2(program, name, x, y) { const l = loc(program, name); if (l !== null && l !== undefined && hasU2f) gl.uniform2f(l, x, y); },
    f4(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && hasU4f) gl.uniform4f(l, v[0], v[1], v[2], v[3]); },
    fv1(program, name, v) { const l = loc(program, name); if (l !== null && l !== undefined && hasU1fv) gl.uniform1fv(l, v); },
    m3(program, name, v) {
      const l = loc(program, name);
      if (l === null || l === undefined || !hasUM3fv) return;
      let data = v;
      if (!(v instanceof Float32Array)) {
        if (v && v.length === 9) {
          m3Scratch.set(v);
          data = m3Scratch;
        } else {
          data = new Float32Array(v);
        }
      }
      gl.uniformMatrix3fv(l, false, data);
    },
  };
}

const IDENTITY_ITEM_VERTEX = `#version 300 es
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

const IDENTITY_ITEM_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform int u_useTexture;
uniform vec4 u_uvRect;
uniform vec4 u_color;
uniform float u_opacity;
uniform float u_filterAlpha;
uniform int u_filterStepCount;
out vec4 outColor;
void main() {
  vec2 uv = u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy);
  vec4 src = u_useTexture == 1 ? texture(u_texture, uv) : u_color;
  float a = clamp(src.a, 0.0, 1.0) * clamp(u_opacity, 0.0, 1.0);
  outColor = vec4(clamp(src.rgb, 0.0, 1.0) * a, a);
}
`;

const IDENTITY_PROGRAM_CACHE = new WeakMap();

function getIdentityItemProgram(gl) {
  if (!gl || typeof gl.createProgram !== 'function' || typeof gl.createShader !== 'function'
    || typeof gl.shaderSource !== 'function' || typeof gl.attachShader !== 'function') {
    return null;
  }
  if (IDENTITY_PROGRAM_CACHE.has(gl)) return IDENTITY_PROGRAM_CACHE.get(gl);
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (typeof gl.getShaderParameter === 'function' && !gl.getShaderParameter(shader, enumOf(gl, 'COMPILE_STATUS'))) {
      const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '';
      callIf(gl, 'deleteShader', shader);
      throw new Error(`createElementFilterPass: identity item shader compile failed: ${String(log || '')}`);
    }
    return shader;
  };
  const program = gl.createProgram();
  let vs = null;
  let fs = null;
  try {
    vs = compile(enumOf(gl, 'VERTEX_SHADER'), IDENTITY_ITEM_VERTEX);
    fs = compile(enumOf(gl, 'FRAGMENT_SHADER'), IDENTITY_ITEM_FRAGMENT);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (typeof gl.getProgramParameter === 'function' && !gl.getProgramParameter(program, enumOf(gl, 'LINK_STATUS'))) {
      const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '';
      throw new Error(`createElementFilterPass: identity item program link failed: ${String(log || '')}`);
    }
  } catch (err) {
    callIf(gl, 'deleteProgram', program);
    throw err;
  } finally {
    if (vs) callIf(gl, 'deleteShader', vs);
    if (fs) callIf(gl, 'deleteShader', fs);
  }
  IDENTITY_PROGRAM_CACHE.set(gl, program);
  return program;
}

// M1492: elliptical element-filter mask program. blur.mjs's exported
// GROUP_LAYER_FRAGMENT only carries the horizontal u_radius quad; this
// in-file variant adds u_radiusY and the 4-corner elliptical rounded-box SDF
// so filter output masks as an ellipse instead of a circle of rx. Circular
// items keep using programs.groupLayer byte-identically.
const ELLIPTICAL_GROUP_LAYER_SOURCES = (() => {
  const base = shaderSources && typeof shaderSources.groupLayerFragment === 'string'
    ? shaderSources.groupLayerFragment
    : null;
  const vertex = shaderSources && typeof shaderSources.groupLayerVertex === 'string'
    ? shaderSources.groupLayerVertex
    : null;
  if (!base || !vertex) return null;
  const radiusDecl = 'uniform vec4 u_radius;\n';
  const cornerFn = `float cornerRadiusFor(vec2 localPos, vec2 size) {
  float r = u_radius.x;
  if (localPos.x > size.x - r && localPos.y < r) r = u_radius.y;
  else if (localPos.x > size.x - r && localPos.y >= size.y - r) r = u_radius.z;
  else if (localPos.x <= r && localPos.y >= size.y - r) r = u_radius.w;
  return r;
}
`;
  const coverageBlock = `  float maxR = max(u_radius.x, max(u_radius.y, max(u_radius.z, u_radius.w)));
  float coverage = 1.0;
  if (maxR > 0.0 && size.x > 0.0 && size.y > 0.0) {
    float r = cornerRadiusFor(localPos, size);
    float d = roundedBoxSdf(localPos - size * 0.5, size * 0.5, r);
    coverage = clamp(0.5 - d, 0.0, 1.0);
  }
`;
  const cornerFnY = `vec2 cornerRadiiFor(vec2 localPos, vec2 size) {
  vec2 r = vec2(u_radius.x, u_radiusY.x);
  if (localPos.x > size.x - r.x && localPos.y < r.y) r = vec2(u_radius.y, u_radiusY.y);
  else if (localPos.x > size.x - r.x && localPos.y >= size.y - r.y) r = vec2(u_radius.z, u_radiusY.z);
  else if (localPos.x <= r.x && localPos.y >= size.y - r.y) r = vec2(u_radius.w, u_radiusY.w);
  return r;
}
float sdEllipticalRoundedBox(vec2 p, vec2 b, vec2 rIn) {
  vec2 r = max(rIn, vec2(0.0));
  vec2 e = abs(p) - max(b, vec2(0.0));
  vec2 q = e + r;
  if (q.x > 0.0 && q.y > 0.0 && r.x > 0.0 && r.y > 0.0) {
    float k0 = length(q / r);
    float k1 = length(q / (r * r));
    return k0 * (k0 - 1.0) / max(k1, 1.0e-6);
  }
  if (r.x <= 0.0 || r.y <= 0.0) {
    return length(max(e, vec2(0.0))) + min(max(e.x, e.y), 0.0);
  }
  return max(e.x, e.y);
}
`;
  const coverageBlockY = `  float maxRx = max(u_radius.x, max(u_radius.y, max(u_radius.z, u_radius.w)));
  float maxRy = max(u_radiusY.x, max(u_radiusY.y, max(u_radiusY.z, u_radiusY.w)));
  float coverage = 1.0;
  if ((maxRx > 0.0 || maxRy > 0.0) && size.x > 0.0 && size.y > 0.0) {
    vec2 r = cornerRadiiFor(localPos, size);
    float d = sdEllipticalRoundedBox(localPos - size * 0.5, size * 0.5, r);
    coverage = clamp(0.5 - d, 0.0, 1.0);
  }
`;
  if (!base.includes(radiusDecl) || !base.includes(cornerFn) || !base.includes(coverageBlock)) {
    return null;
  }
  let fragment = base.replace(radiusDecl, 'uniform vec4 u_radius;\nuniform vec4 u_radiusY;\n');
  fragment = fragment.replace(cornerFn, cornerFnY);
  fragment = fragment.replace(coverageBlock, coverageBlockY);
  return { vertex, fragment };
})();

const ELLIPTICAL_GROUP_PROGRAM_CACHE = new WeakMap();

function getEllipticalGroupLayerProgram(gl) {
  if (!ELLIPTICAL_GROUP_LAYER_SOURCES) return null;
  if (!gl || typeof gl.createProgram !== 'function' || typeof gl.createShader !== 'function'
    || typeof gl.shaderSource !== 'function' || typeof gl.attachShader !== 'function') {
    return null;
  }
  if (ELLIPTICAL_GROUP_PROGRAM_CACHE.has(gl)) return ELLIPTICAL_GROUP_PROGRAM_CACHE.get(gl);
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (typeof gl.getShaderParameter === 'function' && !gl.getShaderParameter(shader, enumOf(gl, 'COMPILE_STATUS'))) {
      const log = typeof gl.getShaderInfoLog === 'function' ? gl.getShaderInfoLog(shader) : '';
      callIf(gl, 'deleteShader', shader);
      throw new Error(`createElementFilterPass: elliptical group shader compile failed: ${String(log || '')}`);
    }
    return shader;
  };
  const program = gl.createProgram();
  let vs = null;
  let fs = null;
  try {
    vs = compile(enumOf(gl, 'VERTEX_SHADER'), ELLIPTICAL_GROUP_LAYER_SOURCES.vertex);
    fs = compile(enumOf(gl, 'FRAGMENT_SHADER'), ELLIPTICAL_GROUP_LAYER_SOURCES.fragment);
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    if (typeof gl.getProgramParameter === 'function' && !gl.getProgramParameter(program, enumOf(gl, 'LINK_STATUS'))) {
      const log = typeof gl.getProgramInfoLog === 'function' ? gl.getProgramInfoLog(program) : '';
      throw new Error(`createElementFilterPass: elliptical group program link failed: ${String(log || '')}`);
    }
  } catch (err) {
    callIf(gl, 'deleteProgram', program);
    throw err;
  } finally {
    if (vs) callIf(gl, 'deleteShader', vs);
    if (fs) callIf(gl, 'deleteShader', fs);
  }
  ELLIPTICAL_GROUP_PROGRAM_CACHE.set(gl, program);
  return program;
}

function windowUvClampFor(contentTarget, region, out) {
  const w = Math.max(1, region[2]);
  const h = Math.max(1, region[3]);
  out[0] = (contentTarget[0] - region[0]) / w;
  out[1] = 1 - (contentTarget[1] + contentTarget[3] - region[1]) / h;
  out[2] = (contentTarget[0] + contentTarget[2] - region[0]) / w;
  out[3] = 1 - (contentTarget[1] - region[1]) / h;
  return out;
}

// M649: dual-kawase step plans are a pure function of (blurPx, levels,
// half width/height) and the chain rebuilds the identical plan for every
// item and shadow on every frame. Memoize the plan (bounded) and reuse
// read-only upload scratch for the per-pass uv/texel uniforms.
const DUAL_KAWASE_PLAN_CACHE = new Map();
const DUAL_KAWASE_PLAN_CACHE_MAX = 64;
const BLUR_TEXEL_SCRATCH = new Float64Array(2);
const GAUSSIAN_STEP_H = [1, 0];
const GAUSSIAN_STEP_V = [0, 1];

function cachedDualKawasePasses(blurPx, levels, halfW, halfH, equivalentSigma = false) {
  const eq = equivalentSigma === true && levels === 1;
  const cacheable = typeof blurPx === 'number' && Number.isFinite(blurPx)
    && Number.isInteger(levels) && levels >= 0;
  if (!cacheable) return buildDualKawasePasses(blurPx, levels, { width: halfW, height: halfH }, { equivalentSigma: eq });
  const cacheKey = `${blurPx}|${levels}|${halfW}|${halfH}|${eq ? 1 : 0}`;
  const cached = DUAL_KAWASE_PLAN_CACHE.get(cacheKey);
  if (cached !== undefined) return cached;
  const plan = buildDualKawasePasses(blurPx, levels, { width: halfW, height: halfH }, { equivalentSigma: eq });
  if (DUAL_KAWASE_PLAN_CACHE.size >= DUAL_KAWASE_PLAN_CACHE_MAX) DUAL_KAWASE_PLAN_CACHE.clear();
  DUAL_KAWASE_PLAN_CACHE.set(cacheKey, plan);
  return plan;
}

const BLUR_CHAIN_OUT = { working: null, passCount: 0, draws: 0 };

function drawBlurPass(gl, programs, setU, acquireTracked, state, drawTarget, textureTarget, texture0, scissorTestEnum, stencilTestEnum, depthTestEnum, blendEnum, triStripEnum, key, dstW, dstH, srcTex, uvRect, uvClamp, texelSize, offset, weights, radius, step) {
  const dst = acquireTracked(dstW, dstH);
  const program = programs[key];
  callIf(gl, 'bindFramebuffer', drawTarget, dst.framebuffer);
  callIf(gl, 'viewport', 0, 0, dstW, dstH);
  callIf(gl, 'disable', scissorTestEnum);
  callIf(gl, 'disable', stencilTestEnum);
  callIf(gl, 'disable', depthTestEnum);
  callIf(gl, 'disable', blendEnum);
  callIf(gl, 'useProgram', program);
  callIf(gl, 'activeTexture', texture0);
  callIf(gl, 'bindTexture', textureTarget, srcTex);
  setU.i1(program, 'u_texture', 0);
  setU.f4(program, 'u_uvRect', uvRect);
  if (uvClamp) setU.f4(program, 'u_uvClamp', uvClamp);
  if (texelSize) setU.f2(program, 'u_texelSize', texelSize[0], texelSize[1]);
  if (offset !== undefined) setU.f1(program, 'u_offset', offset);
  if (weights) {
    setU.fv1(program, 'u_weights', weights);
    setU.i1(program, 'u_radius', radius);
    setU.f2(program, 'u_step', step[0], step[1]);
  }
  callIf(gl, 'drawArrays', triStripEnum, 0, 4);
  state.drawCalls += 1;
  return dst;
}

function advanceBlurWorking(working, dst, dstW, dstH, earlyRelease, releaseTracked) {
  const consumed = working.handle || null;
  working.handle = dst;
  working.texture = dst.texture;
  const uv = working.uvRect;
  uv[0] = 0;
  uv[1] = 0;
  uv[2] = dstW / dst.width;
  uv[3] = dstH / dst.height;
  working.logicalW = dstW;
  working.logicalH = dstH;
  if (earlyRelease && consumed) releaseTracked(consumed);
}

function runBlurChain(gl, programs, setU, acquireTracked, releaseTracked, state, startWorking, blurPx, algorithm, levels, windowUvClamp, earlyRelease, customBlur, baseOpts, allowEquivalentSigma = false) {
  let working = startWorking;
  let passCount = 0;
  let draws = 0;
  BLUR_CHAIN_OUT.working = working;
  BLUR_CHAIN_OUT.passCount = 0;
  BLUR_CHAIN_OUT.draws = 0;
  if (!(blurPx > 0)) return;
  if (customBlur) {
    const res = customBlur({
      ...baseOpts,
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
      const nextHandle = res.handle || null;
      const nextTexture = res.texture;
      const nextUv = res.uvRect ? Array.from(res.uvRect) : working.uvRect.slice();
      const nextLogicalW = res.logicalWidth || working.logicalW;
      const nextLogicalH = res.logicalHeight || working.logicalH;
      working.handle = nextHandle;
      working.texture = nextTexture;
      working.uvRect = nextUv;
      working.logicalW = nextLogicalW;
      working.logicalH = nextLogicalH;
    }
    BLUR_CHAIN_OUT.working = working;
    BLUR_CHAIN_OUT.passCount = passCount;
    BLUR_CHAIN_OUT.draws = draws;
    return;
  }
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  const scissorTestEnum = enumOf(gl, 'SCISSOR_TEST');
  const stencilTestEnum = enumOf(gl, 'STENCIL_TEST');
  const depthTestEnum = enumOf(gl, 'DEPTH_TEST');
  const blendEnum = enumOf(gl, 'BLEND');
  const triStripEnum = enumOf(gl, 'TRIANGLE_STRIP');
  const texelScratch = BLUR_TEXEL_SCRATCH;
  if (algorithm === 'gaussian') {
    const sigma = blurPx / 2;
    const radiusCap = Math.min(64, Math.ceil(sigma * 3));
    const weightsUpload = buildSeparableKernelUpload(sigma, radiusCap);
    const kernelRadius = Math.min(64, Math.max(1, (weightsUpload.length - 1) >> 1));
    for (let gi = 0; gi < GAUSSIAN_PASS_KEYS.length; gi += 1) {
      const key = GAUSSIAN_PASS_KEYS[gi];
      const dstW = working.logicalW;
      const dstH = working.logicalH;
      texelScratch[0] = 1 / Math.max(1, dstW);
      texelScratch[1] = 1 / Math.max(1, dstH);
      const dst = drawBlurPass(
        gl, programs, setU, acquireTracked, state,
        drawTarget, textureTarget, texture0, scissorTestEnum, stencilTestEnum, depthTestEnum, blendEnum, triStripEnum,
        key, dstW, dstH, working.texture, working.uvRect, windowUvClamp, texelScratch, undefined,
        weightsUpload, kernelRadius, gi === 0 ? GAUSSIAN_STEP_H : GAUSSIAN_STEP_V,
      );
      advanceBlurWorking(working, dst, dstW, dstH, earlyRelease, releaseTracked);
      passCount += 1;
      draws += 1;
    }
  } else {
    const halfW = Math.max(1, Math.ceil(working.logicalW / 2));
    const halfH = Math.max(1, Math.ceil(working.logicalH / 2));
    const halfDst = drawBlurPass(
      gl, programs, setU, acquireTracked, state,
      drawTarget, textureTarget, texture0, scissorTestEnum, stencilTestEnum, depthTestEnum, blendEnum, triStripEnum,
      'copy', halfW, halfH, working.texture, working.uvRect, null, null, undefined, null, 0, null,
    );
    advanceBlurWorking(working, halfDst, halfW, halfH, earlyRelease, releaseTracked);
    passCount += 1;
    draws += 1;
    const eq = allowEquivalentSigma === true && levels === 2 && blurPx >= 1.5 && blurPx <= 4;
    const chain = cachedDualKawasePasses(blurPx, eq ? 1 : levels, halfW, halfH, eq);
    for (let ci = 0; ci < chain.length; ci += 1) {
      const step = chain[ci];
      const dstW = Math.max(1, step.width !== undefined ? step.width : Math.ceil(halfW * step.scale));
      const dstH = Math.max(1, step.height !== undefined ? step.height : Math.ceil(halfH * step.scale));
      const key = step.kind === 'down' ? 'down' : 'up';
      texelScratch[0] = 1 / Math.max(1, working.logicalW);
      texelScratch[1] = 1 / Math.max(1, working.logicalH);
      const dst = drawBlurPass(
        gl, programs, setU, acquireTracked, state,
        drawTarget, textureTarget, texture0, scissorTestEnum, stencilTestEnum, depthTestEnum, blendEnum, triStripEnum,
        key, dstW, dstH, working.texture, working.uvRect, windowUvClamp, texelScratch, step.offset, null, 0, null,
      );
      advanceBlurWorking(working, dst, dstW, dstH, earlyRelease, releaseTracked);
      passCount += 1;
      draws += 1;
    }
  }
  BLUR_CHAIN_OUT.working = working;
  BLUR_CHAIN_OUT.passCount = passCount;
  BLUR_CHAIN_OUT.draws = draws;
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

function itemIdentityFields(item, itemIndex) {
  const planRaw = readFieldOrThrew(item, 'itemIndex');
  const nodeRaw = readFieldOrThrew(item, 'nodeId');
  return {
    planItemIndex: planRaw !== READ_THREW && planRaw !== undefined ? planRaw : itemIndex,
    nodeId: nodeRaw !== READ_THREW && nodeRaw !== undefined ? nodeRaw : null,
  };
}

function makeSkippedItemResult(item, itemIndex, order, geo) {
  const ids = itemIdentityFields(item, itemIndex);
  const itemResult = {
    order,
    itemIndex,
    planItemIndex: ids.planItemIndex,
    nodeId: ids.nodeId,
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
    identity: false,
    identityFilter: false,
    unsupportedFilter: geo.unsupportedFilter,
    supported: geo.supported,
    unsupported: geo.unsupported ? geo.unsupported.slice() : [],
  };
  if (geo.verticalRadii) itemResult.verticalRadii = geo.verticalRadii.slice();
  if (geo.mask) itemResult.mask = cloneFilterGeoMask(geo.mask);
  return itemResult;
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
  const factoryLevelsExplicit = options.levels !== undefined
    || Boolean(blurConfig && blurConfig.levels !== undefined);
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
    identityApplied: 0,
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
      identityCount: 0,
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
        if (bare && isElementFilterItem(bare)) matched.push({ item: bare, itemIndex: wrappedIndex, itemForRegion: bare });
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
      const scales = resolveDprAndScales(callOpts, factoryOptions, vpInput, true);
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

      const prepared = matched;
      if (globalClip) {
        for (let idx = 0; idx < prepared.length; idx += 1) {
          const entry = prepared[idx];
          entry.itemForRegion = {
            ...entry.item,
            clipRect: mergedClipRectForItem(entry.item, globalClip, entry.itemIndex),
          };
        }
      }

      let hasNonSkippedCandidate = false;
      for (let idx = 0; idx < prepared.length; idx += 1) {
        const b = parseRect(itemRawBounds(prepared[idx].itemForRegion), 'bounds', ELEMENT_FILTER_ERROR_CODES.INVALID_BOUNDS);
        if (b[2] > 0 && b[3] > 0) {
          hasNonSkippedCandidate = true;
          break;
        }
      }
      const needsGlViewport = hasNonSkippedCandidate
        && vpInput === undefined
        && !(callOpts.targetViewport !== undefined && callOpts.targetViewport !== null);
      if (needsGlViewport) ensureOuterSaved();

      const vpInfo = callOpts.targetViewport !== undefined && callOpts.targetViewport !== null
        ? resolveTargetViewport(gl, callOpts.targetViewport, scales.scale, 'apply.targetViewport')
        : resolveTargetViewport(gl, vpInput, scales.scale, 'apply');
      result.viewport = vpInfo.viewport ? vpInfo.viewport.slice() : null;

      const geos = new Array(prepared.length);
      const geoContext = {
        scale: scales.scale,
        blurScale: scales.blurScale,
        viewport: vpInfo.viewport,
        viewportWidth: vpInfo.width,
        viewportHeight: vpInfo.height,
        algorithm: callAlgorithm,
        levels,
        levelsExplicit: callOpts.levels !== undefined || factoryLevelsExplicit,
      };
      for (let idx = 0; idx < prepared.length; idx += 1) {
        geos[idx] = computeFilterRegion(prepared[idx].itemForRegion, geoContext);
      }

      let allSkipped = true;
      for (let idx = 0; idx < geos.length; idx += 1) {
        if (!geos[idx].skipped) {
          allSkipped = false;
          break;
        }
      }
      if (allSkipped) {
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
      let hasOffscreenItems = false;
      for (let idx = 0; idx < geos.length; idx += 1) {
        if (!geos[idx].skipped && !geos[idx].identityFilter) {
          hasOffscreenItems = true;
          break;
        }
      }
      const pool = hasOffscreenItems ? (callPool || resolvePoolForCall(useDefaultExecutor)) : callPool || null;

      const targetFramebuffer = callOpts.targetFramebuffer !== undefined
        ? callOpts.targetFramebuffer
        : (input && typeof input === 'object' && input.targetFramebuffer !== undefined ? input.targetFramebuffer : undefined);
      const sourceTexture = callOpts.sourceTexture !== undefined
        ? callOpts.sourceTexture
        : (input && typeof input === 'object' && input.sourceTexture !== undefined ? input.sourceTexture : undefined);
      result.liveCanvas = sourceTexture === undefined || sourceTexture === null;
      const earlyRelease = Boolean(callOpts.earlyRelease);
      const programs = hasOffscreenItems ? (options.programs || createCompositePrograms(gl)) : (options.programs || null);
      const drawItemHook = typeof callOpts.drawItem === 'function'
        ? callOpts.drawItem
        : (typeof options.drawItem === 'function' ? options.drawItem : null);
      const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
      const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
      const textureTarget = enumOf(gl, 'TEXTURE_2D');
      const texture0 = enumOf(gl, 'TEXTURE0');
      const scissorTestEnum = enumOf(gl, 'SCISSOR_TEST');
      const stencilTestEnum = enumOf(gl, 'STENCIL_TEST');
      const depthTestEnum = enumOf(gl, 'DEPTH_TEST');
      const cullFaceEnum = enumOf(gl, 'CULL_FACE');
      const blendEnum = enumOf(gl, 'BLEND');
      const funcAddEnum = enumOf(gl, 'FUNC_ADD');
      const oneEnum = enumOf(gl, 'ONE');
      const triStripEnum = enumOf(gl, 'TRIANGLE_STRIP');
      const identityColorScratch = [0, 0, 0, 0];
      const identityMatrixScratch = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      const groupQuadMatrixScratch = [1, 0, 0, 0, 1, 0, 0, 0, 1];
      const windowUvClampScratch = [0, 0, 0, 0];
      const itemState = { drawCalls: 0 };
      const acquiredHandles = new Set();
      let acquired = 0;
      let releasedCount = 0;
      let peakInUse = 0;
      let itemTargetFb = null;
      const itemParentViewport = [0, 0, 0, 0];
      const itemSubViewport = [0, 0, 0, 0];
      const bindTarget = () => {
        callIf(gl, 'bindFramebuffer', drawTarget, itemTargetFb || null);
        callIf(gl, 'viewport', itemParentViewport[0], itemParentViewport[1], itemParentViewport[2], itemParentViewport[3]);
      };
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
      const shadowWorking = {
        handle: null,
        texture: null,
        uvRect: [0, 0, 0, 0],
        logicalW: 0,
        logicalH: 0,
      };

      for (let order = 0; order < prepared.length; order += 1) {
        const { item, itemIndex } = prepared[order];
        const geo = geos[order];
        currentItemIndex = itemIndex;
        stats.itemsSeen += 1;

        const planRaw = readFieldOrThrew(item, 'itemIndex');
        const nodeRaw = readFieldOrThrew(item, 'nodeId');
        const idsPlanItemIndex = planRaw !== READ_THREW && planRaw !== undefined ? planRaw : itemIndex;
        const idsNodeId = nodeRaw !== READ_THREW && nodeRaw !== undefined ? nodeRaw : null;
        const itemResult = {
          order,
          itemIndex,
          planItemIndex: idsPlanItemIndex,
          nodeId: idsNodeId,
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
          identity: false,
          identityFilter: false,
        };
        if (geo.verticalRadii) itemResult.verticalRadii = geo.verticalRadii.slice();
        if (geo.mask) itemResult.mask = cloneFilterGeoMask(geo.mask);

        if (geo.skipped) {
          result.skippedCount += 1;
          stats.skipped += 1;
          result.results.push(itemResult);
          result.items.push(itemResult);
          continue;
        }

        if (geo.identityFilter) {
          // M958 identity fast path: zero FBO acquire, zero snapshot copy/blit,
          // zero blur/shadow/offscreen composite passes. Draw the item itself
          // once with its original item opacity (u_opacity = item.opacity,
          // filterAlpha = 1, filterStepCount = 0). Never re-samples a captured
          // sourceTexture over the target (which would double-blend pixels
          // already painted there).
          const content = geo.contentTarget;
          const cw = Math.max(0, content[2]);
          const ch = Math.max(0, content[3]);
          const targetFb = targetFramebuffer !== undefined
            ? targetFramebuffer
            : readTrackedDrawFramebuffer(gl) || null;
          const vpRaw = readTrackedViewport(gl);
          const parentViewport = vpRaw && typeof vpRaw.length === 'number' && vpRaw.length >= 4
            ? [Number(vpRaw[0]), Number(vpRaw[1]), Number(vpRaw[2]), Number(vpRaw[3])]
            : [0, 0, vpInfo.width || cw, vpInfo.height || ch];
          const itemSaved = snapshotGLState(gl);
          let itemDrawCalls = 0;
          try {
            callIf(gl, 'bindFramebuffer', drawTarget, targetFb);
            callIf(gl, 'viewport', parentViewport[0], parentViewport[1], parentViewport[2], parentViewport[3]);
            if (drawItemHook) {
              const hookRet = drawItemHook({
                gl,
                item,
                itemIndex,
                order,
                nodeId: itemResult.nodeId,
                bounds: geo.bounds.slice(),
                rect: content.slice(),
                region: content.slice(),
                opacity: geo.opacity,
                filterAlpha: 1,
                identity: true,
                viewport: parentViewport.slice(),
                targetFramebuffer: targetFb,
              });
              itemDrawCalls = hookRet && Number.isFinite(hookRet.drawCalls) ? hookRet.drawCalls : 1;
            } else {
              const prog = getIdentityItemProgram(gl);
              if (!prog) throw new Error('createElementFilterPass: identity item program is unavailable');
              callIf(gl, 'disable', scissorTestEnum);
              callIf(gl, 'disable', stencilTestEnum);
              callIf(gl, 'disable', depthTestEnum);
              callIf(gl, 'disable', cullFaceEnum);
              callIf(gl, 'enable', blendEnum);
              if (typeof gl.blendEquationSeparate === 'function') {
                gl.blendEquationSeparate(funcAddEnum, funcAddEnum);
              } else {
                callIf(gl, 'blendEquation', funcAddEnum);
              }
              if (typeof gl.blendFuncSeparate === 'function') {
                gl.blendFuncSeparate(oneEnum, 0x0303, oneEnum, 0x0303);
              } else {
                callIf(gl, 'blendFunc', oneEnum, 0x0303);
              }
              callIf(gl, 'useProgram', prog);
              if (typeof gl.bindVertexArray === 'function') {
                const vao = resolveDefaultVao();
                callIf(gl, 'bindVertexArray', vao || null);
              }
              callIf(gl, 'activeTexture', texture0);
              callIf(gl, 'bindTexture', textureTarget, null);
              const colorVal = safeGet(item, 'color');
              if (colorVal === READ_THREW_VALUE) throw invalidItemFromCaught(`item[${itemIndex}]`, "item field 'color'", lastSafeGetError, item);
              const colorRaw = colorVal && (Array.isArray(colorVal) || ArrayBuffer.isView(colorVal)) ? colorVal : null;
              if (colorRaw && colorRaw.length >= 4) {
                identityColorScratch[0] = Number(colorRaw[0]);
                identityColorScratch[1] = Number(colorRaw[1]);
                identityColorScratch[2] = Number(colorRaw[2]);
                identityColorScratch[3] = 1;
              } else {
                identityColorScratch[0] = 0;
                identityColorScratch[1] = 0;
                identityColorScratch[2] = 0;
                identityColorScratch[3] = 0;
              }
              identityMatrixScratch[6] = content[0];
              identityMatrixScratch[7] = content[1];
              setU.i1(prog, 'u_useTexture', 0);
              setU.i1(prog, 'u_texture', 0);
              setU.f4(prog, 'u_uvRect', IDENTITY_UV_RECT);
              setU.f4(prog, 'u_color', identityColorScratch);
              setU.f1(prog, 'u_opacity', geo.opacity);
              setU.f1(prog, 'u_filterAlpha', 1);
              setU.i1(prog, 'u_filterStepCount', 0);
              setU.f2(prog, 'u_layerSizePx', cw, ch);
              setU.f2(prog, 'u_layerSize', cw, ch);
              setU.f2(prog, 'u_quadSizePx', cw, ch);
              setU.f2(prog, 'u_contentOffsetPx', 0, 0);
              setU.f4(prog, 'u_viewport', parentViewport);
              setU.f4(prog, 'u_radius', geo.radius);
              setU.m3(prog, 'u_matrix', identityMatrixScratch);
              callIf(gl, 'drawArrays', triStripEnum, 0, 4);
              callIf(gl, 'bindTexture', textureTarget, null);
              itemDrawCalls = 1;
            }
          } finally {
            restoreGLState(gl, itemSaved);
          }
          itemResult.identity = true;
          itemResult.identityFilter = true;
          itemResult.snapshotSource = 'identity-direct';
          itemResult.passCount = itemDrawCalls;
          itemResult.drawCalls = itemDrawCalls;
          itemResult.result = {
            identity: true,
            passCount: itemDrawCalls,
            drawCalls: itemDrawCalls,
            filterPassCount: 0,
            offscreenDrawCalls: 0,
            blurPx: 0,
            region: geo.region.slice(),
            contentRect: geo.content.slice(),
            extent: geo.extent.slice(),
            acquired: 0,
            released: 0,
            peakInUse: 0,
            earlyRelease: false,
            liveCanvas: sourceTexture === undefined || sourceTexture === null,
            snapshotFlushed: false,
            snapshotSource: 'identity-direct',
            parentViewport: parentViewport.slice(),
            targetFramebuffer: targetFb,
          };
          result.appliedCount += 1;
          result.identityCount += 1;
          result.passCount += itemDrawCalls;
          result.drawCalls += itemDrawCalls;
          if (itemResult.liveCanvas) result.liveCanvasItems += 1;
          stats.applied += 1;
          stats.identityApplied += 1;
          stats.passCount += itemDrawCalls;
          stats.drawCalls += itemDrawCalls;
          result.results.push(itemResult);
          result.items.push(itemResult);
          continue;
        }

        const region = geo.region;
        const rw = region[2];
        const rh = region[3];
        const state = itemState;
        state.drawCalls = 0;
        acquiredHandles.clear();
        acquired = 0;
        releasedCount = 0;
        peakInUse = 0;
        const itemSaved = snapshotGLState(gl);
        let itemPassCount = 0;
        let shadowsApplied = 0;
        let snapshotFlushed = false;
        try {
          if (!programs) throw new Error('createElementFilterPass: composite programs are unavailable');
          if (!programs.groupLayer) throw new Error('createElementFilterPass: groupLayer program is unavailable');

          let working;
          if (sourceTexture !== undefined && sourceTexture !== null) {
            const rawSrcW = callOpts.sourceWidth !== undefined
              ? Number(callOpts.sourceWidth)
              : (input && typeof input === 'object' && input.sourceWidth !== undefined ? Number(input.sourceWidth) : undefined);
            const rawSrcH = callOpts.sourceHeight !== undefined
              ? Number(callOpts.sourceHeight)
              : (input && typeof input === 'object' && input.sourceHeight !== undefined ? Number(input.sourceHeight) : undefined);
            const srcW = rawSrcW !== undefined ? rawSrcW : vpInfo.width;
            const srcH = rawSrcH !== undefined ? rawSrcH : vpInfo.height;
            const vw = srcW > 0 ? srcW : Math.max(1, rw);
            const vh = srcH > 0 ? srcH : Math.max(1, rh);
            // M1389: pooled snapshot textures carry bucket padding past the
            // captured content (1000x900 copied at texel (0, 0) into a
            // 1024x928 bucket; bottom-up content rows 0..contentHeight).
            // Map the CSS-scaled region onto the content texels inside the
            // texture instead of the padded size; exact-size textures
            // (content === texture) reduce to the legacy formula.
            const snapshotMeta = getSnapshotSourceMeta(sourceTexture);
            const snapshotMetaMatches = snapshotMeta !== null
              && (rawSrcW === undefined || rawSrcW === snapshotMeta.textureWidth)
              && (rawSrcH === undefined || rawSrcH === snapshotMeta.textureHeight);
            if (snapshotMetaMatches) {
              const texW = snapshotMeta.textureWidth;
              const texH = snapshotMeta.textureHeight;
              const contentH = snapshotMeta.contentHeight;
              working = {
                handle: null,
                texture: sourceTexture,
                uvRect: [
                  region[0] / texW,
                  (contentH - (region[1] + region[3])) / texH,
                  (region[0] + region[2]) / texW,
                  (contentH - region[1]) / texH,
                ],
                logicalW: texW,
                logicalH: texH,
              };
            } else {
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
            }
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
            if (!Number.isFinite(boundsX0) || !Number.isFinite(bX0) || !Number.isFinite(bY0) || !Number.isFinite(bX1) || !Number.isFinite(bY1)) {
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
            callIf(gl, 'disable', scissorTestEnum);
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
                callIf(gl, 'disable', scissorTestEnum);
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
          const windowUvClamp = windowUvClampFor(contentTarget, region, windowUvClampScratch);
          const targetFb = targetFramebuffer !== undefined ? targetFramebuffer : (itemSaved.drawFb || null);
          itemTargetFb = targetFb;
          let tv;
          if (targetFb) {
            if (callOpts.targetViewport !== undefined && callOpts.targetViewport !== null) {
              tv = resolveTargetViewport(gl, callOpts.targetViewport, scales.scale, 'apply.targetViewport').viewport;
            } else if (itemSaved.drawFb === targetFb && itemSaved.viewport) {
              tv = itemSaved.viewport;
            } else if (vpInfo.viewport) {
              tv = vpInfo.viewport;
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
          const parentViewport = itemParentViewport;
          parentViewport[0] = tv[0];
          parentViewport[1] = tv[1];
          parentViewport[2] = tv[2];
          parentViewport[3] = tv[3];
          const subViewport = itemSubViewport;
          subViewport[0] = tv[0] + region[0] - originX;
          subViewport[1] = tv[1] + tv[3] - (region[1] - originY) - rh;
          subViewport[2] = rw;
          subViewport[3] = rh;
          bindTarget();
          callIf(gl, 'disable', scissorTestEnum);
          callIf(gl, 'disable', stencilTestEnum);
          callIf(gl, 'disable', depthTestEnum);
          callIf(gl, 'disable', cullFaceEnum);
          callIf(gl, 'enable', blendEnum);
          if (typeof gl.blendEquationSeparate === 'function') {
            gl.blendEquationSeparate(funcAddEnum, funcAddEnum);
          } else if (typeof gl.blendEquation === 'function') {
            gl.blendEquation(funcAddEnum);
          }
          if (typeof gl.blendFuncSeparate === 'function') {
            gl.blendFuncSeparate(oneEnum, enumOf(gl, 'ONE_MINUS_SRC_ALPHA'), oneEnum, enumOf(gl, 'ONE_MINUS_SRC_ALPHA'));
          } else if (typeof gl.blendFunc === 'function') {
            gl.blendFunc(oneEnum, enumOf(gl, 'ONE_MINUS_SRC_ALPHA'));
          }

          // M872 P2-5: the previous shadow's blurred handle is released
          // explicitly at the top of each iteration (before the next
          // `shadowWorking` is computed/reassigned), and the final shadow's
          // handle right after the loop. The main content `working.handle`
          // is never released here — the colour composite below still
          // samples it; blur-chain intermediates stay tracked and are
          // released by the per-item `finally`.
          let priorShadowHandle = null;
          const shadows = geo.shadows;
          for (let si = 0; si < shadows.length; si += 1) {
            const shadow = shadows[si];
            if (priorShadowHandle && priorShadowHandle !== working.handle) {
              releaseTracked(priorShadowHandle);
              priorShadowHandle = null;
            }
            const blurPxShadow = shadow.blur * scales.blurScale;
            shadowWorking.handle = working.handle;
            shadowWorking.texture = working.texture;
            shadowWorking.uvRect[0] = working.uvRect[0];
            shadowWorking.uvRect[1] = working.uvRect[1];
            shadowWorking.uvRect[2] = working.uvRect[2];
            shadowWorking.uvRect[3] = working.uvRect[3];
            shadowWorking.logicalW = working.logicalW;
            shadowWorking.logicalH = working.logicalH;
            if (blurPxShadow > 0) {
              runBlurChain(
                gl, programs, setU, acquireTracked, releaseTracked, state, shadowWorking,
                blurPxShadow, geo.algorithm, geo.levels, windowUvClamp,
                // Shadow blur must never early-release the snapshot handle:
                // the main content composite below still samples it.
                false, null, null,
                !geo.levelsExplicit,
              );
              itemPassCount += BLUR_CHAIN_OUT.passCount;
            }
            const dxPx = Math.round(shadow.dx * scales.scale);
            const dyPx = Math.round(shadow.dy * scales.scale);
            const shadowViewportX = subViewport[0] + dxPx;
            const shadowViewportY = subViewport[1] - dyPx;
            bindTarget();
            callIf(gl, 'enable', blendEnum);
            callIf(gl, 'viewport',
              shadowViewportX, shadowViewportY, rw, rh);
            callIf(gl, 'useProgram', programs.shadow);
            callIf(gl, 'activeTexture', texture0);
            callIf(gl, 'bindTexture', textureTarget, shadowWorking.texture);
            setU.i1(programs.shadow, 'u_texture', 0);
            setU.f4(programs.shadow, 'u_uvRect', shadowWorking.uvRect);
            setU.f4(programs.shadow, 'u_shadowColor', shadow.color);
            setU.f1(programs.shadow, 'u_shadowAlpha', clamp01(geo.opacity) * clamp01(geo.filterAlpha) * clamp01(shadow.color[3]));
            if (typeof gl.bindVertexArray === 'function') {
              const vao = resolveDefaultVao();
              callIf(gl, 'bindVertexArray', vao || null);
            }
            callIf(gl, 'drawArrays', triStripEnum, 0, 4);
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

          const blurViewportWidth = vpInfo.width;
          const blurViewportHeight = vpInfo.height;
          const blurTargetFb = targetFb;
          if (geo.blurPx > 0) {
            stats.blurCalls += 1;
            let blurBaseOpts = null;
            if (customBlur) {
              blurBaseOpts = {
                region: region.slice(),
                radius: geo.radius.slice(),
              };
              if (geo.verticalRadii) blurBaseOpts.verticalRadii = geo.verticalRadii.slice();
              if (geo.mask) blurBaseOpts.mask = cloneFilterGeoMask(geo.mask);
              blurBaseOpts.blurPx = geo.blurPx;
              blurBaseOpts.blurCss = geo.blurCss;
              blurBaseOpts.opacity = geo.opacity;
              blurBaseOpts.filterAlpha = geo.filterAlpha;
              blurBaseOpts.algorithm = geo.algorithm;
              blurBaseOpts.levels = geo.levels;
              blurBaseOpts.viewportWidth = blurViewportWidth;
              blurBaseOpts.viewportHeight = blurViewportHeight;
              blurBaseOpts.item = item;
              blurBaseOpts.itemIndex = itemIndex;
              blurBaseOpts.order = order;
              blurBaseOpts.nodeId = itemResult.nodeId;
              blurBaseOpts.earlyRelease = earlyRelease;
              blurBaseOpts.targetFramebuffer = blurTargetFb;
            }
            runBlurChain(
              gl, programs, setU, acquireTracked, releaseTracked, state, working,
              geo.blurPx, geo.algorithm, geo.levels, windowUvClamp,
              earlyRelease, customBlur, blurBaseOpts,
            );
            itemPassCount += BLUR_CHAIN_OUT.passCount;
          }

          const ellipticalMask = Array.isArray(geo.verticalRadii)
            && !verticalRadiiEqual(geo.verticalRadii, geo.radius);
          const groupProgram = ellipticalMask
            ? (getEllipticalGroupLayerProgram(gl) || programs.groupLayer)
            : programs.groupLayer;
          bindTarget();
          callIf(gl, 'enable', blendEnum);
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
          if (ellipticalMask) setU.f4(groupProgram, 'u_radiusY', geo.verticalRadii);
          setU.i1(groupProgram, 'u_blendId', 0);
          setU.i1(groupProgram, 'u_premult', 1);
          setU.i1(groupProgram, 'u_backdropPremult', 1);

          const contentOffsetX = contentTarget[0] - region[0];
          const contentOffsetY = contentTarget[1] - region[1];
          groupQuadMatrixScratch[6] = region[0];
          groupQuadMatrixScratch[7] = region[1];
          setU.m3(groupProgram, 'u_matrix', groupQuadMatrixScratch);
          setU.f2(groupProgram, 'u_contentOffsetPx', contentOffsetX, contentOffsetY);
          setU.f2(groupProgram, 'u_quadSizePx', rw, rh);

          const gf = geo.groupFilter;
          setU.i1(groupProgram, 'u_filterStepCount', gf ? gf.stepCount : 0);
          setU.f1(groupProgram, 'u_filterAlpha', gf ? gf.alpha : geo.filterAlpha);
          setU.fv1(groupProgram, 'u_filterMatrixData', gf ? gf.matrices : EMPTY_GROUP_FILTER_MATRICES);
          setU.fv1(groupProgram, 'u_filterOffsetData', gf ? gf.offsets : EMPTY_GROUP_FILTER_OFFSETS);

          callIf(gl, 'drawArrays', triStripEnum, 0, 4);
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
          if (acquiredHandles.size > 0) {
            for (const handle of acquiredHandles) releaseTracked(handle);
          }
          restoreGLState(gl, itemSaved);
        }
        result.results.push(itemResult);
        result.items.push(itemResult);
      }

      stats.runs += 1;
      return result;
    } catch (err) {
      if (err instanceof ValueCoreAdapterError) throw err;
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
    for (let i = 0; i < COMPOSITE_DIRECT_COPY_KEYS.length; i += 1) {
      const key = COMPOSITE_DIRECT_COPY_KEYS[i];
      if (ctx[key] !== undefined && mergedOpts[key] === undefined) mergedOpts[key] = ctx[key];
    }
    for (let i = 0; i < COMPOSITE_PASSTHROUGH_KEYS.length; i += 1) {
      const key = COMPOSITE_PASSTHROUGH_KEYS[i];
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
    const vpInput = callOpts.viewport !== undefined ? callOpts.viewport : ctx.viewport;
    const scales = resolveDprAndScales(callOpts, factoryOptions, vpInput, true);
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
    // M958: an all-identity filter segment needs no offscreen pre-draw snapshot
    // at all — present() draws each item directly once with original alpha and
    // never acquires an FBO or copies pixels.
    let needsSnapshot = false;
    for (let i = 0; i < segmentItems.length; i += 1) {
      if (!isIdentityFilterPlan(segmentItems[i])) {
        needsSnapshot = true;
        break;
      }
    }
    if (!needsSnapshot) {
      const presentIdentitySegment = (presentCtx, presentOpts = {}) => {
        const presentCallOpts = presentOpts && typeof presentOpts === 'object' ? presentOpts : {};
        const segItems = extractFilterSegmentItems(presentCtx, presentCallOpts) || segmentItems;
        const fullPlan = presentCtx && typeof presentCtx === 'object' && presentCtx.plan !== undefined ? presentCtx.plan : presentCtx;
        const mergedOpts = { ...presentCallOpts, earlyRelease: false };
        delete mergedOpts.sourceTexture;
        delete mergedOpts.sourceWidth;
        delete mergedOpts.sourceHeight;
        if (mergedOpts.viewport === undefined && presentCtx && presentCtx.viewport !== undefined) mergedOpts.viewport = presentCtx.viewport;
        mergedOpts.filterItems = segItems;
        const res = apply(fullPlan, mergedOpts);
        return { ...res, segmentAppliedCount: res ? res.appliedCount || 0 : 0, snapshotTexture: null, identityFastPath: true };
      };
      return {
        ok: true,
        phase: 'pre-draw-snapshot',
        segmentIndex: ctx.segmentIndex !== undefined ? ctx.segmentIndex : null,
        backdropHover: ctx.backdropHover !== undefined ? ctx.backdropHover : null,
        itemCount: segmentItems.length,
        sourceTexture: null,
        sourceWidth: 0,
        sourceHeight: 0,
        viewport: vpInfo.viewport.slice(),
        snapshotFlushed: false,
        liveCanvas: true,
        identityFastPath: true,
        present: presentIdentitySegment,
        release: () => {},
      };
    }
    const pool = resolvePoolForCall(true);
    const saved = snapshotGLState(gl);
    try {
      callIf(gl, 'flush');
      const contentWidth = Math.ceil(vpInfo.width);
      const contentHeight = Math.ceil(vpInfo.height);
      const handle = pool.acquire({ width: contentWidth, height: contentHeight, needDepth: false });
      let contentCaptured = false;
      try {
        callIf(gl, 'bindFramebuffer', enumOf(gl, 'DRAW_FRAMEBUFFER'), handle.framebuffer);
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
        if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
        callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT'));
        callIf(gl, 'bindFramebuffer', enumOf(gl, 'READ_FRAMEBUFFER'), saved.drawFb || null);
        // M1434: the blit fallback copies the capture 1:1 into the bottom-left
        // content rect (same placement as copyTexSubImage2D at (0, 0)) instead
        // of stretching it over the pooled bucket (1000x900 -> 1024x928), and
        // records the same snapshot source meta so downstream UV/region
        // mapping is identical on both capture paths.
        if (typeof gl.blitFramebuffer === 'function' && typeof gl.copyTexSubImage2D !== 'function') {
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          gl.blitFramebuffer(
            vpInfo.viewport[0], vpInfo.viewport[1],
            vpInfo.viewport[0] + contentWidth, vpInfo.viewport[1] + contentHeight,
            0, 0, contentWidth, contentHeight,
            enumOf(gl, 'COLOR_BUFFER_BIT'), enumOf(gl, 'NEAREST'),
          );
          contentCaptured = true;
        } else if (typeof gl.copyTexSubImage2D === 'function') {
          callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
          callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), handle.texture);
          gl.copyTexSubImage2D(
            enumOf(gl, 'TEXTURE_2D'), 0, 0, 0,
            vpInfo.viewport[0], vpInfo.viewport[1], contentWidth, contentHeight,
          );
          callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), null);
          contentCaptured = true;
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
        let cleanupErr = null;
        try { pool.release(handle); } catch (e) { cleanupErr = e; }
        if (cleanupErr) {
          const error = new RenderContractError([{ index: null, nodeId: null, field: 'fbo-release', reason: `filter snapshot failure cleanup threw: ${cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr)}`, valueSummary: null }], 1);
          error.cause = err;
          throw error;
        }
        throw err;
      }
      if (contentCaptured) {
        registerSnapshotSourceMeta(handle.texture, {
          contentWidth,
          contentHeight,
          textureWidth: handle.width,
          textureHeight: handle.height,
          framebuffer: handle.framebuffer,
        });
      }
      const sourceTexture = handle.texture;
      const sourceWidth = handle.width;
      const sourceHeight = handle.height;
      const sourceBounds = contentCaptured ? [0, 0, contentWidth, contentHeight] : [0, 0, handle.width, handle.height];
      const releaseSnapshot = () => {
        unregisterSnapshotSourceMeta(handle.texture);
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
        for (let i = 0; i < PRESENT_CALL_COPY_KEYS.length; i += 1) {
          const key = PRESENT_CALL_COPY_KEYS[i];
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
        sourceBounds,
        contentWidth: sourceBounds[2],
        contentHeight: sourceBounds[3],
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
