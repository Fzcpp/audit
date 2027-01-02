/**
 * Backdrop blur wiring pass for M544 `RENDER_KIND.BACKDROP_BLUR` (= 8) RenderPlan items.
 *
 * Factory: `createBackdropBlurPass({ gl, fboPool?, blur?, viewport? })` (extra optional fields:
 * `algorithm` `'kawase' | 'gaussian'`, `levels`, `dpr`, `scale`, `blurScale`, `tintColor`,
 * `throwOnError` default true / `errorMode: 'return'`).
 *
 * Pass order contract: apply during composite AFTER UI draw of the backdrop content into the
 * current target (`pass.composite(ctx)` is directly compatible with `air-runtime` `deps.composite`
 * `{ composite(ctx) }`; `pass.present(ctx)`, `pass.apply(planOrItems, opts?)`, `pass.applyPlan`,
 * `pass.applyItems`, `pass.run` are aliases). Items run sequentially in `plan.items` paint order
 * (never re-sorted). For each item, `blur.mjs` `runBackdropPass`:
 *   1. snapshots (`snapshot-bounds-from-current-target`) the current DRAW framebuffer's window
 *      region (item bounds intersected with item `clipRect` and the target viewport, scaled by
 *      `scale`/`dpr` and snapped to integer pixels `[floor(x0), ceil(x1))`) into a pooled FBO
 *      texture with blur reach margin;
 *   2. runs the existing blur chain (`blur-snapshot-chain`, dual-kawase by default or separable
 *      gaussian) with `blurPx = item.blur * blurScale` (M985: CSS `blur(Npx)`
 *      sigma = N in device px after blurScale; blur.mjs halves it again for
 *      its half-resolution kernel, so the effective sigma is exactly N *
 *      blurScale — see `resolveBackdropBlurUnits`);
 *   3. composites (`rounded-mask-composite-back`) back over `region` on the target framebuffer
 *      using the item's supported coverage mask: rounded-rect per-corner `radius` scaled and
 *      clamped against the element's own scaled bounds (`shapeRect`), never the clipped
 *      region, and evaluated by the exact per-corner elliptical rounded-box SDF
 *      (`u_shapeRect`/`u_radius`/`u_radiusY`); elliptical radii are accepted as per-corner
 *      `[rx, ry]` / `{ rx, ry }` pairs or `{ radii, verticalRadii }` quads (rx normalized
 *      against width, ry against height). `clipRect`/viewport clipping stays in the composite
 *      region (`u_rect` discard + quad), so clipped rounded elements keep their true corners
 *      instead of bleeding blurred backdrop outside the outline (M1489). Polygon / inset /
 *      circle / ellipse geometry comes from the item's `mask` / `resolvedClipPath` / polygon
 *      `clipPath` at the same scale (see `normalizeBackdropMask` in `blur.mjs`; inset round
 *      corners use the same per-corner elliptical SDF); all anti-aliased in
 *      `BACKDROP_COMPOSITE_FRAGMENT`, with `u_opacity = opacity` and premultiplied
 *      `(ONE, ONE_MINUS_SRC_ALPHA)` blending.
 *   Premultiplied-alpha contract (M1263): the snapshot (live canvas copy or the
 *   pre-draw `snapshot()` texture handed back as `sourceTexture`) holds STRAIGHT
 *   (unpremultiplied) RGBA. Items with `blur > 0` convert each texel to
 *   premultiplied RGBA once in the blur chain's copy pass (the
 *   `u_premultiply = 0` GLSL-default branch in `blur.mjs` COPY_FRAGMENT), so
 *   the weighted gaussian / dual-kawase sums keep premultiplied rgb and
 *   alpha scaled together and the composite consumes premultiplied bg
 *   (`u_premultiplyBg = 1` consume-as-is upload). Items with `blur == 0`
 *   skip the copy pass and the composite premultiplies each straight texel
 *   before its bilinear weights (same 4-tap texelFetch fetch, the
 *   `u_premultiplyBg = 0` GLSL default). Both backdrop branches are the
 *   GLSL defaults, so a dropped upload can never draw straight RGBA; only
 *   the non-default uploads are fail-closed (see `setUniform1iRequired` in
 *   `blur.mjs`).
 *   Straight `tintColor` is premultiplied by its alpha
 *   inside the composite; premultiplied RGBA is never multiplied by alpha twice.
 *   Resolved clip geometry is in layout (absolute, unscrolled) coords while
 *   `bounds` is the scroll-subtracted screen rect (M769 P2-1): geometry is
 *   shifted by `-scroll` (from `plan.viewport.scrollX/scrollY` or per-call
 *   `scrollX/scrollY`, CSS px) before scaling, or the mask paints offset by
 *   exactly the scroll amount. Polygon masks up to the 4096-point domain
 *   ceiling (`MAX_MASK_POINTS`) composite through the texture-backed mask
 *   table in `blur.mjs` (no 64-point uniform cap, M1476); a polygon over the
 *   ceiling fails the whole pass closed with a structured
 *   `MASK_POINTS_EXCEEDED` error — invalid masks never silently skip the
 *   effect or draw unmasked blur. Dual input
 *   paths (M769 P2-4): `plan.items` and `plan.backdropBlurs` are the same
 *   items; `backdropBlurs` mirrors built by render-plan carry only
 *   `{ nodeId, itemIndex, bounds, rect, radius, blur, opacity, ... }` (no
 *   mask fields), so a bare `backdropBlurs` input composites the legacy
 *   rounded-rect mask — supply `resolvedClipPath`/`mask` on the mirror
 *   entries for masked compositing.
 * Because each item snapshots the live target when its turn runs, later items see the already
 * composited result of earlier items (deterministic sequential compositing). If the host draws
 * UI in a single batch after composite, pass `sourceTexture` for a pre-captured backdrop, or
 * schedule composite between backdrop draw and foreground draw.
 * Pre-draw `snapshot()` narrows its capture (M866, BLURSNAPWIN) ONLY for explicit
 * opt-in callers (`ctx.narrowSnapshot === true`) with no segment element-filter
 * consumers (`filterItems`/`filters` empty/absent). Narrow capture copies the union
 * of the segment items' exact planner `windowRect` (mapped to snapshot texels + 1
 * texel guard, clipped to the viewport) at the full-frame texel positions, keeping
 * UV mapping, sourceBounds and padded-bucket metadata identical to the full capture.
 * Narrow snapshot texels are frozen at T0 and are never re-copied; the opt-in caller
 * contract requires `present`/`apply` to sample within that frozen coverage with
 * matching frame/scale and default executor (violating it fails closed with code
 * `BACKDROP_NARROW_SNAPSHOT_CONTRACT_MISMATCH`, never a silent live/refill switch).
 * Default `snapshot()` calls (without `narrowSnapshot: true`) keep the baseline
 * full-viewport T0 capture and semantics byte-for-byte.
 *
 * Coordinates: plan item `bounds`/`rect`, `clipRect` and radii are CSS logical page pixels with
 * top-left origin (matching `air-render` and `blur.mjs` viewport-page frame). `scale` (default
 * `viewport.dpr` or `dpr` or 1) maps CSS px to framebuffer px; `blurScale` (default `scale`)
 * scales blur sigma px and radii. `tintColor` accepts `[r,g,b,a]` (RGB 0..1 or 0..255, alpha 0..1),
 * `#hex` strings, or `{ r, g, b, a? }` (via `normalizeTintColor`). `viewport` accepts `[x, y, w, h]` GL pixels, `[width, height]`
 * CSS px, or `{ width, height, dpr?, x?, y?, pixelWidth?, pixelHeight? }`; when omitted, the live
 * `gl.getParameter(gl.VIEWPORT)` (then `drawingBufferWidth/Height`) is used.
 *
 * Fail-closed structured errors: every failure throws `BackdropBlurPassError` (`err.code` in
 * `BACKDROP_BLUR_ERROR_CODES`, `err.details`, `err.cause`) unless `throwOnError: false` /
 * `errorMode: 'return'` (or factory `throwOnError: false` / `errorMode: 'return'`) is set, in
 * which case `{ ok: false, code, reasonCode, message, error, errors, failedItemIndex, ... }` is
 * returned. Item geometry is pre-validated before any GL work so invalid input never causes
 * partial compositing. GL state (including the scissor box) is snapshotted/restored in
 * `finally` and all pooled FBO handles acquired by `blur.mjs` are released on success and failure.
 *
 * M985 edge clamp: an explicit `sourceTexture` is bound on unit 0 and given
 * `TEXTURE_WRAP_S/T = CLAMP_TO_EDGE` before the executor runs (caller binding
 * restored), so blur taps past the snapshot edge clamp to edge texels instead
 * of wrapping / sampling transparent black; `sourceValidRect`/`sourceUvRect`
 * on passOpts pin the valid UV sub-rect. Pooled snapshot textures already
 * carry CLAMP_TO_EDGE from `fbo-pool.mjs`. `blur(0)` still composites through
 * the executor (one identity composite draw, zero blur-chain draws).
 *
 * Pure browser/WeChat-safe JS: zero `node:` imports, zero DOM globals, zero eval, LF endings.
 */
import { RenderContractError } from '../air-contracts/scene-validate.mjs';
import {
  runBackdropPass,
  backdropFilterPassPlan,
  normalizeRadii,
  normalizeTintColor,
  normalizeBackdropMask,
  MAX_MASK_POINTS,
} from './blur.mjs';
import { createFboPool } from './fbo-pool.mjs';
import { ValueCoreAdapterError } from '../air-style/value-core-adapter.mjs';
import {
  isFullyTrackedContext,
  readTrackedActiveTexture,
  readTrackedCapEnabled,
  readTrackedTextureBinding,
  readTrackedViewport,
  readTrackedDrawFramebuffer,
  snapshotTrackedGLState,
} from './gl-state-tracker.mjs';

const BACKDROP_BLUR_KIND = 8;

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
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  CLAMP_TO_EDGE: 0x812f,
  COLOR_BUFFER_BIT: 0x4000,
  NEAREST: 0x2600,
});

export const BACKDROP_BLUR_ERROR_CODES = Object.freeze({
  INVALID_OPTIONS: 'ERR_AIR_BACKDROP_BLUR_INVALID_OPTIONS',
  GL_REQUIRED: 'ERR_AIR_BACKDROP_BLUR_GL_REQUIRED',
  FBO_POOL_REQUIRED: 'ERR_AIR_BACKDROP_BLUR_FBO_POOL_REQUIRED',
  FBO_UNAVAILABLE: 'ERR_AIR_BACKDROP_BLUR_FBO_UNAVAILABLE',
  FBO_ACQUIRE_FAILED: 'ERR_AIR_BACKDROP_BLUR_FBO_ACQUIRE_FAILED',
  INVALID_VIEWPORT: 'ERR_AIR_BACKDROP_BLUR_INVALID_VIEWPORT',
  INVALID_PLAN: 'ERR_AIR_BACKDROP_BLUR_INVALID_PLAN',
  INVALID_BOUNDS: 'ERR_AIR_BACKDROP_BLUR_INVALID_BOUNDS',
  INVALID_ITEM: 'ERR_AIR_BACKDROP_BLUR_INVALID_ITEM',
  MASK_POINTS_EXCEEDED: 'ERR_AIR_BACKDROP_BLUR_MASK_POINTS_EXCEEDED',
  INVALID_ALGORITHM: 'ERR_AIR_BACKDROP_BLUR_INVALID_ALGORITHM',
  PASS_FAILED: 'ERR_AIR_BACKDROP_BLUR_PASS_FAILED',
  DISPOSED: 'ERR_AIR_BACKDROP_BLUR_DISPOSED',
});

export const BACKDROP_BLUR_PASS_ORDER = Object.freeze([
  'snapshot-bounds-from-current-target',
  'blur-snapshot-chain',
  'rounded-mask-composite-back',
]);

// Backed mask kinds for the composite-back step (M769): rounded-rect (the
// legacy radii SDF), polygon, inset, circle and ellipse are all supported;
// anything else fails closed at normalize time. See `normalizeBackdropMask`
// in blur.mjs.
export const BACKDROP_SUPPORTED_MASK_TYPES = Object.freeze([
  'rounded-rect',
  'polygon',
  'inset',
  'circle',
  'ellipse',
]);

/**
 * Live-canvas backdrop contract (M746, from M731 P0 / M733 P1 / M735 B1).
 *
 * `backdrop-filter` over a live WebGL2 canvas (menu scrims in clash-royale,
 * crossy-road, metro-dash) is only correct when the snapshot reads the canvas
 * content drawn this tick. This pass therefore:
 *   1. snapshots from the caller's current DRAW framebuffer at apply time
 *      (default framebuffer = live canvas; an explicit `sourceTexture` opts
 *      out and must be a pre-captured fresh frame),
 *   2. flushes (`gl.flush()`, M746) before the snapshot copy so the game pass
 *      is submitted first (frame ordering),
 *   3. snapshots sequentially per item, so later scrims see earlier scrims'
 *      composited result (never re-sorted, never a stale cross-frame grab).
 *
 * Hosts that draw UI before the pass must schedule it between the backdrop
 * content draw and the foreground draw — or pass `sourceTexture`. The
 * per-item result carries `liveCanvas` / `snapshotFlushed` / `snapshotSource`
 * (see `blur.mjs` `runBackdropPass`) so callers can assert the ordering
 * contract held; the pass result aggregates them as `liveCanvasItems` /
 * `flushedSnapshots` / `snapshotSources`.
 *
 * Out of scope here (filed as findings, not fixed in air-composite): the
 * air-web-boot stats-only composite hook that shadows the assembly default
 * pipeline (M735 B1 links 1–2) and the runtime composite-after-drawPlan
 * ordering in shared-buffer mode (M735 B1 link 3). Those live in
 * `air-web-boot` / `air-runtime` / `air-assembly`.
 */
export const BACKDROP_LIVE_CANVAS_CONTRACT = Object.freeze({
  snapshotSourceDefault: 'live-canvas',
  snapshotSourceTexture: 'sourceTexture',
  flushBeforeSnapshot: true,
  sequentialPerItem: true,
  afterLiveCanvasDraw: true,
});

const GL_ENUM_CACHE = new WeakMap();
const GL_ENUM_DIRECT = Object.freeze({});

function readGLEnum(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

// Cache a key only when its OWN descriptor on gl proves a non-accessor,
// non-writable, non-configurable data property. By the JS Proxy invariants
// (`get` must return that exact value for a non-configurable non-writable own
// data property of the target, and `getOwnPropertyDescriptor` cannot forge
// non-configurability/writability), gl[key] always equals desc.value. Mutable
// plain-object mocks never satisfy this and keep reading gl[key] every call.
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
  if (kind !== 'object' && kind !== 'function') return readGLEnum(gl, key);
  let cache = GL_ENUM_CACHE.get(gl);
  if (cache !== undefined) {
    const hit = cache[key];
    if (hit !== undefined) {
      if (hit !== GL_ENUM_DIRECT) return hit;
      return readGLEnum(gl, key);
    }
  } else {
    cache = Object.create(null);
    GL_ENUM_CACHE.set(gl, cache);
  }
  const immutable = immutableEnumValue(gl, key);
  if (immutable !== undefined) {
    cache[key] = immutable;
    return immutable;
  }
  cache[key] = GL_ENUM_DIRECT;
  return readGLEnum(gl, key);
}

function callIf(gl, method, a, b, c, d, e, f) {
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

export function createBackdropBlurPassError(code, message, details = undefined, cause = undefined, Ctor = Error) {
  const ErrCtor = typeof Ctor === 'function' ? Ctor : Error;
  const detailObj = details && typeof details === 'object' ? { ...details } : {};
  const field = typeof detailObj.stage === 'string' && detailObj.stage.length > 0
    ? detailObj.stage
    : (typeof detailObj.phase === 'string' && detailObj.phase.length > 0 ? detailObj.phase : 'BackdropBlurPassError');
  const index = Number.isInteger(detailObj.failedItemIndex) ? detailObj.failedItemIndex : null;
  const err = new RenderContractError([{
    index,
    nodeId: typeof detailObj.nodeId === 'number' || typeof detailObj.nodeId === 'string' ? detailObj.nodeId : null,
    field,
    reason: String(message),
    valueSummary: code,
  }], 1);
  // Preserve the structured pass-error surface while staying an instance of RenderContractError.
  err.name = 'BackdropBlurPassError';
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
    err.name = 'BackdropBlurPassError';
    err.code = code;
    err.details = detailObj;
    if (cause !== undefined) err.cause = cause;
  }
  return err;
}

function isBackdropPassError(err) {
  return isObjectLike(err) && err.name === 'BackdropBlurPassError' && typeof err.code === 'string';
}

function classifyStageError(err, stage, context) {
  if (isBackdropPassError(err)) return err;
  const rawMessage = err && typeof err.message === 'string' ? err.message : String(err);
  const causeCode = err && typeof err.code === 'string' ? err.code : undefined;
  let code = BACKDROP_BLUR_ERROR_CODES.PASS_FAILED;
  if (stage === 'fbo-pool') {
    code = BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE;
  } else if (/createFboPool|pool\.acquire|exceeds pool max|fboPool/i.test(rawMessage)) {
    code = BACKDROP_BLUR_ERROR_CODES.FBO_ACQUIRE_FAILED;
  } else if (/copyTexSubImage2D|blitFramebuffer|framebuffer|incomplete|snapshot/i.test(rawMessage)) {
    code = BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE;
  }
  return createBackdropBlurPassError(
    code,
    `createBackdropBlurPass: ${stage} failed: ${rawMessage}`,
    { stage, ...(causeCode ? { causeCode } : {}), ...context },
    err,
    Error,
  );
}

// M1499: copy a GL state query array into a fresh JS array of finite numbers.
// A GL/mock may return a live internal array (or the same mutable reference on
// every getParameter call); keeping the reference would let a later viewport /
// scissor write mutate the saved restore values in place.
function copyGlVec4(raw) {
  if (!raw || typeof raw.length !== 'number' || raw.length < 4) return null;
  const out = [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])];
  return out.every(Number.isFinite) ? out : null;
}

