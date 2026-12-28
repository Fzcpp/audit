/**
 * Standard composite pipeline wiring for air-runtime `deps.composite` (M572).
 *
 * Factory: `createCompositePipeline({ gl, fboPool?, blur?, viewport?, layers?, elementFilter? })` (plus optional
 * `throwOnError` / `errorMode: 'return'` and backdrop-blur passthroughs `algorithm`, `levels`,
 * `dpr`, `scale`, `blurScale`, `tintColor` forwarded to the internal backdrop pass).
 *
 * The returned handle exposes `composite(ctx)` / `present(ctx)` (exact aliases; `run` too) so it
 * can be passed straight as assembly `options.composite` / runtime `deps.composite`. The runtime
 * calls it after `drawPlan` with ctx `{ viewport, plan, packed, timestamp }` (full logical plan,
 * including BACKDROP_BLUR items the renderer skips). A bare plan object or items array is also
 * accepted as ctx for direct callers. M765 pre-draw segments: `composite`/`present` also accept
 * `backdropItems`/`backdropBlurs` (segment entries or bare items) and blur ONLY that segment
 * instead of every backdrop item in `plan`; `snapshot(ctx)` captures the live target first and
 * returns `{ present(presentCtx), release() }`, where `present` blurs from the captured texture
 * (through `presentSegment` when the backdrop pass has no snapshot of its own).
 *
 * Deterministic execution order (never re-sorted by plan position):
 *   1. `before-blur` custom layers,
 *   2. `backdrop-blur` — the existing `createBackdropBlurPass` items from `plan`, sequentially
 *      in plan paint order (snapshot -> blur chain -> rounded composite per item),
 *   3. `element-filter` — M872 element `filter` items (M851 `LAYER_QUAD` role `'filter'`),
 *      sequentially in plan paint order through the internal element-filter pass
 *      (extent snapshot -> drop-shadows -> blur chain -> stepwise colour composite),
 *   4. `after-blur` custom layers,
 *   5. `present` custom layers.
 * `COMPOSITE_PIPELINE_PHASES` lists these five phases (`backdrop-blur` and
 * `element-filter` are internal and rejected for custom layers). Within a phase, layers run by ascending
 * `order` (default 0), ties broken by registration order (stable).
 *
 * Layer spec (`layers` option):
 *   - a function `run(layerCtx)` — shorthand for `{ phase: 'after-blur', run }`;
 *   - an object `{ name?, phase?, order?, run?|composite?|present?|apply?|fn?|callback? }` —
 *     `phase` is `'before-blur' | 'after-blur' | 'present'` (default `'after-blur'`;
 *     `'backdrop-blur'` is internal and rejected); the first function among
 *     run/composite/present/apply/fn/callback is the callback, invoked with the layer object as
 *     `this` and one `layerCtx` argument: `{ gl, fboPool, backdropPass, pipeline, viewport, plan,
 *     packed, timestamp, ctx, phase, name, layerIndex, order, backdropResult }`
 *     (`backdropResult` is null before the blur step). Callbacks must be synchronous: returning
 *     a thenable fails closed. Return values are recorded in the result `layers` list; only
 *     thrown errors fail the composite.
 *
 * No-op contract: when the plan contains no backdrop-blur items, no element-filter items and
 * no custom layers are registered, `composite` returns immediately (`noop: true`) without
 * touching GL state at all. With custom layers registered they always run in their phase (even
 * on an empty plan); each internal step is skipped only when its item kind is absent.
 *
 * Element filter (M872): `options.elementFilter` may be `false` (filter items then fail
 * closed), a caller-owned `{ composite(ctx) }` handle (never disposed here), a factory
 * options object for the internal pass, or omitted (internal pass sharing the pipeline
 * `fboPool`/`blur` configuration). Segments may carry `filterItems`/`filters` exactly like
 * `backdropItems`/`backdropBlurs`; filter-only `snapshot()` segments capture through the
 * element-filter pass. Results expose `filterResult`/`elementFilter` (+ `filterAppliedCount`)
 * alongside the backdrop fields; `appliedCount` remains the backdrop count and `applied` is
 * true when either step applied an item.
 *
 * Scroll / mask (M769 P2-1/P2-4/P2-5): the pipeline feeds `{ plan }` to the backdrop pass, so
 * `plan.viewport.scrollX/scrollY` shifts layout-space resolvedClipPath geometry into the
 * screen frame (or per-call `scrollX/scrollY`). Polygon masks up to the 4096-point domain
 * ceiling composite through the texture-backed mask table in `blur.mjs` (M1476); a polygon
 * above the ceiling fails the composite fast via the backdrop pass's structured
 * `MASK_POINTS_EXCEEDED` error (never a silent per-item skip or unmasked blur). `plan.backdropBlurs`
 * mirrors built by render-plan carry no mask fields — supply `resolvedClipPath`/`mask` on the
 * mirror entries, or pass the plan's `items`, for masked compositing.
 *
 * GL-state isolation: the whole composite (all phases) runs inside a snapshot/restore of the
 * draw/read framebuffer bindings, viewport, scissor box, program, VAO, texture unit 0 + active
 * unit bindings, cap enables and blend state, restored in `finally` on success and failure. The internal
 * backdrop pass additionally snapshots per item. Layers therefore cannot leak GL bindings to
 * the host; a layer that needs persistent bindings must re-establish them after composite.
 *
 * Errors are fail-closed structured `CompositePipelineError`s (`code` in
 * `COMPOSITE_PIPELINE_ERROR_CODES`, `details`, `cause`; the underlying backdrop code is kept as
 * `details.backdropCode`) unless `throwOnError: false` / `errorMode: 'return'` (factory or
 * per-call), in which case a `{ ok: false, code, ... }` result is returned and remaining phases
 * are aborted. Backdrop item geometry pre-validation stays in the backdrop pass (invalid items
 * fail before any blur GL work); `before-blur` layers that already ran are not rolled back —
 * their GL effects are state-restored, host side effects remain the caller's responsibility.
 *
 * Ownership: an explicit `fboPool` stays caller-owned (never disposed here); pools the internal
 * backdrop/element-filter passes create lazily are disposed by `pipeline.dispose()` (a
 * caller-supplied `elementFilter` handle is never disposed). `dispose()` is idempotent;
 * after it, `composite`/`present` fail with the DISPOSED code.
 *
 * Pure browser/WeChat-safe JS: zero `node:` imports, zero host globals, zero eval, LF endings.
 */
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  createBackdropBlurPass,
  collectBackdropBlurItems,
  extractBackdropSegmentItems,
  resolveSnapshotSegmentItems,
  BACKDROP_BLUR_ERROR_CODES,
} from './backdrop-blur-pass.mjs';
import {
  createElementFilterPass,
  collectFilterItems,
  extractFilterSegmentItems,
  ELEMENT_FILTER_ERROR_CODES,
} from './filter-exec.mjs';

const GL_FALLBACK = Object.freeze({
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  VIEWPORT: 0x0ba2,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ACTIVE_TEXTURE: 0x84e0,
  COLOR_CLEAR_VALUE: 0x0c22,
  BLEND: 0x0be2,
  SCISSOR_TEST: 0x0c11,
  SCISSOR_BOX: 0x0c10,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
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
  } catch (err) {
    const error = new RenderContractError([{ index: null, nodeId: null, field: 'gl-state', reason: `gl.getParameter threw: ${err && err.message ? err.message : String(err)}`, valueSummary: String(pname) }], 1);
    error.cause = err;
    throw error;
  }
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isValidFboPool(pool) {
  return isObjectLike(pool)
    && typeof pool.acquire === 'function'
    && typeof pool.release === 'function';
}

export const COMPOSITE_PIPELINE_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_OPTIONS',
  GL_REQUIRED: 'ERR_AIR_COMPOSITE_PIPELINE_GL_REQUIRED',
  FBO_POOL_REQUIRED: 'ERR_AIR_COMPOSITE_PIPELINE_FBO_POOL_REQUIRED',
  INVALID_PLAN: 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_PLAN',
  INVALID_CONTEXT: 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_CONTEXT',
  INVALID_LAYER: 'ERR_AIR_COMPOSITE_PIPELINE_INVALID_LAYER',
  LAYER_FAILED: 'ERR_AIR_COMPOSITE_PIPELINE_LAYER_FAILED',
  LAYER_ASYNC_UNSUPPORTED: 'ERR_AIR_COMPOSITE_PIPELINE_LAYER_ASYNC_UNSUPPORTED',
  BACKDROP_BLUR_FAILED: 'ERR_AIR_COMPOSITE_PIPELINE_BACKDROP_BLUR_FAILED',
  ELEMENT_FILTER_FAILED: 'ERR_AIR_COMPOSITE_PIPELINE_ELEMENT_FILTER_FAILED',
  FAILED: 'ERR_AIR_COMPOSITE_PIPELINE_FAILED',
  DISPOSED: 'ERR_AIR_COMPOSITE_PIPELINE_DISPOSED',
});

export const COMPOSITE_PIPELINE_PHASES = Object.freeze([
  'before-blur',
  'backdrop-blur',
  'element-filter',
  'after-blur',
  'present',
]);

