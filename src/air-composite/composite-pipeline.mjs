/**
 * Standard composite pipeline wiring for air-runtime `deps.composite` (M572).
 *
 * Factory: `createCompositePipeline({ gl, fboPool?, blur?, viewport?, layers? })` (plus optional
 * `throwOnError` / `errorMode: 'return'` and backdrop-blur passthroughs `algorithm`, `levels`,
 * `dpr`, `scale`, `blurScale`, `tintColor` forwarded to the internal backdrop pass).
 *
 * The returned handle exposes `composite(ctx)` / `present(ctx)` (exact aliases; `run` too) so it
 * can be passed straight as assembly `options.composite` / runtime `deps.composite`. The runtime
 * calls it after `drawPlan` with ctx `{ viewport, plan, packed, timestamp }` (full logical plan,
 * including BACKDROP_BLUR items the renderer skips). A bare plan object or items array is also
 * accepted as ctx for direct callers.
 *
 * Deterministic execution order (never re-sorted by plan position):
 *   1. `before-blur` custom layers,
 *   2. `backdrop-blur` — the existing `createBackdropBlurPass` items from `plan`, sequentially
 *      in plan paint order (snapshot -> blur chain -> rounded composite per item),
 *   3. `after-blur` custom layers,
 *   4. `present` custom layers.
 * `COMPOSITE_PIPELINE_PHASES` lists these four phases. Within a phase, layers run by ascending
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
 * No-op contract: when the plan contains no backdrop-blur items and no custom layers are
 * registered, `composite` returns immediately (`noop: true`) without touching GL state at all.
 * With custom layers registered they always run in their phase (even on an empty plan); the
 * backdrop step is skipped only when there are no backdrop items.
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
 * Ownership: an explicit `fboPool` stays caller-owned (never disposed here); a pool the internal
 * backdrop pass creates lazily is disposed by `pipeline.dispose()`. `dispose()` is idempotent;
 * after it, `composite`/`present` fail with the DISPOSED code.
 *
 * Pure browser/WeChat-safe JS: zero `node:` imports, zero host globals, zero eval, LF endings.
 */
import {
  createBackdropBlurPass,
  collectBackdropBlurItems,
  BACKDROP_BLUR_ERROR_CODES,
} from './backdrop-blur-pass.mjs';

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
  } catch {
    return undefined;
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
  FAILED: 'ERR_AIR_COMPOSITE_PIPELINE_FAILED',
  DISPOSED: 'ERR_AIR_COMPOSITE_PIPELINE_DISPOSED',
});

export const COMPOSITE_PIPELINE_PHASES = Object.freeze([
  'before-blur',
  'backdrop-blur',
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
]);