// M36: read entry state through the shared per-context tracker cache (seeded
// once, kept current through wrapped setters) instead of polling ~20
// getParameter/isEnabled values plus activeTexture round-trips per snapshot.
// `finiteQuads` preserves this module's finite-only viewport/scissor
// validation; the clear color needs no guard option here — leaving
// `clearColorFiniteGuard` unset (false) passes any length>=4 clear color
// through verbatim (legacy length-guard-only read, non-finite components
// included), exactly as the pre-tracker snapshot did. The
// restore/transition helpers below are unchanged.
function snapshotGLState(gl) {
  return snapshotTrackedGLState(gl, { finiteQuads: true });
}

function readFbValue(value, fallback) {
  return value === undefined ? fallback : value;
}

// M462: the shared per-context tracker wraps gl.enable/gl.disable once at
// seed (gl-state-tracker.mjs installStateWrappers) and keeps its cap cache
// current through those wrappers, so the tracked cap read is query-free in
// both the normal and the letterbox-proxy modes (caps are not proxied). That
// only holds while the tracker's `trackedGLStateMutator` wrappers are still
// the installed methods: an untracked context (unwrappable/frozen fallback)
// re-reads ~27 parameters per tracked read, and a host that replaces
// enable/disable after the seed bypasses the cache. Any other method
// identity returns null, so restore re-applies every saved cap
// unconditionally exactly like the pre-M462 code (still zero queries).
const TRACKED_CAP_MUTATOR_NAME = 'trackedGLStateMutator';
const GL_CAP_KEYS = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']);

// HOTC07: one shared helper (exact call arity preserved so host mocks see the
// same argument lists) drives the restore steps: no per-GL-call closure or
// rest args array is allocated in restoreGLState.
function attemptGLStep(state, gl, method, a0, a1, a2, a3) {
  try {
    const fn = gl[method];
    if (typeof fn !== 'function') return;
    const arity = arguments.length - 3;
    if (arity >= 4) fn.call(gl, a0, a1, a2, a3);
    else if (arity === 3) fn.call(gl, a0, a1, a2);
    else if (arity === 2) fn.call(gl, a0, a1);
    else if (arity === 1) fn.call(gl, a0);
    else fn.call(gl);
  } catch (err) {
    if (state.error === null) state.error = err;
  }
}

function readTrackedCapsForRestore(gl) {
  try {
    if (typeof gl.enable !== 'function' || typeof gl.disable !== 'function'
      || gl.enable.name !== TRACKED_CAP_MUTATOR_NAME
      || gl.disable.name !== TRACKED_CAP_MUTATOR_NAME) {
      return null;
    }
    const liveCaps = {};
    for (let i = 0; i < GL_CAP_KEYS.length; i += 1) {
      const key = GL_CAP_KEYS[i];
      liveCaps[key] = readTrackedCapEnabled(gl, key);
    }
    return liveCaps;
  } catch {
    return null;
  }
}

function restoreGLState(gl, saved) {
  if (!saved || !saved.hasStateQuery) return;
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  // M1499: every restore step is attempted even when an earlier GL call
  // throws, so a failing framebuffer bind can never skip the exact viewport /
  // scissor / cap restore that follows; the first failure is rethrown once
  // all steps ran.
  const state = { error: null };
  attemptGLStep(state, gl, 'bindFramebuffer', drawTarget, saved.drawFb);
  attemptGLStep(state, gl, 'bindFramebuffer', readTarget, saved.readFb);
  if (saved.viewport) {
    attemptGLStep(state, gl, 'viewport', saved.viewport[0], saved.viewport[1], saved.viewport[2], saved.viewport[3]);
  }
  if (saved.scissorBox) {
    attemptGLStep(state, gl, 'scissor', saved.scissorBox[0], saved.scissorBox[1], saved.scissorBox[2], saved.scissorBox[3]);
  }
  attemptGLStep(state, gl, 'useProgram', saved.prog || null);
  if (saved.vao !== undefined && typeof gl.bindVertexArray === 'function') {
    attemptGLStep(state, gl, 'bindVertexArray', saved.vao || null);
  }
  if (saved.clearColor && typeof gl.clearColor === 'function') {
    attemptGLStep(state, gl, 'clearColor', saved.clearColor[0], saved.clearColor[1], saved.clearColor[2], saved.clearColor[3]);
  }
  // M462: skip cap restores whose live tracked value already equals the
  // saved entry value; the tracked read is query-free and never touches the
  // proxied viewport/scissor state. A null result (untracked context or a
  // post-seed method replacement) restores every saved cap as before.
  const liveCaps = readTrackedCapsForRestore(gl);
  for (let i = 0; i < GL_CAP_KEYS.length; i += 1) {
    const key = GL_CAP_KEYS[i];
    if (saved.caps[key] === undefined) continue;
    if (liveCaps && liveCaps[key] === saved.caps[key]) continue;
    let capEnum;
    try {
      capEnum = enumOf(gl, key);
    } catch (err) {
      if (state.error === null) state.error = err;
      continue;
    }
    attemptGLStep(state, gl, saved.caps[key] ? 'enable' : 'disable', capEnum);
  }
  const b = saved.blend;
  const rgbSrc = b[0];
  const rgbDst = b[1];
  if (rgbSrc !== undefined && rgbSrc !== null && rgbDst !== undefined && rgbDst !== null) {
    const srcAlpha = b[2] === undefined || b[2] === null ? rgbSrc : b[2];
    const dstAlpha = b[3] === undefined || b[3] === null ? rgbDst : b[3];
    if (typeof gl.blendFuncSeparate === 'function') {
      attemptGLStep(state, gl, 'blendFuncSeparate', rgbSrc, rgbDst, srcAlpha, dstAlpha);
    } else if (typeof gl.blendFunc === 'function') {
      attemptGLStep(state, gl, 'blendFunc', rgbSrc, rgbDst);
    }
  }
  if (b[4] !== undefined && b[4] !== null) {
    if (typeof gl.blendEquationSeparate === 'function') {
      attemptGLStep(state, gl, 'blendEquationSeparate', b[4], b[5] === undefined || b[5] === null ? b[4] : b[5]);
    } else if (typeof gl.blendEquation === 'function') {
      attemptGLStep(state, gl, 'blendEquation', b[4]);
    }
  }
  attemptGLStep(state, gl, 'activeTexture', texture0);
  attemptGLStep(state, gl, 'bindTexture', textureTarget, saved.unit0Binding);
  if (saved.activeTex !== texture0) {
    attemptGLStep(state, gl, 'activeTexture', saved.activeTex);
    attemptGLStep(state, gl, 'bindTexture', textureTarget, saved.activeBinding);
  }
  attemptGLStep(state, gl, 'activeTexture', saved.activeTex);
  if (state.error !== null) throw state.error;
}

function sameGlVec4(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3];
}

// M1499: transition GL state from `current` to `target`, emitting only the
// calls whose value actually differs. Used at callback boundaries so restoring
// an already-identical state costs zero GL calls (and cannot trigger host
// restore-failure injections for calls that were not needed). Every differing
// field is attempted even if one call throws; the first failure is rethrown.
function applyGLStateTransition(gl, current, target) {
  if (!current || !target || !target.hasStateQuery) return;
  const drawTarget = enumOf(gl, 'DRAW_FRAMEBUFFER');
  const readTarget = enumOf(gl, 'READ_FRAMEBUFFER');
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  let firstError = null;
  const attempt = (fn) => {
    try {
      fn();
    } catch (err) {
      if (firstError === null) firstError = err;
    }
  };
  if (target.drawFb !== current.drawFb) {
    attempt(() => callIf(gl, 'bindFramebuffer', drawTarget, target.drawFb));
  }
  if (target.readFb !== current.readFb) {
    attempt(() => callIf(gl, 'bindFramebuffer', readTarget, target.readFb));
  }
  if (target.viewport && !sameGlVec4(target.viewport, current.viewport)) {
    attempt(() => callIf(gl, 'viewport', target.viewport[0], target.viewport[1], target.viewport[2], target.viewport[3]));
  }
  if (target.scissorBox && !sameGlVec4(target.scissorBox, current.scissorBox)) {
    attempt(() => callIf(gl, 'scissor', target.scissorBox[0], target.scissorBox[1], target.scissorBox[2], target.scissorBox[3]));
  }
  if ((target.prog || null) !== (current.prog || null)) {
    attempt(() => callIf(gl, 'useProgram', target.prog || null));
  }
  if (target.vao !== undefined && typeof gl.bindVertexArray === 'function'
    && (target.vao || null) !== (current.vao || null)) {
    attempt(() => callIf(gl, 'bindVertexArray', target.vao || null));
  }
  if (target.clearColor && typeof gl.clearColor === 'function'
    && !sameGlVec4(target.clearColor, current.clearColor)) {
    attempt(() => gl.clearColor(target.clearColor[0], target.clearColor[1], target.clearColor[2], target.clearColor[3]));
  }
  for (const key of ['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']) {
    if (target.caps[key] === undefined || current.caps[key] === target.caps[key]) continue;
    if (target.caps[key]) attempt(() => callIf(gl, 'enable', enumOf(gl, key)));
    else attempt(() => callIf(gl, 'disable', enumOf(gl, key)));
  }
  const b = target.blend;
  const cb = current.blend;
  const rgbSrc = b[0];
  const rgbDst = b[1];
  if (rgbSrc !== undefined && rgbSrc !== null && rgbDst !== undefined && rgbDst !== null) {
    const srcAlpha = b[2] === undefined || b[2] === null ? rgbSrc : b[2];
    const dstAlpha = b[3] === undefined || b[3] === null ? rgbDst : b[3];
    const curSrc = cb[0];
    const curDst = cb[1];
    const curSrcAlpha = cb[2] === undefined || cb[2] === null ? curSrc : cb[2];
    const curDstAlpha = cb[3] === undefined || cb[3] === null ? curDst : cb[3];
    if (rgbSrc !== curSrc || rgbDst !== curDst || srcAlpha !== curSrcAlpha || dstAlpha !== curDstAlpha) {
      if (typeof gl.blendFuncSeparate === 'function') {
        attempt(() => callIf(gl, 'blendFuncSeparate', rgbSrc, rgbDst, srcAlpha, dstAlpha));
      } else if (typeof gl.blendFunc === 'function') {
        attempt(() => gl.blendFunc(rgbSrc, rgbDst));
      }
    }
  }
  if (b[4] !== undefined && b[4] !== null) {
    const eqAlpha = b[5] === undefined || b[5] === null ? b[4] : b[5];
    const curEqAlpha = cb[5] === undefined || cb[5] === null ? cb[4] : cb[5];
    if (b[4] !== cb[4] || eqAlpha !== curEqAlpha) {
      if (typeof gl.blendEquationSeparate === 'function') {
        attempt(() => callIf(gl, 'blendEquationSeparate', b[4], eqAlpha));
      } else if (typeof gl.blendEquation === 'function') {
        attempt(() => gl.blendEquation(b[4]));
      }
    }
  }
  const tActive = target.activeTex === undefined ? texture0 : target.activeTex;
  const cActive = current.activeTex === undefined ? texture0 : current.activeTex;
  const tUnit0 = target.unit0Binding === undefined ? null : target.unit0Binding;
  const cUnit0 = current.unit0Binding === undefined ? null : current.unit0Binding;
  if (tActive === cActive) {
    if (tActive === texture0) {
      if (tUnit0 !== cUnit0) {
        attempt(() => callIf(gl, 'bindTexture', textureTarget, tUnit0));
      }
    } else if (target.activeBinding !== current.activeBinding) {
      attempt(() => callIf(gl, 'bindTexture', textureTarget, target.activeBinding));
    }
  } else {
    if (tUnit0 !== cUnit0) {
      attempt(() => callIf(gl, 'activeTexture', texture0));
      attempt(() => callIf(gl, 'bindTexture', textureTarget, tUnit0));
    }
    attempt(() => callIf(gl, 'activeTexture', tActive));
    if (tActive !== texture0) {
      attempt(() => callIf(gl, 'bindTexture', textureTarget, target.activeBinding === undefined ? null : target.activeBinding));
    }
  }
  if (firstError !== null) throw firstError;
}

// M1499 callback-boundary discipline: transition to the exact entry GL state
// (viewport, scissor box + SCISSOR_TEST, framebuffer bindings, program/VAO,
// blend state, active texture + bindings) before invoking an external/caller
// callback, then re-apply the in-flight pass GL state once the callback
// returns so the backdrop pass's temporary state is neither observable across
// the callback boundary nor lost for the pass draws that follow. When the GL
// has no state query channel (no getParameter) the pass never perturbs
// gl.viewport and the callback runs directly.
function invokeWithEntryGLState(gl, entrySaved, callback) {
  if (typeof callback !== 'function') return undefined;
  if (!entrySaved || !entrySaved.hasStateQuery) return callback();
  const passSaved = snapshotGLState(gl);
  let result;
  let failure = null;
  let failed = false;
  applyGLStateTransition(gl, passSaved, entrySaved);
  try {
    result = callback();
  } catch (err) {
    failed = true;
    failure = err;
  }
  try {
    const afterCallback = snapshotGLState(gl);
    applyGLStateTransition(gl, afterCallback, passSaved);
  } catch (err) {
    if (!failed) {
      failed = true;
      failure = err;
    }
  }
  if (failed) throw failure;
  return result;
}

// M1499: host-supplied FBO pools expose acquire/release hooks that run inside
// the default blur executor while the backdrop pass's temporary viewport /
// scissor / framebuffer state is active (the padY virtual frame and the
// per-pass draw targets). Shield those host hooks so they observe the exact
// entry GL state, and re-apply the pass state before the executor continues.
function shieldPoolHostCallbacks(gl, pool, entrySaved) {
  if (!pool || !entrySaved || !entrySaved.hasStateQuery) return pool;
  if (typeof pool.acquire !== 'function' || typeof pool.release !== 'function') return pool;
  return {
    acquire(request) {
      return invokeWithEntryGLState(gl, entrySaved, () => pool.acquire(request));
    },
    release(handle) {
      return invokeWithEntryGLState(gl, entrySaved, () => pool.release(handle));
    },
  };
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
      throw createBackdropBlurPassError(code, `${label}: rect requires x, y, width, height`, { value: raw }, undefined, TypeError);
    }
    x = Number(rx);
    y = Number(ry);
    w = Number(rw);
    h = Number(rh);
  } else {
    throw createBackdropBlurPassError(code, `${label}: expected [x, y, width, height] or rect object`, { value: raw }, undefined, TypeError);
  }
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) {
    throw createBackdropBlurPassError(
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
    return parseRect(raw, label, BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS);
  }
  throw createBackdropBlurPassError(
    BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS,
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

function finiteScaledRadius(raw, label, scale, detail) {
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `${label} must be finite, got ${String(raw)}`,
      detail,
      undefined,
      RangeError,
    );
  }
  return Math.max(0, n) * scale;
}

function isRadiusPair(value) {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) return value.length === 2;
  if (value && typeof value === 'object') {
    const hasX = (value.rx !== undefined && value.rx !== null) || (value.x !== undefined && value.x !== null);
    const hasY = (value.ry !== undefined && value.ry !== null) || (value.y !== undefined && value.y !== null);
    return hasX && hasY;
  }
  return false;
}

function readRadiusPair(value, label, scale, detail) {
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return [
      finiteScaledRadius(value[0], `${label}[0]`, scale, detail),
      finiteScaledRadius(value[1], `${label}[1]`, scale, detail),
    ];
  }
  const rawX = value.rx !== undefined && value.rx !== null ? value.rx : value.x;
  const rawY = value.ry !== undefined && value.ry !== null ? value.ry : value.y;
  return [
    finiteScaledRadius(rawX, `${label}.rx`, scale, detail),
    finiteScaledRadius(rawY, `${label}.ry`, scale, detail),
  ];
}

function expandRadiusPairs(pairs) {
  if (pairs.length === 1) return [pairs[0], pairs[0], pairs[0], pairs[0]];
  if (pairs.length === 2) return [pairs[0], pairs[1], pairs[0], pairs[1]];
  if (pairs.length === 3) return [pairs[0], pairs[1], pairs[2], pairs[1]];
  return pairs.slice(0, 4);
}