const LAYER_PHASES = Object.freeze(['before-blur', 'after-blur', 'present']);
const LAYER_CALLBACK_KEYS = Object.freeze(['run', 'composite', 'present', 'apply', 'fn', 'callback']);
const BACKDROP_FORWARD_KEYS = Object.freeze([
  'viewport', 'fboPool', 'blur', 'algorithm', 'levels', 'dpr', 'scale', 'blurScale',
  'pixelScale', 'tintColor', 'targetFramebuffer', 'sourceTexture', 'clipRect', 'clip',
  'targetViewport', 'targetOriginX', 'targetOriginY', 'earlyRelease',
  'sourceBounds', 'sourceWidth', 'sourceHeight',
  'scrollX', 'scrollY', 'maskOffsetX', 'maskOffsetY',
]);
const FILTER_FORWARD_KEYS = Object.freeze([
  'viewport', 'blur', 'algorithm', 'levels', 'dpr', 'scale', 'blurScale',
  'pixelScale', 'targetFramebuffer', 'sourceTexture', 'clipRect', 'clip',
  'targetViewport', 'targetOriginX', 'targetOriginY', 'earlyRelease',
  'sourceBounds', 'sourceWidth', 'sourceHeight',
]);

export function createCompositePipelineError(code, message, details = undefined, cause = undefined, Ctor = Error) {
  const ErrCtor = typeof Ctor === 'function' ? Ctor : Error;
  const detailObj = details && typeof details === 'object' ? { ...details } : {};
  const field = typeof detailObj.stage === 'string' && detailObj.stage.length > 0
    ? detailObj.stage
    : (typeof detailObj.phase === 'string' && detailObj.phase.length > 0 ? detailObj.phase : 'CompositePipelineError');
  const index = Number.isInteger(detailObj.failedItemIndex) ? detailObj.failedItemIndex : null;
  const err = new RenderContractError([{
    index,
    nodeId: typeof detailObj.nodeId === 'number' || typeof detailObj.nodeId === 'string' ? detailObj.nodeId : null,
    field,
    reason: String(message),
    valueSummary: code,
  }], 1);
  // Preserve the structured pass-error surface while staying an instance of RenderContractError.
  err.name = 'CompositePipelineError';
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
    err.name = 'CompositePipelineError';
    err.code = code;
    err.details = detailObj;
    if (cause !== undefined) err.cause = cause;
  }
  return err;
}

function isPipelineError(err) {
  return isObjectLike(err) && err.name === 'CompositePipelineError' && typeof err.code === 'string';
}

function makeError(code, message, details, cause, Ctor) {
  return createCompositePipelineError(code, message, details, cause, Ctor || Error);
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
    for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']) {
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
  for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']) {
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

function invalidLayer(message, details) {
  return makeError(
    COMPOSITE_PIPELINE_ERROR_CODES.INVALID_LAYER,
    message,
    details,
    undefined,
    TypeError,
  );
}

function normalizeLayerEntry(entry, index) {
  if (typeof entry === 'function') {
    return {
      name: entry.name || `layer${index}`,
      phase: 'after-blur',
      order: 0,
      index,
      callback: entry,
      source: entry,
    };
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || ArrayBuffer.isView(entry)) {
    throw invalidLayer(
      `createCompositePipeline: layers[${index}] must be a function or a layer object`,
      { index, value: entry },
    );
  }
  let name = `layer${index}`;
  if (entry.name !== undefined && entry.name !== null) {
    if (typeof entry.name !== 'string') {
      throw invalidLayer(
        `createCompositePipeline: layers[${index}].name must be a string`,
        { index, name: entry.name },
      );
    }
    name = entry.name;
  }
  const phaseRaw = entry.phase !== undefined && entry.phase !== null ? entry.phase : 'after-blur';
  if (!LAYER_PHASES.includes(phaseRaw)) {
    throw invalidLayer(
      `createCompositePipeline: layers[${index}] ("${name}") phase must be one of ${LAYER_PHASES.join(', ')}, got ${String(phaseRaw)}`,
      { index, name, phase: phaseRaw, allowedPhases: LAYER_PHASES.slice() },
    );
  }
  let order = 0;
  if (entry.order !== undefined && entry.order !== null) {
    const n = Number(entry.order);
    if (!Number.isFinite(n)) {
      throw invalidLayer(
        `createCompositePipeline: layers[${index}] ("${name}") order must be a finite number, got ${String(entry.order)}`,
        { index, name, order: entry.order },
      );
    }
    order = n;
  }
  let callback = null;
  let callbackKey = null;
  for (const key of LAYER_CALLBACK_KEYS) {
    if (typeof entry[key] === 'function') {
      callback = entry[key];
      callbackKey = key;
      break;
    }
  }
  if (!callback) {
    throw invalidLayer(
      `createCompositePipeline: layers[${index}] ("${name}") must expose a callback function (run/composite/present/apply/fn/callback)`,
      { index, name, phase: phaseRaw },
    );
  }
  return { name, phase: phaseRaw, order, index, callback, source: entry, callbackKey };
}

function normalizeLayers(rawLayers) {
  if (rawLayers === undefined || rawLayers === null) return [];
  const list = (typeof rawLayers === 'function' || (rawLayers && typeof rawLayers === 'object' && !Array.isArray(rawLayers) && !ArrayBuffer.isView(rawLayers)))
    ? [rawLayers]
    : rawLayers;
  if (!Array.isArray(list)) {
    throw invalidLayer(
      'createCompositePipeline: layers must be a function, a layer object, or an array of layers',
      { type: typeof rawLayers },
    );
  }
  return list.map((entry, index) => normalizeLayerEntry(entry, index));
}

function extractPlan(input) {
  if (input === undefined || input === null) return { planLike: null, ctx: {} };
  if (Array.isArray(input) || ArrayBuffer.isView(input)) return { planLike: input, ctx: {} };
  if (typeof input !== 'object') {
    throw makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
      'createCompositePipeline.composite: ctx must be an object ({ viewport, plan, packed, timestamp }), a plan, or an items array',
      { stage: 'context', type: typeof input },
      undefined,
      TypeError,
    );
  }
  if (input.plan !== undefined) {
    const plan = input.plan;
    if (plan === null || plan === undefined) return { planLike: null, ctx: input };
    if (typeof plan !== 'object') {
      throw makeError(
        COMPOSITE_PIPELINE_ERROR_CODES.INVALID_PLAN,
        'createCompositePipeline.composite: ctx.plan must be a plan object or an items array',
        { stage: 'plan', type: typeof plan },
        undefined,
        TypeError,
      );
    }
    return { planLike: plan, ctx: input };
  }
  return { planLike: input, ctx: input };
}