export function createCompositePipelineError(code, message, details = undefined, cause = undefined, Ctor = Error) {
  const ErrCtor = typeof Ctor === 'function' ? Ctor : Error;
  const err = new ErrCtor(message);
  err.name = 'CompositePipelineError';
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
    for (const key of ['algorithm', 'levels', 'dpr', 'scale', 'blurScale', 'tintColor']) {
      if (options[key] !== undefined) passOptions[key] = options[key];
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

  let disposed = false;
  const stats = {
    runs: 0,
    noopRuns: 0,
    backdropRuns: 0,
    backdropApplied: 0,
    layersRun: 0,
    failures: 0,
    lastError: null,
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
    else if (stage === 'backdrop-blur') code = COMPOSITE_PIPELINE_ERROR_CODES.BACKDROP_BLUR_FAILED;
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
    return {
      ok: true,
      applied: Boolean(backdropResult && backdropResult.appliedCount > 0),
      noop,
      appliedCount: backdropResult ? backdropResult.appliedCount || 0 : 0,
      skippedCount: backdropResult ? backdropResult.skippedCount || 0 : 0,
      itemCount: backdropResult ? backdropResult.itemCount || 0 : 0,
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
      layers: exec.records,
      layerResults: exec.records,
      phaseOrder: COMPOSITE_PIPELINE_PHASES.slice(),
      viewport: exec.viewport,
      timestamp: exec.timestamp,
    };
  }

  function makeFailureResult(err, exec) {
    const backdropResult = exec ? exec.backdropResult : null;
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
      failedItemIndex: backdropResult && backdropResult.failedItemIndex !== undefined ? backdropResult.failedItemIndex : null,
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

  function runBackdrop(exec, rawCtx, planLike, packed, callOpts) {
    exec.stage = 'backdrop-blur';
    exec.phase = 'backdrop-blur';
    const backdropCtx = { plan: planLike, packed, timestamp: exec.timestamp };
    if (exec.viewport !== null && exec.viewport !== undefined) backdropCtx.viewport = exec.viewport;
    if (rawCtx.targetFramebuffer !== undefined) backdropCtx.targetFramebuffer = rawCtx.targetFramebuffer;
    if (rawCtx.sourceTexture !== undefined) backdropCtx.sourceTexture = rawCtx.sourceTexture;
    if (rawCtx.clipRect !== undefined) backdropCtx.clipRect = rawCtx.clipRect;
    if (rawCtx.sourceBounds !== undefined) backdropCtx.sourceBounds = rawCtx.sourceBounds;
    if (rawCtx.sourceWidth !== undefined) backdropCtx.sourceWidth = rawCtx.sourceWidth;
    if (rawCtx.sourceHeight !== undefined) backdropCtx.sourceHeight = rawCtx.sourceHeight;
    if (rawCtx.targetOriginX !== undefined) backdropCtx.targetOriginX = rawCtx.targetOriginX;
    if (rawCtx.targetOriginY !== undefined) backdropCtx.targetOriginY = rawCtx.targetOriginY;
    const forward = { throwOnError: false, errorMode: 'return' };
    for (const key of BACKDROP_FORWARD_KEYS) {
      if (callOpts[key] !== undefined) forward[key] = callOpts[key];
    }
    if (forward.earlyRelease === undefined && factoryEarlyRelease !== undefined) {
      forward.earlyRelease = factoryEarlyRelease;
    }
    stats.backdropRuns += 1;
    const backdropResult = backdropPass.composite(backdropCtx, forward);
    exec.backdropResult = backdropResult;
    if (backdropResult && backdropResult.ok) {
      stats.backdropApplied += backdropResult.appliedCount || 0;
    }
    return backdropResult;
  }

  function composite(ctxInput, callOptions = {}) {
    const callOpts = isObjectLike(callOptions) && !Array.isArray(callOptions) ? callOptions : {};
    const throwOnError = callOpts.throwOnError !== undefined
      ? Boolean(callOpts.throwOnError)
      : (callOpts.errorMode === 'return' ? false : factoryThrowOnError);
    stats.runs += 1;
    const exec = {
      stage: 'context',
      phase: null,
      layer: null,
      backdropResult: null,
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
      if (planLike !== null && planLike !== undefined) {
        try {
          matched = collectBackdropBlurItems(planLike);
        } catch (err) {
          throw wrapCollectError(err);
        }
      }

      if (matched.length === 0 && layers.length === 0) {
        stats.noopRuns += 1;
        return makeSuccessResult(true, exec);
      }

      exec.stage = 'gl-state';
      exec.phase = null;
      const saved = snapshotGLState(gl);
      try {
        runPhase('before-blur', exec, rawCtx, planLike, packed);
        if (matched.length > 0) {
          const backdropResult = runBackdrop(exec, rawCtx, planLike, packed, callOpts);
          if (!backdropResult || !backdropResult.ok) throw wrapBackdropFailure(backdropResult);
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

  function getStats() {
    const passStats = typeof backdropPass.getStats === 'function' ? backdropPass.getStats() : {};
    return {
      ...stats,
      disposed,
      layerCount: layers.length,
      ownsFboPool: Boolean(passStats.ownsFboPool),
      poolInUse: passStats.poolInUse !== undefined ? passStats.poolInUse : null,
    };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      backdropPass.dispose();
    } catch {
      // best-effort teardown of the internal backdrop pass
    }
  }

  handle = {
    gl,
    composite,
    present: composite,
    run: composite,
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