// Resolve an item's corner radii into horizontal + vertical quads (page px,
// already scaled by `scale`). Accepted forms:
//   - number / numeric string               -> circular uniform radius
//   - array of 1..4 numbers                 -> circular per-corner radii
//   - array of 1..4 [rx, ry] / {rx, ry} pairs -> elliptical per-corner radii
//   - { topLeft, topRight, bottomRight, bottomLeft } (aliases tl/tr/br/bl)
//     with scalar corners or [rx, ry] / { rx, ry } pairs
//   - { radii | horizontal, verticalRadii | vertical } quads (M769 round shape)
// Circular radii keep normalizeRadii's min(width, height)/2 clamp. Elliptical
// pairs normalize `rx` against width (<= width/2) and `ry` against height
// (<= height/2), mirroring the inset round rules in normalizeBackdropMask
// (percentages are resolved to px by the caller: horizontal % of width,
// vertical % of height). Both quads are returned; circular inputs mirror the
// horizontal quad into verticalRadii.
function parseRadii(rawRadius, width, height, scale) {
  const circular = (scaledList) => {
    const radii = normalizeRadii(scaledList, width, height);
    return { radii, verticalRadii: radii.slice() };
  };
  const elliptical = (pairs) => {
    const expanded = expandRadiusPairs(pairs);
    return {
      radii: normalizeRadii(expanded.map((pair) => pair[0]), width, width),
      verticalRadii: normalizeRadii(expanded.map((pair) => pair[1]), height, height),
    };
  };
  if (rawRadius === undefined || rawRadius === null) {
    const zero = [0, 0, 0, 0];
    return { radii: zero, verticalRadii: zero.slice() };
  }
  const value = rawRadius;
  if (typeof value === 'string' || typeof value === 'number') {
    return circular([finiteScaledRadius(value, 'radius', scale, { radius: rawRadius })]);
  }
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    const len = value.length;
    if (len >= 1 && len <= 4) {
      const entries = Array.isArray(value) ? value : Array.from(value);
      let pairLike = false;
      for (let i = 0; i < len; i += 1) {
        const entry = entries[i];
        if (Array.isArray(entry) || ArrayBuffer.isView(entry) || (entry !== null && typeof entry === 'object')) {
          pairLike = true;
          break;
        }
      }
      if (pairLike) {
        for (let i = 0; i < len; i += 1) {
          if (!isRadiusPair(entries[i])) {
            throw createBackdropBlurPassError(
              BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
              'radius pair entries must be [rx, ry] or { rx, ry } with 2 finite entries',
              { radius: entries },
              undefined,
              TypeError,
            );
          }
        }
        const pairs = new Array(len);
        for (let i = 0; i < len; i += 1) {
          pairs[i] = readRadiusPair(entries[i], `radius[${i}]`, scale, { radius: entries });
        }
        return elliptical(pairs);
      }
      const list = new Array(len);
      for (let i = 0; i < len; i += 1) {
        list[i] = finiteScaledRadius(entries[i], `radius[${i}]`, scale, { radius: entries });
      }
      return circular(list);
    }
  } else if (typeof value === 'object') {
    const keys = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
    const aliases = ['tl', 'tr', 'br', 'bl'];
    const cornerEntries = keys.map((key, i) => (value[key] !== undefined ? value[key] : value[aliases[i]]));
    const hasCorner = cornerEntries.some((entry) => entry !== undefined && entry !== null);
    const rawHorizontal = value.radii !== undefined && value.radii !== null ? value.radii : value.horizontal;
    const rawVertical = value.verticalRadii !== undefined && value.verticalRadii !== null
      ? value.verticalRadii
      : value.vertical;
    if (!hasCorner && (rawHorizontal !== undefined && rawHorizontal !== null || rawVertical !== undefined && rawVertical !== null)) {
      const quad = (raw, label) => {
        if (Array.isArray(raw) || ArrayBuffer.isView(raw)) {
          if (raw.length < 1 || raw.length > 4) {
            throw createBackdropBlurPassError(
              BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
              `${label} must have 1..4 entries`,
              { radius: rawRadius },
              undefined,
              RangeError,
            );
          }
          return expandRadiusPairs(Array.from(raw, (entry, i) => finiteScaledRadius(entry, `${label}[${i}]`, scale, { radius: rawRadius })));
        }
        if (raw && typeof raw === 'object') {
          return keys.map((key, i) => finiteScaledRadius(
            raw[key] !== undefined ? raw[key] : raw[aliases[i]],
            `${label}.${key}`,
            scale,
            { radius: rawRadius },
          ));
        }
        const v = finiteScaledRadius(raw, label, scale, { radius: rawRadius });
        return [v, v, v, v];
      };
      if (rawVertical !== undefined && rawVertical !== null) {
        const verticalQuad = quad(rawVertical, 'radius.verticalRadii');
        const horizontalQuad = rawHorizontal !== undefined && rawHorizontal !== null
          ? quad(rawHorizontal, 'radius.radii')
          : verticalQuad.slice();
        return {
          radii: normalizeRadii(horizontalQuad, width, width),
          verticalRadii: normalizeRadii(verticalQuad, height, height),
        };
      }
      return circular(quad(rawHorizontal, 'radius.radii'));
    }
    if (cornerEntries.every((entry) => isRadiusPair(entry))) {
      const pairs = cornerEntries.map((entry, i) => readRadiusPair(entry, `radius.${keys[i]}`, scale, { radius: rawRadius }));
      return elliptical(pairs);
    }
    const scaled = cornerEntries.map((rawVal, i) => finiteScaledRadius(rawVal, `radius.${keys[i]}`, scale, { radius: rawRadius }));
    return circular(scaled);
  }
  throw createBackdropBlurPassError(
    BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
    `unsupported radius format: ${String(rawRadius)}`,
    { radius: rawRadius },
    undefined,
    TypeError,
  );
}

// Resolve the clip mask for one item (M769). Precedence mirrors paint:
// `item.mask` (explicit mask geometry) wins, then the resolved concrete
// `item.resolvedClipPath`, then a `polygon` `item.clipPath` whose points are
// already absolute numbers (unit-less resolved records use plain { x, y }
// numbers; symbolic length records fail closed in normalizeBackdropMask).
// Returns the blur.mjs normalized shape scaled by `scale`, or null for the
// legacy rounded-rect radii mask. Failures are structured INVALID_ITEM —
// except a polygon over the MAX_MASK_POINTS (4096) domain ceiling, which is a
// structured MASK_POINTS_EXCEEDED failure (M1476: fail fast, never skip the
// item and never composite it unmasked). Polygons up to the ceiling use the
// texture-backed mask table in blur.mjs and composite normally.
// `itemMaskOffset` carries the scroll shift (CSS px): resolvedClipPath and
// absolute polygon clipPath are layout coords, so they shift by `-scroll`;
// an explicit `item.mask` may already be in screen coords — it shifts only
// when `item.maskLayoutCoords === true`.
function parseItemMask(item, scale, label, itemMaskOffset) {
  let candidate;
  let layout = false;
  const mask = item.mask;
  if (mask !== undefined && mask !== null) {
    candidate = mask;
    layout = item.maskLayoutCoords === true;
  } else {
    const resolved = item.resolvedClipPath;
    if (resolved !== undefined && resolved !== null) {
      candidate = resolved;
      layout = true;
    } else {
      const clipPath = item.clipPath;
      if (clipPath !== undefined && clipPath !== null && typeof clipPath === 'object' && clipPath.type === 'polygon') {
        candidate = clipPath;
        layout = true;
      }
    }
  }
  if (candidate === undefined) return null;
  const offset = layout && itemMaskOffset
    ? { offsetX: itemMaskOffset.x || 0, offsetY: itemMaskOffset.y || 0 }
    : undefined;
  try {
    return normalizeBackdropMask(candidate, scale, offset);
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    const points = candidate && typeof candidate === 'object' ? candidate.points : undefined;
    const pointCount = points && typeof points.length === 'number' ? points.length : null;
    if (candidate && candidate.type === 'polygon' && pointCount !== null && pointCount > MAX_MASK_POINTS) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.MASK_POINTS_EXCEEDED,
        `${label}: polygon clip mask has ${pointCount} points, exceeding the ${MAX_MASK_POINTS} point domain ceiling`,
        { mask: candidate, pointCount, maxMaskPoints: MAX_MASK_POINTS },
        err,
        RangeError,
      );
    }
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `${label}: unsupported or invalid clip mask: ${message}`,
      { mask: candidate },
      err,
      err && err.name === 'TypeError' ? TypeError : RangeError,
    );
  }
}

function parseTintColor(value, code) {
  try {
    return normalizeTintColor(value);
  } catch (err) {
    if (err instanceof ValueCoreAdapterError) throw err;
    throw createBackdropBlurPassError(
      code,
      `invalid tintColor: ${err && err.message ? err.message : String(err)}`,
      { tintColor: value },
      err,
      TypeError,
    );
  }
}

function normalizeAlgorithm(value) {
  if (value === undefined || value === null || value === '') return 'kawase';
  const name = String(value).trim().toLowerCase();
  if (name === 'gaussian') return 'gaussian';
  if (name === 'kawase' || name === 'dual-kawase' || name === 'dualkawase') return 'kawase';
  throw createBackdropBlurPassError(
    BACKDROP_BLUR_ERROR_CODES.INVALID_ALGORITHM,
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
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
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
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
      `${label} must be a positive finite number, got ${String(value)}`,
      { value },
      undefined,
      RangeError,
    );
  }
  return n;
}

export function isBackdropBlurItem(item) {
  if (item === null || typeof item !== 'object' || Array.isArray(item) || ArrayBuffer.isView(item)) return false;
  if (item.role === 'backdrop-blur') return true;
  const kind = item.kind;
  if (kind !== undefined && kind !== null) {
    return kind === BACKDROP_BLUR_KIND || kind === 'BACKDROP_BLUR' || kind === 'backdrop-blur';
  }
  const type = item.type;
  if (type !== undefined && type !== null) {
    return type === 'backdrop-blur' || type === 'BACKDROP_BLUR';
  }
  return item.blur !== undefined
    || item.backdropBlur !== undefined
    || (item.blurPx !== undefined && (item.bounds !== undefined || item.rect !== undefined));
}

/**
 * M890: resolve the backdrop segment for `snapshot()` tolerate-callers.
 * Priority: explicit segment arrays (callOpts.backdropItems/backdropBlurs,
 * ctx.backdropItems/backdropBlurs) verbatim; then derive from ctx.plan (or a
 * bare plan/items ctx) by filtering BACKDROP_BLUR items; then derive from
 * callOpts.backdropBlurs. Returns null only when no segment source exists at
 * all (caller then returns the null "no snapshot available" signal instead of
 * throwing — hosts like boot.compositeHook.snapshot treat null as
 * fall-back-to-classic-composite). Malformed explicit arrays still fail closed
 * via extractBackdropSegmentItems (INVALID_PLAN). A plan whose derivation
 * yields zero items is an explicit empty segment ([]), distinct from null.
 */
export function resolveSnapshotSegmentItems(ctx, callOpts = {}, planLike = undefined) {
  const explicit = extractBackdropSegmentItems(ctx, callOpts);
  if (explicit !== null) return explicit;
  const callBlurs = callOpts && typeof callOpts === 'object' ? callOpts.backdropBlurs : undefined;
  if (callBlurs !== undefined && callBlurs !== null) {
    if (!Array.isArray(callBlurs)) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
        'apply: backdropBlurs must be an array when provided',
        { type: typeof callBlurs },
        undefined,
        TypeError,
      );
    }
    return callBlurs.filter(Boolean);
  }
  // M890-r1: derivation is best-effort — a ctx with no plan-shaped source at
  // all ({}, { viewport }, { plan: null }) is "no segment source" (null), not
  // a malformed plan. Only arrays/objects that present as a plan source
  // (items/backdropBlurs present, or a bare BACKDROP_BLUR item) derive;
  // collectBackdropBlurItems still fails closed on present-but-malformed
  // sources (e.g. plan.items not an array).
  let derived = null;
  if (planLike !== undefined && planLike !== null) {
    if (hasPlanSource(planLike)) derived = collectBackdropBlurItems(planLike);
  } else if (ctx && typeof ctx === 'object') {
    const ctxPlan = ctx.plan;
    if (ctxPlan !== undefined && ctxPlan !== null) {
      if (hasPlanSource(ctxPlan)) derived = collectBackdropBlurItems(ctxPlan);
    } else if (hasPlanSource(ctx)) {
      derived = collectBackdropBlurItems(ctx);
    }
  }
  if (derived === null) return null;
  const items = new Array(derived.length);
  for (let i = 0; i < derived.length; i += 1) items[i] = derived[i].item;
  return items;
}

function hasPlanSource(candidate) {
  if (candidate === null || candidate === undefined) return false;
  if (Array.isArray(candidate)) return true;
  if (typeof candidate !== 'object') return false;
  const items = candidate.items;
  if (items !== undefined && items !== null) return true;
  const blurs = candidate.backdropBlurs;
  if (blurs !== undefined && blurs !== null) return true;
  return isBackdropBlurItem(candidate)
    && (candidate.bounds !== undefined || candidate.rect !== undefined || candidate.blur !== undefined);
}

function unwrapTruthyEntries(list, unwrapWrappers) {
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const value = unwrapWrappers && entry && typeof entry === 'object' && 'item' in entry ? entry.item : entry;
    if (value) out.push(value);
  }
  return out;
}

export function extractBackdropSegmentItems(ctx, callOpts = {}) {
  const callItems = callOpts && typeof callOpts === 'object' ? callOpts.backdropItems : undefined;
  if (callItems !== undefined && callItems !== null) {
    if (!Array.isArray(callItems)) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
        'apply: backdropItems must be an array when provided',
        { type: typeof callItems },
        undefined,
        TypeError,
      );
    }
    return unwrapTruthyEntries(callItems, true);
  }
  const ctxItems = ctx && typeof ctx === 'object' ? ctx.backdropItems : undefined;
  if (ctxItems !== undefined && ctxItems !== null) {
    if (!Array.isArray(ctxItems)) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
        'apply: backdropItems must be an array when provided',
        { type: typeof ctxItems },
        undefined,
        TypeError,
      );
    }
    return unwrapTruthyEntries(ctxItems, true);
  }
  const ctxBlurs = ctx && typeof ctx === 'object' ? ctx.backdropBlurs : undefined;
  if (ctxBlurs !== undefined && ctxBlurs !== null) {
    if (!Array.isArray(ctxBlurs)) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
        'apply: backdropBlurs must be an array when provided',
        { type: typeof ctxBlurs },
        undefined,
        TypeError,
      );
    }
    return unwrapTruthyEntries(ctxBlurs, false);
  }
  return null;
}

function extractItemList(input) {
  if (input === undefined || input === null) return { list: [], viewport: undefined };
  if (Array.isArray(input)) return { list: input, viewport: undefined };
  if (typeof input === 'object') {
    if (input.items !== undefined && input.items !== null) {
      if (!Array.isArray(input.items)) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
          'apply: plan.items must be an array when provided',
          { itemsType: typeof input.items },
          undefined,
          TypeError,
        );
      }
      return { list: input.items, viewport: input.viewport };
    }
    if (input.backdropBlurs !== undefined && input.backdropBlurs !== null) {
      if (!Array.isArray(input.backdropBlurs)) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
          'apply: plan.backdropBlurs must be an array when provided',
          { type: typeof input.backdropBlurs },
          undefined,
          TypeError,
        );
      }
      return { list: input.backdropBlurs, viewport: input.viewport };
    }
    if (isBackdropBlurItem(input) && (input.bounds !== undefined || input.rect !== undefined || input.blur !== undefined)) {
      return { list: [input], viewport: input.viewport };
    }
  }
  throw createBackdropBlurPassError(
    BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
    'apply: expected a RenderPlan ({ items }), an items array, or a BACKDROP_BLUR item',
    { input },
    undefined,
    TypeError,
  );
}

function extractItemListOnly(input) {
  if (input === undefined || input === null) return null;
  if (Array.isArray(input)) return input;
  if (typeof input === 'object') {
    const items = input.items;
    if (items !== undefined && items !== null) {
      if (!Array.isArray(items)) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
          'apply: plan.items must be an array when provided',
          { itemsType: typeof items },
          undefined,
          TypeError,
        );
      }
      return items;
    }
    const blurs = input.backdropBlurs;
    if (blurs !== undefined && blurs !== null) {
      if (!Array.isArray(blurs)) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
          'apply: plan.backdropBlurs must be an array when provided',
          { type: typeof blurs },
          undefined,
          TypeError,
        );
      }
      return blurs;
    }
    if (isBackdropBlurItem(input) && (input.bounds !== undefined || input.rect !== undefined || input.blur !== undefined)) {
      return null;
    }
  }
  if (input === undefined || input === null) return null;
  throw createBackdropBlurPassError(
    BACKDROP_BLUR_ERROR_CODES.INVALID_PLAN,
    'apply: expected a RenderPlan ({ items }), an items array, or a BACKDROP_BLUR item',
    { input },
    undefined,
    TypeError,
  );
}

export function collectBackdropBlurItems(planOrItems) {
  if (planOrItems !== null && typeof planOrItems === 'object') {
    if (isBackdropBlurItem(planOrItems) && (planOrItems.bounds !== undefined || planOrItems.rect !== undefined || planOrItems.blur !== undefined)
      && (planOrItems.items === undefined || planOrItems.items === null)
      && (planOrItems.backdropBlurs === undefined || planOrItems.backdropBlurs === null)
      && !Array.isArray(planOrItems)) {
      return [{ item: planOrItems, itemIndex: 0 }];
    }
  }
  const list = extractItemListOnly(planOrItems);
  if (list === null) return [];
  const out = [];
  const len = list.length;
  for (let i = 0; i < len; i += 1) {
    const item = list[i];
    if (item === null || item === undefined) continue;
    if (isBackdropBlurItem(item)) out.push({ item, itemIndex: i });
  }
  return out;
}

function itemRawBounds(item) {
  const bounds = item.bounds;
  if (bounds !== undefined && bounds !== null) return bounds;
  const rect = item.rect;
  if (rect !== undefined && rect !== null) return rect;
  const x = item.x;
  const left = item.left;
  if (x !== undefined || left !== undefined) {
    const y = item.y;
    const top = item.top;
    const width = item.width;
    const w = item.w;
    const height = item.height;
    const h = item.h;
    return {
      x: x !== undefined ? x : left,
      y: y !== undefined ? y : top,
      width: width !== undefined ? width : w,
      height: height !== undefined ? height : h,
    };
  }
  return undefined;
}