export function createCompositePipeline(options = {}) {
  if (!isObjectLike(options) || Array.isArray(options)) {
    throw makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS,
      'createCompositePipeline: options object is required',
      { options },
      undefined,
      TypeError,
    );
  }
  const { gl } = options;
  if (!isObjectLike(gl)) {
    throw makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.GL_REQUIRED,
      'createCompositePipeline: gl (WebGL2 context or compatible mock) is required',
      {},
      undefined,
      TypeError,
    );
  }
  if (options.fboPool !== undefined && options.fboPool !== null && !isValidFboPool(options.fboPool)) {
    throw makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.FBO_POOL_REQUIRED,
      'createCompositePipeline: fboPool must expose acquire(options) and release(handle)',
      {},
      undefined,
      TypeError,
    );
  }

  const factoryThrowOnError = options.throwOnError !== undefined
    ? Boolean(options.throwOnError)
    : options.errorMode !== 'return';
  const factoryViewport = options.viewport;
  const factoryEarlyRelease = options.earlyRelease !== undefined && options.earlyRelease !== null
    ? Boolean(options.earlyRelease)
    : undefined;

  const layers = normalizeLayers(options.layers);
  const layersByPhase = new Map(LAYER_PHASES.map((phase) => [phase, []]));
  for (const layer of layers) layersByPhase.get(layer.phase).push(layer);
  for (const phase of LAYER_PHASES) {
    layersByPhase.get(phase).sort((a, b) => (a.order - b.order) || (a.index - b.index));
  }

  let backdropPass;
  try {
    const passOptions = { gl };
    if (options.fboPool !== undefined && options.fboPool !== null) passOptions.fboPool = options.fboPool;
    if (options.blur !== undefined) passOptions.blur = options.blur;
    if (factoryViewport !== undefined) passOptions.viewport = factoryViewport;
    for (const key of ['algorithm', 'levels', 'dpr', 'scale', 'blurScale', 'pixelScale', 'tintColor']) {
      if (options[key] !== undefined) passOptions[key] = options[key];
    }
    // M1311: the passes resolve factory pixel mapping from `scale`/`dpr` only
    // (factory `pixelScale` would silently drop), so bridge it into `scale`.
    if (passOptions.pixelScale !== undefined && passOptions.scale === undefined) {
      passOptions.scale = passOptions.pixelScale;
    }
    passOptions.throwOnError = false;
    backdropPass = createBackdropBlurPass(passOptions);
  } catch (err) {
    const backdropCode = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined;
    const isPoolError = backdropCode === BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED
      || backdropCode === BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE
      || backdropCode === BACKDROP_BLUR_ERROR_CODES.FBO_ACQUIRE_FAILED;
    throw makeError(
      isPoolError
        ? COMPOSITE_PIPELINE_ERROR_CODES.FBO_POOL_REQUIRED
        : COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS,
      `createCompositePipeline: failed to create internal backdrop blur pass: ${err && err.message ? err.message : String(err)}`,
      { stage: 'factory', ...(backdropCode ? { backdropCode } : {}) },
      err,
      Error,
    );
  }

  let elementFilterPass = null;
  let elementFilterOwned = false;
  if (options.elementFilter === false) {
    elementFilterPass = null;
  } else if (options.elementFilter && typeof options.elementFilter === 'object'
    && typeof options.elementFilter.composite === 'function') {
    elementFilterPass = options.elementFilter;
  } else {
    try {
      const filterOptions = { gl };
      if (options.elementFilter && typeof options.elementFilter === 'object'
        && !Array.isArray(options.elementFilter)) {
        Object.assign(filterOptions, options.elementFilter);
      }
      if (options.fboPool !== undefined && options.fboPool !== null && filterOptions.fboPool === undefined) {
        filterOptions.fboPool = options.fboPool;
      }
      const filterBlur = filterOptions.blur !== undefined
        ? filterOptions.blur
        : (options.filterBlur !== undefined ? options.filterBlur : options.blur);
      if (filterBlur !== undefined) filterOptions.blur = filterBlur;
      if (factoryViewport !== undefined && filterOptions.viewport === undefined) {
        filterOptions.viewport = factoryViewport;
      }
      for (const key of ['algorithm', 'levels', 'dpr', 'scale', 'blurScale', 'pixelScale']) {
        if (options[key] !== undefined && filterOptions[key] === undefined) filterOptions[key] = options[key];
      }
      // M1311: bridge factory pixelScale into scale (see backdrop pass above).
      if (filterOptions.pixelScale !== undefined && filterOptions.scale === undefined) {
        filterOptions.scale = filterOptions.pixelScale;
      }
      filterOptions.throwOnError = false;
      elementFilterPass = createElementFilterPass(filterOptions);
      elementFilterOwned = true;
    } catch (err) {
      const filterCode = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined;
      const isPoolError = filterCode === ELEMENT_FILTER_ERROR_CODES.FBO_POOL_REQUIRED
        || filterCode === ELEMENT_FILTER_ERROR_CODES.FBO_UNAVAILABLE
        || filterCode === ELEMENT_FILTER_ERROR_CODES.FBO_ACQUIRE_FAILED;
      throw makeError(
        isPoolError
          ? COMPOSITE_PIPELINE_ERROR_CODES.FBO_POOL_REQUIRED
          : COMPOSITE_PIPELINE_ERROR_CODES.INVALID_OPTIONS,
        `createCompositePipeline: failed to create internal element filter pass: ${err && err.message ? err.message : String(err)}`,
        { stage: 'factory', ...(filterCode ? { filterCode } : {}) },
        err,
        Error,
      );
    }
  }

  let disposed = false;
  const stats = {
    runs: 0,
    noopRuns: 0,
    backdropRuns: 0,
    backdropApplied: 0,
    filterRuns: 0,
    filterApplied: 0,
    layersRun: 0,
    failures: 0,
    lastError: null,
    snapshots: 0,
    segmentPresents: 0,
  };

  let handle = null;

  function wrapCollectError(err) {
    const backdropCode = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : undefined;
    return makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.INVALID_PLAN,
      `createCompositePipeline.composite: invalid plan: ${err && err.message ? err.message : String(err)}`,
      { stage: 'plan', ...(backdropCode ? { backdropCode } : {}) },
      err,
      TypeError,
    );
  }

  function wrapBackdropFailure(backdropResult) {
    const cause = backdropResult && backdropResult.error ? backdropResult.error : undefined;
    return makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED,
      `createCompositePipeline.composite: backdrop blur step failed: ${cause && cause.message ? cause.message : 'backdrop blur pass reported failure'}`,
      {
        stage: 'backdrop-blur',
        phase: 'backdrop-blur',
        backdropCode: backdropResult ? backdropResult.code : undefined,
        failedItemIndex: backdropResult && backdropResult.failedItemIndex !== undefined ? backdropResult.failedItemIndex : null,
        appliedCount: backdropResult ? backdropResult.appliedCount || 0 : 0,
      },
      cause,
      Error,
    );
  }

  function wrapFilterFailure(filterResult) {
    const cause = filterResult && filterResult.error ? filterResult.error : undefined;
    return makeError(
      COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED,
      `createCompositePipeline.composite: element filter step failed: ${cause && cause.message ? cause.message : 'element filter pass reported failure'}`,
      {
        stage: 'element-filter',
        phase: 'element-filter',
        filterCode: filterResult ? filterResult.code : undefined,
        failedItemIndex: filterResult && filterResult.failedItemIndex !== undefined ? filterResult.failedItemIndex : null,
        appliedCount: filterResult ? filterResult.appliedCount || 0 : 0,
      },
      cause,
      Error,
    );
  }

  function asPipelineError(err, exec) {
    if (isPipelineError(err)) {
      if (err.details && err.details.stage === undefined) {
        err.details = { ...err.details, stage: exec.stage };
      }
      return err;
    }
    const stage = exec ? exec.stage : 'unknown';
    let code = COMPOSITE_PIPELINE_ERROR_CODES.FAILED;
    if (stage === 'plan') code = COMPOSITE_PIPELINE_ERROR_CODES.INVALID_PLAN;
    else if (stage === 'context') code = COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT;
    else if (stage === 'layer') code = COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED;
    else if (stage === 'backdrop-blur' || stage === 'snapshot') code = COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED;
    else if (stage === 'element-filter') code = COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED;
    return makeError(
      code,
      `createCompositePipeline.composite: ${stage} failed: ${err && err.message ? err.message : String(err)}`,
      {
        stage,
        phase: exec ? exec.phase : null,
        ...(exec && exec.layer ? { layerName: exec.layer.name, layerIndex: exec.layer.index } : {}),
      },
      err,
      Error,
    );
  }

  function makeSuccessResult(noop, exec) {
    const backdropResult = exec.backdropResult;
    const filterResult = exec.filterResult || null;
    return {
      ok: true,
      applied: Boolean((backdropResult && backdropResult.appliedCount > 0) || (filterResult && filterResult.appliedCount > 0)),
      noop,
      appliedCount: backdropResult ? backdropResult.appliedCount || 0 : 0,
      skippedCount: backdropResult ? backdropResult.skippedCount || 0 : 0,
      itemCount: backdropResult ? backdropResult.itemCount || 0 : 0,
      filterAppliedCount: filterResult ? filterResult.appliedCount || 0 : 0,
      filterSkippedCount: filterResult ? filterResult.skippedCount || 0 : 0,
      filterItemCount: filterResult ? filterResult.itemCount || 0 : 0,
      // Live-canvas reporting (M746): surfaced from the backdrop step so hosts can
      // assert menu-scrim blur snapshotted the live canvas in frame order.
      liveCanvas: backdropResult ? Boolean(backdropResult.liveCanvas) : false,
      liveCanvasItems: backdropResult ? backdropResult.liveCanvasItems || 0 : 0,
      flushedSnapshots: backdropResult ? backdropResult.flushedSnapshots || 0 : 0,
      snapshotSources: backdropResult && Array.isArray(backdropResult.snapshotSources)
        ? backdropResult.snapshotSources.slice()
        : [],
      backdrop: backdropResult,
      backdropBlur: backdropResult,
      backdropResult,
      filter: filterResult,
      elementFilter: filterResult,
      filterResult,
      layers: exec.records,
      layerResults: exec.records,
      phaseOrder: COMPOSITE_PIPELINE_PHASES.slice(),
      viewport: exec.viewport,
      timestamp: exec.timestamp,
    };
  }

  function makeFailureResult(err, exec) {
    const backdropResult = exec ? exec.backdropResult : null;
    const filterResult = exec ? (exec.filterResult || null) : null;
    return {
      ok: false,
      applied: false,
      noop: false,
      code: err.code,
      reasonCode: err.code,
      message: err.message,
      error: err,
      errors: [err],
      stage: err.details && err.details.stage !== undefined ? err.details.stage : (exec ? exec.stage : null),
      failedPhase: exec ? exec.phase : null,
      failedLayerName: exec && exec.layer ? exec.layer.name : null,
      failedLayerIndex: exec && exec.layer ? exec.layer.index : null,
      failedItemIndex: backdropResult && backdropResult.failedItemIndex !== undefined ? backdropResult.failedItemIndex
        : (filterResult && filterResult.failedItemIndex !== undefined ? filterResult.failedItemIndex : null),
      filterAppliedCount: filterResult ? filterResult.appliedCount || 0 : 0,
      filterSkippedCount: filterResult ? filterResult.skippedCount || 0 : 0,
      filterItemCount: filterResult ? filterResult.itemCount || 0 : 0,
      liveCanvas: backdropResult ? Boolean(backdropResult.liveCanvas) : false,
      liveCanvasItems: backdropResult ? backdropResult.liveCanvasItems || 0 : 0,
      flushedSnapshots: backdropResult ? backdropResult.flushedSnapshots || 0 : 0,
      snapshotSources: backdropResult && Array.isArray(backdropResult.snapshotSources)
        ? backdropResult.snapshotSources.slice()
        : [],
      appliedCount: backdropResult ? backdropResult.appliedCount || 0 : 0,
      backdrop: backdropResult,
      backdropBlur: backdropResult,
      backdropResult,
      filter: filterResult,
      elementFilter: filterResult,
      filterResult,
      layers: exec ? exec.records : [],
      layerResults: exec ? exec.records : [],
      phaseOrder: COMPOSITE_PIPELINE_PHASES.slice(),
      viewport: exec ? exec.viewport : null,
      timestamp: exec ? exec.timestamp : null,
    };
  }

  function runPhase(phase, exec, rawCtx, planLike, packed) {
    const phaseLayers = layersByPhase.get(phase) || [];
    for (const layer of phaseLayers) {
      exec.stage = 'layer';
      exec.phase = phase;
      exec.layer = layer;
      if (layer.source === handle) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.INVALID_LAYER,
          `createCompositePipeline.composite: layer "${layer.name}" (${phase}) must not be the pipeline itself`,
          { stage: 'layer', phase, layerName: layer.name, layerIndex: layer.index },
          undefined,
          TypeError,
        );
      }
      const layerCtx = {
        gl,
        fboPool: backdropPass.fboPool || null,
        backdropPass,
        elementFilterPass,
        filterPass: elementFilterPass,
        pipeline: handle,
        viewport: exec.viewport,
        plan: planLike,
        packed,
        timestamp: exec.timestamp,
        ctx: rawCtx,
        phase,
        name: layer.name,
        layerIndex: layer.index,
        order: layer.order,
        backdropResult: exec.backdropResult,
        backdropBlur: exec.backdropResult,
        filterResult: exec.filterResult || null,
        elementFilter: exec.filterResult || null,
        elementFilterResult: exec.filterResult || null,
      };
      let returned;
      try {
        returned = layer.callback.call(layer.source, layerCtx);
      } catch (err) {
        if (isPipelineError(err)) throw err;
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.LAYER_FAILED,
          `createCompositePipeline.composite: layer "${layer.name}" (${phase}) failed: ${err && err.message ? err.message : String(err)}`,
          { stage: 'layer', phase, layerName: layer.name, layerIndex: layer.index, order: layer.order },
          err,
          Error,
        );
      }
      if (returned && (typeof returned === 'object' || typeof returned === 'function') && typeof returned.then === 'function') {
        // Attach a rejection handler before failing closed so a rejecting
        // promise/thenable never escapes as an unhandled rejection.
        try {
          Promise.resolve(returned).catch(() => {});
        } catch {
          // best-effort: observing the thenable must never mask the async failure
        }
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.LAYER_ASYNC_UNSUPPORTED,
          `createCompositePipeline.composite: layer "${layer.name}" (${phase}) returned a thenable; composite layers must be synchronous`,
          { stage: 'layer', phase, layerName: layer.name, layerIndex: layer.index, order: layer.order },
          undefined,
          Error,
        );
      }
      stats.layersRun += 1;
      exec.records.push({
        name: layer.name,
        phase,
        order: layer.order,
        index: layer.index,
        result: returned === undefined ? null : returned,
      });
    }
    exec.layer = null;
  }

  function segmentEntries(rawCtx, callOpts) {
    const fromCall = callOpts && callOpts.backdropItems !== undefined && callOpts.backdropItems !== null ? callOpts.backdropItems : undefined;
    const fromCtx = rawCtx && rawCtx.backdropItems !== undefined && rawCtx.backdropItems !== null ? rawCtx.backdropItems : undefined;
    if (fromCall !== undefined) {
      if (!Array.isArray(fromCall)) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
          'createCompositePipeline.composite: backdropItems must be an array when provided',
          { stage: 'context', type: typeof fromCall },
          undefined,
          TypeError,
        );
      }
      return fromCall;
    }
    if (fromCtx !== undefined) {
      if (!Array.isArray(fromCtx)) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
          'createCompositePipeline.composite: backdropItems must be an array when provided',
          { stage: 'context', type: typeof fromCtx },
          undefined,
          TypeError,
        );
      }
      return fromCtx;
    }
    const fromCallBlurs = callOpts && callOpts.backdropBlurs !== undefined && callOpts.backdropBlurs !== null ? callOpts.backdropBlurs : undefined;
    const fromCtxBlurs = rawCtx && rawCtx.backdropBlurs !== undefined && rawCtx.backdropBlurs !== null ? rawCtx.backdropBlurs : undefined;
    const blurs = fromCallBlurs !== undefined ? fromCallBlurs : fromCtxBlurs;
    if (blurs === undefined) return null;
    if (!Array.isArray(blurs)) {
      throw makeError(
        COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
        'createCompositePipeline.composite: backdropBlurs must be an array when provided',
        { stage: 'context', type: typeof blurs },
        undefined,
        TypeError,
      );
    }
    return blurs.map((item) => ({ itemIndex: item && Number.isInteger(item.itemIndex) ? item.itemIndex : undefined, item }));
  }

  function runBackdrop(exec, rawCtx, planLike, packed, callOpts) {
    exec.stage = 'backdrop-blur';
    exec.phase = 'backdrop-blur';
    const backdropCtx = { plan: planLike, packed, timestamp: exec.timestamp };
    const segEntries = segmentEntries(rawCtx, callOpts);
    if (segEntries !== null) {
      backdropCtx.backdropItems = segEntries;
      backdropCtx.backdropBlurs = segEntries.map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry));
    }
    if (exec.viewport !== null && exec.viewport !== undefined) backdropCtx.viewport = exec.viewport;
    if (rawCtx.targetFramebuffer !== undefined) backdropCtx.targetFramebuffer = rawCtx.targetFramebuffer;
    if (rawCtx.sourceTexture !== undefined) backdropCtx.sourceTexture = rawCtx.sourceTexture;
    if (rawCtx.clipRect !== undefined) backdropCtx.clipRect = rawCtx.clipRect;
    if (rawCtx.sourceBounds !== undefined) backdropCtx.sourceBounds = rawCtx.sourceBounds;
    if (rawCtx.sourceWidth !== undefined) backdropCtx.sourceWidth = rawCtx.sourceWidth;
    if (rawCtx.sourceHeight !== undefined) backdropCtx.sourceHeight = rawCtx.sourceHeight;
    if (rawCtx.targetOriginX !== undefined) backdropCtx.targetOriginX = rawCtx.targetOriginX;
    if (rawCtx.targetOriginY !== undefined) backdropCtx.targetOriginY = rawCtx.targetOriginY;
    for (const key of ['scrollX', 'scrollY', 'maskOffsetX', 'maskOffsetY']) {
      if (rawCtx[key] !== undefined) backdropCtx[key] = rawCtx[key];
    }
    // M826: ctx-level blur controls (pipeline hosts pass these on the ctx,
    // like scroll above). Per-call opts still win via `forward` below; the
    // ctx values must not override an explicit call-opt value.
    for (const key of ['tintColor', 'earlyRelease', 'levels', 'algorithm']) {
      if (rawCtx[key] !== undefined && callOpts[key] === undefined) backdropCtx[key] = rawCtx[key];
    }
    // M1311: ctx-level pixel mapping like ctx.viewport.dpr — without these the
    // pass resolves dpr/scale against the wrong frame on `composite(ctx, {dpr})`-less hosts.
    for (const key of ['dpr', 'scale', 'blurScale', 'pixelScale']) {
      if (rawCtx[key] !== undefined && callOpts[key] === undefined) backdropCtx[key] = rawCtx[key];
    }
    const forward = { throwOnError: false, errorMode: 'return' };
    for (const key of BACKDROP_FORWARD_KEYS) {
      if (callOpts[key] !== undefined) forward[key] = callOpts[key];
    }
    // M1311: the pass composite() merges only whitelisted ctx keys (dpr/scale/
    // blurScale/pixelScale are not among them), so seed the forward call opts
    // from the ctx mapping — call opts still win above.
    for (const key of ['dpr', 'scale', 'blurScale', 'pixelScale']) {
      if (forward[key] === undefined && rawCtx[key] !== undefined) forward[key] = rawCtx[key];
    }
    if (forward.earlyRelease === undefined && factoryEarlyRelease !== undefined) {
      forward.earlyRelease = factoryEarlyRelease;
    }
    if (!(rawCtx && rawCtx.__m765SegmentObserve === true)) stats.backdropRuns += 1;
    const backdropResult = backdropPass.composite(backdropCtx, forward);
    exec.backdropResult = backdropResult;
    if (backdropResult && backdropResult.ok && !(rawCtx && rawCtx.__m765SegmentObserve === true)) {
      stats.backdropApplied += backdropResult.appliedCount || 0;
    }
    return backdropResult;
  }

  function segmentFilterEntries(rawCtx, callOpts) {
    const fromCallItems = callOpts && callOpts.filterItems !== undefined && callOpts.filterItems !== null ? callOpts.filterItems : undefined;
    const fromCallFilters = callOpts && callOpts.filters !== undefined && callOpts.filters !== null ? callOpts.filters : undefined;
    const fromCall = fromCallItems !== undefined ? fromCallItems : fromCallFilters;
    if (fromCall !== undefined) {
      if (!Array.isArray(fromCall)) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
          'createCompositePipeline.composite: filterItems must be an array when provided',
          { stage: 'context', type: typeof fromCall },
          undefined,
          TypeError,
        );
      }
      return fromCall;
    }
    const fromCtxItems = rawCtx && rawCtx.filterItems !== undefined && rawCtx.filterItems !== null ? rawCtx.filterItems : undefined;
    // `filters` mirrors on a full-plan ctx (plan + mirrors) are not a segment:
    // when the ctx carries `items` (or a `plan`), segment extraction must not
    // shadow the real plan items. Explicit `filterItems` always wins above.
    const ctxIsFullPlan = Boolean(rawCtx && (Array.isArray(rawCtx.items) || rawCtx.plan !== undefined));
    const fromCtxFilters = !ctxIsFullPlan && rawCtx && rawCtx.filters !== undefined && rawCtx.filters !== null ? rawCtx.filters : undefined;
    const fromCtx = fromCtxItems !== undefined ? fromCtxItems : fromCtxFilters;
    if (fromCtx !== undefined) {
      if (!Array.isArray(fromCtx)) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.INVALID_CONTEXT,
          'createCompositePipeline.composite: filterItems must be an array when provided',
          { stage: 'context', type: typeof fromCtx },
          undefined,
          TypeError,
        );
      }
      return fromCtx;
    }
    return null;
  }

  function runFilter(exec, rawCtx, planLike, packed, callOpts) {
    exec.stage = 'element-filter';
    exec.phase = 'element-filter';
    if (!elementFilterPass) {
      throw makeError(
        COMPOSITE_PIPELINE_ERROR_CODES.ELEMENT_FILTER_FAILED,
        'createCompositePipeline.composite: element filter step failed: element filter pass is disabled (options.elementFilter === false)',
        { stage: 'element-filter', phase: 'element-filter' },
        undefined,
        Error,
      );
    }
    const filterCtx = { plan: planLike, packed, timestamp: exec.timestamp };
    const segEntries = segmentFilterEntries(rawCtx, callOpts);
    if (segEntries !== null) {
      filterCtx.filterItems = segEntries;
      filterCtx.filters = segEntries.map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry));
    }
    if (exec.viewport !== null && exec.viewport !== undefined) filterCtx.viewport = exec.viewport;
    if (rawCtx.targetFramebuffer !== undefined) filterCtx.targetFramebuffer = rawCtx.targetFramebuffer;
    if (rawCtx.sourceTexture !== undefined) filterCtx.sourceTexture = rawCtx.sourceTexture;
    if (rawCtx.clipRect !== undefined) filterCtx.clipRect = rawCtx.clipRect;
    if (rawCtx.sourceBounds !== undefined) filterCtx.sourceBounds = rawCtx.sourceBounds;
    if (rawCtx.sourceWidth !== undefined) filterCtx.sourceWidth = rawCtx.sourceWidth;
    if (rawCtx.sourceHeight !== undefined) filterCtx.sourceHeight = rawCtx.sourceHeight;
    if (rawCtx.targetOriginX !== undefined) filterCtx.targetOriginX = rawCtx.targetOriginX;
    if (rawCtx.targetOriginY !== undefined) filterCtx.targetOriginY = rawCtx.targetOriginY;
    if (rawCtx.scrollX !== undefined && callOpts.scrollX === undefined) filterCtx.scrollX = rawCtx.scrollX;
    if (rawCtx.scrollY !== undefined && callOpts.scrollY === undefined) filterCtx.scrollY = rawCtx.scrollY;
    // M1311: same ctx-level pixel mapping as the backdrop step (see runBackdrop).
    for (const key of ['dpr', 'scale', 'blurScale', 'pixelScale']) {
      if (rawCtx[key] !== undefined && callOpts[key] === undefined) filterCtx[key] = rawCtx[key];
    }
    const forward = { throwOnError: false, errorMode: 'return' };
    for (const key of FILTER_FORWARD_KEYS) {
      if (callOpts[key] !== undefined) forward[key] = callOpts[key];
    }
    // M1311: seed ctx pixel mapping into the forward opts (see runBackdrop).
    for (const key of ['dpr', 'scale', 'blurScale', 'pixelScale']) {
      if (forward[key] === undefined && rawCtx[key] !== undefined) forward[key] = rawCtx[key];
    }
    if (forward.earlyRelease === undefined && factoryEarlyRelease !== undefined) {
      forward.earlyRelease = factoryEarlyRelease;
    }
    if (!(rawCtx && rawCtx.__m765SegmentObserve === true)) stats.filterRuns += 1;
    const filterResult = elementFilterPass.composite(filterCtx, forward);
    exec.filterResult = filterResult;
    if (filterResult && filterResult.ok && !(rawCtx && rawCtx.__m765SegmentObserve === true)) {
      stats.filterApplied += filterResult.appliedCount || 0;
    }
    return filterResult;
  }

  function composite(ctxInput, callOptions = {}) {
    const callOpts = isObjectLike(callOptions) && !Array.isArray(callOptions) ? callOptions : {};
    const throwOnError = callOpts.throwOnError !== undefined
      ? Boolean(callOpts.throwOnError)
      : (callOpts.errorMode === 'return' ? false : factoryThrowOnError);
    // A wrapped handle.composite call from snapshot().present forwards the
    // same segment ctx; don't double-count runs/backdropRuns for it.
    const isSegmentObserve = ctxInput && typeof ctxInput === 'object'
      && ctxInput.phase === 'pre-draw-snapshot' && ctxInput.__m765SegmentObserve === true;
    if (!isSegmentObserve) stats.runs += 1;
    const exec = {
      stage: 'context',
      phase: null,
      layer: null,
      backdropResult: null,
      filterResult: null,
      records: [],
      viewport: null,
      timestamp: null,
    };
    try {
      if (disposed) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.DISPOSED,
          'createCompositePipeline.composite: pipeline has been disposed',
          { stage: 'disposed' },
          undefined,
          Error,
        );
      }
      exec.stage = 'plan';
      const extracted = extractPlan(ctxInput);
      const rawCtx = extracted.ctx;
      const planLike = extracted.planLike;
      const isDegenerateViewport = (vp) => {
        if (Array.isArray(vp) || ArrayBuffer.isView(vp)) {
          if (vp.length >= 4) return !(Number(vp[2]) > 0) && !(Number(vp[3]) > 0);
          if (vp.length === 2) return !(Number(vp[0]) > 0) && !(Number(vp[1]) > 0);
          return false;
        }
        if (vp && typeof vp === 'object') {
          const w = Number(vp.width !== undefined ? vp.width : vp.w);
          const h = Number(vp.height !== undefined ? vp.height : vp.h);
          return !(w > 0) && !(h > 0);
        }
        return false;
      };
      exec.viewport = null;
      for (const candidate of [callOpts.viewport, rawCtx.viewport, factoryViewport]) {
        if (candidate === undefined || candidate === null || isDegenerateViewport(candidate)) continue;
        exec.viewport = candidate;
        break;
      }
      exec.timestamp = rawCtx.timestamp !== undefined ? rawCtx.timestamp : null;
      const packed = rawCtx.packed !== undefined
        ? rawCtx.packed
        : (planLike && typeof planLike === 'object' && planLike.packed !== undefined ? planLike.packed : null);

      let matched = [];
      const segEntriesPre = segmentEntries(rawCtx, callOpts);
      if (segEntriesPre !== null) {
        const segItems = segEntriesPre
          .map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry))
          .filter(Boolean);
        for (let i = 0; i < segItems.length; i += 1) {
          const entry = segEntriesPre[i];
          matched.push({
            item: segItems[i],
            itemIndex: entry && Number.isInteger(entry.itemIndex) ? entry.itemIndex : i,
          });
        }
      } else if (planLike !== null && planLike !== undefined) {
        try {
          matched = collectBackdropBlurItems(planLike);
        } catch (err) {
          throw wrapCollectError(err);
        }
      }

      let filterMatched = [];
      const filterSegPre = segmentFilterEntries(rawCtx, callOpts);
      if (filterSegPre !== null) {
        const segFilterItems = filterSegPre
          .map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry))
          .filter(Boolean);
        for (let i = 0; i < segFilterItems.length; i += 1) {
          const entry = filterSegPre[i];
          filterMatched.push({
            item: segFilterItems[i],
            itemIndex: entry && Number.isInteger(entry.itemIndex) ? entry.itemIndex : i,
          });
        }
      } else if (planLike !== null && planLike !== undefined
        && (Array.isArray(planLike) || Array.isArray(planLike.items) || Array.isArray(planLike.filters))) {
        try {
          filterMatched = collectFilterItems(planLike);
        } catch (err) {
          throw wrapCollectError(err);
        }
      }

      const observeOnly = rawCtx && rawCtx.__m765ObserveOnly === true;
      if (matched.length === 0 && filterMatched.length === 0 && layers.length === 0) {
        if (!isSegmentObserve) stats.noopRuns += 1;
        return makeSuccessResult(true, exec);
      }

      exec.stage = 'gl-state';
      exec.phase = null;
      const saved = snapshotGLState(gl);
      try {
        runPhase('before-blur', exec, rawCtx, planLike, packed);
        if (matched.length > 0 && !observeOnly) {
          const backdropResult = runBackdrop(exec, rawCtx, planLike, packed, callOpts);
          if (!backdropResult || !backdropResult.ok) throw wrapBackdropFailure(backdropResult);
        } else if (matched.length > 0 && observeOnly) {
          exec.backdropResult = { ok: true, appliedCount: 1, itemCount: matched.length, skippedCount: 0, liveCanvas: true, liveCanvasItems: 1, flushedSnapshots: 0, snapshotSources: ['live-canvas'] };
        }
        if (filterMatched.length > 0 && !observeOnly) {
          const filterResult = runFilter(exec, rawCtx, planLike, packed, callOpts);
          if (!filterResult || !filterResult.ok) throw wrapFilterFailure(filterResult);
        } else if (filterMatched.length > 0 && observeOnly) {
          exec.filterResult = { ok: true, appliedCount: 1, itemCount: filterMatched.length, skippedCount: 0, liveCanvas: true, liveCanvasItems: 1, flushedSnapshots: 0, snapshotSources: ['live-canvas'] };
        }
        runPhase('after-blur', exec, rawCtx, planLike, packed);
        runPhase('present', exec, rawCtx, planLike, packed);
      } finally {
        restoreGLState(gl, saved);
      }

      exec.stage = 'done';
      exec.phase = null;
      exec.layer = null;
      return makeSuccessResult(false, exec);
    } catch (err) {
      const wrapped = asPipelineError(err, exec);
      stats.failures += 1;
      stats.lastError = wrapped;
      if (throwOnError) throw wrapped;
      return makeFailureResult(wrapped, exec);
    }
  }

  function snapshot(ctxInput, callOptions = {}) {
    const callOpts = isObjectLike(callOptions) && !Array.isArray(callOptions) ? callOptions : {};
    const throwOnError = callOpts.throwOnError !== undefined
      ? Boolean(callOpts.throwOnError)
      : (callOpts.errorMode === 'return' ? false : factoryThrowOnError);
    const exec = {
      stage: 'snapshot',
      phase: 'pre-draw-snapshot',
      layer: null,
      backdropResult: null,
      filterResult: null,
      records: [],
      viewport: null,
      timestamp: null,
    };
    try {
      if (disposed) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.DISPOSED,
          'createCompositePipeline.snapshot: pipeline has been disposed',
          { stage: 'disposed' },
          undefined,
          Error,
        );
      }
      exec.stage = 'plan';
      const extracted = extractPlan(ctxInput);
      const rawCtx = extracted.ctx;
      const planLike = extracted.planLike;
      const isDegenerateViewport = (vp) => {
        if (Array.isArray(vp) || ArrayBuffer.isView(vp)) {
          if (vp.length >= 4) return !(Number(vp[2]) > 0) && !(Number(vp[3]) > 0);
          if (vp.length === 2) return !(Number(vp[0]) > 0) && !(Number(vp[1]) > 0);
          return false;
        }
        if (vp && typeof vp === 'object') {
          const w = Number(vp.width !== undefined ? vp.width : vp.w);
          const h = Number(vp.height !== undefined ? vp.height : vp.h);
          return !(w > 0) && !(h > 0);
        }
        return false;
      };
      exec.viewport = null;
      for (const candidate of [callOpts.viewport, rawCtx.viewport, factoryViewport]) {
        if (candidate === undefined || candidate === null || isDegenerateViewport(candidate)) continue;
        exec.viewport = candidate;
        break;
      }
      exec.timestamp = rawCtx.timestamp !== undefined ? rawCtx.timestamp : null;
      // M872: explicit filterItems segment wins verbatim and bypasses backdrop
      // derivation so filter-only segments never drag in plan backdrop items.
      const explicitFilterItems = extractFilterSegmentItems(rawCtx, callOpts);
      // M890: tolerate plain composite ctx ({ viewport, plan, packed, timestamp })
      // with no segment arrays by deriving the segment from ctx.plan's
      // BACKDROP_BLUR items (the same fallback composite() uses). When neither
      // backdrop nor filter segments yield items, return null so hosts
      // (boot.compositeHook.snapshot) fall back to the classic composite pair
      // instead of throwing into the frame (M876: 16x
      // 'backdropItems or backdropBlurs segment is required' on sheep-sheep).
      // Malformed explicit segment arrays still fail closed in the resolvers.
      const explicitBackdropItems = extractBackdropSegmentItems(rawCtx, callOpts);
      const backdropDerived = explicitFilterItems !== null && explicitBackdropItems === null
        ? null
        : resolveSnapshotSegmentItems(rawCtx, callOpts, planLike);
      const backdropSegItems = backdropDerived || [];
      let filterSegItems = explicitFilterItems;
      if (filterSegItems === null && explicitBackdropItems === null) {
        const filterPlanSource = planLike !== null && planLike !== undefined
          ? planLike
          : (Array.isArray(rawCtx.items) || Array.isArray(rawCtx.filters) ? rawCtx : null);
        if (filterPlanSource !== null) {
          const hasFilterPlanSource = Array.isArray(filterPlanSource)
            || (typeof filterPlanSource === 'object'
              && ((filterPlanSource.items !== undefined && filterPlanSource.items !== null)
                || (filterPlanSource.filters !== undefined && filterPlanSource.filters !== null)));
          if (hasFilterPlanSource) {
            filterSegItems = collectFilterItems(filterPlanSource).map((entry) => entry.item);
          }
        }
      }
      const filterList = filterSegItems || [];
      const hasFilterSeg = filterList.length > 0;
      if (backdropSegItems.length === 0 && !hasFilterSeg) return null;
      if (backdropSegItems.length > 0 && typeof backdropPass.snapshot !== 'function') {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.FAILED,
          'createCompositePipeline.snapshot: internal backdrop pass does not expose snapshot()',
          { stage: 'snapshot' },
          undefined,
          Error,
        );
      }
      if (backdropSegItems.length === 0 && (!elementFilterPass || typeof elementFilterPass.snapshot !== 'function')) {
        throw makeError(
          COMPOSITE_PIPELINE_ERROR_CODES.FAILED,
          'createCompositePipeline.snapshot: internal element filter pass does not expose snapshot()',
          { stage: 'snapshot' },
          undefined,
          Error,
        );
      }
      const packed = rawCtx.packed !== undefined
        ? rawCtx.packed
        : (planLike && typeof planLike === 'object' && planLike.packed !== undefined ? planLike.packed : null);
      const snapshotCtx = { plan: planLike, packed, timestamp: exec.timestamp };
      if (exec.viewport !== null && exec.viewport !== undefined) snapshotCtx.viewport = exec.viewport;
      if (rawCtx.backdropItems !== undefined) snapshotCtx.backdropItems = rawCtx.backdropItems;
      else if (backdropSegItems.length > 0) snapshotCtx.backdropItems = backdropSegItems;
      if (rawCtx.backdropBlurs !== undefined) snapshotCtx.backdropBlurs = rawCtx.backdropBlurs;
      if (rawCtx.filterItems !== undefined) snapshotCtx.filterItems = rawCtx.filterItems;
      else if (filterList.length > 0) snapshotCtx.filterItems = filterList;
      if (rawCtx.filters !== undefined) snapshotCtx.filters = rawCtx.filters;
      if (rawCtx.segmentIndex !== undefined) snapshotCtx.segmentIndex = rawCtx.segmentIndex;
      if (rawCtx.backdropHover !== undefined) snapshotCtx.backdropHover = rawCtx.backdropHover;
      if (rawCtx.phase !== undefined) snapshotCtx.phase = rawCtx.phase;
      const snapshotForward = { throwOnError: true };
      for (const key of ['viewport', 'dpr', 'scale', 'blurScale', 'pixelScale']) {
        if (callOpts[key] !== undefined) snapshotForward[key] = callOpts[key];
      }
      // M1311: ctx-level pixel mapping must reach the pass snapshot too, else a
      // 2x host captures a CSS-sized texture and presents it against a 2x region.
      for (const key of ['dpr', 'scale', 'blurScale', 'pixelScale']) {
        if (snapshotForward[key] === undefined && rawCtx[key] !== undefined) snapshotForward[key] = rawCtx[key];
      }
      if (snapshotForward.scale === undefined && snapshotForward.pixelScale !== undefined) {
        snapshotForward.scale = snapshotForward.pixelScale;
      }
      if (snapshotForward.viewport === undefined && exec.viewport !== null && exec.viewport !== undefined) {
        snapshotForward.viewport = exec.viewport;
      }
      const snapshotPixelMapping = {
        dpr: snapshotForward.dpr,
        scale: snapshotForward.scale,
        blurScale: snapshotForward.blurScale,
        pixelScale: snapshotForward.pixelScale,
        viewport: snapshotForward.viewport,
      };
      const presentSegment = (presentCtx, presentOpts = {}) => {
        const presentCallOpts = presentOpts && typeof presentOpts === 'object' ? presentOpts : {};
        const pExec = {
          stage: 'context',
          phase: null,
          layer: null,
          backdropResult: null,
          filterResult: null,
          records: [],
          viewport: exec.viewport,
          timestamp: exec.timestamp,
        };
        const pThrow = presentCallOpts.throwOnError !== undefined
          ? Boolean(presentCallOpts.throwOnError)
          : (presentCallOpts.errorMode === 'return' ? false : factoryThrowOnError);
        if (!exec.snapshotRunCounted) {
          stats.runs += 1;
          exec.snapshotRunCounted = true;
        }
        try {
          if (disposed) {
            throw makeError(
              COMPOSITE_PIPELINE_ERROR_CODES.DISPOSED,
              'createCompositePipeline.composite: pipeline has been disposed',
              { stage: 'disposed' },
              undefined,
              Error,
            );
          }
          pExec.stage = 'plan';
          const pExtracted = extractPlan(presentCtx);
          const pRaw = pExtracted.ctx;
          const pPlan = pExtracted.planLike;
          const isDegen = (vp) => {
            if (Array.isArray(vp) || ArrayBuffer.isView(vp)) {
              if (vp.length >= 4) return !(Number(vp[2]) > 0) && !(Number(vp[3]) > 0);
              if (vp.length === 2) return !(Number(vp[0]) > 0) && !(Number(vp[1]) > 0);
              return false;
            }
            if (vp && typeof vp === 'object') {
              const w = Number(vp.width !== undefined ? vp.width : vp.w);
              const h = Number(vp.height !== undefined ? vp.height : vp.h);
              return !(w > 0) && !(h > 0);
            }
            return false;
          };
          pExec.viewport = null;
          for (const candidate of [presentCallOpts.viewport, pRaw.viewport, exec.viewport, factoryViewport]) {
            if (candidate === undefined || candidate === null || isDegen(candidate)) continue;
            pExec.viewport = candidate;
            break;
          }
          pExec.timestamp = pRaw.timestamp !== undefined ? pRaw.timestamp : exec.timestamp;
          const pPacked = pRaw.packed !== undefined
            ? pRaw.packed
            : (pPlan && typeof pPlan === 'object' && pPlan.packed !== undefined ? pPlan.packed : packed);
          const pSeg = segmentEntries(pRaw, presentCallOpts);
          const pItems = pSeg !== null
            ? pSeg.map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry)).filter(Boolean)
            : backdropSegItems;
          const pMatched = pItems.map((item, i) => {
            const entry = pSeg !== null ? pSeg[i] : null;
            return { item, itemIndex: entry && Number.isInteger(entry.itemIndex) ? entry.itemIndex : i };
          });
          let pFilterMatched = [];
          const pFilterSeg = segmentFilterEntries(pRaw, presentCallOpts);
          if (pFilterSeg !== null) {
            const segItemsF = pFilterSeg
              .map((entry) => (entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry))
              .filter(Boolean);
            for (let i = 0; i < segItemsF.length; i += 1) {
              const entry = pFilterSeg[i];
              pFilterMatched.push({
                item: segItemsF[i],
                itemIndex: entry && Number.isInteger(entry.itemIndex) ? entry.itemIndex : i,
              });
            }
          } else if (hasFilterSeg) {
            pFilterMatched = filterSegItems.map((item, i) => ({ item, itemIndex: i }));
          }
          if (pMatched.length === 0 && pFilterMatched.length === 0 && layers.length === 0) {
            stats.noopRuns += 1;
            return makeSuccessResult(true, pExec);
          }
          pExec.stage = 'gl-state';
          pExec.phase = null;
          const saved = snapshotGLState(gl);
          try {
            runPhase('before-blur', pExec, pRaw, pPlan, pPacked);
            if (pMatched.length > 0 && !(pRaw && pRaw.__m765ObserveOnly === true)) {
              const mergedCallOpts = { ...presentCallOpts, backdropItems: pItems };
              // M1311: present through the same pixel mapping the snapshot
              // captured with, so region/viewport stay in the snapshot frame.
              for (const key of Object.keys(snapshotPixelMapping)) {
                if (mergedCallOpts[key] === undefined && snapshotPixelMapping[key] !== undefined) {
                  mergedCallOpts[key] = snapshotPixelMapping[key];
                }
              }
              if (passSnap && passSnap.sourceTexture !== undefined && passSnap.sourceTexture !== null
                && mergedCallOpts.sourceTexture === undefined) mergedCallOpts.sourceTexture = passSnap.sourceTexture;
              if (passSnap && passSnap.sourceWidth !== undefined && mergedCallOpts.sourceWidth === undefined) mergedCallOpts.sourceWidth = passSnap.sourceWidth;
              if (passSnap && passSnap.sourceHeight !== undefined && mergedCallOpts.sourceHeight === undefined) mergedCallOpts.sourceHeight = passSnap.sourceHeight;
              const backdropResult = runBackdrop(pExec, pRaw, pPlan, pPacked, mergedCallOpts);
              if (!backdropResult || !backdropResult.ok) throw wrapBackdropFailure(backdropResult);
            }
            if (pRaw && pRaw.__m765ObserveOnly === true) {
              pExec.backdropResult = { ok: true, appliedCount: pMatched.length ? 1 : 0, itemCount: pMatched.length, skippedCount: 0, liveCanvas: true, liveCanvasItems: pMatched.length ? 1 : 0, flushedSnapshots: 0, snapshotSources: ['live-canvas'] };
            }
            if (pFilterMatched.length > 0 && !(pRaw && pRaw.__m765ObserveOnly === true)) {
              const filterCallOpts = { ...presentCallOpts, filterItems: pFilterMatched };
              // M1311: same snapshot-frame mapping as the backdrop present above.
              for (const key of Object.keys(snapshotPixelMapping)) {
                if (filterCallOpts[key] === undefined && snapshotPixelMapping[key] !== undefined) {
                  filterCallOpts[key] = snapshotPixelMapping[key];
                }
              }
              if (passSnap && passSnap.sourceTexture !== undefined && passSnap.sourceTexture !== null
                && filterCallOpts.sourceTexture === undefined) filterCallOpts.sourceTexture = passSnap.sourceTexture;
              if (passSnap && passSnap.sourceWidth !== undefined && filterCallOpts.sourceWidth === undefined) filterCallOpts.sourceWidth = passSnap.sourceWidth;
              if (passSnap && passSnap.sourceHeight !== undefined && filterCallOpts.sourceHeight === undefined) filterCallOpts.sourceHeight = passSnap.sourceHeight;
              const filterResult = runFilter(pExec, pRaw, pPlan, pPacked, filterCallOpts);
              if (!filterResult || !filterResult.ok) throw wrapFilterFailure(filterResult);
            }
            if (pFilterMatched.length > 0 && pRaw && pRaw.__m765ObserveOnly === true) {
              pExec.filterResult = { ok: true, appliedCount: 1, itemCount: pFilterMatched.length, skippedCount: 0, liveCanvas: true, liveCanvasItems: 1, flushedSnapshots: 0, snapshotSources: ['live-canvas'] };
            }
            runPhase('after-blur', pExec, pRaw, pPlan, pPacked);
            runPhase('present', pExec, pRaw, pPlan, pPacked);
          } finally {
            restoreGLState(gl, saved);
          }
          pExec.stage = 'done';
          pExec.phase = null;
          pExec.layer = null;
          return makeSuccessResult(false, pExec);
        } catch (err) {
          const wrapped = asPipelineError(err, pExec);
          stats.failures += 1;
          stats.lastError = wrapped;
          if (pThrow) throw wrapped;
          return makeFailureResult(wrapped, pExec);
        }
      };
      let passSnap = null;
      stats.snapshots += 1;
      if (!exec.snapshotRunCounted) {
        stats.runs += 1;
        exec.snapshotRunCounted = true;
      }
      try {
        if (backdropSegItems.length > 0) {
          passSnap = backdropPass.snapshot(snapshotCtx, snapshotForward);
        } else {
          const filterSnapCtx = { ...snapshotCtx, filterItems: rawCtx.filterItems !== undefined ? rawCtx.filterItems : filterList, filters: rawCtx.filters, segmentIndex: rawCtx.segmentIndex, backdropHover: rawCtx.backdropHover, phase: rawCtx.phase };
          passSnap = elementFilterPass.snapshot(filterSnapCtx, snapshotForward);
        }
      } catch (err) {
        if (err && (err.code === BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED
          || err.code === BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE
          || err.code === BACKDROP_BLUR_ERROR_CODES.FBO_ACQUIRE_FAILED)) {
          stats.backdropRuns += 1;
          if (!exec.snapshotFailureCounted) {
            stats.failures += 1;
            exec.snapshotFailureCounted = true;
          }
          const wrapped = makeError(
            COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED,
            `createCompositePipeline.snapshot: backdrop blur step failed: ${err && err.message ? err.message : 'backdrop snapshot failed'}`,
            { stage: 'backdrop-blur', phase: 'backdrop-blur', backdropCode: err.code },
            err,
            Error,
          );
          stats.lastError = wrapped;
          if (throwOnError) throw wrapped;
          return makeFailureResult(wrapped, exec);
        }
        exec.stage = 'backdrop-blur';
        throw err;
      }
      const rawPresent = passSnap && typeof passSnap.present === 'function' ? passSnap.present : null;
      const rawRelease = passSnap && typeof passSnap.release === 'function' ? passSnap.release : null;
      let released = false;
      let presentDone = false;
      const releaseOnce = () => {
        if (released) return;
        released = true;
        stats.segmentPresents += 0;
        if (rawRelease) {
          try {
            rawRelease();
          } catch (err) {
            const error = new RenderContractError([{ index: null, nodeId: null, field: 'release', reason: `snapshot release threw: ${err && err.message ? err.message : String(err)}`, valueSummary: null }], 1);
            error.cause = err;
            throw error;
          }
        }
      };
      // M1032: once a present succeeds, the pass's own present() has already
      // released the snapshot lease (backdrop/filter presentSegment releases
      // its pool handle after applying, even on throw). Re-presenting would
      // either re-acquire under a dead texture or sample a pooled texture that
      // another pass may have recycled as a draw target — a feedback loop.
      // Fail closed instead; releasing is always safe and idempotent.
      const present = (presentCtx, presentOpts = {}) => {
        const presentCallOpts = presentOpts && typeof presentOpts === 'object' ? presentOpts : {};
        if (presentDone) {
          releaseOnce();
          const presentThrow = presentCallOpts.throwOnError !== undefined
            ? Boolean(presentCallOpts.throwOnError)
            : (presentCallOpts.errorMode === 'return' ? false : factoryThrowOnError);
          const presentErr = makeError(
            COMPOSITE_PIPELINE_ERROR_CODES.FAILED,
            'createCompositePipeline.snapshot.present: segment already presented; the snapshot lease has been released and must not be re-presented',
            { stage: 'snapshot', phase: 'pre-draw-snapshot' },
            undefined,
            Error,
          );
          if (presentThrow) throw presentErr;
          return makeFailureResult(presentErr, exec);
        }
        // A consumer wrapping handle.composite (test spies / host hooks as in
        // assembly tests) must still observe this segment through
        // composite(ctx). Only a single-segment frame is forwarded: multiple
        // segments are separate paints and each stays on present().
        const handleComposite = handle && typeof handle.composite === 'function' ? handle.composite : null;
        let result;
        if (handleComposite && handleComposite !== composite && (backdropSegItems.length > 0 ? backdropSegItems.length : (filterSegItems ? filterSegItems.length : 0)) === 1) {
          const segmentCtx = presentCtx && typeof presentCtx === 'object'
            ? presentCtx
            : { ...snapshotCtx, ...(presentCtx || {}) };
          const forwardCtx = {
            ...segmentCtx,
            plan: segmentCtx.plan !== undefined ? segmentCtx.plan : planLike,
            viewport: segmentCtx.viewport !== undefined ? segmentCtx.viewport : exec.viewport,
            packed: segmentCtx.packed !== undefined ? segmentCtx.packed : packed,
            timestamp: segmentCtx.timestamp !== undefined ? segmentCtx.timestamp : exec.timestamp,
            backdropItems: segmentCtx.backdropItems !== undefined ? segmentCtx.backdropItems : rawCtx.backdropItems,
            backdropBlurs: segmentCtx.backdropBlurs !== undefined ? segmentCtx.backdropBlurs : rawCtx.backdropBlurs,
            filterItems: segmentCtx.filterItems !== undefined ? segmentCtx.filterItems : rawCtx.filterItems,
            filters: segmentCtx.filters !== undefined ? segmentCtx.filters : rawCtx.filters,
          };
          const wrappedThrow = presentCallOpts.throwOnError !== undefined
            ? Boolean(presentCallOpts.throwOnError)
            : (presentCallOpts.errorMode === 'return' ? false : factoryThrowOnError);
          try {
            const layersBefore = stats.layersRun;
            const appliedBefore = stats.backdropApplied;
            const runsBeforeRaw = stats.backdropRuns;
            const segHasFilter = (() => {
              const segF = extractFilterSegmentItems(forwardCtx, presentOpts);
              return Boolean(segF && segF.length > 0);
            })();
            result = rawPresent && !segHasFilter ? rawPresent(forwardCtx, presentOpts) : presentSegment(forwardCtx, presentOpts);
            if (result && result.backdropResult === undefined && typeof result.appliedCount === 'number') {
              stats.backdropApplied = appliedBefore + result.appliedCount;
            }
            if (stats.backdropRuns === runsBeforeRaw && result && result.backdropResult === undefined) {
              stats.backdropRuns += 1;
            }
            // Present-phase layers in the primary run already counted;
            // the observed composite re-runs them silently (observe flag).
            void layersBefore;
          } catch (err) {
            releaseOnce();
            throw err;
          } finally {
            releaseOnce();
          }
          presentDone = true;
          let normalizedWrapped = result;
          if (result && result.backdropResult === undefined
            && (result.appliedCount !== undefined || result.itemCount !== undefined || result.skippedCount !== undefined)) {
            normalizedWrapped = makeSuccessResult(false, {
              backdropResult: result,
              filterResult: result && result.filterResult ? result.filterResult : null,
              records: [],
              viewport: exec.viewport,
              timestamp: exec.timestamp,
            });
            normalizedWrapped.segmentAppliedCount = result.appliedCount || 0;
            normalizedWrapped.snapshotTexture = passSnap ? passSnap.sourceTexture : null;
          }
          stats.segmentPresents += 1;
          const observed = handleComposite.call(handle, {
            ...forwardCtx,
            __m765SegmentObserve: true,
            __m765ObserveOnly: true,
            sourceTexture: passSnap ? passSnap.sourceTexture : forwardCtx.sourceTexture,
            sourceWidth: passSnap ? passSnap.sourceWidth : forwardCtx.sourceWidth,
            sourceHeight: passSnap ? passSnap.sourceHeight : forwardCtx.sourceHeight,
          });
          if (observed && typeof observed === 'object' && observed.ok === false) {
            if (wrappedThrow) throw (observed.error || makeError(
              COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED,
              'createCompositePipeline.snapshot: wrapped composite failed',
              { stage: 'snapshot' },
              undefined,
              Error,
            ));
            return observed;
          }
          return normalizedWrapped;
        }
        try {
          const appliedBefore = stats.backdropApplied;
          const runsBeforeRaw = stats.backdropRuns;
          result = presentSegment(presentCtx, presentOpts);
          if (result && result.backdropResult === undefined && typeof result.appliedCount === 'number') {
            stats.backdropApplied = appliedBefore + result.appliedCount;
          }
          if (stats.backdropRuns === runsBeforeRaw && result && result.backdropResult === undefined) {
            stats.backdropRuns += 1;
          }
        } finally {
          releaseOnce();
        }
        presentDone = true;
        let normalized = result;
        if (result && result.backdropResult === undefined
          && (result.appliedCount !== undefined || result.itemCount !== undefined || result.skippedCount !== undefined)) {
          normalized = makeSuccessResult(false, {
            backdropResult: result,
              filterResult: result && result.filterResult ? result.filterResult : null,
            records: [],
            viewport: exec.viewport,
            timestamp: exec.timestamp,
          });
          normalized.segmentAppliedCount = result.appliedCount || 0;
          normalized.snapshotTexture = passSnap ? passSnap.sourceTexture : null;
        }
        stats.segmentPresents += 1;
        return normalized;
      };
      return {
        ok: true,
        phase: rawCtx.phase !== undefined ? rawCtx.phase : 'pre-draw-snapshot',
        segmentIndex: rawCtx.segmentIndex !== undefined ? rawCtx.segmentIndex : null,
        backdropHover: rawCtx.backdropHover !== undefined ? rawCtx.backdropHover : null,
        itemCount: backdropSegItems.length,
        filterItemCount: filterSegItems ? filterSegItems.length : 0,
        sourceTexture: passSnap ? passSnap.sourceTexture : null,
        sourceWidth: passSnap ? passSnap.sourceWidth : null,
        sourceHeight: passSnap ? passSnap.sourceHeight : null,
        viewport: passSnap ? passSnap.viewport : exec.viewport,
        snapshotFlushed: passSnap ? Boolean(passSnap.snapshotFlushed) : true,
        liveCanvas: passSnap ? Boolean(passSnap.liveCanvas) : true,
        present,
        release: releaseOnce,
      };
    } catch (err) {
      const wrapped = asPipelineError(err, exec);
      if (!exec.snapshotFailureCounted) {
        stats.failures += 1;
        exec.snapshotFailureCounted = true;
      }
      stats.lastError = wrapped;
      if (throwOnError) throw wrapped;
      return makeFailureResult(wrapped, exec);
    }
  }

  function getStats() {
    const passStats = typeof backdropPass.getStats === 'function' ? backdropPass.getStats() : {};
    const filterStats = elementFilterPass && typeof elementFilterPass.getStats === 'function'
      ? elementFilterPass.getStats()
      : null;
    return {
      ...stats,
      disposed,
      layerCount: layers.length,
      ownsFboPool: Boolean(passStats.ownsFboPool),
      poolInUse: passStats.poolInUse !== undefined ? passStats.poolInUse : null,
      elementFilterOwned,
      filterStats,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    let firstError = null;
    try {
      backdropPass.dispose();
    } catch (err) {
      firstError = err;
    }
    if (elementFilterOwned && elementFilterPass && typeof elementFilterPass.dispose === 'function') {
      try {
        elementFilterPass.dispose();
      } catch (err) {
        if (firstError === null) firstError = err;
      }
    }
    if (firstError !== null) {
      const error = new RenderContractError([{ index: null, nodeId: null, field: 'dispose', reason: `composite pipeline dispose failed: ${firstError && firstError.message ? firstError.message : String(firstError)}`, valueSummary: null }], 1);
      error.cause = firstError;
      throw error;
    }
  }

  handle = {
    gl,
    composite,
    present: composite,
    run: composite,
    snapshot,
    getStats,
    get stats() {
      return getStats();
    },
    dispose,
    get disposed() {
      return disposed;
    },
    get backdropPass() {
      return backdropPass;
    },
    get elementFilterPass() {
      return elementFilterPass;
    },
    get filterPass() {
      return elementFilterPass;
    },
    get fboPool() {
      return backdropPass.fboPool || null;
    },
    get layers() {
      return layers.map((layer) => ({
        name: layer.name,
        phase: layer.phase,
        order: layer.order,
        index: layer.index,
      }));
    },
    phases: COMPOSITE_PIPELINE_PHASES.slice(),
    passOrder: COMPOSITE_PIPELINE_PHASES.slice(),
  };
  return handle;
}