// M985 edge clamp: a caller-supplied `sourceTexture` (snapshot() present
// path, composite({ sourceTexture })) may have been created outside the
// FBO pool and could carry REPEAT wrap; blur sampling outside the valid
// window UV (panel edges, half-res kernel taps past the snapshot rect)
// would then wrap to the opposite edge instead of clamping. Before the
// executor runs we actively bind the texture on unit 0 and set
// TEXTURE_WRAP_S/T = CLAMP_TO_EDGE only (filter modes are the caller's
// choice and are left untouched), then restore the caller's unit-0
// binding and ACTIVE_TEXTURE. The save order matters: the caller's
// ACTIVE_TEXTURE is recorded first, TEXTURE0 is activated, and only then
// is TEXTURE_BINDING_2D read — it is per-unit state of the *active* unit,
// so reading it before activating TEXTURE0 would return the wrong unit's
// texture and clobber unit 0 on restore. Wrap params are permanent once
// set; restoring bindings + active unit is the contract. Pooled snapshot
// textures already carry CLAMP_TO_EDGE from fbo-pool creation, so the
// live-canvas path is untouched. Returns true only when both
// texParameteri calls actually ran; consumers must not report an edge
// clamp when this returns false.
export function clampSourceTextureToEdge(gl, texture) {
  if (!texture || (typeof texture !== 'object' && typeof texture !== 'function')) return false;
  if (!gl || typeof gl.texParameteri !== 'function') return false;
  const textureTarget = enumOf(gl, 'TEXTURE_2D');
  const texture0 = enumOf(gl, 'TEXTURE0');
  // M36: tracked reads (no per-call getParameter / activeTexture round-trip).
  const savedActive = readTrackedActiveTexture(gl);
  const prevTex = readTrackedTextureBinding(gl, texture0);
  let ok = true;
  try {
    callIf(gl, 'activeTexture', texture0);
    callIf(gl, 'bindTexture', textureTarget, texture);
    callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_WRAP_S'), enumOf(gl, 'CLAMP_TO_EDGE'));
    callIf(gl, 'texParameteri', textureTarget, enumOf(gl, 'TEXTURE_WRAP_T'), enumOf(gl, 'CLAMP_TO_EDGE'));
  } catch {
    ok = false;
  } finally {
    try {
      callIf(gl, 'activeTexture', texture0);
      callIf(gl, 'bindTexture', textureTarget, prevTex);
    } catch {
      // best-effort restore; clamping result already recorded above
    }
    callIf(gl, 'activeTexture', savedActive);
  }
  return ok;
}

function parseFiniteNumberValue(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

// M1389: pooled FBO bucket snapshots pad the texture past the captured
// content (fbo-pool bucket 32: 1000x900 captures 1000x900 at texel (0, 0)
// inside a 1024x928 texture, rows 900..927 cleared transparent). Texture
// consumers need the unpadded capture rect to map page/CSS coordinates
// onto texels, but composite-pipeline forwards only sourceTexture /
// sourceWidth / sourceHeight from pass snapshots (see composite-pipeline
// snapshot present). The metadata is keyed by texture object identity in a
// WeakMap (no expando mutation of WebGL objects) and shared with
// filter-exec.mjs through these helpers. Content is bottom-left anchored
// in the texture: texel x in [0, contentWidth), bottom-up row y in
// [0, contentHeight).
const SNAPSHOT_SOURCE_META = new WeakMap();

function isWeakKeyCandidate(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

export function registerSnapshotSourceMeta(texture, meta) {
  if (!isWeakKeyCandidate(texture) || !meta || typeof meta !== 'object') return null;
  const record = Object.freeze({
    contentWidth: Number(meta.contentWidth),
    contentHeight: Number(meta.contentHeight),
    textureWidth: Number(meta.textureWidth),
    textureHeight: Number(meta.textureHeight),
    framebuffer: meta.framebuffer !== undefined ? meta.framebuffer : null,
  });
  if (!(record.contentWidth > 0) || !(record.contentHeight > 0)
    || !(record.textureWidth > 0) || !(record.textureHeight > 0)
    || record.contentWidth > record.textureWidth
    || record.contentHeight > record.textureHeight) {
    return null;
  }
  SNAPSHOT_SOURCE_META.set(texture, record);
  return record;
}

export function getSnapshotSourceMeta(texture) {
  if (!isWeakKeyCandidate(texture)) return null;
  return SNAPSHOT_SOURCE_META.get(texture) || null;
}

export function unregisterSnapshotSourceMeta(texture) {
  if (!isWeakKeyCandidate(texture)) return;
  SNAPSHOT_SOURCE_META.delete(texture);
}

// M866 (BLURSNAPWIN): narrow pre-draw snapshot record, registered ONLY for
// explicit opt-in snapshots (`ctx.narrowSnapshot === true`) whose segment
// filterItems/filters are empty/absent. Narrow capture copies the union of the
// segment items' sampling windows at the exact full-frame texel positions
// (per-rect copyTexSubImage2D / blitFramebuffer sub-rects), so every UV formula,
// sourceBounds and M1389 padded-bucket metadata stays identical to the
// full-viewport capture. The texture content is frozen at T0 and is never
// written again after snapshot() returns (no refill from the DRAW framebuffer).
// Opt-in callers must consume only the covered sampling windows on the default
// executor within the snapshot's frame/scale: any mismatch fails closed with
// `BACKDROP_NARROW_SNAPSHOT_CONTRACT_MISMATCH` before any draw. Non-opt-in
// snapshots never register a record and keep 100% baseline behavior.
// Keyed by texture identity (WeakMap, no expando).
const NARROW_SNAPSHOT_RECORD = new WeakMap();
const NARROW_GUARD_TEXELS = 1;

function registerNarrowSnapshotRecord(texture, record) {
  if (!isWeakKeyCandidate(texture) || !record || typeof record !== 'object') return null;
  const out = {
    contentWidth: Number(record.contentWidth),
    contentHeight: Number(record.contentHeight),
    textureWidth: Number(record.textureWidth),
    textureHeight: Number(record.textureHeight),
    vpWidth: Number(record.vpWidth),
    vpHeight: Number(record.vpHeight),
    scale: Number(record.scale),
    blurScale: Number(record.blurScale),
    rects: Array.isArray(record.rects) ? record.rects.map((r) => [r[0], r[1], r[2], r[3]]) : [],
  };
  NARROW_SNAPSHOT_RECORD.set(texture, out);
  return out;
}

function getNarrowSnapshotRecord(texture) {
  if (!isWeakKeyCandidate(texture)) return null;
  return NARROW_SNAPSHOT_RECORD.get(texture) || null;
}

function unregisterNarrowSnapshotRecord(texture) {
  if (!isWeakKeyCandidate(texture)) return;
  NARROW_SNAPSHOT_RECORD.delete(texture);
}

function rectsTouchOrOverlap(a, b) {
  return a[0] <= b[0] + b[2] && b[0] <= a[0] + a[2] && a[1] <= b[1] + b[3] && b[1] <= a[1] + a[3];
}

function unionTexelRect(a, b) {
  const x0 = Math.min(a[0], b[0]);
  const y0 = Math.min(a[1], b[1]);
  const x1 = Math.max(a[0] + a[2], b[0] + b[2]);
  const y1 = Math.max(a[1] + a[3], b[1] + b[3]);
  return [x0, y0, x1 - x0, y1 - y0];
}

function texelRectCovered(rect, list) {
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (rect[0] >= m[0] && rect[1] >= m[1]
      && rect[0] + rect[2] <= m[0] + m[2] && rect[1] + rect[3] <= m[1] + m[3]) return true;
  }
  return false;
}

// The one window calculation shared by snapshot()'s narrow-coverage union and
// apply()'s coverage check: it calls the exact planner `runBackdropPass` uses
// (`backdropFilterPassPlan`) with the same geometry/frame arguments (including
// the M1389 padded-bucket virtual frame the wrapper feeds the graph), then
// maps the resulting page-space window to the snapshot content texel box
// (bottom-up rows, the layout the full-viewport copy produces) expanded by a
// 1-texel guard for bilinear edge taps and clamped to the content rect.
// Texels outside the content box are transparent padding in both the full and
// the narrowed capture. `frame`: { viewportWidth, viewportHeight, padY,
// contentWidth, contentHeight }.
function itemWindowContentRect(geo, frame) {
  if (!geo || geo.skipped) return null;
  if (!(geo.region[2] > 0) || !(geo.region[3] > 0)) return null;
  const padY = frame.padY || 0;
  let win;
  try {
    const shiftedShape = geo.shapeRect
      ? [geo.shapeRect[0], geo.shapeRect[1] + padY, geo.shapeRect[2], geo.shapeRect[3]]
      : geo.shapeRect;
    const shiftedMask = geo.mask && padY > 0 ? shiftBackdropMaskY(geo.mask, padY) : geo.mask;
    const plan = backdropFilterPassPlan({
      rect: [geo.region[0], geo.region[1] + padY, geo.region[2], geo.region[3]],
      radius: geo.radius,
      verticalRadii: geo.verticalRadii,
      shapeRect: shiftedShape,
      mask: shiftedMask,
      blurPx: geo.blurPx,
      viewportWidth: frame.viewportWidth,
      viewportHeight: frame.viewportHeight,
      levels: geo.levels,
      algorithm: geo.algorithm,
      kawaseEquivalentSigma: geo.kawaseEquivalentSigma === true,
    });
    win = plan.windowRect;
  } catch {
    return null;
  }
  if (!(win[2] > 0) || !(win[3] > 0)) return null;
  const x0 = win[0];
  const x1 = win[0] + win[2];
  const y0 = win[1] - padY;
  const y1 = win[1] + win[3] - padY;
  const cw = frame.contentWidth;
  const ch = frame.contentHeight;
  const cx0 = Math.max(0, Math.floor(x0) - NARROW_GUARD_TEXELS);
  const cx1 = Math.min(cw, Math.ceil(x1) + NARROW_GUARD_TEXELS);
  const py0 = Math.max(0, Math.floor(y0) - NARROW_GUARD_TEXELS);
  const py1 = Math.min(ch, Math.ceil(y1) + NARROW_GUARD_TEXELS);
  if (!(cx1 > cx0) || !(py1 > py0)) return null;
  return [cx0, ch - py1, cx1 - cx0, py1 - py0];
}

// Segment-local element-filter consumer check (M866): only this segment's
// `filterItems`/`filters` fields on `ctx` and `callOpts` count — other segments'
// filters in `plan.items` do not belong to this segment's snapshot consumers
// (P2 tightening). Empty arrays mean "no filters in this segment"; non-null
// non-array values are treated conservatively as present.
function hasFilterConsumers(ctx, callOpts) {
  const cFilterItems = ctx ? ctx.filterItems : undefined;
  const cFilters = ctx ? ctx.filters : undefined;
  const oFilterItems = callOpts ? callOpts.filterItems : undefined;
  const oFilters = callOpts ? callOpts.filters : undefined;
  return (Array.isArray(cFilterItems) ? cFilterItems.length > 0 : (cFilterItems !== undefined && cFilterItems !== null))
    || (Array.isArray(cFilters) ? cFilters.length > 0 : (cFilters !== undefined && cFilters !== null))
    || (Array.isArray(oFilterItems) ? oFilterItems.length > 0 : (oFilterItems !== undefined && oFilterItems !== null))
    || (Array.isArray(oFilters) ? oFilters.length > 0 : (oFilters !== undefined && oFilters !== null));
}

// apply()-side filter-consumer check (M866): `input` is often the full RenderPlan
// (composite()/backdropCtx forward `{ plan: planLike }`, whose `.filters` is the
// whole-plan mirror of every `role:'filter'` item in the frame), not this
// segment's consumer list. Only segment-level inputs (no `items` array) and
// explicit `callOpts.filterItems`/`callOpts.filters` count as filter consumers
// here; a full plan's global `.filters`/`.filterItems` mirrors are ignored.
function hasSegmentFilterConsumers(input, callOpts) {
  const inputIsFullPlan = Boolean(input && typeof input === 'object' && !Array.isArray(input) && Array.isArray(input.items));
  const inputConsumer = inputIsFullPlan ? false : hasFilterConsumers(input, null);
  return inputConsumer || hasFilterConsumers(null, callOpts);
}

// Union of the segment items' sampling windows in snapshot content texel
// coordinates using the shared `itemWindowContentRect` (exact planner window
// + 1 texel guard). Returns null (=> full-viewport capture, baseline) when no
// item contributes, two items share a blur bucket (full-frame shared chain),
// or the merged area is not smaller than the full content rect.
function computeNarrowSnapshotRects(segmentItems, callOpts, vpInfo, scales, frame) {
  try {
    if (!Array.isArray(segmentItems) || segmentItems.length === 0) return null;
    if (!vpInfo || !vpInfo.viewport || !(frame.contentWidth > 0) || !(frame.contentHeight > 0)) return null;
    const globalClip = callOpts && (callOpts.clipRect !== undefined || callOpts.clip !== undefined)
      ? parseClipRect(callOpts.clipRect !== undefined ? callOpts.clipRect : callOpts.clip, 'options.clipRect')
      : null;
    const raw = [];
    const blurBucketCounts = new Map();
    for (let i = 0; i < segmentItems.length; i += 1) {
      const bare = segmentItems[i];
      if (!bare || typeof bare !== 'object' || !isBackdropBlurItem(bare)) continue;
      let itemForRegion = bare;
      if (globalClip) {
        const own = parseClipRect(bare.clipRect !== undefined ? bare.clipRect : bare.clip, `item[${i}].clipRect`);
        const mergedCss = own ? intersectRects(own, globalClip) : globalClip;
        itemForRegion = { ...bare, clipRect: mergedCss.slice() };
      }
      const geo = computeRegionFromItem(itemForRegion, {
        scale: scales.scale,
        blurScale: scales.blurScale,
        viewport: vpInfo.viewport,
        viewportWidth: vpInfo.width,
        viewportHeight: vpInfo.height,
      });
      const rect = itemWindowContentRect(geo, frame);
      if (rect !== null) {
        raw.push(rect);
        if (geo.blurPx > 0) {
          // Shared-chain detection (conservative superset by blurPx bucket): two
          // items in the same bucket share a full-viewport blur chain on the
          // sourceTexture present path, so keep the full-viewport snapshot.
          const bucket = Math.round(geo.blurPx * 1024);
          blurBucketCounts.set(bucket, (blurBucketCounts.get(bucket) || 0) + 1);
          if (blurBucketCounts.get(bucket) >= 2) return null;
        }
      }
    }
    if (raw.length === 0) return null;
    const merged = [];
    for (let i = 0; i < raw.length; i += 1) {
      let r = raw[i].slice();
      let j = 0;
      while (j < merged.length) {
        const m = merged[j];
        if (rectsTouchOrOverlap(r, m)) {
          r = unionTexelRect(r, m);
          merged.splice(j, 1);
          j = 0;
        } else {
          j += 1;
        }
      }
      merged.push(r);
    }
    let area = 0;
    for (let i = 0; i < merged.length; i += 1) area += merged[i][2] * merged[i][3];
    if (!(area > 0) || area >= frame.contentWidth * frame.contentHeight) return null;
    return merged;
  } catch {
    return null;
  }
}

// True only when the T0-frozen narrow snapshot provably contains every texel
// this opt-in apply() call will sample and no out-of-contract consumer
// participates: default executor, matching snapshot meta / pinned source
// size, same viewport/scale frame, no element-filter consumers, no
// shared-chain group, and every non-skipped item's sampling window covered
// by the recorded rects.
function canUseNarrowSnapshot(record, prepared, env) {
  if (!record || !Array.isArray(record.rects) || record.rects.length === 0) return false;
  if (!env.useDefaultExecutor || env.hasFilterConsumer) return false;
  if (env.vpInfo.width !== record.vpWidth || env.vpInfo.height !== record.vpHeight) return false;
  if (env.scales.scale !== record.scale || env.scales.blurScale !== record.blurScale) return false;
  if (env.meta === null || env.meta === undefined) return false;
  if (env.meta.contentWidth !== record.contentWidth || env.meta.contentHeight !== record.contentHeight
    || env.meta.textureWidth !== record.textureWidth || env.meta.textureHeight !== record.textureHeight) return false;
  if (env.pinW !== undefined && (!Number.isFinite(env.pinW) || env.pinW !== record.textureWidth)) return false;
  if (env.pinH !== undefined && (!Number.isFinite(env.pinH) || env.pinH !== record.textureHeight)) return false;
  const padY = (record.contentWidth !== record.textureWidth || record.contentHeight !== record.textureHeight)
    ? record.textureHeight - record.contentHeight
    : 0;
  const frame = {
    viewportWidth: padY > 0 ? record.textureWidth : record.vpWidth,
    viewportHeight: padY > 0 ? record.textureHeight : record.vpHeight,
    padY,
    contentWidth: record.contentWidth,
    contentHeight: record.contentHeight,
  };
  for (let i = 0; i < prepared.length; i += 1) {
    const geo = prepared[i].geo;
    if (!geo || geo.skipped) continue;
    if (geo.blurPx > 0 && (env.shareGroupCounts.get(env.shareKeyFor(geo)) || 0) >= 2) return false;
    const rect = itemWindowContentRect(geo, frame);
    if (rect === null) return false;
    if (!texelRectCovered(rect, record.rects)) return false;
  }
  return true;
}

// M1389: blur.mjs maps page coordinates into texture UV through
// viewportWidth/viewportHeight (`u = winX / vw`, `v = 1 - winY / vh`). A
// padded snapshot's content sits at the texture bottom, so the default
// executor is fed the texture-sized virtual frame with region/mask y
// shifted by the bottom padding; see apply() below. Mask geometry in the
// wrapper is already normalized page-space px (blur.mjs normalized shape).
function shiftBackdropMaskY(mask, dy) {
  if (!mask || typeof mask !== 'object') return mask;
  const out = JSON.parse(JSON.stringify(mask));
  if (out.type === 'polygon' && Array.isArray(out.points)) {
    out.points = out.points.map((point) => (Array.isArray(point)
      ? [point[0], Number(point[1]) + dy]
      : (point && typeof point === 'object' ? { ...point, y: Number(point.y) + dy } : point)));
  } else if (out.type === 'inset' && Array.isArray(out.rect)) {
    out.rect = [out.rect[0], Number(out.rect[1]) + dy, out.rect[2], out.rect[3]];
  } else if ((out.type === 'circle' || out.type === 'ellipse') && Array.isArray(out.center)) {
    out.center = [out.center[0], Number(out.center[1]) + dy];
  }
  return out;
}

// M985: finite source-size/bounds sanitising for the sourceTexture path.
// Returns null (meaning "use the executor default") for missing or
// hostile values instead of letting NaN reach blur.mjs UV math: a NaN
// sourceWidth previously produced NaN bounds/copy rects downstream.
// Positive finite values pass (floored, >= 1); sourceBounds must be four
// finite numbers with x1 > x0 / y1 > y0.
export function sanitizeSourceBounds(rawBounds, rawW, rawH) {
  let width = null;
  let height = null;
  const w = parseFiniteNumberValue(rawW);
  const h = parseFiniteNumberValue(rawH);
  if (w !== null && w > 0) width = Math.max(1, Math.floor(w));
  if (h !== null && h > 0) height = Math.max(1, Math.floor(h));
  let bounds = null;
  if (Array.isArray(rawBounds) || ArrayBuffer.isView(rawBounds)) {
    if (rawBounds.length >= 4) {
      const b0 = parseFiniteNumberValue(rawBounds[0]);
      const b1 = parseFiniteNumberValue(rawBounds[1]);
      const b2 = parseFiniteNumberValue(rawBounds[2]);
      const b3 = parseFiniteNumberValue(rawBounds[3]);
      if (b0 !== null && b1 !== null && b2 !== null && b3 !== null && b2 > b0 && b3 > b1) {
        bounds = [b0, b1, b2, b3];
      }
    }
  } else if (rawBounds && typeof rawBounds === 'object') {
    const rawX = rawBounds.x;
    const rawLeft = rawBounds.left;
    const rawY = rawBounds.y;
    const rawTop = rawBounds.top;
    const rawWField = rawBounds.width;
    const rawHField = rawBounds.height;
    const rawX1 = rawBounds.x1;
    const rawY1 = rawBounds.y1;
    const bx = parseFiniteNumberValue(rawX !== undefined ? rawX : rawLeft);
    const by = parseFiniteNumberValue(rawY !== undefined ? rawY : rawTop);
    const bw = parseFiniteNumberValue(rawX1 !== undefined ? rawX1 : (rawWField !== undefined ? ((bx ?? 0) + (rawWField ?? NaN)) : rawX1));
    const bh = parseFiniteNumberValue(rawY1 !== undefined ? rawY1 : (rawHField !== undefined ? ((by ?? 0) + (rawHField ?? NaN)) : rawY1));
    if (bx !== null && by !== null && bw !== null && bh !== null && bw > bx && bh > by) bounds = [bx, by, bw, bh];
  }
  return { bounds, width, height };
}

function validUvRectFromSanitized(bounds, width, height) {
  if (bounds && width !== null && height !== null) {
    const x0 = Math.min(1, Math.max(0, bounds[0] / width));
    const y0 = Math.min(1, Math.max(0, bounds[1] / height));
    const x1 = Math.min(1, Math.max(x0, bounds[2] / width));
    const y1 = Math.min(1, Math.max(y0, bounds[3] / height));
    return [x0, y0, x1, y1];
  }
  return [0, 0, 1, 1];
}

function resolveTargetOrigin(rawOrigin, fieldName) {
  if (rawOrigin === undefined || rawOrigin === null) return undefined;
  const n = Number(rawOrigin);
  if (!Number.isFinite(n)) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
      `createBackdropBlurPass: ${fieldName} must be a finite number, got ${String(rawOrigin)}`,
      { [fieldName]: rawOrigin },
      undefined,
      RangeError,
    );
  }
  return n;
}

// geo.mask is always produced by normalizeBackdropMask (finite numbers only),
// so a structural clone is byte-identical to JSON.parse(JSON.stringify(mask)).
function cloneNormalizedMask(mask) {
  if (!mask) return null;
  const type = mask.type;
  if (type === 'polygon') {
    const pts = mask.points;
    const points = new Array(pts.length);
    for (let i = 0; i < pts.length; i += 1) points[i] = [pts[i][0], pts[i][1]];
    return { type: 'polygon', fillRule: mask.fillRule, points };
  }
  if (type === 'inset') {
    const r = mask.round;
    return {
      type: 'inset',
      rect: [mask.rect[0], mask.rect[1], mask.rect[2], mask.rect[3]],
      round: r ? {
        radii: [r.radii[0], r.radii[1], r.radii[2], r.radii[3]],
        verticalRadii: r.verticalRadii ? [r.verticalRadii[0], r.verticalRadii[1], r.verticalRadii[2], r.verticalRadii[3]] : null,
      } : null,
    };
  }
  if (type === 'circle') {
    return { type: 'circle', center: [mask.center[0], mask.center[1]], radius: mask.radius };
  }
  if (type === 'ellipse') {
    return { type: 'ellipse', center: [mask.center[0], mask.center[1]], radiusX: mask.radiusX, radiusY: mask.radiusY };
  }
  return JSON.parse(JSON.stringify(mask));
}

// M985: valid UV rect of the backdrop snapshot within `sourceTexture`.
// `sourceBounds` is [x0, y0, x1, y1] in source pixels; `sourceWidth` /
// `sourceHeight` (or explicit `sourceTextureWidth/Height`) give the full
// texture size. When no finite size is known the whole texture is
// reported as [0, 0, 1, 1] (the executor then relies on CLAMP_TO_EDGE).
// This value is wrapper-side evidence for custom executors only; the
// default blur.mjs executor computes its own window UV rect and ignores
// it (see the passOpts assignment in apply()).
export function resolveSourceValidRect(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const rawW = opts.sourceTextureWidth !== undefined ? opts.sourceTextureWidth : opts.sourceWidth;
  const rawH = opts.sourceTextureHeight !== undefined ? opts.sourceTextureHeight : opts.sourceHeight;
  const { bounds, width, height } = sanitizeSourceBounds(opts.sourceBounds, rawW, rawH);
  if (bounds && width !== null && height !== null) {
    const x0 = Math.min(1, Math.max(0, bounds[0] / width));
    const y0 = Math.min(1, Math.max(0, bounds[1] / height));
    const x1 = Math.min(1, Math.max(x0, bounds[2] / width));
    const y1 = Math.min(1, Math.max(y0, bounds[3] / height));
    return Object.freeze([x0, y0, x1, y1]);
  }
  return Object.freeze([0, 0, 1, 1]);
}

// M985: CSS `blur(Npx)` sigma convention vs the `blur.mjs` executor units.
// Filter Effects defines `blur(Npx)` as a Gaussian with standard deviation
// sigma = N (unlike Canvas2D `shadowBlur`, whose sigma is N/2). The shared
// executor in blur.mjs takes `blurPx` in DEVICE PX (the CSS radius scaled
// by blurScale/dpr) and converts internally:
//   - separable gaussian: the chain first copies the snapshot to HALF
//     resolution, then forms `sigma = blurPx / 2` fed to
//     buildSeparableKernel(sigma, ceil(sigma * 3)) with texelSize based on
//     the half-res size — so sigma in half-res texels is blurPx/2 and the
//     effective sigma in device px is (blurPx/2) * 2 = blurPx = CSS N *
//     blurScale. (filter-exec.mjs element blur mirrors the `/2` WITHOUT
//     the half-res copy; that path is a separate mission's scope.)
//   - dual-kawase (default): `blurPx` is the kawase reference radius
//     (strength = clamp(blurPx / 8, 0.5, 8)) in buildDualKawasePasses,
//     likewise applied at half resolution and below.
// So the exact factor for THIS wrapper is 1: executor `blurPx` = scaled CSS
// radius, and `blurSigma` below reports that same device-px sigma (the
// CSS-correct value), with `kernelSigma` = blurPx/2 naming the half-res
// kernel sigma blur.mjs builds. Zero stays zero in every unit and never
// reaches a sigma division (blur.mjs plans zero passes at blurPx 0).
export function resolveBackdropBlurUnits(cssBlur, blurScale = 1) {
  const css = Number(cssBlur);
  if (!Number.isFinite(css) || css < 0) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `blur radius must be a non-negative finite number, got ${String(cssBlur)}`,
      { blur: cssBlur },
      undefined,
      RangeError,
    );
  }
  const scaleRaw = blurScale === undefined || blurScale === null ? 1 : Number(blurScale);
  if (!Number.isFinite(scaleRaw) || scaleRaw <= 0) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
      `blurScale must be a positive finite number, got ${String(blurScale)}`,
      { blurScale },
      undefined,
      RangeError,
    );
  }
  const sigmaDevice = css * scaleRaw;
  return Object.freeze({
    cssBlurRadius: css,
    blurScale: scaleRaw,
    blurSigma: sigmaDevice,
    blurSigmaPx: sigmaDevice,
    sigma: sigmaDevice,
    kernelSigma: sigmaDevice / 2,
    blurPx: sigmaDevice,
    blurIsZero: css === 0 || sigmaDevice === 0,
  });
}

function itemBlurCss(item) {
  const c0 = item.blur;
  const c1 = item.blurPx;
  const c2 = item.backdropBlur;
  const backdrop = item.backdrop;
  const c3 = backdrop && backdrop.blur;
  const extra = item.extra;
  const c4 = extra && extra[0];
  let c = c0;
  if (c === undefined || c === null) c = c1;
  if (c === undefined || c === null) c = c2;
  if (c === undefined || c === null) c = c3;
  if (c === undefined || c === null) c = c4;
  if (c === undefined || c === null) return 0;
  const n = Number(c);
  if (!Number.isFinite(n)) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `blur radius must be finite, got ${String(c)}`,
      { blur: c },
      undefined,
      RangeError,
    );
  }
  return Math.max(0, n);
}

function itemOpacity(item) {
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
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `opacity must be finite, got ${String(raw)}`,
      { opacity: raw },
      undefined,
      RangeError,
    );
  }
  return clamp01(n);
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
          throw createBackdropBlurPassError(
            BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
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
          throw createBackdropBlurPassError(
            BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
            `${label}: viewport [width, height] must be positive finite numbers`,
            { viewport: Array.from(viewportInput) },
            undefined,
            RangeError,
          );
        }
        return { viewport: [0, 0, lw * scale, lh * scale], width: lw * scale, height: lh * scale, explicit: true };
      }
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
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
      const lhRaw = viewportInput.height !== undefined ? viewportInput.height : (viewportInput.h !== undefined ? viewportInput.h : undefined);
      if (lwRaw === undefined || lhRaw === undefined) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
          `${label}: viewport object requires width and height`,
          { viewport: viewportInput },
          undefined,
          TypeError,
        );
      }
      const lw = Number(lwRaw);
      const lh = Number(lhRaw);
      if (![lw, lh].every(Number.isFinite) || lw <= 0 || lh <= 0) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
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
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
          `${label}: viewport pixel dimensions must be positive finite numbers`,
          { pixelWidth: pw, pixelHeight: ph },
          undefined,
          RangeError,
        );
      }
      return { viewport: [vx, vy, pw, ph], width: pw, height: ph, explicit: true };
    }
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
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

// Scroll shift for resolved mask geometry (M769 P2-1): layout-coord
// resolvedClipPath/polygon clipPath must shift by -scroll into the screen
// frame of `bounds`. Sources in priority order: explicit call options
// (`scrollX/scrollY` or `maskOffsetX/maskOffsetY`), then the plan viewport
// (`viewport.scrollX/scrollY`, as render-plan emits). Returns null when
// neither is present (zero scroll). Non-finite values fail closed.
function maskOffsetFromSources(callOpts, viewportInput) {
  let x = null;
  let y = null;
  if (callOpts && typeof callOpts === 'object') {
    const cx = callOpts.scrollX !== undefined && callOpts.scrollX !== null ? callOpts.scrollX : callOpts.maskOffsetX;
    if (cx !== undefined && cx !== null) {
      x = Number(cx);
      if (!Number.isFinite(x)) {
        const key = callOpts.scrollX !== undefined && callOpts.scrollX !== null ? 'scrollX' : 'maskOffsetX';
        throw createBackdropBlurPassError(BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS, `${key} must be a finite number, got ${String(callOpts[key])}`, { [key]: callOpts[key] }, undefined, RangeError);
      }
    }
    const cy = callOpts.scrollY !== undefined && callOpts.scrollY !== null ? callOpts.scrollY : callOpts.maskOffsetY;
    if (cy !== undefined && cy !== null) {
      y = Number(cy);
      if (!Number.isFinite(y)) {
        const key = callOpts.scrollY !== undefined && callOpts.scrollY !== null ? 'scrollY' : 'maskOffsetY';
        throw createBackdropBlurPassError(BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS, `${key} must be a finite number, got ${String(callOpts[key])}`, { [key]: callOpts[key] }, undefined, RangeError);
      }
    }
  }
  if ((x === null || y === null) && viewportInput && typeof viewportInput === 'object' && !Array.isArray(viewportInput) && !ArrayBuffer.isView(viewportInput)) {
    if (x === null && viewportInput.scrollX !== undefined && viewportInput.scrollX !== null) {
      x = Number(viewportInput.scrollX);
      if (!Number.isFinite(x)) {
        throw createBackdropBlurPassError(BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS, `scrollX must be a finite number, got ${String(viewportInput.scrollX)}`, { scrollX: viewportInput.scrollX }, undefined, RangeError);
      }
    }
    if (y === null && viewportInput.scrollY !== undefined && viewportInput.scrollY !== null) {
      y = Number(viewportInput.scrollY);
      if (!Number.isFinite(y)) {
        throw createBackdropBlurPassError(BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS, `scrollY must be a finite number, got ${String(viewportInput.scrollY)}`, { scrollY: viewportInput.scrollY }, undefined, RangeError);
      }
    }
  }
  if (x === null && y === null) return null;
  return { x: x === null ? 0 : x, y: y === null ? 0 : y };
}

function computeRegionFromItem(item, context) {
  const {
    scale = 1,
    blurScale = scale,
    viewport = null,
    viewportWidth = 0,
    viewportHeight = 0,
    algorithm = 'kawase',
    levels = 2,
    levelsExplicit = false,
  } = context || {};
  if (!item || typeof item !== 'object') {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      'backdrop blur item must be an object',
      { item },
      undefined,
      TypeError,
    );
  }
  const label = `item${item.nodeId !== undefined ? `(nodeId=${String(item.nodeId)})` : ''}`;
  const rawBounds = itemRawBounds(item);
  if (rawBounds === undefined) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS,
      `${label}: BACKDROP_BLUR item is missing bounds/rect`,
      { item },
      undefined,
      TypeError,
    );
  }
  const boundsCss = parseRect(rawBounds, `${label}.bounds`, BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS);
  const blurCss = itemBlurCss(item);
  const opacity = itemOpacity(item);

  const scaledRaw = rectScale(boundsCss, scale, scale);
  const floorX = Math.floor(scaledRaw[0]);
  const floorY = Math.floor(scaledRaw[1]);
  const scaledBounds = [
    floorX,
    floorY,
    Math.ceil(scaledRaw[0] + scaledRaw[2]) - floorX,
    Math.ceil(scaledRaw[1] + scaledRaw[3]) - floorY,
  ];
  let region = scaledBounds.slice();
  let clipRectTarget = parseClipRect(item.clipRect !== undefined ? item.clipRect : item.clip, `${label}.clipRect`);
  if (clipRectTarget) {
    clipRectTarget = rectScale(clipRectTarget, scale, scale);
    region = intersectRects(region, clipRectTarget);
  }
  let reason = null;
  if (boundsCss[2] <= 0 || boundsCss[3] <= 0) {
    reason = 'empty-bounds';
  } else if (clipRectTarget && (region[2] <= 0 || region[3] <= 0)) {
    reason = 'clipped-out';
  }

  const viewportBox = viewport || (viewportWidth > 0 && viewportHeight > 0 ? [0, 0, viewportWidth, viewportHeight] : null);
  if (viewportBox) {
    const before = region;
    const ix0 = Math.max(region[0], 0);
    const iy0 = Math.max(region[1], 0);
    const ix1 = Math.min(region[0] + region[2], viewportBox[2]);
    const iy1 = Math.min(region[1] + region[3], viewportBox[3]);
    region = [ix0, iy0, Math.max(0, ix1 - ix0), Math.max(0, iy1 - iy0)];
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

  const skipForRegion = Boolean(reason);
  // M1489: corner radii normalize against the element's own scaled bounds
  // (never the clipRect/viewport-clipped region). Normalizing against the
  // clipped region shrank radii to half the clipped height/width (a 200x60
  // pill clipped to 40px lost radius 30 -> 20, a strip clipped to 30px lost
  // 30 -> 15) and the rounded-box SDF then painted blurred backdrop outside
  // the element's real rounded outline.
  const radiiRefW = Math.max(0, scaledBounds[2]);
  const radiiRefH = Math.max(0, scaledBounds[3]);
  const rawRadius = item.radius !== undefined && item.radius !== null
    ? item.radius
    : (item.backdrop && item.backdrop.radius !== undefined ? item.backdrop.radius : 0);
  // M1492: render-plan elliptical pair: item.radius carries the horizontal rx
  // quad and item.radiusY the vertical ry quad. Pairing them through
  // parseRadii's { radii, verticalRadii } form normalizes rx against width
  // and ry against height (M1489 ellipse rules); absent or uniform vertical
  // radii keep the circular behavior byte-identical. Vertical radii nested
  // only under item.backdrop.radiusY (no top-level item.radiusY) are
  // rejected fail-closed: buildRenderPlan always stamps the top-level pair,
  // so a backdrop-only radiusY is a legacy/foreign shape.
  if ((item.radiusY === undefined || item.radiusY === null)
    && item.backdrop && item.backdrop.radiusY !== undefined && item.backdrop.radiusY !== null) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
      `${label}: backdrop.radiusY without top-level item.radiusY is not accepted; use the render-plan elliptical pair (item.radius + item.radiusY)`,
      { item },
      undefined,
      TypeError,
    );
  }
  const rawRadiusY = item.radiusY !== undefined && item.radiusY !== null ? item.radiusY : null;
  const parsedRadii = rawRadiusY !== null && rawRadiusY !== undefined
    ? parseRadii({ radii: rawRadius, verticalRadii: rawRadiusY }, radiiRefW, radiiRefH, scale)
    : parseRadii(rawRadius, radiiRefW, radiiRefH, scale);
  const radii = parsedRadii.radii;
  const verticalRadii = parsedRadii.verticalRadii;
  // M769: validated even for skipped items so a bad mask fails closed before
  // any GL work; the normalized shape rides along to the composite-back step.
  // Scroll shift (P2-1): resolved geometry is layout coords; `bounds` is the
  // screen rect, so shift by -scroll before scaling.
  const mask = parseItemMask(item, scale, label, context.maskOffset || null);
  const skipped = skipForRegion;
  const finalReason = reason;
  // resolveBackdropBlurUnits is intentionally algorithm-independent: the
  // CSS->sigma mapping (factor 1) is the same for gaussian and kawase;
  // each executor branch converts blurPx to its own kernel internally.
  const blurUnits = resolveBackdropBlurUnits(blurCss, blurScale);
  const blurPx = blurUnits.blurPx;
  const itemAlgorithm = normalizeAlgorithm(item.algorithm !== undefined ? item.algorithm : algorithm);
  const rawItemLevels = item.levels;
  const itemLevelsExplicit = rawItemLevels !== undefined && rawItemLevels !== null;
  let effectiveLevels = normalizeLevels(itemLevelsExplicit ? rawItemLevels : levels);
  let kawaseEquivalentSigma = false;
  // Small-radius fast path: the default 2-level dual-kawase pyramid spends
  // 4 offscreen passes (2 down + 2 up) on a sigma whose visual strength can
  // be reproduced by a single variance-matched down/up pair. Only applied
  // when the caller did NOT pin levels (item/call/factory), algorithm is
  // kawase, and the blur is in the small-radius band; the planner matches
  // the default chain's variance exactly (see buildDualKawasePasses
  // equivalentSigma), so visual blur strength and CSS blurSigma are unchanged.
  if (itemAlgorithm === 'kawase' && !itemLevelsExplicit && !levelsExplicit
    && blurPx >= 6 && blurPx <= 12) {
    effectiveLevels = 1;
    kawaseEquivalentSigma = true;
  }

  return {
    bounds: boundsCss,
    boundsTarget: scaledBounds,
    shapeRect: scaledBounds.slice(),
    clipRect: clipRectTarget,
    region: skipped ? [0, 0, 0, 0] : region,
    rect: skipped ? [0, 0, 0, 0] : region.slice(),
    radius: radii,
    radii: radii.slice(),
    verticalRadii: verticalRadii.slice(),
    mask,
    maskType: mask ? mask.type : 'rounded-rect',
    maskOversize: false,
    maskPointCount: mask && mask.type === 'polygon' ? mask.points.length : null,
    blurCss,
    blurPx,
    blur: blurPx,
    blurSigma: blurUnits.blurSigma,
    blurSigmaPx: blurUnits.blurSigmaPx,
    sigma: blurUnits.sigma,
    kernelSigma: blurUnits.kernelSigma,
    cssBlurRadius: blurUnits.cssBlurRadius,
    blurIsZero: blurUnits.blurIsZero,
    opacity,
    algorithm: itemAlgorithm,
    levels: effectiveLevels,
    kawaseEquivalentSigma,
    skipped,
    reason: finalReason,
  };
}

export function computeBackdropBlurRegion(item, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const scale = normalizeBlurScale(opts.scale !== undefined ? opts.scale : (opts.dpr !== undefined ? opts.dpr : 1), 'scale', 1);
  const blurScale = normalizeBlurScale(opts.blurScale, 'blurScale', scale);
  const vpInput = opts.viewport;
  const parseViewportDimension = (raw, label) => {
    if (raw === undefined || raw === null) return 0;
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
        `computeBackdropBlurRegion: ${label} must be a non-negative finite number, got ${String(raw)}`,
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
      const resolved = resolveTargetViewport(null, vpInput, scale, 'computeBackdropBlurRegion');
      viewport = [0, 0, resolved.width, resolved.height];
      vpW = resolved.width;
      vpH = resolved.height;
    } else if (vw > 0 && vh > 0) {
      viewport = [0, 0, vw, vh];
    }
  }
  const geo = computeRegionFromItem(item, {
    scale,
    blurScale,
    viewport,
    viewportWidth: vpW,
    viewportHeight: vpH,
    algorithm: opts.algorithm !== undefined ? opts.algorithm : 'kawase',
    levels: opts.levels !== undefined ? opts.levels : 2,
    maskOffset: maskOffsetFromSources(opts, vpInput),
  });
  return {
    bounds: geo.bounds.slice(),
    scaledBounds: geo.boundsTarget.slice(),
    clipRect: geo.clipRect ? geo.clipRect.slice() : null,
    region: geo.region.slice(),
    rect: geo.region.slice(),
    clampedRect: geo.region.slice(),
    shapeRect: geo.shapeRect.slice(),
    radius: geo.radius.slice(),
    radii: geo.radius.slice(),
    verticalRadii: geo.verticalRadii.slice(),
    mask: cloneNormalizedMask(geo.mask),
    maskType: geo.maskType,
    maskOversize: Boolean(geo.maskOversize),
    maskPointCount: geo.maskPointCount !== undefined && geo.maskPointCount !== null ? geo.maskPointCount : null,
    blurPx: geo.blurPx,
    blur: geo.blurPx,
    blurCss: geo.blurCss,
    blurSigma: geo.blurSigma,
    blurSigmaPx: geo.blurSigmaPx,
    sigma: geo.sigma,
    kernelSigma: geo.kernelSigma,
    cssBlurRadius: geo.cssBlurRadius,
    blurIsZero: geo.blurIsZero,
    opacity: geo.opacity,
    algorithm: geo.algorithm,
    levels: geo.levels,
    skipped: geo.skipped,
    reason: geo.reason,
  };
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
    shapeRect: geo.shapeRect.slice(),
    radius: geo.radius.slice(),
    verticalRadii: geo.verticalRadii.slice(),
    mask: cloneNormalizedMask(geo.mask),
    maskType: geo.maskType,
    maskOversize: Boolean(geo.maskOversize),
    maskPointCount: geo.maskPointCount !== undefined && geo.maskPointCount !== null ? geo.maskPointCount : null,
    blurPx: geo.blurPx,
    blur: geo.blurPx,
    blurCss: geo.blurCss,
    blurSigma: geo.blurSigma,
    blurSigmaPx: geo.blurSigmaPx,
    sigma: geo.sigma,
    kernelSigma: geo.kernelSigma,
    cssBlurRadius: geo.cssBlurRadius,
    blurIsZero: geo.blurIsZero,
    opacity: geo.opacity,
    algorithm: geo.algorithm,
    skipped: geo.skipped,
    reason: geo.reason,
    result: null,
    passCount: 0,
    drawCalls: 0,
  };
}

export function createBackdropBlurPass(options = {}) {
  if (!isObjectLike(options) || Array.isArray(options)) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
      'createBackdropBlurPass: options object is required',
      { options },
      undefined,
      TypeError,
    );
  }
  const { gl } = options;
  if (!isObjectLike(gl)) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.GL_REQUIRED,
      'createBackdropBlurPass: gl (WebGL2 context or compatible mock) is required',
      {},
      undefined,
      TypeError,
    );
  }

  const hasExplicitPool = options.fboPool !== undefined && options.fboPool !== null;
  if (hasExplicitPool && !isValidFboPool(options.fboPool)) {
    throw createBackdropBlurPassError(
      BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
      'createBackdropBlurPass: fboPool must expose acquire(options) and release(handle)',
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
    resolveTargetViewport(gl, options.viewport, initialScales.scale, 'createBackdropBlurPass');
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

  const customBlur = options.blur !== undefined && options.blur !== null && typeof options.blur !== 'string'
    ? options.blur
    : null;
  if (customBlur && typeof customBlur !== 'function') {
    const hasMethod = typeof customBlur.runBackdropPass === 'function'
      || typeof customBlur.apply === 'function'
      || typeof customBlur.run === 'function'
      || typeof customBlur.pass === 'function';
    if (!hasMethod) {
      const isConfigOnly = 'algorithm' in Object(customBlur) || 'levels' in Object(customBlur) || 'blurScale' in Object(customBlur);
      if (!isConfigOnly) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS,
          'createBackdropBlurPass: blur must be a function, a blur module/executor object ({ runBackdropPass }), or a config { algorithm, levels }',
          {},
          undefined,
          TypeError,
        );
      }
    }
  }

  const defaultTint = options.tintColor !== undefined && options.tintColor !== null
    ? parseTintColor(options.tintColor, BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS)
    : [0, 0, 0, 0];

  let ownedPool = null;
  let disposed = false;
  let segmentObserveDepth = 0;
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
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
          'createBackdropBlurPass: fboPool has been disposed',
          { reason: 'pool-disposed' },
          undefined,
          Error,
        );
      }
      if (!isValidFboPool(options.fboPool)) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
          'createBackdropBlurPass: fboPool lost its acquire/release methods',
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
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE,
          `createBackdropBlurPass: failed to create internal FBO pool: ${err && err.message ? err.message : String(err)}`,
          {},
          err,
          Error,
        );
      }
    }
    if (useDefaultExecutor) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
        'createBackdropBlurPass: no fboPool provided and gl lacks FBO creation methods required for backdrop snapshot',
        {},
        undefined,
        Error,
      );
    }
    return undefined;
  }

  function invokeBlur(executor, passOpts) {
    if (typeof executor === 'function') return executor(passOpts);
    if (executor && typeof executor.runBackdropPass === 'function') return executor.runBackdropPass(passOpts);
    if (executor && typeof executor.apply === 'function') return executor.apply(passOpts);
    if (executor && typeof executor.run === 'function') return executor.run(passOpts);
    if (executor && typeof executor.pass === 'function') return executor.pass(passOpts);
    return runBackdropPass(passOpts);
  }

  function resolveExecutor() {
    if (customBlur) return customBlur;
    return runBackdropPass;
  }

  function apply(input, callOptions = {}) {
    if (disposed) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.DISPOSED,
        'createBackdropBlurPass.apply: pass has been disposed',
        {},
        undefined,
        Error,
      );
    }
    const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
    const skipOuterSavedRestore = callOpts.__airSkipOuterSavedRestore === true;
    const outerRestoresState = callOpts.__airOuterRestoresState === true;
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
      passOrder: BACKDROP_BLUR_PASS_ORDER.slice(),
      liveCanvas: true,
      liveCanvasItems: 0,
      flushedSnapshots: 0,
      snapshotSources: [],
    };

    // M1499: `outerSaved` is the public pass entry GL snapshot (captured
    // before any viewport / scissor / framebuffer mutation, via tracked state).
    // It is the restore target for callback boundaries, the default-executor
    // item entry state, and the final exit.
    let outerSaved = null;
    const ensureOuterSaved = () => {
      if (!outerSaved) outerSaved = snapshotGLState(gl);
      return outerSaved;
    };
    let currentItemIndex = null;
    const sharedBackdropCache = [];
    let releaseRetainedShared = null;

    try {
      const segmentItems = extractBackdropSegmentItems(input, callOpts);
      const extracted = segmentItems === null
        ? extractItemList(input)
        : { list: segmentItems, viewport: input && typeof input === 'object' ? input.viewport : undefined };
      const matched = [];
      const extractedList = extracted.list;
      for (let i = 0; i < extractedList.length; i += 1) {
        const candidate = extractedList[i];
        if (candidate === null || candidate === undefined) continue;
        let bare = candidate;
        let wrappedIndex = i;
        if (typeof candidate === 'object' && 'item' in candidate) {
          const inner = candidate.item;
          if (inner && Number.isInteger(candidate.itemIndex)) wrappedIndex = candidate.itemIndex;
          bare = inner;
        }
        if (bare && isBackdropBlurItem(bare)) matched.push({ item: bare, itemIndex: wrappedIndex });
      }

      result.itemCount = matched.length;
      result.count = matched.length;

      if (matched.length === 0) {
        if (segmentObserveDepth === 0) stats.runs += 1;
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
      const executor = callOpts.blur !== undefined && callOpts.blur !== null && typeof callOpts.blur !== 'string'
        ? callOpts.blur
        : resolveExecutor();
      const callAlgorithm = typeof callOpts.blur === 'string' ? normalizeAlgorithm(callOpts.blur) : algorithm;
      const useDefaultExecutor = executor === runBackdropPass;

      result.algorithm = callAlgorithm;

      const globalClip = parseClipRect(
        callOpts.clipRect !== undefined ? callOpts.clipRect : callOpts.clip,
        'options.clipRect',
      );

      // Pre-validate every item's pure geometry before any GL state is mutated (fail-closed up front).
      const precomputed = [];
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
        precomputed.push({ item, itemIndex, itemForRegion });
      }

      let hasNonSkippedCandidate = false;
      for (let idx = 0; idx < precomputed.length; idx += 1) {
        const b = parseRect(itemRawBounds(precomputed[idx].itemForRegion), 'bounds', BACKDROP_BLUR_ERROR_CODES.INVALID_BOUNDS);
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

      const maskOffset = maskOffsetFromSources(
        callOpts,
        extractedVpUsable ? extracted.viewport : vpInput,
      );
      const prepared = [];
      for (let idx = 0; idx < precomputed.length; idx += 1) {
        const { item, itemIndex, itemForRegion } = precomputed[idx];
        prepared.push({
          item,
          itemIndex,
          geo: computeRegionFromItem(itemForRegion, {
            scale: scales.scale,
            blurScale: scales.blurScale,
            viewport: vpInfo.viewport,
            viewportWidth: vpInfo.width,
            viewportHeight: vpInfo.height,
            algorithm: callAlgorithm,
            levels,
            levelsExplicit: callOpts.levels !== undefined || factoryLevelsExplicit,
            maskOffset,
          }),
        });
      }

      let allSkipped = true;
      for (let idx = 0; idx < prepared.length; idx += 1) {
        if (!prepared[idx].geo.skipped) {
          allSkipped = false;
          break;
        }
      }
      if (allSkipped) {
        for (const { item, itemIndex, geo } of prepared) {
          if (segmentObserveDepth === 0) stats.skipped += 1;
          const itemResult = makeSkippedItemResult(item, itemIndex, result.items.length, geo);
          result.skippedCount += 1;
          result.results.push(itemResult);
          result.items.push(itemResult);
        }
        if (segmentObserveDepth === 0) stats.runs += 1;
        return result;
      }

      ensureOuterSaved();
      const callPool = callOpts.fboPool !== undefined && callOpts.fboPool !== null ? callOpts.fboPool : undefined;
      if (callPool !== undefined && !isValidFboPool(callPool)) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.FBO_POOL_REQUIRED,
          'createBackdropBlurPass: call-site fboPool must expose acquire/release',
          {},
          undefined,
          TypeError,
        );
      }
      const pool = callPool || resolvePoolForCall(useDefaultExecutor || executor === undefined);
      // Default built-in executor restores every item's entry GL state itself
      // and an internal FBO pool has no host callbacks between items, so items
      // share `outerSaved` without per-item snapshot/restore replays. Custom
      // executors and host pools keep the per-item snapshot/restore contract.
      const shareItemEntryState = useDefaultExecutor && callPool === undefined && !hasExplicitPool;

      const targetFramebuffer = callOpts.targetFramebuffer !== undefined
        ? callOpts.targetFramebuffer
        : (input && typeof input === 'object' && input.targetFramebuffer !== undefined ? input.targetFramebuffer : undefined);
      let sourceTexture = callOpts.sourceTexture !== undefined
        ? callOpts.sourceTexture
        : (input && typeof input === 'object' && input.sourceTexture !== undefined ? input.sourceTexture : undefined);
      const shareGroupCounts = new Map();
      const shareGroupKey = (blurPx, algorithm, levels, kawaseEquivalentSigma, width, height) => `${Math.round(blurPx * 1024)}|${algorithm}|${levels}|${kawaseEquivalentSigma === true ? 1 : 0}|${width}|${height}`;
      if (sourceTexture !== undefined && sourceTexture !== null) {
        for (const { geo } of prepared) {
          if (geo.skipped || !(geo.blurPx > 0)) continue;
          const key = shareGroupKey(geo.blurPx, geo.algorithm, geo.levels, geo.kawaseEquivalentSigma, vpInfo.width, vpInfo.height);
          shareGroupCounts.set(key, (shareGroupCounts.get(key) || 0) + 1);
        }
      }
      // M866: a T0-frozen narrow pre-draw snapshot is only sampled when its
      // recorded coverage provably contains every texel this call samples and
      // no full-frame consumer (shared chain, custom executor, pinned source
      // size, different frame/meta) participates; otherwise the call runs the
      // baseline live per-item path (never a late refill from the DRAW target).
      if (sourceTexture !== undefined && sourceTexture !== null) {
        const narrowRecord = getNarrowSnapshotRecord(sourceTexture);
        if (narrowRecord !== null) {
          const narrowMeta = getSnapshotSourceMeta(sourceTexture);
          const pinW = callOpts.sourceWidth !== undefined
            ? Number(callOpts.sourceWidth)
            : (input && typeof input === 'object' && input.sourceWidth !== undefined ? Number(input.sourceWidth) : undefined);
          const pinH = callOpts.sourceHeight !== undefined
            ? Number(callOpts.sourceHeight)
            : (input && typeof input === 'object' && input.sourceHeight !== undefined ? Number(input.sourceHeight) : undefined);
          const usable = canUseNarrowSnapshot(narrowRecord, prepared, {
            useDefaultExecutor,
            hasFilterConsumer: hasSegmentFilterConsumers(input, callOpts),
            vpInfo,
            scales,
            meta: narrowMeta,
            pinW,
            pinH,
            shareGroupCounts,
            shareKeyFor: (geo) => shareGroupKey(geo.blurPx, geo.algorithm, geo.levels, geo.kawaseEquivalentSigma, vpInfo.width, vpInfo.height),
          });
          if (!usable) {
            // M866 opt-in contract: the caller asked for a T0-frozen narrow
            // snapshot, so consuming it outside its recorded coverage / frame /
            // executor contract fails closed instead of silently switching to
            // the live path or sampling partial texels. Non-opt-in snapshots
            // never register a narrow record, so this throw is unreachable for
            // baseline callers.
            throw createBackdropBlurPassError(
              'BACKDROP_NARROW_SNAPSHOT_CONTRACT_MISMATCH',
              'createBackdropBlurPass: narrowSnapshot opt-in present/apply exceeded the T0 narrow snapshot contract (sample window outside recorded coverage, mismatched viewport/scale, element-filter consumer, shared-chain group, pinned source size, or non-default executor)',
              {
                stage: 'narrow-snapshot-contract',
                vpWidth: vpInfo.width,
                vpHeight: vpInfo.height,
                recordedVpWidth: narrowRecord.vpWidth,
                recordedVpHeight: narrowRecord.vpHeight,
              },
              undefined,
              Error,
            );
          }
        }
      }
      // Live-canvas mode (M746): true only when no pre-captured texture overrides
      // the snapshot, i.e. each item snapshots the current (live canvas) target.
      result.liveCanvas = sourceTexture === undefined || sourceTexture === null;
      const tintColor = callOpts.tintColor !== undefined && callOpts.tintColor !== null
        ? parseTintColor(callOpts.tintColor, BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS)
        : defaultTint.slice();

      for (let order = 0; order < prepared.length; order += 1) {
        const { item, itemIndex, geo } = prepared[order];
        currentItemIndex = itemIndex;
        if (segmentObserveDepth === 0) stats.itemsSeen += 1;

        const itemResult = {
          order,
          itemIndex,
          planItemIndex: item.itemIndex !== undefined ? item.itemIndex : itemIndex,
          nodeId: item.nodeId !== undefined ? item.nodeId : null,
          bounds: geo.bounds.slice(),
          region: geo.region.slice(),
          rect: geo.region.slice(),
          shapeRect: geo.shapeRect.slice(),
          radius: geo.radius.slice(),
          verticalRadii: geo.verticalRadii.slice(),
          mask: cloneNormalizedMask(geo.mask),
          maskType: geo.maskType,
          maskOversize: Boolean(geo.maskOversize),
          maskPointCount: geo.maskPointCount !== undefined && geo.maskPointCount !== null ? geo.maskPointCount : null,
          blurPx: geo.blurPx,
          blur: geo.blurPx,
          blurCss: geo.blurCss,
          blurSigma: geo.blurSigma,
          blurSigmaPx: geo.blurSigmaPx,
          sigma: geo.sigma,
          kernelSigma: geo.kernelSigma,
          cssBlurRadius: geo.cssBlurRadius,
          blurIsZero: geo.blurIsZero,
          opacity: geo.opacity,
          algorithm: geo.algorithm,
          skipped: geo.skipped,
          reason: geo.reason,
          result: null,
          passCount: 0,
          drawCalls: 0,
          liveCanvas: sourceTexture === undefined || sourceTexture === null,
          snapshotFlushed: false,
          snapshotSource: sourceTexture !== undefined && sourceTexture !== null ? 'sourceTexture' : 'live-canvas',
        };

        if (geo.skipped) {
          result.skippedCount += 1;
          if (segmentObserveDepth === 0) stats.skipped += 1;
          result.results.push(itemResult);
          result.items.push(itemResult);
          continue;
        }

        const rawPool = pool || (isValidFboPool(callOpts.fboPool) ? callOpts.fboPool : undefined);
        // M1499: only a host-supplied pool exposes external acquire/release
        // callbacks that run mid-pass; shield them with the entry GL snapshot.
        // The pass-owned internal pool is engine code and keeps zero overhead.
        const hostPoolExposed = callPool !== undefined || hasExplicitPool;
        const passPool = useDefaultExecutor && hostPoolExposed && rawPool
          ? shieldPoolHostCallbacks(gl, rawPool, outerSaved)
          : rawPool;
        const passOpts = {
          gl,
          fboPool: passPool,
          region: geo.region.slice(),
          bounds: geo.region.slice(),
          scaledBounds: geo.boundsTarget.slice(),
          shapeRect: geo.shapeRect.slice(),
          radius: geo.radius.slice(),
          radii: geo.radius.slice(),
          verticalRadii: geo.verticalRadii.slice(),
          mask: cloneNormalizedMask(geo.mask),
          maskType: geo.maskType,
          maskOversize: Boolean(geo.maskOversize),
          maskPointCount: geo.maskPointCount !== undefined && geo.maskPointCount !== null ? geo.maskPointCount : null,
          blurPx: geo.blurPx,
          blur: geo.blurPx,
          blurCss: geo.blurCss,
          blurSigma: geo.blurSigma,
          blurSigmaPx: geo.blurSigmaPx,
          sigma: geo.sigma,
          kernelSigma: geo.kernelSigma,
          cssBlurRadius: geo.cssBlurRadius,
          blurIsZero: geo.blurIsZero,
          opacity: geo.opacity,
          algorithm: geo.algorithm,
          levels: geo.levels,
          kawaseEquivalentSigma: geo.kawaseEquivalentSigma === true,
          tintColor: tintColor.slice(),
          earlyRelease: Boolean(callOpts.earlyRelease),
          viewportWidth: vpInfo.width > 0 ? vpInfo.width : (geo.region[2] || geo.boundsTarget[2] || 1),
          viewportHeight: vpInfo.height > 0 ? vpInfo.height : (geo.region[3] || geo.boundsTarget[3] || 1),
          item,
          itemIndex,
          order,
          nodeId: itemResult.nodeId,
        };
        if (sourceTexture !== undefined && sourceTexture !== null) {
          passOpts.sourceTexture = sourceTexture;
        }
        if (useDefaultExecutor && sourceTexture !== undefined && sourceTexture !== null
          && !geo.skipped && geo.blurPx > 0 && (shareGroupCounts.get(shareGroupKey(geo.blurPx, geo.algorithm, geo.levels, geo.kawaseEquivalentSigma, vpInfo.width, vpInfo.height)) || 0) >= 2) {
          passOpts.shareCache = sharedBackdropCache;
          releaseRetainedShared = (handle) => {
            if (passPool && typeof passPool.release === 'function') passPool.release(handle);
          };
        }
        {
          const rawSb = callOpts.sourceBounds !== undefined
            ? callOpts.sourceBounds
            : (input && typeof input === 'object' && input.sourceBounds !== undefined ? input.sourceBounds : undefined);
          if (rawSb !== undefined) passOpts.sourceBounds = rawSb;
          const rawSw = callOpts.sourceWidth !== undefined
            ? callOpts.sourceWidth
            : (input && typeof input === 'object' && input.sourceWidth !== undefined ? input.sourceWidth : undefined);
          if (rawSw !== undefined) passOpts.sourceWidth = rawSw;
          const rawSh = callOpts.sourceHeight !== undefined
            ? callOpts.sourceHeight
            : (input && typeof input === 'object' && input.sourceHeight !== undefined ? input.sourceHeight : undefined);
          if (rawSh !== undefined) passOpts.sourceHeight = rawSh;
        }
        // M985: sanitise the source rect before it reaches the executor so
        // NaN/hostile sizes can never produce NaN UVs, and pin the valid
        // UV sub-rect + edge-clamp evidence on passOpts. Hostile getters
        // on the raw values degrade to "unspecified" (executor default).
        {
          let rawB;
          let rawW;
          let rawH;
          try { rawB = passOpts.sourceBounds; } catch (err) { throw new RenderContractError([{ index: null, nodeId: null, field: 'source-bounds', reason: `unreadable sourceBounds: ${err && err.message ? err.message : String(err)}`, valueSummary: null }], 1); }
          try { rawW = passOpts.sourceWidth; } catch (err) { throw new RenderContractError([{ index: null, nodeId: null, field: 'source-bounds', reason: `unreadable sourceWidth: ${err && err.message ? err.message : String(err)}`, valueSummary: null }], 1); }
          try { rawH = passOpts.sourceHeight; } catch (err) { throw new RenderContractError([{ index: null, nodeId: null, field: 'source-bounds', reason: `unreadable sourceHeight: ${err && err.message ? err.message : String(err)}`, valueSummary: null }], 1); }
          const sanitized = sanitizeSourceBounds(rawB, rawW, rawH);
          const sBounds = sanitized.bounds;
          const sWidth = sanitized.width;
          const sHeight = sanitized.height;
          if (sBounds) passOpts.sourceBounds = sBounds.slice();
          else delete passOpts.sourceBounds;
          if (sWidth !== null) passOpts.sourceWidth = sWidth;
          else delete passOpts.sourceWidth;
          if (sHeight !== null) passOpts.sourceHeight = sHeight;
          else delete passOpts.sourceHeight;
          // Custom-executor pass-through evidence ONLY: the default
          // blur.mjs executor ignores these four fields and computes its
          // own `plan.sourceUvRect` (window mapped into page-texture UV
          // with GL flip) + window-UV clamping internally. `sourceUvRect`
          // here is therefore NOT the same rect as blur.mjs's plan field
          // (wrapper value = snapshot sub-rect in source-texture UV);
          // a custom executor must not feed it back into blur.mjs's
          // options as if it were the plan rect, or the mapping would be
          // applied twice. Real default-path edge protection is the
          // shader window-UV clamp + pooled CLAMP_TO_EDGE (pre-existing)
          // and the texParameteri clamp below for caller textures.
          // The sanitized bounds/width/height are already finite: the valid
          // UV sub-rect is derived directly (identical to re-running
          // resolveSourceValidRect on the sanitized passOpts fields).
          const validUv = validUvRectFromSanitized(sBounds, sWidth, sHeight);
          passOpts.sourceValidRect = validUv;
          passOpts.sourceUvRect = validUv.slice();
          passOpts.edgeClamp = 'CLAMP_TO_EDGE';
          passOpts.wrapMode = 'CLAMP_TO_EDGE';
          itemResult.sourceValidRect = validUv.slice();
          itemResult.sourceUvRect = validUv.slice();
          itemResult.edgeClamp = 'CLAMP_TO_EDGE';
          itemResult.wrapMode = 'CLAMP_TO_EDGE';
          if (sourceTexture !== undefined && sourceTexture !== null) {
            itemResult.sourceTextureClamped = clampSourceTextureToEdge(gl, sourceTexture) === true;
          }
        }
        // M1389: a registered snapshot texture carries its unpadded capture
        // rect (bucket padding is transparent). When the caller did not pin
        // explicit bounds, the valid sub-rect is the content rect inside the
        // pooled texture rather than the whole padded texture.
        const snapshotMeta = sourceTexture !== undefined && sourceTexture !== null
          ? getSnapshotSourceMeta(sourceTexture)
          : null;
        const snapshotMetaMatches = snapshotMeta !== null
          && (passOpts.sourceWidth === undefined || passOpts.sourceWidth === snapshotMeta.textureWidth)
          && (passOpts.sourceHeight === undefined || passOpts.sourceHeight === snapshotMeta.textureHeight);
        if (snapshotMetaMatches && passOpts.sourceBounds === undefined) {
          const contentW = Math.min(1, snapshotMeta.contentWidth / snapshotMeta.textureWidth);
          const contentH = Math.min(1, snapshotMeta.contentHeight / snapshotMeta.textureHeight);
          passOpts.sourceValidRect = [0, 0, contentW, contentH];
          passOpts.sourceUvRect = [0, 0, contentW, contentH];
          itemResult.sourceValidRect = [0, 0, contentW, contentH];
          itemResult.sourceUvRect = [0, 0, contentW, contentH];
        }
        if (targetFramebuffer !== undefined) {
          passOpts.targetFramebuffer = targetFramebuffer;
          if (vpInfo.viewport) passOpts.targetViewport = vpInfo.viewport.slice();
        }
        {
          const rawOriginX = callOpts.targetOriginX !== undefined ? callOpts.targetOriginX
            : (input && typeof input === 'object' ? input.targetOriginX : undefined);
          const originX = resolveTargetOrigin(rawOriginX, 'targetOriginX');
          if (originX !== undefined) passOpts.targetOriginX = originX;
          const rawOriginY = callOpts.targetOriginY !== undefined ? callOpts.targetOriginY
            : (input && typeof input === 'object' ? input.targetOriginY : undefined);
          const originY = resolveTargetOrigin(rawOriginY, 'targetOriginY');
          if (originY !== undefined) passOpts.targetOriginY = originY;
        }

        // M985: blur(0) flows to the executor with blurPx 0 / blurIsZero —
        // blur.mjs plans zero blur passes and issues only the composite
        // draw (never a sigma division), which is the identity fast path
        // for the default executor; custom executors see the same zeros.
        const itemSaved = shareItemEntryState ? outerSaved : snapshotGLState(gl);
        const savedViewport = itemSaved.viewport ? itemSaved.viewport.slice() : null;
        let viewportExtended = false;
        let blurResult;
        try {
          // M1389: the default blur.mjs executor derives its sourceTexture
          // UV from viewportWidth/viewportHeight (page y=0 -> v=1) and
          // ignores sourceWidth/sourceHeight/sourceBounds on that path. For
          // a padded bucket snapshot the content is bottom-left anchored in
          // a larger texture, so feed it the texture-sized virtual frame:
          // region/mask/targetOrigin shifted down by padY = texH - contentH
          // maps `v = 1 - (pageY + padY) / texH = (contentH - pageY) / texH`
          // and `u = pageX / texW` (reduces identically when padY=0 and
          // texW===contentW). Default-framebuffer composites need the GL
          // viewport height extended by padY so the shader's page coordinate
          // stays `realPageY + padY`; target-framebuffer composites use the
          // shifted targetOriginY compensation instead. Wrapper restores the
          // extended viewport right after the executor returns.
          if (useDefaultExecutor && snapshotMetaMatches
            && (snapshotMeta.contentWidth !== snapshotMeta.textureWidth
              || snapshotMeta.contentHeight !== snapshotMeta.textureHeight)) {
            const texW = snapshotMeta.textureWidth;
            const texH = snapshotMeta.textureHeight;
            const padY = texH - snapshotMeta.contentHeight;
            passOpts.viewportWidth = texW;
            passOpts.viewportHeight = texH;
            if (padY > 0) {
              passOpts.region = [geo.region[0], geo.region[1] + padY, geo.region[2], geo.region[3]];
              // M1489: the unclipped rounded-box SDF frame rides the same
              // virtual padded frame shift as region/mask.
              if (passOpts.shapeRect) {
                passOpts.shapeRect = [
                  passOpts.shapeRect[0],
                  passOpts.shapeRect[1] + padY,
                  passOpts.shapeRect[2],
                  passOpts.shapeRect[3],
                ];
              }
              if (passOpts.mask) passOpts.mask = shiftBackdropMaskY(passOpts.mask, padY);
              const baseOriginY = passOpts.targetOriginY !== undefined ? passOpts.targetOriginY : 0;
              passOpts.targetOriginY = baseOriginY + padY;
            }
            const targetBranch = targetFramebuffer !== undefined ? Boolean(targetFramebuffer) : Boolean(itemSaved.drawFb);
            // M1499: the default-framebuffer composite must run in the virtual
            // padded frame, whose height is exactly `texH` (= contentHeight +
            // padY), never `savedViewport[3] + padY`: the latter over-extends a
            // host viewport that is already bucket-sized (1024x928 entry ->
            // 956 instead of 928) and shifts the shader page coordinate by
            // padY. When the entry viewport already has the virtual-frame
            // height the pass leaves gl.viewport untouched, so there is no
            // temporary viewport perturbation to leak at all.
            if (padY > 0 && !targetBranch && savedViewport
              && savedViewport[3] !== texH && typeof gl.viewport === 'function') {
              viewportExtended = true;
              gl.viewport(savedViewport[0], savedViewport[1], savedViewport[2], texH);
            }
          }
          if (segmentObserveDepth === 0) stats.blurCalls += 1;
          blurResult = invokeBlur(executor, passOpts);
          if (blurResult && (typeof blurResult === 'object' || typeof blurResult === 'function') && typeof blurResult.then === 'function') {
            // Observe a rejecting thenable before failing closed so it never escapes unhandled.
            try {
              Promise.resolve(blurResult).catch(() => {});
            } catch {
              // best-effort: observing the thenable must never mask the async failure
            }
            throw createBackdropBlurPassError(
              BACKDROP_BLUR_ERROR_CODES.PASS_FAILED,
              `createBackdropBlurPass: blur executor returned a thenable for item ${itemIndex}; blur executors must be synchronous`,
              { itemIndex, order },
              undefined,
              Error,
            );
          }
          if (blurResult === false) {
            throw createBackdropBlurPassError(
              BACKDROP_BLUR_ERROR_CODES.PASS_FAILED,
              `createBackdropBlurPass: blur executor returned false for item ${itemIndex}`,
              { itemIndex, order },
              undefined,
              Error,
            );
          }
        } finally {
          // M1434: the default-framebuffer viewport extension is always
          // restored to the exact saved [x, y, w, h] before any other state
          // restore runs, so an executor throw or a failing restore step can
          // never leak the padded viewport to the host.
          try {
            if (viewportExtended && savedViewport && typeof gl.viewport === 'function') {
              gl.viewport(savedViewport[0], savedViewport[1], savedViewport[2], savedViewport[3]);
            }
          } finally {
            if (!shareItemEntryState) restoreGLState(gl, itemSaved);
          }
        }

        const passes = blurResult && Number.isFinite(blurResult.passCount) ? blurResult.passCount : 0;
        const draws = blurResult && Number.isFinite(blurResult.drawCalls) ? blurResult.drawCalls : passes;
        itemResult.result = blurResult || null;
        itemResult.passCount = passes;
        itemResult.drawCalls = draws;
        // Live-canvas reporting (M746): mirror the blur result's snapshot provenance
        // when present; a custom executor that snapshots from the live target reports
        // liveCanvas/flushed itself, otherwise fall back to the pass-level mode.
        if (blurResult && typeof blurResult === 'object') {
          if (typeof blurResult.liveCanvas === 'boolean') itemResult.liveCanvas = blurResult.liveCanvas;
          if (typeof blurResult.snapshotFlushed === 'boolean') itemResult.snapshotFlushed = blurResult.snapshotFlushed;
          if (typeof blurResult.snapshotSource === 'string') itemResult.snapshotSource = blurResult.snapshotSource;
        }
        if (itemResult.liveCanvas) result.liveCanvasItems += 1;
        if (itemResult.snapshotFlushed) result.flushedSnapshots += 1;
        result.snapshotSources.push(itemResult.snapshotSource);
        result.passCount += passes;
        result.drawCalls += draws;
        result.appliedCount += 1;
        if (segmentObserveDepth === 0) stats.applied += 1;
        result.results.push(itemResult);
        result.items.push(itemResult);
      }

      if (segmentObserveDepth === 0) stats.runs += 1;
      return result;
    } catch (err) {
      if (err instanceof ValueCoreAdapterError) throw err;
      const wrapped = isBackdropPassError(err)
        ? err
        : classifyStageError(err, 'backdrop-blur-pass', {
          itemIndex: currentItemIndex,
          appliedCount: result.appliedCount,
        });
      if (segmentObserveDepth === 0) stats.failures += 1;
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
      if (releaseRetainedShared) {
        for (const entry of sharedBackdropCache) {
          try { releaseRetainedShared(entry.handle); } catch { /* best-effort shared-chain release */ }
        }
      }
      if (outerRestoresState) {
        // Outer scope restores the identical entry state in its immediately following finally.
      } else if (skipOuterSavedRestore && outerSaved && outerSaved.hasStateQuery && isFullyTrackedContext(gl)) {
        applyGLStateTransition(gl, snapshotGLState(gl), outerSaved);
      } else {
        restoreGLState(gl, outerSaved);
      }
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
    // M826-r2 (#4): `apply()` accepts `clipRect ?? clip`; mirror the `clip`
    // alias at the ctx layer so ctx hosts using the short name are not left
    // unclipped. Precedence: call opts (either key) > ctx clipRect > ctx clip.
    if (mergedOpts.clipRect === undefined && mergedOpts.clip === undefined && ctx.clip !== undefined) {
      mergedOpts.clipRect = ctx.clip;
    }
    for (const key of ['scrollX', 'scrollY', 'maskOffsetX', 'maskOffsetY']) {
      if (ctx[key] !== undefined && mergedOpts[key] === undefined) mergedOpts[key] = ctx[key];
    }
    for (const key of ['sourceBounds', 'sourceWidth', 'sourceHeight', 'targetOriginX', 'targetOriginY']) {
      if (ctx[key] !== undefined && mergedOpts[key] === undefined) mergedOpts[key] = ctx[key];
    }
    // M826: ctx-level blur controls. `apply()` already honors these via call
    // opts and the pipeline forwards the call-opts forms, but `composite(ctx)`
    // hosts pass them on the ctx object (like scroll/viewport above), so
    // merge them here too; explicit call opts keep precedence.
    for (const key of ['tintColor', 'earlyRelease', 'levels', 'algorithm']) {
      if (ctx[key] !== undefined && mergedOpts[key] === undefined) mergedOpts[key] = ctx[key];
    }
    if (mergedOpts.backdropItems === undefined && ctx.backdropItems !== undefined) mergedOpts.backdropItems = ctx.backdropItems;
    if (mergedOpts.backdropBlurs === undefined && ctx.backdropBlurs !== undefined) mergedOpts.backdropBlurs = ctx.backdropBlurs;
    return apply(plan, mergedOpts);
  }

  function snapshot(ctxOrPlan, callOptions = {}) {
    if (disposed) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.DISPOSED,
        'createBackdropBlurPass.snapshot: pass has been disposed',
        {},
        undefined,
        Error,
      );
    }
    const ctx = ctxOrPlan && typeof ctxOrPlan === 'object' ? ctxOrPlan : {};
    const callOpts = callOptions && typeof callOptions === 'object' ? callOptions : {};
    // M890: tolerate plain composite ctx ({ viewport, plan, packed, timestamp })
    // with no segment arrays by deriving the segment from ctx.plan's
    // BACKDROP_BLUR items (mirrors composite()'s collectBackdropBlurItems
    // fallback). No segment source at all returns null — the documented
    // "no snapshot available" signal hosts (boot.compositeHook.snapshot)
    // already handle by falling back to the classic composite-present pair —
    // instead of throwing INVALID_PLAN into the frame. Explicit malformed
    // segment arrays still fail closed inside the resolver.
    const segmentItems = resolveSnapshotSegmentItems(ctx, callOpts);
    if (segmentItems === null) return null;
    const pool = resolvePoolForCall(true);
    const vpInput = callOpts.viewport !== undefined ? callOpts.viewport : ctx.viewport;
    const scales = resolveDprAndScales({ ...callOpts, viewport: vpInput }, factoryOptions);
    const vpInfo = resolveTargetViewport(gl, vpInput, scales.scale, 'snapshot');
    if (!vpInfo.viewport || vpInfo.width <= 0 || vpInfo.height <= 0) {
      throw createBackdropBlurPassError(
        BACKDROP_BLUR_ERROR_CODES.INVALID_VIEWPORT,
        'createBackdropBlurPass.snapshot: a positive target viewport is required',
        { viewport: vpInfo.viewport },
        undefined,
        RangeError,
      );
    }
    const outerRestoresState = callOpts.__airOuterRestoresState === true && !hasExplicitPool;
    const saved = outerRestoresState ? null : snapshotGLState(gl);
    try {
      callIf(gl, 'flush');
      const contentWidth = Math.ceil(vpInfo.width);
      const contentHeight = Math.ceil(vpInfo.height);
      // M866: segmented pre-draw segments with a narrow blur-window union copy
      // only those content texel rects (same layout as the full copy); any
      // other snapshot shape (incl. segments carrying element-filter
      // consumers) keeps the full-viewport baseline capture.
      const handle = pool.acquire({ width: contentWidth, height: contentHeight, needDepth: false });
      const narrowPadY = (handle.width !== contentWidth || handle.height !== contentHeight)
        ? handle.height - contentHeight
        : 0;
      const narrowFrame = {
        viewportWidth: narrowPadY > 0 ? handle.width : vpInfo.width,
        viewportHeight: narrowPadY > 0 ? handle.height : vpInfo.height,
        padY: narrowPadY,
        contentWidth,
        contentHeight,
      };
      // M866: narrow capture is explicit opt-in only (`ctx.narrowSnapshot ===
      // true`); any default snapshot() call keeps the baseline full-viewport T0
      // capture. Opt-in segments carrying element-filter consumers also stay
      // full-viewport.
      const narrowOptIn = ctx.narrowSnapshot === true
        && ctx.phase === 'pre-draw-snapshot'
        && !hasFilterConsumers(ctx, callOpts);
      const narrowRects = narrowOptIn
        ? computeNarrowSnapshotRects(segmentItems, callOpts, vpInfo, scales, narrowFrame)
        : null;
      let contentCaptured = false;
      try {
        callIf(gl, 'bindFramebuffer', enumOf(gl, 'DRAW_FRAMEBUFFER'), handle.framebuffer);
        callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
        if (typeof gl.clearColor === 'function') gl.clearColor(0, 0, 0, 0);
        callIf(gl, 'clear', enumOf(gl, 'COLOR_BUFFER_BIT'));
        const sourceDrawFb = saved ? saved.drawFb : (readTrackedDrawFramebuffer(gl) || null);
        callIf(gl, 'bindFramebuffer', enumOf(gl, 'READ_FRAMEBUFFER'), sourceDrawFb);
        // M1434: the blit fallback copies the capture 1:1 into the bottom-left
        // content rect (same placement as copyTexSubImage2D at (0, 0)) instead
        // of stretching it over the pooled bucket (1000x900 -> 1024x928), and
        // records the same snapshot source meta so downstream UV/region
        // mapping is identical on both capture paths.
        if (typeof gl.blitFramebuffer === 'function' && typeof gl.copyTexSubImage2D !== 'function') {
          callIf(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
          if (narrowRects === null) {
            gl.blitFramebuffer(
              vpInfo.viewport[0], vpInfo.viewport[1],
              vpInfo.viewport[0] + contentWidth, vpInfo.viewport[1] + contentHeight,
              0, 0, contentWidth, contentHeight,
              enumOf(gl, 'COLOR_BUFFER_BIT'), enumOf(gl, 'NEAREST'),
            );
          } else {
            for (let i = 0; i < narrowRects.length; i += 1) {
              const r = narrowRects[i];
              const fpX = vpInfo.viewport[0] + r[0];
              const fpY = vpInfo.viewport[1] + r[1];
              gl.blitFramebuffer(
                fpX, fpY, fpX + r[2], fpY + r[3],
                r[0], r[1], r[0] + r[2], r[1] + r[3],
                enumOf(gl, 'COLOR_BUFFER_BIT'), enumOf(gl, 'NEAREST'),
              );
            }
          }
          contentCaptured = true;
        } else if (typeof gl.copyTexSubImage2D === 'function') {
          callIf(gl, 'activeTexture', enumOf(gl, 'TEXTURE0'));
          callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), handle.texture);
          if (narrowRects === null) {
            gl.copyTexSubImage2D(
              enumOf(gl, 'TEXTURE_2D'), 0, 0, 0,
              vpInfo.viewport[0], vpInfo.viewport[1], contentWidth, contentHeight,
            );
          } else {
            for (let i = 0; i < narrowRects.length; i += 1) {
              const r = narrowRects[i];
              gl.copyTexSubImage2D(
                enumOf(gl, 'TEXTURE_2D'), 0, r[0], r[1],
                vpInfo.viewport[0] + r[0], vpInfo.viewport[1] + r[1], r[2], r[3],
              );
            }
          }
          callIf(gl, 'bindTexture', enumOf(gl, 'TEXTURE_2D'), null);
          contentCaptured = true;
        } else {
          throw createBackdropBlurPassError(
            BACKDROP_BLUR_ERROR_CODES.FBO_UNAVAILABLE,
            'createBackdropBlurPass.snapshot: gl.copyTexSubImage2D or gl.blitFramebuffer is required',
            {},
            undefined,
            Error,
          );
        }
      } catch (err) {
        // M1499: restore the snapshot's entry GL state before the host
        // pool.release callback runs, so a failed capture's temporary
        // framebuffer binding / disabled scissor / clear color never leaks
        // into the host hook (the outer finally restores again idempotently).
        let cleanupErr = null;
        if (saved) {
          try { restoreGLState(gl, saved); } catch (e) { cleanupErr = e; }
        }
        try { pool.release(handle); } catch (e) { if (!cleanupErr) cleanupErr = e; }
        if (cleanupErr) {
          const error = new RenderContractError([{ index: null, nodeId: null, field: 'fbo-release', reason: `snapshot failure cleanup threw: ${cleanupErr && cleanupErr.message ? cleanupErr.message : String(cleanupErr)}`, valueSummary: null }], 1);
          error.cause = err;
          throw error;
        }
        throw err;
      }
      // M1389/M1434: expose the unpadded capture rect for both copy and blit
      // paths (1:1 bottom-left anchored content inside the bucket texture;
      // the blit fallback uses the same placement and metadata as copy).
      if (contentCaptured) {
        registerSnapshotSourceMeta(handle.texture, {
          contentWidth,
          contentHeight,
          textureWidth: handle.width,
          textureHeight: handle.height,
          framebuffer: handle.framebuffer,
        });
        if (narrowRects !== null) {
          registerNarrowSnapshotRecord(handle.texture, {
            contentWidth,
            contentHeight,
            textureWidth: handle.width,
            textureHeight: handle.height,
            vpWidth: vpInfo.width,
            vpHeight: vpInfo.height,
            scale: scales.scale,
            blurScale: scales.blurScale,
            rects: narrowRects,
          });
        }
      }
      const sourceTexture = handle.texture;
      const sourceWidth = handle.width;
      const sourceHeight = handle.height;
      const sourceBounds = contentCaptured ? [0, 0, contentWidth, contentHeight] : [0, 0, handle.width, handle.height];
      const releaseSnapshot = () => {
        unregisterNarrowSnapshotRecord(handle.texture);
        unregisterSnapshotSourceMeta(handle.texture);
        try { pool.release(handle); } catch { /* best-effort */ }
      };
      const presentSegment = (presentCtx, presentOpts = {}) => {
        const presentCallOpts = presentOpts && typeof presentOpts === 'object' ? presentOpts : {};
        const segItems = extractBackdropSegmentItems(presentCtx, presentCallOpts) || segmentItems;
        const fullPlan = presentCtx && typeof presentCtx === 'object' && presentCtx.plan !== undefined ? presentCtx.plan : presentCtx;
        const mergedOpts = { ...presentCallOpts, sourceTexture, sourceWidth, sourceHeight, earlyRelease: false };
        if (mergedOpts.viewport === undefined && presentCtx && presentCtx.viewport !== undefined) mergedOpts.viewport = presentCtx.viewport;
        if (mergedOpts.backdropItems === undefined && presentCtx && presentCtx.backdropItems !== undefined) mergedOpts.backdropItems = presentCtx.backdropItems;
        if (mergedOpts.backdropBlurs === undefined && presentCtx && presentCtx.backdropBlurs !== undefined) mergedOpts.backdropBlurs = presentCtx.backdropBlurs;
        if (mergedOpts.phase === undefined && presentCtx && presentCtx.phase !== undefined) mergedOpts.phase = presentCtx.phase;
        // M826: keep present(ctx, opts) ctx-level blur controls reachable,
        // mirroring composite(ctx) above. `earlyRelease` stays forced false
        // so the snapshot texture outlives the present pass.
        for (const key of ['tintColor', 'levels', 'algorithm', 'targetViewport', 'targetOriginX', 'targetOriginY',
          'sourceBounds', 'sourceWidth', 'sourceHeight', 'scrollX', 'scrollY', 'maskOffsetX', 'maskOffsetY']) {
          if (mergedOpts[key] === undefined && presentCtx && presentCtx[key] !== undefined) mergedOpts[key] = presentCtx[key];
        }
        if (mergedOpts.clipRect === undefined && mergedOpts.clip === undefined && presentCtx && presentCtx.clipRect !== undefined) {
          mergedOpts.clipRect = presentCtx.clipRect;
        }
        // M826-r2 (#4): mirror the `clip` alias at the present-ctx layer too.
        if (mergedOpts.clipRect === undefined && mergedOpts.clip === undefined && presentCtx && presentCtx.clip !== undefined) {
          mergedOpts.clipRect = presentCtx.clip;
        }
        let result = null;
        let caught = null;
        try {
          result = apply(fullPlan, { ...mergedOpts, backdropItems: segItems });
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
      if (saved) restoreGLState(gl, saved);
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

  const handle = {
    gl,
    apply,
    applyPlan: apply,
    applyItems: apply,
    run: apply,
    process: apply,
    composite,
    present: composite,
    snapshot: function snapshotWithWrapper(ctxOrPlan, callOptions = {}) {
      const ownComposite = composite;
      const current = handle.composite;
      const snap = snapshot(ctxOrPlan, callOptions);
      if (!snap || typeof snap.present !== 'function' || current === ownComposite) return snap;
      const origPresent = snap.present;
      snap.present = (presentCtx, presentOpts = {}) => {
        const result = origPresent(presentCtx, presentOpts);
        const presentCallOpts = presentOpts && typeof presentOpts === 'object' ? presentOpts : {};
        const wrappedThrow = presentCallOpts.throwOnError !== undefined
          ? Boolean(presentCallOpts.throwOnError)
          : (presentCallOpts.errorMode === 'return' ? false : options.throwOnError !== false && options.errorMode !== 'return');
        const segmentCtx = presentCtx && typeof presentCtx === 'object' ? presentCtx : ctxOrPlan;
        let observed;
        segmentObserveDepth += 1;
        try {
          observed = current.call(handle, segmentCtx);
        } catch (err) {
          segmentObserveDepth -= 1;
          if (!wrappedThrow) {
            return {
              ok: false,
              code: err && err.code,
              reasonCode: err && err.code,
              message: err && err.message ? err.message : String(err),
              error: err,
              errors: [err],
              appliedCount: result ? result.appliedCount || 0 : 0,
              items: result ? result.items || [] : [],
              results: result ? result.results || [] : [],
              backdropResult: result,
            };
          }
          throw err;
        }
        segmentObserveDepth -= 1;
        if (observed && typeof observed === 'object' && observed.ok === false) {
          if (wrappedThrow) throw (observed.error || observed);
          return observed;
        }
        return result;
      };
      return snap;
    },
    getStats,
    get stats() {
      return getStats();
    },
    dispose,
    get disposed() {
      return disposed;
    },
    // M153: lazily materialize the pass-owned pool for consumers that need it
    // without passing an explicit fboPool (composite group execution). The
    // pool stays owned/disposed by this pass; a GL that cannot create pool
    // FBOs fails closed like any other default-executor call.
    ensureFboPool() {
      if (disposed) {
        throw createBackdropBlurPassError(
          BACKDROP_BLUR_ERROR_CODES.DISPOSED,
          'createBackdropBlurPass: pass has been disposed',
          {},
          undefined,
          Error,
        );
      }
      return resolvePoolForCall(true);
    },
    get fboPool() {
      return hasExplicitPool ? options.fboPool : ownedPool;
    },
    algorithm: factoryAlgorithm,
    passOrder: BACKDROP_BLUR_PASS_ORDER.slice(),
  };
  return handle;
}
