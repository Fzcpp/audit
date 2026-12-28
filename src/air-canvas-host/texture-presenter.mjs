// Canvas texture presenter: uploads a host 2D canvas backing into a WebGL2 texture via
// immutable texStorage2D + 7-arg source texSubImage2D when content/size changes.
// M943 dirty sub-rect upload (enabled by default, options.dirtySubRect === false
// opts out): when the entry already has valid storage at the same size and both
// the previous and current uploads are backend dirty-version driven (no explicit
// frameId/dirty flag, no mode change), the backend's cumulative dirty box is
// peeked. A bounded box (<50% canvas area) is cropped from the raw 2D context via
// getImageData into an ImageData patch of exactly (rect.width x rect.height) and
// uploaded with the 9-arg TexImageSource overload at
// (rect.x, flipY ? entry.height - rect.y - rect.height : rect.y) with
// UNPACK_SKIP_PIXELS/ROWS = 0 (never relies on driver SKIP_* support, which real
// WeChat WebGL ignores; FLIP_Y flips only the h-row patch so destination rows
// match a full upload pixel-for-pixel). A full-canvas/'full' dirty box, a size
// change, a first upload, a dirty-mode switch, a non-RGBA format, or a backend
// that cannot crop pixels falls back to the full 7-arg upload. A null (empty)
// dirty box after a pure version bump also falls back to a full upload (M943
// P2-1: untracked writes sharing the backing must not be masked by the skip).
// The dirty box resets only after a successful GL upload; a failed upload
// keeps it (and the entry's forceNextUpload) for the next call.
// Works with direct WebGL2 calls by default (zero sibling runtime imports besides air-contracts),
// or delegates texture lifecycle to an injected options.textureManager implementing the
// air-texture createTextureManager surface (createTexture / getTextureHandle / bindTexture / release).
//
// Orientation convention (documented contract):
// - Upload sets UNPACK_FLIP_Y_WEBGL = false, UNPACK_PREMULTIPLY_ALPHA_WEBGL = false,
//   UNPACK_SKIP_PIXELS = 0, UNPACK_SKIP_ROWS = 0 and UNPACK_ALIGNMENT = 1.
// - With UNPACK_FLIP_Y_WEBGL = false, texel row 0 (GL texture coordinate v = 0) holds the TOP
//   row of the 2D canvas (CSS y-down). Texture memory is top-left origin, y-down.
// - Consumers:
//   * UI quad shaders (`air-render` KIND_TEXTURE_QUAD, `flags` without UV_FLIP_Y=16, uvRect [0,0,1,1]):
//     quad vertex (0,0) is top-left in CSS space and samples uv=(0,0) -> canvas top-left. Use flags=0
//     (this presenter's default in buildQuadInstance). Pass flipY:true or flags UV_FLIP_Y only if you
//     also uploaded with flipY:true.
//   * Fullscreen GL passes whose vertex shader maps clip (+1 top) to vUv.y=1 (e.g. air-render
//     FULLSCREEN_VERTEX_SHADER or air-composite fullscreen passes sampling a framebuffer):
//     sampling raw texture(vUv) would place vUv=0 at screen bottom. For those passes use
//     getUvTransform() -> { uvRect: [0,1,1,0], flipYInShader: true } (i.e. v = 1 - vUv.y),
//     or set presenter option flipY: true (and shader UV_FLIP_Y / v=1-vUv.y accordingly).
//
// Dirty / unchanged-frame detection (first matching signal wins):
// 1. Explicit caller signal: upload(canvasEl, { frameId }) / { version } / { dirty: boolean }
//    (or upload(canvasEl, frameId) shorthand, or { canvasEl, frameId } / { canvasEl, dirty } target object).
// 2. Backend / canvas version: backend.getDirtyVersion(element), canvas.__drawVersion(),
//    canvas.drawVersion, canvas.dirtyVersion. Our createCanvasBackend returns a Proxy 2D context
//    that increments its version on every drawing call (non-mutating reads/paths excluded), so
//    drawing into the context is detected even when the caller passes no frameId.
// 3. Fallback for raw host canvases without any version signal: upload every call (never freeze
//    an uninstrumented canvas on frame 1). Pass frameId or dirty:false to throttle these.
// Size changes always reallocate storage via texStorage2D regardless of frameId/version.

// GL state discipline:
// - All texture mutations happen on a chosen texture unit (default unit 0), never leaving a
//   different active unit selected.
// - Previous ACTIVE_TEXTURE, TEXTURE_2D binding on that unit, and UNPACK_* pixelStorei values are
//   snapshotted via real WebGL2 getParameter before mutating and restored in finally (on both
//   success and failure). When textureManager is used with a non-zero unit, unit 0 TEXTURE_BINDING_2D
//   is also snapshotted and restored because air-texture createTexture binds on unit 0 internally.
//   textureManager's own bind cache is invalidated afterwards so external restoration of bindings
//   never leaves a stale cache hit.
//
// Readiness and resize atomicity:
// - getTextureHandle() returns a live WebGLTexture only when the resolved entry is ready.
// - The legacy drawFn/renderer path of draw() requires a ready entry (or explicit opts.handle) and
//   throws TEXTURE_NOT_READY otherwise; the built-in GL path binds the ready/resolved texture
//   (override only with opts.textureHandle / opts.glTexture, or a backing uploaded/resolved by the
//   draw) and throws TEXTURE_NOT_READY when none is ready; exceptions from drawFn /
//   drawTextureQuad / compositeLayer are wrapped in DRAW_FAILED.
//
// Built-in WebGL2 textured quad draw (no host GL code required):
// - Entry points (all equivalent, pure JS over injected WebGL2 context only):
//     presenter.draw(presentCtx)         // e.g. options.present = (ctx) => ctx.presenter.draw(ctx)
//     presenter.draw() / presenter.draw({ gl, viewport })   // { builtIn: true } also forces this path
//     presenter.drawBuiltIn(opts) / presenter.drawQuad(opts) / presenter.present(presentCtx)
//       // direct built-in entry points: accept any documented built-in option (opacity/rect/uvRect/
//       // viewport/blend/upload/source/canvasEl/...) without requiring present-context keys
//     drawGameTexture(handle, info, opts) => opts.drawBuiltIn({ viewport, rect, uvRect, opacity })
//       // opts.drawBuiltIn falls back to outer presenter.draw({ drawFn, rect, uvRect, viewport, opacity })
// - Dispatch order in draw(opts): explicit opts.builtIn === true first; then opts.drawFn; then
//   opts.renderer.drawTextureQuad / compositeLayer; then built-in when opts carries a present-context
//   shape (own `presenter`, `gl`, `viewport`, or a documented built-in option/backing key). A bare
//   presenter.draw({}) with none of those still throws DRAW_TARGET_UNSUPPORTED as before.
// - `presentCtx` shape accepted from air-web-boot `options.present(ctx)`: `{ presenter, gl, renderer,
//   backend, viewport: { width, height, dpr }, frameIndex, ... }`. Note `presentCtx.handle` is the
//   assembly handle, never used as a texture; built-in draw binds the resolved texture handle
//   (override with opts.textureHandle or opts.glTexture only). On a boot present hook use
//   `options.present: (ctx) => ctx.presenter.draw(ctx)`.
// - Built-in draw selectors (M860): opts.entryId / opts.id / opts.key /
//   opts.handle / opts.texture / opts.texId (and `{ entry }` / `{ result }`
//   wrappers) select the entry to bind through the same guarded vocabulary
//   as the readbacks — an explicit unmatched selector is TEXTURE_NOT_READY,
//   never the primary texture. opts.textureHandle / opts.glTexture stay
//   outright raw-handle overrides. The drawFn bridge forwards the outer
//   draw's resolved entry (opts.handle included) into drawBuiltIn so a
//   B-entry drawFn cannot silently bind the primary texture.
// - Backing upload: explicit backing options (opts.canvasEl / opts.element / opts.mainCanvas /
//   opts.source / opts.backing / host-canvas opts.canvas) delegate to the same runUpload path when
//   opts.upload !== false, so dirty-version/frameId/markDirty skip semantics are unchanged; the entry
//   returned by runUpload is the one bound for the draw (not the global primary entry). When an
//   explicit backing is supplied without an explicit textureHandle/glTexture override, only that
//   backing's entry may be bound: if it is missing or not ready (e.g. opts.upload === false before
//   any upload, or a zero-size upload released its GPU storage) the draw throws TEXTURE_NOT_READY —
//   it never falls back to the global primary texture (getTextureInfo()). Only calls with no backing
//   option at all (presenter.draw(), { gl, viewport }, presentCtx whose boot already uploaded the
//   main canvas) resolve through getTextureInfo(). opts.backend alone (e.g. presentCtx.backend) is
//   never an implicit upload request — it uploads only when opts.upload === true. Already-ready
//   textures draw without re-uploading when no explicit backing is supplied; opts.upload === false
//   disables upload entirely. Repeated explicit raw-host source draws reuse the ready entry until
//   opts.upload === true, markDirty, a size change, or a frameId/version/dirty signal requests a check.
// - Program & geometry: lazily compiled once per presenter (reused across draws, deleted on dispose()):
//   a GLSL ES 3.00 program (aPosition loc 0, aUv loc 1) + 4-vertex TRIANGLE_STRIP quad in a VAO (when
//   createVertexArray/bindVertexArray exist) and ARRAY_BUFFER. Vertex UVs are bottom-left origin
//   (v=1 at clip y=+1 top); default uUvRect is getUvTransform().uvRect ([0,1,1,0] for flipY:false,
//   [0,0,1,1] for flipY:true), mapping screen top to canvas top. For format 'r8', uAlphaFromRed=1
//   expands R to coverage alpha. Pass opts.uvRect ([u0,v0,u1,v1]) to override.
// - Viewport & alpha: opts.viewport array [x,y,w,h] is raw GL pixels; object {x,y,width,height,dpr?}
//   uses round(width*dpr) x round(height*dpr) (dpr defaults to 1). Fallback when viewport is absent:
//   opts.rect [x,y,w,h] in top-left coordinates (converted to GL bottom-left viewport within surface),
//   then current GL viewport / drawingBufferWidth/Height. Output is premultiplied alpha blended with
//   blendFuncSeparate(ONE, ONE_MINUS_SRC_ALPHA, ONE, ONE_MINUS_SRC_ALPHA) (or blendFunc); opts.blend:false
//   disables blending for the draw; opts.opacity (default 1) scales output alpha.
// - GL state isolation: program, VAO, ARRAY_BUFFER, ACTIVE_TEXTURE, TEXTURE_2D binding on the draw unit,
//   VIEWPORT, BLEND/DEPTH_TEST/CULL_FACE/SCISSOR_TEST enabled state, blend func/equation and SCISSOR_BOX
//   are snapshotted via getParameter/isEnabled when available and restored in finally (success or throw).
// - Errors: missing gl / missing required WebGL2 quad methods throw GL_REQUIRED; shader compile, link,
//   upload or drawArray failures throw DRAW_FAILED (target: 'builtInQuadProgram' or 'builtInQuad') with
//   cause preserved; not-ready texture throws TEXTURE_NOT_READY; disposed presenter throws DISPOSED.
// - Zero-size uploads release any previously allocated GPU texture and mark the entry not ready.
// - Resize allocates and uploads a NEW texture before releasing the old one: if texStorage2D or
//   texSubImage2D fails, the previous texture, handle, dimensions and ready state stay intact.
//
// Entry identity and disposed backends (M707):
// - Entry identity is canonicalized on the resolved backing canvas. `upload(el, { backend })`
//   and `upload(hostCanvas)` (or a `{ canvas }` / `{ source }` descriptor) that resolve to the
//   same backing canvas share one entry and one texture instead of minting duplicates. Each
//   entry remembers the backing canvas plus every element identity that resolved to it
//   (`entry.elements`), so markDirty(element|canvas) and dispose(element|canvas) match either
//   identity. Explicit opts.key still selects its own `key:*` entry.
// - Readback/dirty/dispose selectors (M719, M753, M776, M795, M860): getTextureHandle/getTextureId,
//   getTextureInfo(selector), drawReady(selector), markDirty, per-entry dispose,
//   buildQuadInstance's texture-page selector and the legacy draw({ handle }) path all
//   resolve the same selector shapes — (a) no argument (or null) -> primary entry (the
//   first unkeyed entry, or the oldest ready entry once that primary is disposed or
//   not ready; markDirty() with no argument targets that same resolved primary rather
//   than returning false just because no unkeyed entry was ever created), (b) an
//   element or backing-canvas identity (`entry.elements` / `entry.canvas`, unwrapping
//   `{ __raw }` canvas spellings where the upload path does), (c) a live entry object,
//   an upload result object (`{ entryId, texId, handle }`), or a `{ id }` / `{ key }`
//   entry-like (a `{ texture }` field naming a live handle also resolves its owning
//   entry, like `handle`), (d) a string/number `key:*` key, (e) a live texture handle
//   or texId. A null/undefined `id`/`key`/`entryId` counts as absent, so
//   `{ id: null, element }` / `{ key: null, canvas }` hybrids (and plain
//   `{ element }` / `{ canvas }` wrappers) still resolve by the identity they carry,
//   while a non-null explicit `id`/`key`/`entryId` (or a named live
//   `handle`/`texId`/`texture`) miss never falls through to another field or to
//   identity matching. An unmatched selector resolves to null / false (an unmatched
//   getTextureInfo selector reports the not-ready shape) — it never falls back to
//   the primary texture, and a null selector never matches a zero-size entry whose
//   texId is null. `dispose(null)` with an explicit null argument is a no-op (false)
//   like any other unmatched selector, so it cannot tear down the whole presenter;
//   `dispose()` with no argument (or an explicit `undefined`, which JS cannot tell
//   apart) still disposes it. `dispose(element|canvas)` releases every entry that
//   identity resolves to (a keyed and an unkeyed entry can share one element).
//   M795: buildQuadInstance resolves its texture page through the same
//   vocabulary when called with selector opts ({ entryId } / { id } / { key } /
//   { handle } / { texture } / { texId } / element-or-canvas fields, or an
//   upload-result / live-entry object): an explicit unmatched selector never
//   borrows the primary entry's page (an explicit opts.texId still wins), and
//   legacy draw({ handle }) resolves a selector-shaped handle (upload result,
//   { entryId } / { texture } / live handle / texId) to its owning entry's
//   info instead of passing the wrapper through with the primary's info.
//   M860: one shared wrapper vocabulary (`canvasEl` / `element` / `canvas` /
//   `mainCanvas` / `elementOrCanvas` / `canvasElement` / `source` /
//   `hostCanvas` / `backing` / `entry` / `result`) resolves on every selector
//   surface — readbacks, markDirty, dispose, quad page, legacy draw handle
//   and built-in draw — and a handle/texId field carrying a selector value
//   (an upload result passed as `handle`) resolves through that value's own
//   guarded precedence. Wrapped values carrying their own naming fields
//   keep that precedence (a stale wrapped entryId/handle resolves nothing).
// - When a supplied backend rejects every resolution path with ERR_AIR_CANVAS_DISPOSED, the
//   presenter falls back to the last-known backing canvas it resolved for that element (a
//   WeakMap recorded on each successful upload) and uploads it with the always-upload fallback
//   (a dead backend cannot report dirty versions). The last element seen per backend keeps
//   `upload(backend)` working after dispose too. An element/backend with no cached backing still
//   fails with the structured BACKING_UNAVAILABLE error (never a leaked DISPOSED); non-DISPOSED
//   backend errors still propagate unchanged.

import {
  RENDER_KIND,
  INSTANCE_STRIDE_FLOATS,
  writeInstance,
} from '../air-contracts/instance-layout.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES, createCanvasHostError } from './errors.mjs';

const FALLBACK_GL = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  MAX_TEXTURE_SIZE: 0x0d33,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  UNSIGNED_BYTE: 0x1401,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  FLOAT: 0x1406,
  TRIANGLE_STRIP: 0x0005,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ARRAY_BUFFER_BINDING: 0x8894,
  VIEWPORT: 0x0ba2,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  ONE: 0x0001,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  SCISSOR_BOX: 0x0c10,
});

export const PRESENTER_QUAD_VERTEX_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'layout(location = 0) in vec2 aPosition;',
  'layout(location = 1) in vec2 aUv;',
  'out vec2 vUv;',
  'void main() {',
  '  vUv = aUv;',
  '  gl_Position = vec4(aPosition, 0.0, 1.0);',
  '}',
].join('\n');

export const PRESENTER_QUAD_FRAGMENT_SHADER = [
  '#version 300 es',
  'precision highp float;',
  'in vec2 vUv;',
  'uniform sampler2D uTexture;',
  'uniform vec4 uUvRect;',
  'uniform float uOpacity;',
  'uniform float uAlphaFromRed;',
  'uniform float uPremultiply;',
  'out vec4 outColor;',
  'void main() {',
  '  vec2 uv = uUvRect.xy + vUv * (uUvRect.zw - uUvRect.xy);',
  '  vec4 texel = texture(uTexture, uv);',
  '  if (uAlphaFromRed > 0.5) {',
  '    texel = vec4(1.0, 1.0, 1.0, texel.r);',
  '  }',
  '  float alpha = clamp(texel.a * uOpacity, 0.0, 1.0);',
  '  vec3 premulRgb = mix(texel.rgb, texel.rgb * texel.a, uPremultiply);',
  '  outColor = vec4(premulRgb * uOpacity, alpha);',
  '}',
].join('\n');

const QUAD_VERTEX_FLOATS = 4;
const QUAD_VERTICES = new Float32Array([
  -1, -1, 0, 0,
  1, -1, 1, 0,
  -1, 1, 0, 1,
  1, 1, 1, 1,
]);

const QUAD_REQUIRED_METHODS = Object.freeze([
  'useProgram', 'createShader', 'shaderSource', 'compileShader', 'createProgram', 'linkProgram',
  'getUniformLocation', 'drawArrays', 'createBuffer', 'bindBuffer', 'bufferData',
  'vertexAttribPointer', 'enableVertexAttribArray', 'activeTexture', 'bindTexture', 'viewport',
  'enable', 'disable',
]);

const PRESENT_CONTEXT_KEYS = Object.freeze([
  'presenter', 'gl', 'viewport', 'builtIn', 'canvasEl', 'source', 'textureHandle', 'glTexture',
  'opacity', 'rect', 'uvRect', 'blend', 'unit', 'upload', 'backend', 'backing', 'element',
  'mainCanvas', 'hostCanvas', 'canvas',
]);

export const PRESENTER_ORIENTATION = Object.freeze({
  unpackFlipY: false,
  origin: 'top-left',
  yDirection: 'down',
  uiQuadFlags: 0,
  fullscreenPassUvRect: Object.freeze([0, 1, 1, 0]),
  description: 'UNPACK_FLIP_Y_WEBGL=false stores canvas row 0 (top) at GL texture v=0; top-left y-down texture memory. UI TEXTURE_QUAD with flags=0 samples upright; fullscreen passes mapping clip-top to v=1 use uvRect [0,1,1,0] or v=1-vUv.',
});

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function unwrapSource(source) {
  if (isObjectLike(source)) {
    if (source.__raw !== undefined && source.__raw !== null) return source.__raw;
    if (source.attrs && isObjectLike(source.attrs) && source.attrs.canvasRef) return source.attrs.canvasRef;
    if (source._source) return source._source;
    if (source.canvasRef) return source.canvasRef;
  }
  return source;
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function looksLikeHostCanvas(value) {
  return isObjectLike(value)
    && typeof value.getContext === 'function'
    && typeof value.width === 'number'
    && typeof value.height === 'number';
}

function looksLikeCanvasElement(value) {
  if (!isObjectLike(value)) return false;
  const tag = value.tagName || value.localName || value.nodeName;
  return typeof tag === 'string' && tag.toLowerCase() === 'canvas';
}

function isDrawableCanvas(value) {
  return isObjectLike(value) && typeof value.width === 'number' && typeof value.height === 'number'
    && (typeof value.getContext === 'function' || value.__isHostCanvasLike === true || value.tagName === 'CANVAS' || typeof value.data === 'object');
}

export function createCanvasTexturePresenter(options = {}) {
  if (!isObjectLike(options)) {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasTexturePresenter: options must be an object');
  }
  const gl = options.gl;
  if (!isObjectLike(gl)) {
    throw createCanvasHostError(TypeError, CODES.GL_REQUIRED, 'createCanvasTexturePresenter: options.gl must be a WebGL2 context (or compatible mock)');
  }
  for (const method of ['createTexture', 'deleteTexture', 'texStorage2D', 'texSubImage2D', 'bindTexture', 'activeTexture', 'pixelStorei']) {
    if (typeof gl[method] !== 'function') {
      throw createCanvasHostError(TypeError, CODES.GL_REQUIRED, `createCanvasTexturePresenter: gl.${method} must be a function`, { method });
    }
  }

  function enumOf(name, targetGl = gl) {
    return targetGl[name] !== undefined && targetGl[name] !== null ? targetGl[name] : FALLBACK_GL[name];
  }

  const TEXTURE_2D = enumOf('TEXTURE_2D');
  const TEXTURE0 = enumOf('TEXTURE0');
  const TEXTURE_BINDING_2D = enumOf('TEXTURE_BINDING_2D');
  const ACTIVE_TEXTURE = enumOf('ACTIVE_TEXTURE');
  const MAX_TEXTURE_SIZE = enumOf('MAX_TEXTURE_SIZE');
  const UNPACK_ALIGNMENT = enumOf('UNPACK_ALIGNMENT');
  const UNPACK_FLIP_Y_WEBGL = enumOf('UNPACK_FLIP_Y_WEBGL');
  const UNPACK_PREMULTIPLY_ALPHA_WEBGL = enumOf('UNPACK_PREMULTIPLY_ALPHA_WEBGL');
  const UNPACK_SKIP_PIXELS = enumOf('UNPACK_SKIP_PIXELS');
  const UNPACK_SKIP_ROWS = enumOf('UNPACK_SKIP_ROWS');

  const defaultBackend = options.backend || null;

  const formatName = options.format === undefined || options.format === null
    ? 'rgba8'
    : String(options.format).toLowerCase();
  if (formatName !== 'rgba8' && formatName !== 'r8') {
    throw createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter: unsupported format "${String(options.format)}" (expected rgba8 or r8)`, { format: formatName });
  }
  const formatSpec = formatName === 'r8'
    ? { internalFormat: enumOf('R8'), format: enumOf('RED'), bytesPerPixel: 1 }
    : { internalFormat: enumOf('RGBA8'), format: enumOf('RGBA'), bytesPerPixel: 4 };
  const TYPE_UNSIGNED_BYTE = enumOf('UNSIGNED_BYTE');

  const flipY = options.flipY === true;
  const premultiplyAlpha = options.premultiplyAlpha === true;
  // M943: dirty sub-rect uploads. Default on for backends that can report a
  // box; options.dirtySubRect === false disables the optimization entirely.
  const dirtySubRectEnabled = options.dirtySubRect !== false;
  const defaultUnit = options.unit === undefined ? 0 : options.unit;
  if (!Number.isInteger(defaultUnit) || defaultUnit < 0) {
    throw createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter: unit must be a non-negative integer, got ${String(options.unit)}`);
  }

  const explicitMaxSize = options.maxSize !== undefined && options.maxSize !== null
    ? Number(options.maxSize)
    : null;
  if (explicitMaxSize !== null && (!Number.isFinite(explicitMaxSize) || explicitMaxSize <= 0)) {
    throw createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter: maxSize must be a positive number, got ${String(options.maxSize)}`);
  }

  const filterMode = options.filter === 'nearest' || options.filter === gl.NEAREST ? 'nearest' : 'linear';
  const wrapMode = options.wrap === 'repeat' ? 'repeat' : 'clamp';

  const externalTextureManager = isObjectLike(options.textureManager) ? options.textureManager : null;
  if (externalTextureManager && typeof externalTextureManager.createTexture !== 'function') {
    throw createCanvasHostError(TypeError, CODES.INVALID_OPTIONS, 'createCanvasTexturePresenter: options.textureManager must expose createTexture(options)', {});
  }

  const entries = new Map();
  let nextEntryId = 1;
  let nextPrimaryKey = 1;
  let primaryEntry = null;
  // M707 F3: last-known backing canvas per element and last element per backend,
  // used to degrade disposed-backend uploads instead of failing resolution.
  const lastKnownBacking = new WeakMap();
  const lastKnownBackendElement = new WeakMap();

  let disposed = false;
  let uploadCalls = 0;
  let uploadedFrames = 0;
  let skippedUnchanged = 0;
  let storageAllocations = 0;
  let resizeReallocations = 0;
  let bytesUploaded = 0;
  let subRectUploads = 0;
  let builtInDrawCalls = 0;
  let builtInProgramCreations = 0;
  const builtInPrograms = new Map();
  let lastError = null;
  const errors = [];

  function recordError(err) {
    lastError = err;
    errors.push(err);
    if (errors.length > 64) errors.shift();
  }

  function assertNotDisposed(operation) {
    if (disposed) {
      throw createCanvasHostError(Error, CODES.DISPOSED, `createCanvasTexturePresenter.${operation}: presenter has been disposed`);
    }
  }

  function queryParam(pname, fallback) {
    if (typeof gl.getParameter !== 'function') return fallback;
    try {
      const value = gl.getParameter(pname);
      return value === undefined ? fallback : value;
    } catch {
      return fallback;
    }
  }

  function captureGlSnapshot(unitEnum) {
    const active = queryParam(ACTIVE_TEXTURE, unitEnum);
    const snapshot = {
      activeTexture: typeof active === 'number' && active >= TEXTURE0 ? active : unitEnum,
      unitEnum,
      bound: null,
      unpack: {
        alignment: queryParam(UNPACK_ALIGNMENT, 4),
        flipY: queryParam(UNPACK_FLIP_Y_WEBGL, false),
        premultiplyAlpha: queryParam(UNPACK_PREMULTIPLY_ALPHA_WEBGL, false),
        skipPixels: queryParam(UNPACK_SKIP_PIXELS, 0),
        skipRows: queryParam(UNPACK_SKIP_ROWS, 0),
      },
      boundReadable: false,
    };
    if (typeof gl.getParameter === 'function') {
      try {
        gl.activeTexture(unitEnum);
        snapshot.bound = gl.getParameter(TEXTURE_BINDING_2D);
        snapshot.boundReadable = true;
      } catch {
        snapshot.boundReadable = false;
      }
    }
    return snapshot;
  }

  function restoreGlSnapshot(snapshot) {
    if (!snapshot) return;
    gl.activeTexture(snapshot.unitEnum);
    if (snapshot.boundReadable) {
      gl.bindTexture(TEXTURE_2D, snapshot.bound || null);
    }
    const u = snapshot.unpack;
    gl.pixelStorei(UNPACK_ALIGNMENT, u.alignment);
    gl.pixelStorei(UNPACK_FLIP_Y_WEBGL, u.flipY);
    gl.pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, u.premultiplyAlpha);
    gl.pixelStorei(UNPACK_SKIP_PIXELS, u.skipPixels);
    gl.pixelStorei(UNPACK_SKIP_ROWS, u.skipRows);
    gl.activeTexture(snapshot.activeTexture);
  }

  function invalidateManagerBindCache(manager) {
    if (manager && typeof manager.invalidateBindCache === 'function') {
      manager.invalidateBindCache();
    }
  }

  function captureUnit0Binding() {
    const unit0Enum = TEXTURE0;
    const capture = { unitEnum: unit0Enum, bound: null, readable: false };
    if (typeof gl.getParameter !== 'function') return capture;
    let active = unit0Enum;
    try {
      const a = gl.getParameter(ACTIVE_TEXTURE);
      if (typeof a === 'number' && a >= TEXTURE0) active = a;
    } catch {
      // use default active unit fallback
    }
    try {
      gl.activeTexture(unit0Enum);
      capture.bound = gl.getParameter(TEXTURE_BINDING_2D) || null;
      capture.readable = true;
    } catch {
      capture.readable = false;
    } finally {
      try {
        gl.activeTexture(active);
      } catch {
        // best-effort active unit restore during capture
      }
    }
    return capture;
  }

  function restoreUnit0Binding(unit0Snapshot, finalActiveEnum) {
    if (!unit0Snapshot || !unit0Snapshot.readable) return;
    try {
      gl.activeTexture(unit0Snapshot.unitEnum);
      gl.bindTexture(TEXTURE_2D, unit0Snapshot.bound || null);
    } finally {
      gl.activeTexture(finalActiveEnum);
    }
  }

  function bindOnActiveUnit(entry) {
    const handle = getHandleForEntry(entry, false);
    if (!handle) {
      throw createCanvasHostError(Error, CODES.TEXTURE_NOT_READY, 'createCanvasTexturePresenter.upload: entry texture handle is unavailable');
    }
    gl.activeTexture(TEXTURE0 + defaultUnit);
    gl.bindTexture(TEXTURE_2D, handle);
  }

  function applyUnpackState() {
    gl.pixelStorei(UNPACK_SKIP_PIXELS, 0);
    gl.pixelStorei(UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(UNPACK_FLIP_Y_WEBGL, flipY);
    gl.pixelStorei(UNPACK_PREMULTIPLY_ALPHA_WEBGL, premultiplyAlpha);
    gl.pixelStorei(UNPACK_ALIGNMENT, 1);
  }

  function allocateStorage(entry, width, height, source, isResize) {
    entry.manager = externalTextureManager;
    const unitEnum = TEXTURE0 + defaultUnit;
    const snapshot = captureGlSnapshot(unitEnum);
    const unit0Snapshot = entry.manager && defaultUnit !== 0 ? captureUnit0Binding() : null;
    const prevTexId = entry.texId;
    const prevHandle = entry.handle;
    let newTexId = null;
    let newHandle = null;
    let createdViaManager = false;
    let succeeded = false;

    try {
      if (entry.manager) {
        // Do not pass `key` to textureManager.createTexture: air-texture keys are immutable
        // in width/height. We own an unkeyed texture and release/recreate on resize.
        invalidateManagerBindCache(entry.manager);
        newTexId = entry.manager.createTexture({
          width,
          height,
          format: formatName,
          filter: filterMode,
          wrap: wrapMode,
        });
        createdViaManager = true;
        newHandle = getManagerHandle(entry.manager, newTexId);
        if (!newHandle) {
          throw new Error('textureManager.getTextureHandle is unavailable');
        }
        gl.activeTexture(unitEnum);
        gl.bindTexture(TEXTURE_2D, newHandle);
        invalidateManagerBindCache(entry.manager);
      } else {
        newHandle = gl.createTexture();
        if (!newHandle) {
          throw new Error('gl.createTexture returned null');
        }
        newTexId = newHandle;
        gl.activeTexture(unitEnum);
        gl.bindTexture(TEXTURE_2D, newHandle);
        gl.texStorage2D(TEXTURE_2D, 1, formatSpec.internalFormat, width, height);
        if (typeof gl.texParameteri === 'function') {
          const linear = gl.LINEAR !== undefined ? gl.LINEAR : 0x2601;
          const nearest = gl.NEAREST !== undefined ? gl.NEAREST : 0x2600;
          const clamp = gl.CLAMP_TO_EDGE !== undefined ? gl.CLAMP_TO_EDGE : 0x812f;
          const repeat = gl.REPEAT !== undefined ? gl.REPEAT : 0x2900;
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_MIN_FILTER || 0x2801, filterMode === 'nearest' ? nearest : linear);
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_MAG_FILTER || 0x2800, filterMode === 'nearest' ? nearest : linear);
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_WRAP_S || 0x2802, wrapMode === 'repeat' ? repeat : clamp);
          gl.texParameteri(TEXTURE_2D, gl.TEXTURE_WRAP_T || 0x2803, wrapMode === 'repeat' ? repeat : clamp);
        }
      }

      // Upload into the NEW texture before touching the previous texture or entry binding.
      applyUnpackState();
      gl.texSubImage2D(TEXTURE_2D, 0, 0, 0, formatSpec.format, TYPE_UNSIGNED_BYTE, source);

      entry.texId = newTexId;
      entry.handle = newHandle;
      entry.width = width;
      entry.height = height;
      storageAllocations += 1;
      if (isResize) resizeReallocations += 1;
      succeeded = true;
    } catch (err) {
      // Clean up only the partially created new texture; entry still points at the old texture.
      if (createdViaManager && entry.manager && newTexId !== null && newTexId !== prevTexId) {
        try {
          entry.manager.release(newTexId);
        } catch (cleanupErr) {
          recordError(cleanupErr);
        }
      } else if (!createdViaManager && newHandle && newHandle !== prevHandle) {
        try {
          gl.deleteTexture(newHandle);
        } catch (cleanupErr) {
          recordError(cleanupErr);
        }
      }
      throw err;
    } finally {
      try {
        restoreGlSnapshot(snapshot);
        restoreUnit0Binding(unit0Snapshot, snapshot.activeTexture);
      } finally {
        invalidateManagerBindCache(entry.manager);
      }
    }

    if (succeeded) {
      if (entry.manager) {
        if (prevTexId !== null && prevTexId !== newTexId && typeof entry.manager.release === 'function') {
          try {
            entry.manager.release(prevTexId);
          } catch (err) {
            recordError(err);
          }
        }
        invalidateManagerBindCache(entry.manager);
      } else if (prevHandle && prevHandle !== newHandle) {
        try {
          if (prevHandle.deleted !== true) gl.deleteTexture(prevHandle);
        } catch (err) {
          recordError(err);
        }
      }
    }
  }

  // M943: read the backend's dirty box without consuming it. Returns null
  // (clean), 'full', or a validated {x,y,width,height} int rect clipped to
  // the canvas. Never throws; any unexpected shape faults 'full'.
  function peekBackendDirtyRect(backend, element, width, height) {
    try {
      if (!dirtySubRectEnabled || !backend || typeof backend.peekDirtyRect !== 'function') return 'full';
      const raw = backend.peekDirtyRect(element);
      if (raw === null || raw === undefined) return null;
      if (raw === 'full') return 'full';
      if (!raw || typeof raw !== 'object') return 'full';
      const { x, y, width: w, height: h } = raw;
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return 'full';
      if (w <= 0 || h <= 0) return null;
      const cx = Math.max(0, Math.floor(x));
      const cy = Math.max(0, Math.floor(y));
      const cw = Math.min(width, Math.ceil(x + w)) - cx;
      const ch = Math.min(height, Math.ceil(y + h)) - cy;
      if (cw <= 0 || ch <= 0) return null;
      if (width > 0 && height > 0 && cw * ch > 0.5 * width * height) return 'full';
      return { x: cx, y: cy, width: cw, height: ch };
    } catch {
      return 'full';
    }
  }

  function resetBackendDirtyRect(backend, element) {
    try {
      if (!backend) return;
      if (typeof backend.resetDirtyRects === 'function') backend.resetDirtyRects(element);
      else if (typeof backend.consumeDirtyRects === 'function') backend.consumeDirtyRects(element);
    } catch { /* a failed reset only costs a future full upload */ }
  }

  // M943: crop the dirty device-pixel rectangle out of the raw 2D context as
  // an ImageData patch (width = rect.width, height = rect.height). Uploading a
  // tightly-sized ImageData with UNPACK_SKIP_PIXELS/ROWS = 0 avoids relying on
  // GL UNPACK_SKIP_* support (ignored on real WeChat device WebGL per
  // docs/07 §6.1) and works with strict mock GL source overloads. Never throws;
  // returns null when the sub-rect pixels cannot be read (caller then uploads
  // the full canvas once, keeping pixels identical).
  function readSubRectImageData(backend, element, source, rect) {
    try {
      if (!rect || rect.width <= 0 || rect.height <= 0) return null;
      let rawCtx = null;
      if (backend && typeof backend.getRawContext2D === 'function') {
        try { rawCtx = backend.getRawContext2D(element); } catch { rawCtx = null; }
        if (!rawCtx) {
          try { rawCtx = backend.getRawContext2D(source); } catch { rawCtx = null; }
        }
      }
      if (!rawCtx && source && typeof source.getContext === 'function') {
        rawCtx = source.getContext('2d');
      }
      if (!rawCtx || typeof rawCtx.getImageData !== 'function') return null;
      const img = rawCtx.getImageData(rect.x, rect.y, rect.width, rect.height);
      if (!img || img.width !== rect.width || img.height !== rect.height || !img.data) return null;
      return img;
    } catch {
      return null;
    }
  }

  // M943: upload `rect` (device-pixel box, top-left origin) using the already
  // cropped `patch` ImageData (size rect.width x rect.height). applyUnpackState
  // leaves SKIP_PIXELS/SKIP_ROWS = 0, so the patch's origin is its (0,0) pixel.
  // With driver FLIP_Y the patch's rows are flipped before landing at destY,
  // and canvas row r lands at texture row H-1-r iff destY = H - y - h:
  //   destY + (h - 1 - s) = (H - y - h) + (h - 1 - s) = H - 1 - (y + s).
  // Caller owns GL state (snapshot/restore).
  function uploadSubRect(entry, patch, rect) {
    const destY = flipY ? entry.height - rect.y - rect.height : rect.y;
    gl.texSubImage2D(
      TEXTURE_2D,
      0,
      rect.x,
      destY,
      rect.width,
      rect.height,
      formatSpec.format,
      TYPE_UNSIGNED_BYTE,
      patch,
    );
  }

  function uploadSource(entry, source, rect, patch) {
    const unitEnum = TEXTURE0 + defaultUnit;
    const snapshot = captureGlSnapshot(unitEnum);
    const uploadedRect = rect && patch ? rect : null;
    try {
      gl.activeTexture(unitEnum);
      bindOnActiveUnit(entry);
      applyUnpackState();
      if (uploadedRect) {
        uploadSubRect(entry, patch, uploadedRect);
      } else {
        // 7-argument DOM-source overload: (target, level, xoffset, yoffset, format, type, source).
        gl.texSubImage2D(
          TEXTURE_2D,
          0,
          0,
          0,
          formatSpec.format,
          TYPE_UNSIGNED_BYTE,
          source,
        );
      }
    } finally {
      try {
        restoreGlSnapshot(snapshot);
      } finally {
        invalidateManagerBindCache(entry.manager);
      }
    }
    const uploadedBytes = entry.width > 0 && entry.height > 0
      ? (uploadedRect
        ? uploadedRect.width * uploadedRect.height * formatSpec.bytesPerPixel
        : (source && source.width && source.height
          ? Math.min(entry.width, Math.floor(source.width)) * Math.min(entry.height, Math.floor(source.height)) * formatSpec.bytesPerPixel
          : entry.width * entry.height * formatSpec.bytesPerPixel))
      : 0;
    bytesUploaded += uploadedBytes;
    return uploadedBytes;
  }

  function destroyEntryGpu(entry) {
    if (entry.manager) {
      try {
        if (entry.texId !== null && typeof entry.manager.release === 'function') {
          entry.manager.release(entry.texId);
        }
      } catch (err) {
        recordError(err);
      }
      invalidateManagerBindCache(entry.manager);
    } else if (entry.handle && entry.handle.deleted !== true) {
      try {
        gl.deleteTexture(entry.handle);
      } catch (err) {
        recordError(err);
      }
    }
    entry.texId = null;
    entry.handle = null;
    entry.ready = false;
  }

  function lookupEntryByElement(element) {
    if (!isObjectLike(element)) return null;
    for (const entry of entries.values()) {
      if (entry.element === element || (entry.elements && entry.elements.has(element))) return entry;
    }
    return null;
  }

  function lookupEntryByCanvas(canvas) {
    if (!isObjectLike(canvas)) return null;
    for (const entry of entries.values()) {
      if (entry.canvas === canvas || entry.element === canvas || (entry.elements && entry.elements.has(canvas))) return entry;
    }
    return null;
  }

  // M707: attach an element/canvas identity to an entry without dropping earlier
  // identities, so markDirty/dispose and later uploads match both call styles.
  function rememberEntryIdentity(entry, element, canvas) {
    if (isObjectLike(element)) {
      if (!entry.elements) entry.elements = new Set();
      entry.elements.add(element);
      if (entry.element === null || entry.element === undefined) entry.element = element;
    }
    if (isObjectLike(canvas)) entry.canvas = canvas;
  }

  function entryMatchesTarget(entry, target) {
    if (!isObjectLike(target)) return false;
    if (entry.element === target || entry.canvas === target) return true;
    return Boolean(entry.elements && entry.elements.has(target));
  }

  function isBackendLike(value) {
    if (!isObjectLike(value) || typeof value.getContext !== 'function') return false;
    if (typeof value.width === 'number' || typeof value.height === 'number') return false;
    return typeof value.getHostCanvas === 'function' || typeof value.toDataURL === 'function';
  }

  function resolveInput(target, opts) {
    let backend = opts.backend || defaultBackend || null;
    let element = null;
    let explicitCanvas = null;
    let explicitVersion;
    let dirtyFlag;

    const isDescriptor = isObjectLike(target)
      && !isBackendLike(target)
      && !looksLikeHostCanvas(target)
      && (target.canvasEl !== undefined || target.element !== undefined || target.canvas !== undefined
        || target.hostCanvas !== undefined || target.source !== undefined || target.backend !== undefined);

    if (isBackendLike(target)) {
      backend = target;
      element = opts.canvasEl || opts.element || opts.elementOrCanvas || null;
      if (!element && Array.isArray(opts.elements) && opts.elements.length > 0) {
        element = opts.elements[0];
      }
    } else if (isDescriptor) {
      if (isObjectLike(target.backend)) backend = target.backend;
      else if (typeof target.backend === 'function') backend = target.backend;
      element = target.canvasEl || target.element || null;
      explicitCanvas = target.canvas || target.hostCanvas || target.source || null;
      if (hasOwn(target, 'frameId')) explicitVersion = target.frameId;
      if (hasOwn(target, 'version')) explicitVersion = target.version;
      if (hasOwn(target, 'dirty')) dirtyFlag = target.dirty;
    } else if (looksLikeHostCanvas(target) && !looksLikeCanvasElement(target) && !opts.canvasEl && !opts.element) {
      explicitCanvas = target;
    } else {
      element = target || null;
    }

    if (!element && opts.canvasEl) element = opts.canvasEl;
    if (!element && opts.element) element = opts.element;
    if (!backend && element && typeof element.getContext !== 'function' && opts.createHostCanvas) {
      backend = opts.createHostCanvas;
    }
    if (!explicitCanvas) {
      explicitCanvas = opts.source || opts.hostCanvas || opts.canvas || null;
    }
    if (hasOwn(opts, 'frameId')) explicitVersion = opts.frameId;
    else if (hasOwn(opts, 'version')) explicitVersion = opts.version;
    if (hasOwn(opts, 'dirty')) dirtyFlag = opts.dirty;

    return { backend, element, explicitCanvas, explicitVersion, dirtyFlag };
  }

  function resolveBacking(resolved) {
    const { backend, element, explicitCanvas } = resolved;

    if (explicitCanvas) {
      const canvas = explicitCanvas.__raw || explicitCanvas;
      if (isObjectLike(canvas) && typeof canvas.width === 'number' && typeof canvas.height === 'number') {
        return { canvas, backend };
      }
    }

    if (typeof backend === 'function') {
      const c = backend(element);
      if (c) return { canvas: c, backend: null };
    }

    if (!element) {
      throw createCanvasHostError(
        Error,
        CODES.BACKING_UNAVAILABLE,
        'createCanvasTexturePresenter.upload: no canvas element or host canvas supplied (pass canvasEl, { canvasEl, backend }, a host canvas with getContext, or options.backend)',
        { field: 'canvasEl' },
      );
    }

    if (backend && typeof backend !== 'function' && (typeof backend !== 'object' || (typeof backend.getOrCreateHostCanvas !== 'function' && typeof backend.getHostCanvas !== 'function' && typeof backend.getContext !== 'function'))) {
      throw createCanvasHostError(
        TypeError,
        CODES.INVALID_BACKEND,
        'createCanvasTexturePresenter.upload: backend must be a function or expose getContext/getHostCanvas',
        { received: typeof backend },
      );
    }

    if (backend) {
      // A disposed backend rejects every entry point with DISPOSED; degrade
      // through the chain so a previously minted host canvas still resolves
      // (M694). Only DISPOSED falls through; other failures propagate.
      // M707 F3: when the backend is disposed and the element has a
      // last-known backing cached by an earlier upload, use it.
      let sawDisposed = false;
      const callBackend = (fn) => {
        try {
          return fn();
        } catch (err) {
          if (err && err.code === CODES.DISPOSED) {
            sawDisposed = true;
            return null;
          }
          throw err;
        }
      };
      if (typeof backend.getOrCreateHostCanvas === 'function') {
        const c = callBackend(() => backend.getOrCreateHostCanvas(element));
        if (c) return { canvas: c, backend };
      }
      if (typeof backend.getHostCanvas === 'function') {
        const c = callBackend(() => backend.getHostCanvas(element));
        if (c) return { canvas: c, backend };
      }
      if (typeof backend.getContext === 'function') {
        const ctx = callBackend(() => backend.getContext(element, '2d'));
        if (ctx && ctx.canvas) return { canvas: unwrapSource(ctx.canvas), backend };
        if (typeof backend.getHostCanvas === 'function') {
          const c = callBackend(() => backend.getHostCanvas(element));
          if (c) return { canvas: c, backend };
        }
      }
      if (sawDisposed && isObjectLike(element)) {
        const cached = lastKnownBacking.get(element);
        if (isObjectLike(cached)) return { canvas: cached, backend };
      }
    }

    if (isObjectLike(element) && element.__raw && typeof element.__raw.getContext === 'function') {
      return { canvas: element.__raw, backend };
    }

    if (isDrawableCanvas(element) && !looksLikeCanvasElement(element)) {
      return { canvas: element, backend };
    }

    if (isObjectLike(element) && typeof element.getContext === 'function') {
      let ctx = null;
      try {
        ctx = element.getContext('2d');
      } catch (err) {
        throw createCanvasHostError(
          Error,
          CODES.CONTEXT_2D_UNAVAILABLE,
          `createCanvasTexturePresenter.upload: element.getContext('2d') threw: ${err && err.message ? err.message : String(err)}`,
          {},
          err,
        );
      }
      if (ctx && ctx.canvas) return { canvas: unwrapSource(ctx.canvas), backend };
      if (element.width > 0 && element.height > 0) return { canvas: element, backend };
      throw createCanvasHostError(
        Error,
        CODES.BACKING_UNAVAILABLE,
        'createCanvasTexturePresenter.upload: element has no 2D context / backing canvas',
        {},
      );
    }

    if (isObjectLike(element) && typeof element.getContext === 'function') {
      return { canvas: element, backend };
    }

    throw createCanvasHostError(
      Error,
      CODES.BACKING_UNAVAILABLE,
      'createCanvasTexturePresenter.upload: unable to resolve a 2D canvas backing; supply backend ({ getHostCanvas }) or a native/host canvas',
      { elementTag: element && element.tagName ? String(element.tagName) : typeof element },
    );
  }

  function syncBackendSize(element, backend) {
    // A disposed backend rejects syncElement with DISPOSED synchronously; wrap
    // so the presenter degrades to the backend's last-known-version path
    // (getDirtyVersion also rejects after dispose, so resolveDirtyVersion
    // falls back to canvas version signals / always-upload) instead of
    // crashing the upload (M694). Only DISPOSED is swallowed.
    if (backend && typeof backend.syncElement === 'function' && element) {
      try {
        backend.syncElement(element);
      } catch (err) {
        if (!err || err.code !== CODES.DISPOSED) throw err;
      }
    }
  }

  function resolveDirtyVersion(resolved, element, canvas) {
    if (resolved.explicitVersion !== undefined) {
      return { mode: 'explicit', token: resolved.explicitVersion };
    }
    if (resolved.dirtyFlag !== undefined) {
      return { mode: 'dirty-flag', token: resolved.dirtyFlag === true };
    }
    if (resolved.backend && typeof resolved.backend.getDirtyVersion === 'function' && element) {
      // A disposed backend rejects getDirtyVersion with DISPOSED; fall through
      // to canvas version signals / always-upload (M694).
      let v = null;
      try {
        v = resolved.backend.getDirtyVersion(element);
      } catch (err) {
        if (!err || err.code !== CODES.DISPOSED) throw err;
      }
      if (typeof v === 'number') return { mode: 'version', token: v };
    }
    if (canvas) {
      if (typeof canvas.__drawVersion === 'function') {
        try {
          return { mode: 'version', token: canvas.__drawVersion() };
        } catch {
          // fall through
        }
      }
      if (typeof canvas.drawVersion === 'number' && Number.isFinite(canvas.drawVersion)) {
        return { mode: 'version', token: canvas.drawVersion };
      }
      if (typeof canvas.dirtyVersion === 'number' && Number.isFinite(canvas.dirtyVersion)) {
        return { mode: 'version', token: canvas.dirtyVersion };
      }
    }
    return { mode: 'always', token: null };
  }

  function createEntry(key) {
    const entry = {
      id: nextEntryId,
      key,
      element: null,
      canvas: null,
      texId: null,
      handle: null,
      manager: null,
      width: 0,
      height: 0,
      dirtyMode: null,
      lastToken: undefined,
      hasUploaded: false,
      forceNextUpload: false,
      ready: false,
      disposed: false,
      uploads: 0,
      skipped: 0,
      reallocations: 0,
      frameId: null,
      lastResult: null,
      elements: null,
    };
    nextEntryId += 1;
    entries.set(key, entry);
    return entry;
  }

  function resolveBackendPrimaryElement(backend) {
    // Returns { element, disposed }: `disposed` is true only when the backend
    // rejected a lookup with DISPOSED (failures of other codes propagate).
    // Callers may consult the last-known element cache only when disposed is
    // true — a live backend with no elements left (e.g. after release) must
    // behave like a never-used one and fail structured BACKING_UNAVAILABLE.
    if (!isObjectLike(backend)) return { element: null, disposed: false };
    let sawDisposed = false;
    if (typeof backend.getPrimaryElement === 'function') {
      try {
        const primary = backend.getPrimaryElement();
        if (primary) return { element: primary, disposed: false };
      } catch (err) {
        if (!err || err.code !== CODES.DISPOSED) throw err;
        sawDisposed = true;
      }
    }
    if (typeof backend.getCanvasElements === 'function') {
      try {
        const list = backend.getCanvasElements();
        if (Array.isArray(list) && list.length > 0) return { element: list[0], disposed: false };
      } catch (err) {
        if (!err || err.code !== CODES.DISPOSED) throw err;
        sawDisposed = true;
      }
    }
    return { element: null, disposed: sawDisposed };
  }

  function runUpload(target, optionsOrFrameId, multi) {
    assertNotDisposed('upload');
    uploadCalls += 1;
    const opts = typeof optionsOrFrameId === 'number' || typeof optionsOrFrameId === 'string'
      ? { frameId: optionsOrFrameId }
      : (isObjectLike(optionsOrFrameId) ? optionsOrFrameId : {});

    const resolved = resolveInput(target, opts);
    if (resolved.backend && !resolved.element) {
      // Backend shorthand: resolve the primary element, falling back to the
      // last-known element only when the backend itself is DISPOSED (same
      // gating as uploadAll). A live backend with no elements (e.g. after
      // release) must not resurrect its record through the cache.
      const primary = resolveBackendPrimaryElement(resolved.backend);
      resolved.element = primary.element
        || (primary.disposed && isObjectLike(resolved.backend) ? lastKnownBackendElement.get(resolved.backend) : null)
        || null;
      if (!resolved.element) {
        throw createCanvasHostError(
          Error,
          CODES.BACKING_UNAVAILABLE,
          'createCanvasTexturePresenter.upload: backend was passed without canvasEl and no 2D canvas context has been created yet',
          { hint: 'Call backend.getContext(canvasEl, "2d") or pass presenter.upload(canvasEl, { backend, frameId })' },
        );
      }
    }
    if (resolved.backend && typeof resolved.backend === 'object' && isObjectLike(resolved.element)) {
      lastKnownBackendElement.set(resolved.backend, resolved.element);
    }
    if (resolved.backend) {
      syncBackendSize(resolved.element, resolved.backend);
    }

    const { canvas } = resolveBacking(resolved);
    if (!canvas) {
      throw createCanvasHostError(Error, CODES.BACKING_UNAVAILABLE, 'createCanvasTexturePresenter.upload: resolved backing canvas is null');
    }
    // M707 F3: remember the resolved backing per element (and the canvas itself)
    // so an upload through a later-disposed backend can degrade to it.
    if (isObjectLike(canvas)) {
      if (isObjectLike(resolved.element)) lastKnownBacking.set(resolved.element, canvas);
      lastKnownBacking.set(canvas, canvas);
    }

    let width = Number(canvas.width);
    let height = Number(canvas.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) {
      throw createCanvasHostError(Error, CODES.INVALID_SIZE, `createCanvasTexturePresenter.upload: canvas has non-numeric dimensions ${String(canvas.width)}x${String(canvas.height)}`);
    }
    width = Math.floor(width);
    height = Math.floor(height);

    if (width <= 0 || height <= 0) {
      const zeroEntry = findOrCreateEntry(resolved, canvas, opts);
      rememberEntryIdentity(zeroEntry, resolved.element, canvas);
      if (zeroEntry.texId !== null || zeroEntry.handle) {
        destroyEntryGpu(zeroEntry);
      }
      zeroEntry.ready = false;
      zeroEntry.hasUploaded = false;
      zeroEntry.width = width;
      zeroEntry.height = height;
      const result = buildUploadResult(zeroEntry, false, 'zero-size', width, height, false, 0);
      zeroEntry.lastResult = result;
      return result;
    }

    const maxSize = resolveEffectiveMaxSize();
    if (width > maxSize || height > maxSize) {
      const err = createCanvasHostError(
        RangeError,
        CODES.SIZE_EXCEEDED,
        `createCanvasTexturePresenter.upload: canvas size ${width}x${height} exceeds maxSize ${maxSize}`,
        { width, height, maxSize },
      );
      recordError(err);
      throw err;
    }

    const entry = findOrCreateEntry(resolved, canvas, opts);
    entry.canvas = canvas;

    const dirtyInfo = resolveDirtyVersion(resolved, resolved.element, canvas);
    const sizeChanged = !entry.hasUploaded || entry.width !== width || entry.height !== height;
    const modeChanged = entry.dirtyMode !== null && entry.dirtyMode !== dirtyInfo.mode;
    let contentDirty = sizeChanged || !entry.hasUploaded || !entry.ready || entry.forceNextUpload;

    if (!contentDirty) {
      if (dirtyInfo.mode === 'always') {
        contentDirty = true;
      } else if (dirtyInfo.mode === 'dirty-flag') {
        contentDirty = dirtyInfo.token === true;
      } else {
        contentDirty = modeChanged || !Object.is(entry.lastToken, dirtyInfo.token);
      }
    }

    // M943: sub-rect upload only applies when every precondition for exact
    // incremental texture contents holds:
    // - dirtySubRect !== false and format is RGBA (4 bytes/px);
    // - version-driven dirty tracking on both this and the previous upload
    //   (explicit frameId/dirty-flag/always modes keep their exact full-upload
    //   contract, and mode switches do a full upload);
    // - same size, storage already allocated and ready, no forced upload;
    // - backend reports a bounded dirty box that is a strict subset (<50% area)
    //   and its pixels can be cropped from the raw 2D context.
    // Everything else keeps the byte-identical full 7-arg upload.
    let subRect = null;
    let subPatch = null;
    let usedSubRect = false;
    const backendForDirty = resolved.backend && typeof resolved.backend === 'object' ? resolved.backend : null;
    const versionContinuous = dirtySubRectEnabled
      && formatSpec.bytesPerPixel === 4
      && backendForDirty
      && !sizeChanged
      && !modeChanged
      && entry.hasUploaded
      && entry.ready
      && !entry.forceNextUpload
      && dirtyInfo.mode === 'version'
      && entry.dirtyMode === 'version'
      && (!entry.dirtySource || entry.dirtySource === canvas)
      && (!entry.dirtyBackend || entry.dirtyBackend === backendForDirty);

    if (!contentDirty) {
      entry.skipped += 1;
      skippedUnchanged += 1;
      const result = buildUploadResult(entry, false, 'unchanged', width, height, false, 0);
      entry.lastResult = result;
      return result;
    }

    if (versionContinuous) {
      const peeked = peekBackendDirtyRect(backendForDirty, resolved.element, width, height);
      // M943 P2-1: a null (empty) box after a version bump falls through to a
      // full upload. Tracked ops may have been zero-area/off-canvas, but
      // pixels can also have changed via an untracked path sharing the
      // backing (raw context, second wrapContexts:false backend); skipping
      // the GL upload would leave stale texture pixels. Never invent a
      // sub-rect from an empty box.
      if (peeked !== null && peeked !== 'full') {
        const patch = readSubRectImageData(backendForDirty, resolved.element, canvas, peeked);
        if (patch) {
          subRect = peeked;
          subPatch = patch;
        }
      }
    }

    if (sizeChanged) {
      const hadPreviousGpu = entry.texId !== null || Boolean(entry.handle);
      try {
        allocateStorage(entry, width, height, canvas, hadPreviousGpu);
      } catch (err) {
        // Keep the previous good texture, dimensions and ready flag intact on resize failure.
        const wrapped = createCanvasHostError(
          Error,
          CODES.UPLOAD_FAILED,
          `createCanvasTexturePresenter.upload: texture allocation/upload failed for ${width}x${height}: ${err && err.message ? err.message : String(err)}`,
          { width, height, previousWidth: entry.width, previousHeight: entry.height },
          err,
        );
        recordError(wrapped);
        throw wrapped;
      }
      if (hadPreviousGpu) entry.reallocations += 1;
    } else {
      try {
        if (subRect && subPatch) {
          uploadSource(entry, canvas, subRect, subPatch);
          usedSubRect = true;
          subRectUploads += 1;
        } else {
          uploadSource(entry, canvas);
        }
      } catch (err) {
        entry.ready = false;
        entry.forceNextUpload = true;
        const wrapped = createCanvasHostError(
          Error,
          CODES.UPLOAD_FAILED,
          `createCanvasTexturePresenter.upload: texSubImage2D failed for ${width}x${height}: ${err && err.message ? err.message : String(err)}`,
          { width, height },
          err,
        );
        recordError(wrapped);
        throw wrapped;
      }
    }
    // M943: the dirty box resets only after a successful upload.
    if (backendForDirty) resetBackendDirtyRect(backendForDirty, resolved.element);

    rememberEntryIdentity(entry, resolved.element, canvas);
    entry.dirtyMode = dirtyInfo.mode === 'dirty-flag' ? 'dirty-flag' : dirtyInfo.mode;
    entry.dirtySource = canvas;
    entry.dirtyBackend = backendForDirty;
    entry.lastToken = dirtyInfo.mode === 'dirty-flag' ? false : dirtyInfo.token;
    entry.hasUploaded = true;
    entry.forceNextUpload = false;
    entry.ready = true;
    entry.uploads += 1;
    uploadedFrames += 1;
    if (opts.frameId !== undefined) entry.frameId = opts.frameId;

    const action = sizeChanged
      ? (entry.reallocations === 0 ? 'created' : 'resized')
      : 'uploaded';
    const resultBytes = (usedSubRect && subRect)
      ? subRect.width * subRect.height * formatSpec.bytesPerPixel
      : width * height * formatSpec.bytesPerPixel;
    const result = buildUploadResult(entry, true, action, width, height, entry.reallocations > 0 && sizeChanged, resultBytes);
    if (usedSubRect && subRect) result.dirtyRect = { x: subRect.x, y: subRect.y, width: subRect.width, height: subRect.height };
    entry.lastResult = result;
    return result;
  }

  function resolveEffectiveMaxSize() {
    if (explicitMaxSize !== null) return Math.floor(explicitMaxSize);
    const fromGl = Number(queryParam(MAX_TEXTURE_SIZE, 0));
    return Number.isFinite(fromGl) && fromGl > 0 ? fromGl : 16384;
  }

  function findOrCreateEntry(resolved, canvas, opts) {
    const element = isObjectLike(resolved.element) ? resolved.element : null;

    if (opts.key !== undefined && opts.key !== null) {
      const key = `key:${typeof opts.key}:${String(opts.key)}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = createEntry(key);
        entry.element = element || (looksLikeCanvasElement(resolved.element) ? resolved.element : null);
      }
      rememberEntryIdentity(entry, resolved.element, canvas);
      return entry;
    }

    // M707 canonical identity: an entry is keyed on the resolved backing canvas,
    // so upload(el, { backend }) and upload(hostCanvas) for that backing share
    // one entry/texture (never two GPU textures for one canvas). Element lookup
    // still wins when the element is already attached to an entry, and both
    // identities are remembered on the entry for markDirty/dispose matching.
    let existing = element ? lookupEntryByElement(element) : null;
    if (!existing && isObjectLike(canvas)) existing = lookupEntryByCanvas(canvas);
    if (existing) {
      rememberEntryIdentity(existing, element, canvas);
      return existing;
    }

    if (element) {
      const key = `el:${nextPrimaryKey}`;
      nextPrimaryKey += 1;
      const entry = createEntry(key);
      entry.element = element;
      rememberEntryIdentity(entry, element, canvas);
      if (!primaryEntry) primaryEntry = entry;
      return entry;
    }

    if (isObjectLike(canvas)) {
      const key = `canvas:${nextPrimaryKey}`;
      nextPrimaryKey += 1;
      const entry = createEntry(key);
      entry.canvas = canvas;
      if (looksLikeCanvasElement(canvas)) rememberEntryIdentity(entry, canvas, null);
      if (!primaryEntry) primaryEntry = entry;
      return entry;
    }

    if (!primaryEntry) {
      primaryEntry = createEntry('primary');
      return primaryEntry;
    }
    return primaryEntry;
  }

  function getManagerHandle(manager, texId) {
    if (!manager || texId === null || texId === undefined) return null;
    if (typeof manager.has === 'function') {
      try {
        if (!manager.has(texId)) return null;
      } catch {
        return null;
      }
    }
    try {
      if (typeof manager.getTextureHandle === 'function') return manager.getTextureHandle(texId);
      if (typeof manager.getHandle === 'function') return manager.getHandle(texId);
    } catch {
      return null;
    }
    return null;
  }

  function buildUploadResult(entry, uploaded, reason, width, height, resized, uploadedBytes) {
    const handle = getHandleForEntry(entry, true);
    return {
      ok: true,
      uploaded,
      skipped: !uploaded,
      reason,
      resized: Boolean(resized),
      texId: handle ? entry.texId : null,
      handle,
      texture: handle,
      width,
      height,
      frameId: entry.frameId,
      dirtyVersion: entry.dirtyMode === 'version' ? entry.lastToken : null,
      bytesUploaded: uploadedBytes,
      entryId: entry.id,
    };
  }

  function resolvePrimaryEntry() {
    if (primaryEntry && entries.has(primaryEntry.key) && !primaryEntry.disposed && primaryEntry.ready) {
      return primaryEntry;
    }
    // M753: a not-ready primary (e.g. a zero-size first upload) must not mask a
    // ready sibling from the no-argument readbacks/draw/markDirty.
    for (const entry of entries.values()) {
      if (!entry.disposed && entry.ready) return entry;
    }
    if (primaryEntry && entries.has(primaryEntry.key) && !primaryEntry.disposed) {
      return primaryEntry;
    }
    return null;
  }

  function getHandleForEntry(entry, requireReady = true) {
    if (!entry || entry.disposed) return null;
    if (requireReady && !entry.ready) return null;
    if (entry.texId === null || entry.texId === undefined) return null;
    if (entry.manager) {
      const handle = getManagerHandle(entry.manager, entry.texId);
      if (!handle) {
        entry.texId = null;
        entry.handle = null;
        entry.ready = false;
        entry.hasUploaded = false;
        return null;
      }
      return handle;
    }
    if (!entry.handle || entry.handle.deleted === true) return null;
    return entry.handle;
  }

  function getLiveTexIdForEntry(entry, requireReady = true) {
    const handle = getHandleForEntry(entry, requireReady);
    return handle ? entry.texId : null;
  }

  // A null/undefined `id`/`key`/`entryId` counts as absent, as does an empty-string
  // `id` (real element objects carry `id === ''` when they have no id, and
  // entry ids are numbers >= 1, so '' can never name an entry): synthetic
  // hybrids such as `{ id: null, element }` must still resolve by the
  // identity they carry. Only a non-null, non-empty-string explicit
  // `id`/`key` can shadow identity matching (the explicit-id-miss guard below).
  function hasExplicitIdOrKey(value) {
    return (value.id !== undefined && value.id !== null && value.id !== '')
      || (value.key !== undefined && value.key !== null);
  }

  // M753 r2: `entryId` names an entry exactly like `id`, so a non-null
  // `entryId` (entry ids are numbers >= 1, so '' can never name one either)
  // must guard like an `id` miss instead of falling through to a live
  // handle/texId field or a carried identity.
  function hasExplicitEntryId(value) {
    return value.entryId !== undefined && value.entryId !== null && value.entryId !== '';
  }

  // A non-null `handle`/`texId` field names a texture entry: when it matches
  // no live entry the selector must not degrade to an identity (or any
  // other) field naming a different texture. M776: upload results also carry
  // the handle as `texture`, so `{ texture }` names the same entry as
  // `{ handle }` (checked after `handle`/`texId`, before identity).
  function hasExplicitHandleOrTexId(value) {
    return (value.handle !== undefined && value.handle !== null)
      || (value.texId !== undefined && value.texId !== null);
  }

  function hasExplicitTextureHandle(value) {
    return value.texture !== undefined && value.texture !== null;
  }

  // M860: selector wrappers naming an entry through a carried field. `{ entry }`
  // / `{ result }` carry an upload result (or live entry); `{ canvasEl }` and
  // the other backing fields (`mainCanvas` / `elementOrCanvas` /
  // `canvasElement` / `source` / `hostCanvas` / `backing`) carry an
  // element/canvas identity — the same spellings the upload and built-in draw
  // paths accept as explicit backings. Every surface (readback, markDirty,
  // dispose, quad page, legacy draw handle, built-in draw) resolves through
  // this one list so the spellings can never fork by entry point. A wrapper
  // field whose value is itself a naming hybrid (a non-null id/key/entryId/
  // handle/texId/texture on the wrapped value) is guarded the same way as a
  // top-level selector: its explicit naming decides, identity never leaks.
  const SELECTOR_WRAPPER_FIELDS = [
    'canvasEl', 'element', 'canvas', 'mainCanvas', 'elementOrCanvas',
    'canvasElement', 'source', 'hostCanvas', 'backing', 'entry', 'result',
  ];

  function selectorWrapperGuarded(wrapper) {
    return hasExplicitIdOrKey(wrapper) || hasExplicitEntryId(wrapper)
      || hasExplicitHandleOrTexId(wrapper) || hasExplicitTextureHandle(wrapper);
  }

  function selectorWrapperCandidates(value) {
    const out = [];
    for (const field of SELECTOR_WRAPPER_FIELDS) {
      const inner = value ? value[field] : undefined;
      if (isObjectLike(inner) && inner !== value && !selectorWrapperGuarded(inner)) out.push(inner);
    }
    return out;
  }

  function resolveEntryFromArg(keyOrEntry, _seen) {
    if (isObjectLike(keyOrEntry)) {
      // M860: cycle guard for mutually-wrapping selector objects reached
      // through wrapper fields ({ a: { canvasEl: a } } style hybrids).
      const seen = _seen || new Set();
      if (seen.has(keyOrEntry)) return null;
      seen.add(keyOrEntry);
      if (entries.get(keyOrEntry.key) === keyOrEntry) return keyOrEntry;
      // M753 r2: naming fields are authoritative in precedence order
      // (key > id > entryId > handle/texId): the first present field decides,
      // and its miss returns null instead of falling through to a later field
      // or a carried identity that names a different entry. An empty-string
      // `id` never names an entry (see hasExplicitIdOrKey), so it stays absent.
      if (keyOrEntry.key !== undefined && keyOrEntry.key !== null) {
        const strKey = `key:${typeof keyOrEntry.key}:${String(keyOrEntry.key)}`;
        if (entries.has(strKey)) return entries.get(strKey);
        return null;
      }
      if (keyOrEntry.id !== undefined && keyOrEntry.id !== null && keyOrEntry.id !== '') {
        for (const entry of entries.values()) {
          if (entry.id === keyOrEntry.id) return entry;
        }
        return null;
      }
      // M753: upload() results carry the entry as `entryId` plus its live texId/handle;
      // accept them wherever a live entry / { id } entry-like is accepted.
      // M753 r2: a non-null entryId names the entry like `id` does, so a miss
      // returns null here instead of falling through to a live handle/texId
      // field that names a different entry (the { entryId: 99999, handle }
      // reviewer probe).
      if (hasExplicitEntryId(keyOrEntry)) {
        for (const entry of entries.values()) {
          if (entry.id === keyOrEntry.entryId) return entry;
        }
        return null;
      }
      if (hasExplicitHandleOrTexId(keyOrEntry)) {
        for (const entry of entries.values()) {
          const liveHandle = entry.manager
            ? getManagerHandle(entry.manager, entry.texId)
            : entry.handle;
          if ((keyOrEntry.handle != null && liveHandle === keyOrEntry.handle)
            || (keyOrEntry.texId != null && entry.texId === keyOrEntry.texId)) return entry;
        }
        // M860: the handle/texId field may itself carry a selector value
        // (an upload result passed as `handle`, a `{ entryId }` wrapper, a
        // live entry) — legacy draw({ handle: rB }) and the built-in bridge
        // forward exactly that shape. Resolve it through its own guarded
        // precedence; a stale wrapped value still resolves nothing and
        // never degrades to identity matching on the outer object.
        if (isObjectLike(keyOrEntry.handle) && keyOrEntry.handle !== keyOrEntry) {
          const wrappedHandle = resolveEntryFromArg(keyOrEntry.handle, seen);
          if (wrappedHandle) return wrappedHandle;
        }
        if (isObjectLike(keyOrEntry.texId) && keyOrEntry.texId !== keyOrEntry) {
          return resolveEntryFromArg(keyOrEntry.texId, seen);
        }
        // M753 r2: a named live handle/texId that matches nothing (e.g. a
        // stale handle) must not fall through to identity matching.
        return null;
      }
      // M776: `{ texture }` (the upload-result alias of `handle`) names the
      // owning entry after handle/texId and before identity; a miss guards
      // like a stale handle instead of falling through to identity.
      if (hasExplicitTextureHandle(keyOrEntry)) {
        for (const entry of entries.values()) {
          const liveTexture = entry.manager
            ? getManagerHandle(entry.manager, entry.texId)
            : entry.handle;
          if (liveTexture === keyOrEntry.texture) return entry;
        }
        return null;
      }
      // Late-binding guard: a live entry object also carries `element`/`canvas`
      // identities, but those spellings must not shadow an explicit id/key miss.
      // Null id/key counts as absent (see hasExplicitIdOrKey), so hybrids like
      // `{ id: null, element }` still resolve by identity.
      if (entries.get(keyOrEntry.key) === undefined && !hasExplicitIdOrKey(keyOrEntry)) {
        const byIdentity = lookupEntryByElement(keyOrEntry) || lookupEntryByCanvas(keyOrEntry);
        if (byIdentity) return byIdentity;
        // M860: every backing/entry wrapper field resolves by identity/name
        // here; guarded wrapped values (own non-null naming fields) defer to
        // the guarded resolver below so a stale wrapped entryId/handle can
        // never leak a different entry's identity.
        for (const wrapper of selectorWrapperCandidates(keyOrEntry)) {
          const byWrapper = lookupEntryByElement(wrapper) || lookupEntryByCanvas(wrapper);
          if (byWrapper) return byWrapper;
          const byWrappedName = resolveReadbackEntry(wrapper, seen);
          if (byWrappedName) return byWrappedName;
        }
        const raw = keyOrEntry.__raw;
        if (isObjectLike(raw) && raw !== keyOrEntry && !seen.has(raw)) {
          const byRaw = lookupEntryByCanvas(raw) || lookupEntryByElement(raw);
          if (byRaw) return byRaw;
          for (const rawWrapper of selectorWrapperCandidates(raw)) {
            const byRawWrapper = lookupEntryByElement(rawWrapper) || lookupEntryByCanvas(rawWrapper);
            if (byRawWrapper) return byRawWrapper;
            const byRawName = resolveReadbackEntry(rawWrapper, seen);
            if (byRawName) return byRawName;
          }
        }
      }
      // M860: a selector whose only naming content sits inside a wrapper field
      // ({ entry } / { result } carrying an upload result, or a guarded
      // canvas hybrid) resolves through that wrapped value's own guarded
      // precedence — including its miss, which must not degrade to the
      // outer object's identity.
      for (const field of SELECTOR_WRAPPER_FIELDS) {
        const inner = keyOrEntry[field];
        if (!isObjectLike(inner) || inner === keyOrEntry) continue;
        if (!selectorWrapperGuarded(inner)) continue;
        return resolveEntryFromArg(inner, seen);
      }
      return null;
    }
    const strKey = `key:${typeof keyOrEntry}:${String(keyOrEntry)}`;
    if (entries.has(strKey)) return entries.get(strKey);
    return null;
  }

  // Every entry a selector resolves to (M719): element/canvas identities can
  // name more than one entry (keyed + unkeyed sharing one element), while
  // id/key/handle selectors name at most one. Used by markDirty/dispose so a
  // single identity-targeted call never leaves a sibling entry behind.
  // Also accepts a live handle/texId selector (mirrors dispose's loop).
  function resolveEntriesFromArg(selector) {
    if (!isObjectLike(selector)) {
      const single = resolveEntryFromArg(selector);
      if (single) return [single];
      // M753: a null/undefined selector must not match a zero-size entry (texId null).
      if (selector === null || selector === undefined) return [];
      for (const entry of entries.values()) {
        if (entry.texId === selector || entry.handle === selector) return [entry];
      }
      return [];
    }
    if (entries.get(selector.key) === selector) return [selector];
    // M753: upload results ({ entryId, texId, handle }) and live handle/texId-carrying
    // objects resolve to their single owning entry, like a live entry object.
    // M753 r2: any non-null naming field (key/id/entryId/handle/texId) is
    // authoritative — on a miss the result is [] here, never a fall-through
    // to identity matching (e.g. a guard must stop a stale
    // `{ handle, element }` hybrid from disposing the identity's entry).
    if (hasExplicitIdOrKey(selector) || hasExplicitEntryId(selector) || hasExplicitHandleOrTexId(selector)
      || hasExplicitTextureHandle(selector)) {
      const single = resolveEntryFromArg(selector);
      return single ? [single] : [];
    }
    const matched = [];
    for (const entry of entries.values()) {
      if (entryMatchesTarget(entry, selector)) matched.push(entry);
    }
    if (matched.length === 0) {
      // M860: the full backing/entry wrapper vocabulary (canvasEl /
      // mainCanvas / source / hostCanvas / backing / entry / result / …),
      // guarded wrapped values excluded — a guarded inner names its own
      // entry only (handled by the explicit-selector branch above).
      const wrappers = selectorWrapperCandidates(selector);
      if (isObjectLike(selector.__raw) && selector.__raw !== selector) {
        if (!selectorWrapperGuarded(selector.__raw)) wrappers.push(selector.__raw);
        wrappers.push(...selectorWrapperCandidates(selector.__raw));
      }
      for (const entry of entries.values()) {
        if (wrappers.some((w) => entryMatchesTarget(entry, w))) matched.push(entry);
      }
    }
    if (matched.length === 0) {
      for (const entry of entries.values()) {
        const liveHandle = entry.manager
          ? getManagerHandle(entry.manager, entry.texId)
          : entry.handle;
        if ((liveHandle !== null && liveHandle !== undefined && liveHandle === selector)
          || (entry.texId !== null && entry.texId !== undefined && entry.texId === selector)
          || (selector.handle !== undefined && selector.handle !== null && liveHandle === selector.handle)
          || (selector.texId !== undefined && selector.texId !== null && entry.texId === selector.texId)
          || (selector.texture !== undefined && selector.texture !== null && liveHandle === selector.texture)) matched.push(entry);
      }
    }
    if (matched.length === 0) {
      // M860: { entry } / { result } wrappers around an upload result resolve
      // to that result's single entry for markDirty/dispose too (only reached
      // when no identity matched, so multi-entry identity semantics above
      // are unchanged).
      const single = resolveEntryFromArg(selector);
      if (single) matched.push(single);
    }
    return matched;
  }

  // M776: shared explicit-selector readback. Object selectors resolve through
  // resolveEntryFromArg (the guarded vocabulary above); a primitive selector
  // is a live handle or texId only while it strictly equals a live entry's
  // non-null texId or live handle — never a truthiness coincidence.
  function resolveReadbackEntry(keyOrEntry, _seen) {
    const resolved = resolveEntryFromArg(keyOrEntry, _seen);
    if (resolved) return resolved;
    // A bare live handle is itself object-like, so it reaches this loop after
    // the guarded resolver misses; a guarded hybrid wrapper never strictly
    // equals a live handle/texId, so the loop cannot resurrect it.
    for (const entry of entries.values()) {
      // entry.handle is the last minted handle and may be stale after a
      // manager resize re-mints texId; the live handle is the authority,
      // with the stored handle accepted as the same identity fallback the
      // pre-M776 loop used (getHandleForEntry re-validates readiness).
      const liveHandle = entry.manager
        ? getManagerHandle(entry.manager, entry.texId)
        : entry.handle;
      if ((entry.texId !== null && entry.texId !== undefined && entry.texId === keyOrEntry)
        || (liveHandle !== null && liveHandle !== undefined && liveHandle === keyOrEntry)
        || (entry.handle !== null && entry.handle !== undefined && entry.handle === keyOrEntry)) return entry;
    }
    return null;
  }

  function getTextureId(keyOrEntry) {
    if (disposed) return null;
    if (keyOrEntry !== undefined && keyOrEntry !== null) {
      const entry = resolveReadbackEntry(keyOrEntry);
      // Explicit selector that matches nothing: null, never the primary texture.
      return entry ? getLiveTexIdForEntry(entry) : null;
    }
    const entry = resolvePrimaryEntry();
    return entry ? getLiveTexIdForEntry(entry) : null;
  }

  function getTextureHandle(keyOrEntry) {
    if (disposed) return null;
    if (keyOrEntry !== undefined && keyOrEntry !== null) {
      const entry = resolveReadbackEntry(keyOrEntry);
      // Explicit selector that matches nothing: null, never the primary texture.
      return entry ? getHandleForEntry(entry, true) : null;
    }
    const entry = resolvePrimaryEntry();
    return entry ? getHandleForEntry(entry, true) : null;
  }

  function buildTextureInfoForEntry(entry) {
    if (!entry) {
      return {
        texId: null,
        handle: null,
        texture: null,
        width: 0,
        height: 0,
        format: formatName,
        flipY,
        premultiplyAlpha,
        origin: flipY ? 'bottom-left' : 'top-left',
        ready: false,
        uploaded: false,
        disposed,
        orientation: PRESENTER_ORIENTATION.origin,
      };
    }
    const handle = getHandleForEntry(entry, true);
    return {
      texId: handle ? entry.texId : null,
      handle,
      texture: handle,
      width: entry.width,
      height: entry.height,
      format: formatName,
      flipY,
      premultiplyAlpha,
      origin: flipY ? 'bottom-left' : 'top-left',
      ready: Boolean(entry.ready && handle),
      uploaded: entry.hasUploaded,
      frameId: entry.frameId,
      uploads: entry.uploads,
      reallocations: entry.reallocations,
      disposed: entry.disposed,
      orientation: PRESENTER_ORIENTATION.origin,
    };
  }

  // M776: getTextureInfo(selector) resolves the same vocabulary as
  // getTextureHandle/getTextureId. No argument (or null) keeps the primary
  // entry exactly as before; an explicit unmatched selector reports the
  // not-ready shape (buildTextureInfoForEntry(null)) instead of leaking the
  // primary entry's dimensions/handle — mirroring the null-readback contract.
  function getTextureInfo(keyOrEntry) {
    if (disposed) return buildTextureInfoForEntry(null);
    if (keyOrEntry !== undefined && keyOrEntry !== null) {
      const entry = resolveReadbackEntry(keyOrEntry);
      return buildTextureInfoForEntry(entry);
    }
    return buildTextureInfoForEntry(resolvePrimaryEntry());
  }

  function findEntryById(entryId) {
    for (const entry of entries.values()) {
      if (entry.id === entryId) return entry;
    }
    return null;
  }

  // M776: drawReady(selector) answers for the selected entry (including an
  // upload-result or { entryId } spelling); an explicit unmatched selector
  // is false rather than the primary's readiness. No argument keeps the
  // primary-entry behavior.
  function drawReady(keyOrEntry) {
    if (disposed) return false;
    return getTextureInfo(keyOrEntry).ready;
  }

  function getUvTransform() {
    // With flipY:false texture memory is top-left y-down; passes where v=1 is screen top
    // sample uvRect [0,1,1,0] (v0=1 at top, v1=0 at bottom).
    return flipY
      ? { uvRect: [0, 0, 1, 1], uv: [0, 0, 1, 1], flipYInShader: false, flags: 16 }
      : { uvRect: [0, 1, 1, 0], uv: [0, 1, 1, 0], flipYInShader: true, flags: 0 };
  }

  function buildQuadInstance(targetOrOptions = {}, rectArg, extraOptions) {
    assertNotDisposed('buildQuadInstance');
    let rect = rectArg;
    let opts = isObjectLike(extraOptions) ? extraOptions : {};
    if ((Array.isArray(targetOrOptions) && targetOrOptions.length === 4)
      || (ArrayBuffer.isView(targetOrOptions) && targetOrOptions.length === 4)) {
      rect = Array.from(targetOrOptions);
    }

    const fieldSource = isObjectLike(targetOrOptions) && (targetOrOptions.aPosSize || isObjectLike(targetOrOptions.instance))
      ? targetOrOptions
      : null;

    if (fieldSource) {
      const mergedOpts = { ...targetOrOptions };
      if (isObjectLike(targetOrOptions.instance)) {
        for (const [k, v] of Object.entries(targetOrOptions.instance)) {
          if (mergedOpts[k] === undefined) mergedOpts[k] = v;
        }
      }
      const fields = defaultQuadFields(mergedOpts, mergedOpts.aPosSize || (isObjectLike(targetOrOptions.instance) ? targetOrOptions.instance.aPosSize : null) || rect);
      applyQuadFieldOverrides(fields, targetOrOptions);
      if (isObjectLike(targetOrOptions.instance)) applyQuadFieldOverrides(fields, targetOrOptions.instance);
      const out = new Float32Array(INSTANCE_STRIDE_FLOATS);
      return writeInstanceInto(out, fields);
    }

    if (isObjectLike(targetOrOptions) && (targetOrOptions.rect || targetOrOptions.x !== undefined || targetOrOptions.width !== undefined) && !Array.isArray(targetOrOptions)) {
      opts = targetOrOptions;
      rect = opts.rect || (opts.x !== undefined ? [opts.x, opts.y || 0, opts.width, opts.height] : null);
    } else if (Array.isArray(rectArg)) {
      rect = rectArg;
    } else if (isObjectLike(rectArg) && rectArg.x !== undefined) {
      rect = [rectArg.x, rectArg.y, rectArg.width, rectArg.height];
    }

    const fields = defaultQuadFields(opts, rect);
    applyQuadFieldOverrides(fields, opts);
    const out = isObjectLike(targetOrOptions) && ArrayBuffer.isView(targetOrOptions) && targetOrOptions.length >= INSTANCE_STRIDE_FLOATS
      ? targetOrOptions
      : new Float32Array(INSTANCE_STRIDE_FLOATS);
    return writeInstanceInto(out, fields);
  }

  // M795: buildQuadInstance texture-page resolution. An explicit texId opt
  // wins outright (existing behavior); otherwise selector spellings on the
  // options object ({ entryId } / { id } / { key } / { handle } / { texture }
  // / element-or-canvas fields, an upload-result / live-entry object, or a
  // bare live handle/texId) resolve through the same guarded vocabulary as
  // the readbacks. An explicit unmatched selector resolves to null (page 0)
  // instead of borrowing the primary entry's page; no selector at all keeps
  // the primary-entry behavior.
  function resolveQuadEntry(opts) {
    if (opts.texId !== undefined) return null;
    // M860: the selector-field list is the shared wrapper vocabulary, so a
    // mainCanvas/source/hostCanvas/backing spelling pages its own entry too.
    const hasSelectorField = opts.entryId !== undefined && opts.entryId !== null && opts.entryId !== ''
      || opts.id !== undefined && opts.id !== null && opts.id !== ''
      || opts.key !== undefined && opts.key !== null
      || opts.handle !== undefined && opts.handle !== null
      || opts.texture !== undefined && opts.texture !== null
      || SELECTOR_WRAPPER_FIELDS.some((field) => isObjectLike(opts[field]));
    if (!hasSelectorField) return resolvePrimaryEntry();
    // resolveReadbackEntry on the options object itself honors the guarded
    // precedence ({ entryId } over a live handle/texId field, stale misses
    // never degrade to a carried identity, { entry }/{ result } wrappers and
    // every backing field resolve through the shared vocabulary). Guarded
    // hybrids return null here.
    const resolved = resolveReadbackEntry(opts);
    if (resolved) return resolved;
    return null;
  }

  function defaultQuadFields(opts, rectInput) {
    let rect = rectInput;
    if (!rect || rect.length < 4) {
      const vp = queryParam(gl.VIEWPORT !== undefined ? gl.VIEWPORT : 0x0ba2, null);
      const glWidth = Array.isArray(vp) || ArrayBuffer.isView(vp) ? Number(vp[2]) : Number(gl.drawingBufferWidth);
      const glHeight = Array.isArray(vp) || ArrayBuffer.isView(vp) ? Number(vp[3]) : Number(gl.drawingBufferHeight);
      rect = opts.x !== undefined && opts.width !== undefined
        ? [opts.x, opts.y || 0, opts.width, opts.height]
        : [0, 0, Number.isFinite(glWidth) && glWidth > 0 ? glWidth : 0, Number.isFinite(glHeight) && glHeight > 0 ? glHeight : 0];
    }

    const entry = resolveQuadEntry(opts);
    const flags = opts.flags !== undefined ? opts.flags : (flipY ? 16 : 0);
    const uvRect = Array.isArray(opts.uvRect) || ArrayBuffer.isView(opts.uvRect) ? opts.uvRect : [0, 0, 1, 1];
    const color = Array.isArray(opts.color) || ArrayBuffer.isView(opts.color) ? opts.color : [1, 1, 1, opts.opacity !== undefined ? opts.opacity : 1];
    const clipRect = Array.isArray(opts.clipRect) || ArrayBuffer.isView(opts.clipRect) ? opts.clipRect : [-1, -1, -1, -1];
    const radius = Array.isArray(opts.radius) || ArrayBuffer.isView(opts.radius) ? opts.radius : [0, 0, 0, 0];
    const radiusYRaw = opts.radiusY !== undefined ? opts.radiusY : opts.aRadiusY;
    const radiusY = Array.isArray(radiusYRaw) || ArrayBuffer.isView(radiusYRaw) ? radiusYRaw : radius;
    const texId = opts.texId !== undefined ? opts.texId : (entry ? getLiveTexIdForEntry(entry, false) : null);

    return {
      aPosSize: [rect[0] || 0, rect[1] || 0, rect[2] || 0, rect[3] || 0],
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: [radius[0] || 0, radius[1] || 0, radius[2] || 0, radius[3] || 0],
      aRadiusY: [radiusY[0] || 0, radiusY[1] || 0, radiusY[2] || 0, radiusY[3] || 0],
      aColor: [color[0], color[1], color[2], color[3]],
      aParams: [
        opts.kind !== undefined ? opts.kind : RENDER_KIND.TEXTURE_QUAD,
        opts.texturePage !== undefined ? opts.texturePage : (typeof texId === 'number' && opts.useTexIdAsPage === true ? texId : 0),
        opts.auxHandle !== undefined ? opts.auxHandle : -1,
        flags,
      ],
      aExtra: [0, 0, 0, 0],
      aBorderColor: [0, 0, 0, 0],
      aClipRect: [clipRect[0], clipRect[1], clipRect[2], clipRect[3]],
      aUVRect: [uvRect[0], uvRect[1], uvRect[2], uvRect[3]],
    };
  }

  function applyQuadFieldOverrides(fields, source) {
    if (!isObjectLike(source)) return;
    let radiusOverridden = false;
    let radiusYExplicit = false;
    for (const name of ['aPosSize', 'aMatLoc1', 'aMatLoc2', 'aRadius', 'aRadiusY', 'aColor', 'aParams', 'aExtra', 'aBorderColor', 'aClipRect', 'aUVRect']) {
      const v = source[name];
      if (Array.isArray(v) || ArrayBuffer.isView(v)) {
        const merged = fields[name].slice();
        for (let i = 0; i < 4; i++) {
          if (v[i] !== undefined) merged[i] = v[i];
        }
        fields[name] = merged;
        if (name === 'aRadius') radiusOverridden = true;
        if (name === 'aRadiusY') radiusYExplicit = true;
      }
    }
    // M1492: an explicit aRadius override mirrors into aRadiusY unless the
    // same source also supplies aRadiusY explicitly (then both apply cleanly).
    if (radiusOverridden && !radiusYExplicit) {
      fields.aRadiusY = fields.aRadius.slice();
    }
  }

  function writeInstanceInto(out, fields) {
    const target = out instanceof Float32Array
      ? out
      : (ArrayBuffer.isView(out) && out.length >= INSTANCE_STRIDE_FLOATS ? out : new Float32Array(INSTANCE_STRIDE_FLOATS));
    return writeInstance(target, 0, fields);
  }

  function resolveBuiltInTargetGl(opts) {
    if (hasOwn(opts, 'gl') && opts.gl !== undefined) return opts.gl;
    return gl;
  }

  function validateBuiltInGl(targetGl) {
    if (!isObjectLike(targetGl)) {
      throw createCanvasHostError(TypeError, CODES.GL_REQUIRED, 'createCanvasTexturePresenter.draw: WebGL2 context is required for built-in quad draw (pass options.gl or opts.gl)', { field: 'gl' });
    }
    const missing = [];
    for (const method of QUAD_REQUIRED_METHODS) {
      if (typeof targetGl[method] !== 'function') missing.push(method);
    }
    if (typeof targetGl.blendFunc !== 'function' && typeof targetGl.blendFuncSeparate !== 'function') {
      missing.push('blendFuncSeparate');
    }
    if (missing.length > 0) {
      throw createCanvasHostError(
        TypeError,
        CODES.GL_REQUIRED,
        `createCanvasTexturePresenter.draw: WebGL2 context missing built-in quad method(s): ${missing.join(', ')}`,
        { missing },
      );
    }
  }

  function compileBuiltInShader(targetGl, type, source, label) {
    const shader = targetGl.createShader(type);
    if (!shader) {
      throw new Error(`built-in ${label} shader creation returned null`);
    }
    try {
      targetGl.shaderSource(shader, source);
      targetGl.compileShader(shader);
      if (typeof targetGl.getShaderParameter === 'function') {
        const status = targetGl.getShaderParameter(shader, enumOf('COMPILE_STATUS', targetGl) || targetGl.COMPILE_STATUS || FALLBACK_GL.COMPILE_STATUS);
        if (!status) {
          const log = typeof targetGl.getShaderInfoLog === 'function' ? targetGl.getShaderInfoLog(shader) : '';
          throw new Error(`built-in ${label} shader compile failed: ${String(log || 'unknown error')}`);
        }
      }
      return shader;
    } catch (err) {
      if (typeof targetGl.deleteShader === 'function') {
        try { targetGl.deleteShader(shader); } catch { /* best effort */ }
      }
      throw err;
    }
  }

  function destroyBuiltInProgramResources(res) {
    const targetGl = res.gl;
    try {
      if (res.vao && typeof targetGl.deleteVertexArray === 'function') targetGl.deleteVertexArray(res.vao);
    } catch { /* best effort */ }
    try {
      if (res.buffer && typeof targetGl.deleteBuffer === 'function') targetGl.deleteBuffer(res.buffer);
    } catch { /* best effort */ }
    try {
      if (res.program && typeof targetGl.deleteProgram === 'function') targetGl.deleteProgram(res.program);
    } catch { /* best effort */ }
    res.vao = null;
    res.buffer = null;
    res.program = null;
  }

  function ensureBuiltInProgramResources(targetGl) {
    const cached = builtInPrograms.get(targetGl);
    if (cached) return cached;

    const e = (name) => {
      const v = targetGl[name];
      return v !== undefined && v !== null ? v : FALLBACK_GL[name];
    };
    let program = null;
    let buffer = null;
    let vao = null;
    let vs = null;
    let fs = null;
    try {
      vs = compileBuiltInShader(targetGl, e('VERTEX_SHADER'), PRESENTER_QUAD_VERTEX_SHADER, 'vertex');
      fs = compileBuiltInShader(targetGl, e('FRAGMENT_SHADER'), PRESENTER_QUAD_FRAGMENT_SHADER, 'fragment');
      program = targetGl.createProgram();
      if (!program) throw new Error('built-in quad createProgram returned null');
      if (typeof targetGl.attachShader === 'function') {
        targetGl.attachShader(program, vs);
        targetGl.attachShader(program, fs);
      }
      if (typeof targetGl.bindAttribLocation === 'function') {
        targetGl.bindAttribLocation(program, 0, 'aPosition');
        targetGl.bindAttribLocation(program, 1, 'aUv');
      }
      targetGl.linkProgram(program);
      if (typeof targetGl.getProgramParameter === 'function') {
        const linkStatus = targetGl.getProgramParameter(program, e('LINK_STATUS'));
        if (!linkStatus) {
          const log = typeof targetGl.getProgramInfoLog === 'function' ? targetGl.getProgramInfoLog(program) : '';
          throw new Error(`built-in quad program link failed: ${String(log || 'unknown error')}`);
        }
      }
      if (typeof targetGl.detachShader === 'function') {
        try {
          targetGl.detachShader(program, vs);
          targetGl.detachShader(program, fs);
        } catch { /* best effort */ }
      }
      if (typeof targetGl.deleteShader === 'function') {
        targetGl.deleteShader(vs);
        targetGl.deleteShader(fs);
        vs = null;
        fs = null;
      }

      if (typeof targetGl.createVertexArray === 'function' && typeof targetGl.bindVertexArray === 'function') {
        vao = targetGl.createVertexArray();
        if (!vao) throw new Error('built-in quad createVertexArray returned null');
      }
      if (typeof targetGl.bindVertexArray === 'function') targetGl.bindVertexArray(vao);
      buffer = targetGl.createBuffer();
      if (!buffer) throw new Error('built-in quad createBuffer returned null');
      targetGl.bindBuffer(e('ARRAY_BUFFER'), buffer);
      targetGl.bufferData(e('ARRAY_BUFFER'), QUAD_VERTICES, e('STATIC_DRAW'));
      const stride = QUAD_VERTEX_FLOATS * 4;
      targetGl.enableVertexAttribArray(0);
      targetGl.vertexAttribPointer(0, 2, e('FLOAT'), false, stride, 0);
      targetGl.enableVertexAttribArray(1);
      targetGl.vertexAttribPointer(1, 2, e('FLOAT'), false, stride, 2 * 4);

      const res = {
        gl: targetGl,
        program,
        buffer,
        vao,
        uTexture: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uTexture') : null,
        uUvRect: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uUvRect') : null,
        uOpacity: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uOpacity') : null,
        uAlphaFromRed: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uAlphaFromRed') : null,
        uPremultiply: typeof targetGl.getUniformLocation === 'function' ? targetGl.getUniformLocation(program, 'uPremultiply') : null,
      };
      builtInPrograms.set(targetGl, res);
      builtInProgramCreations += 1;
      return res;
    } catch (err) {
      if (vs && typeof targetGl.deleteShader === 'function') {
        try { targetGl.deleteShader(vs); } catch { /* best effort */ }
      }
      if (fs && typeof targetGl.deleteShader === 'function') {
        try { targetGl.deleteShader(fs); } catch { /* best effort */ }
      }
      destroyBuiltInProgramResources({ gl: targetGl, program, buffer, vao });
      throw err;
    }
  }

  function safeParam(targetGl, pname) {
    if (pname === undefined || pname === null || typeof targetGl.getParameter !== 'function') return undefined;
    try {
      const v = targetGl.getParameter(pname);
      return v === undefined ? undefined : v;
    } catch {
      return undefined;
    }
  }

  function safeCapEnabled(targetGl, cap) {
    if (cap === undefined || cap === null) return undefined;
    try {
      if (typeof targetGl.isEnabled === 'function') return Boolean(targetGl.isEnabled(cap));
      const v = safeParam(targetGl, cap);
      return typeof v === 'boolean' ? v : undefined;
    } catch {
      return undefined;
    }
  }

  function captureBuiltInDrawState(targetGl, drawUnitEnum) {
    const e = (name) => enumOf(name, targetGl);
    const activeParam = safeParam(targetGl, e('ACTIVE_TEXTURE'));
    const prevActive = typeof activeParam === 'number' && activeParam >= e('TEXTURE0') ? activeParam : drawUnitEnum;
    const state = {
      activeTexture: prevActive,
      drawUnitEnum,
      drawUnitBound: undefined,
      currentProgram: safeParam(targetGl, e('CURRENT_PROGRAM')),
      vao: safeParam(targetGl, e('VERTEX_ARRAY_BINDING')),
      arrayBuffer: safeParam(targetGl, e('ARRAY_BUFFER_BINDING')),
      viewport: safeParam(targetGl, e('VIEWPORT')),
      scissorBox: safeParam(targetGl, e('SCISSOR_BOX')),
      blend: safeCapEnabled(targetGl, e('BLEND')),
      depthTest: safeCapEnabled(targetGl, e('DEPTH_TEST')),
      cullFace: safeCapEnabled(targetGl, e('CULL_FACE')),
      scissorTest: safeCapEnabled(targetGl, e('SCISSOR_TEST')),
      blendSrcRgb: safeParam(targetGl, e('BLEND_SRC_RGB')),
      blendDstRgb: safeParam(targetGl, e('BLEND_DST_RGB')),
      blendSrcAlpha: safeParam(targetGl, e('BLEND_SRC_ALPHA')),
      blendDstAlpha: safeParam(targetGl, e('BLEND_DST_ALPHA')),
      blendEqRgb: safeParam(targetGl, e('BLEND_EQUATION_RGB')),
      blendEqAlpha: safeParam(targetGl, e('BLEND_EQUATION_ALPHA')),
    };
    if (typeof targetGl.getParameter === 'function') {
      try {
        targetGl.activeTexture(drawUnitEnum);
        state.drawUnitBound = targetGl.getParameter(e('TEXTURE_BINDING_2D'));
      } catch {
        state.drawUnitBound = undefined;
      }
    }
    return state;
  }

  function restoreBuiltInDrawState(targetGl, state) {
    if (!state) return;
    const e = (name) => enumOf(name, targetGl);
    try {
      targetGl.useProgram(state.currentProgram !== undefined ? state.currentProgram : null);
    } catch { /* best effort restore */ }
    try {
      if (state.vao !== undefined && typeof targetGl.bindVertexArray === 'function') {
        targetGl.bindVertexArray(state.vao || null);
      }
    } catch { /* best effort restore */ }
    try {
      if (state.arrayBuffer !== undefined) {
        targetGl.bindBuffer(e('ARRAY_BUFFER'), state.arrayBuffer || null);
      }
    } catch { /* best effort restore */ }
    try {
      targetGl.activeTexture(state.drawUnitEnum);
      if (state.drawUnitBound !== undefined) {
        targetGl.bindTexture(e('TEXTURE_2D'), state.drawUnitBound || null);
      }
      targetGl.activeTexture(state.activeTexture);
    } catch { /* best effort restore */ }
    try {
      const vp = state.viewport;
      if (vp && typeof vp.length === 'number' && vp.length >= 4) {
        targetGl.viewport(Number(vp[0]), Number(vp[1]), Number(vp[2]), Number(vp[3]));
      }
    } catch { /* best effort restore */ }
    const restoreCap = (capName, enabled) => {
      if (enabled === undefined) return;
      const cap = e(capName);
      try {
        if (enabled) targetGl.enable(cap);
        else targetGl.disable(cap);
      } catch { /* best effort restore */ }
    };
    restoreCap('BLEND', state.blend);
    restoreCap('DEPTH_TEST', state.depthTest);
    restoreCap('CULL_FACE', state.cullFace);
    restoreCap('SCISSOR_TEST', state.scissorTest);
    try {
      const vals = [state.blendSrcRgb, state.blendDstRgb, state.blendSrcAlpha, state.blendDstAlpha];
      if (vals.every((v) => typeof v === 'number')) {
        if (typeof targetGl.blendFuncSeparate === 'function') targetGl.blendFuncSeparate(vals[0], vals[1], vals[2], vals[3]);
        else if (typeof targetGl.blendFunc === 'function') targetGl.blendFunc(vals[0], vals[1]);
      }
    } catch { /* best effort restore */ }
    try {
      if (typeof state.blendEqRgb === 'number' || typeof state.blendEqAlpha === 'number') {
        const rgb = typeof state.blendEqRgb === 'number' ? state.blendEqRgb : e('FUNC_ADD');
        const alpha = typeof state.blendEqAlpha === 'number' ? state.blendEqAlpha : rgb;
        if (typeof targetGl.blendEquationSeparate === 'function') targetGl.blendEquationSeparate(rgb, alpha);
        else if (typeof targetGl.blendEquation === 'function') targetGl.blendEquation(rgb);
      }
    } catch { /* best effort restore */ }
    try {
      const sb = state.scissorBox;
      if (sb && typeof sb.length === 'number' && sb.length >= 4 && typeof targetGl.scissor === 'function') {
        targetGl.scissor(Number(sb[0]), Number(sb[1]), Number(sb[2]), Number(sb[3]));
      }
    } catch { /* best effort restore */ }
  }

  function resolveBuiltInViewport(opts, targetGl, info) {
    const vp = opts.viewport;
    if (Array.isArray(vp) || ArrayBuffer.isView(vp)) {
      if (vp.length >= 4) {
        return [Number(vp[0]) || 0, Number(vp[1]) || 0, Math.max(0, Number(vp[2]) || 0), Math.max(0, Number(vp[3]) || 0)];
      }
    } else if (isObjectLike(vp) && Number.isFinite(Number(vp.width)) && Number.isFinite(Number(vp.height))) {
      const dpr = Number.isFinite(Number(vp.dpr)) && Number(vp.dpr) > 0 ? Number(vp.dpr) : 1;
      const x = Number.isFinite(Number(vp.x)) ? Number(vp.x) : 0;
      const y = Number.isFinite(Number(vp.y)) ? Number(vp.y) : 0;
      return [Math.round(x * dpr), Math.round(y * dpr), Math.max(0, Math.round(Number(vp.width) * dpr)), Math.max(0, Math.round(Number(vp.height) * dpr))];
    }
    const curVp = safeParam(targetGl, enumOf('VIEWPORT', targetGl));
    if (opts.rect && (Array.isArray(opts.rect) || ArrayBuffer.isView(opts.rect)) && opts.rect.length >= 4) {
      const curH = curVp && curVp.length >= 4 && Number(curVp[3]) > 0 ? Number(curVp[3]) : (Number(targetGl.drawingBufferHeight) || 0);
      const dpr = vp && typeof vp === 'object' && Number.isFinite(Number(vp.dpr)) && Number(vp.dpr) > 0 ? Number(vp.dpr) : 1;
      const rx = Number(opts.rect[0]) || 0;
      const ry = Number(opts.rect[1]) || 0;
      const rw = Math.max(0, Number(opts.rect[2]) || 0);
      const rh = Math.max(0, Number(opts.rect[3]) || 0);
      const surfaceH = Number(opts.surfaceHeight) > 0 ? Number(opts.surfaceHeight) : curH;
      return [Math.round(rx * dpr), Math.round(surfaceH - (ry + rh) * dpr), Math.round(rw * dpr), Math.round(rh * dpr)];
    }
    if (curVp && typeof curVp.length === 'number' && curVp.length >= 4 && Number(curVp[2]) > 0 && Number(curVp[3]) > 0) {
      return [Number(curVp[0]) || 0, Number(curVp[1]) || 0, Number(curVp[2]), Number(curVp[3])];
    }
    const bw = Number(targetGl.drawingBufferWidth) || Number(info && info.width) || 0;
    const bh = Number(targetGl.drawingBufferHeight) || Number(info && info.height) || 0;
    return [0, 0, Math.max(0, Math.floor(bw)), Math.max(0, Math.floor(bh))];
  }

  function resolveBuiltInUvRect(opts) {
    const uv = opts.uvRect;
    if ((Array.isArray(uv) || ArrayBuffer.isView(uv)) && uv.length >= 4) {
      return [Number(uv[0]) || 0, Number(uv[1]) || 0, Number(uv[2]) || 0, Number(uv[3]) || 0];
    }
    return flipY ? [0, 0, 1, 1] : [0, 1, 1, 0];
  }

  function explicitBackingElement(opts) {
    return opts.canvasEl || opts.element || opts.elementOrCanvas || opts.mainCanvas || opts.canvasElement || null;
  }

  function explicitBackingCanvas(opts) {
    return opts.source || opts.hostCanvas || opts.backing
      || (looksLikeHostCanvas(opts.canvas) ? opts.canvas : null) || null;
  }

  function resolveBuiltInBackingForUpload(opts) {
    const element = explicitBackingElement(opts);
    const explicitCanvas = explicitBackingCanvas(opts);
    const backend = isBackendLike(opts.backend) ? opts.backend : null;
    if (!element && !explicitCanvas && !(backend && opts.upload === true)) return null;
    const uploadOpts = {};
    if (opts.backend !== undefined) uploadOpts.backend = opts.backend;
    for (const key of ['frameId', 'version', 'dirty', 'key']) {
      if (hasOwn(opts, key)) uploadOpts[key] = opts[key];
    }
    if (element) return { target: element, opts: uploadOpts };
    if (explicitCanvas) return { target: explicitCanvas, opts: uploadOpts };
    return { target: backend, opts: uploadOpts };
  }

  function findUploadedEntryForBacking(opts) {
    const element = explicitBackingElement(opts);
    if (element) {
      const byElement = lookupEntryByElement(element);
      if (byElement && !byElement.disposed) return byElement;
      // A raw host canvas passed via canvasEl/element resolves by canvas identity, not element
      // identity (upload(elB, { backend }) stores entry.element = elB, entry.canvas = hostB).
      const byElementCanvas = lookupEntryByCanvas(element.__raw || element) || lookupEntryByCanvas(element);
      if (byElementCanvas && !byElementCanvas.disposed) return byElementCanvas;
    }
    const explicitCanvas = explicitBackingCanvas(opts);
    if (explicitCanvas) {
      const canvas = explicitCanvas.__raw || explicitCanvas;
      const byCanvas = lookupEntryByCanvas(canvas) || lookupEntryByCanvas(explicitCanvas);
      if (byCanvas && !byCanvas.disposed) return byCanvas;
    }
    return null;
  }

  // An explicit backing was requested when a backing lookup key is present: an element/canvas
  // option, or a backend paired with opts.upload === true (whose runUpload target entry is known).
  // backend alone (presentCtx) or upload:false with backend only never count as explicit backing.
  function hasExplicitBacking(opts) {
    return Boolean(
      explicitBackingElement(opts)
      || explicitBackingCanvas(opts)
      || (opts.upload === true && isBackendLike(opts.backend))
    );
  }

  function canReuseReadyBackingEntry(opts, backing) {
    if (opts.upload === true) return false;
    if (hasOwn(opts, 'frameId') || hasOwn(opts, 'version') || hasOwn(opts, 'dirty')) return false;
    const existing = findUploadedEntryForBacking(opts);
    if (!existing || !existing.ready || existing.disposed) return false;
    if (existing.forceNextUpload) return false;
    if (existing.dirtyMode !== 'always') return false;
    const raw = backing && backing.target ? (backing.target.__raw || backing.target) : null;
    if (!raw) return false;
    const width = Number(raw.width);
    const height = Number(raw.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return false;
    if (Math.floor(width) !== existing.width || Math.floor(height) !== existing.height) return false;
    if (typeof raw.__drawVersion === 'function' || typeof raw.drawVersion === 'number') return false;
    return true;
  }

  // M860: explicit built-in-draw entry selectors. `texId` is an outright
  // field here (like opts.textureHandle it names a texture directly), so
  // resolveQuadEntry's "explicit texId opts wins" carve-out does not apply:
  // a texId field that matches no live entry is an unmatched selector.
  // Guarded hybrids ({ entryId } over a live handle field, stale
  // { texture, canvas } pairs) resolve nothing through resolveReadbackEntry.
  // Bare naming fields with null/''/undefined count as absent (a quad-style
  // `{ key: '', entryId }` hybrid reaches its entryId), while a non-null
  // `key` (even '') decides like the readback vocabulary.
  function hasBuiltInSelectorFields(opts) {
    return (opts.entryId !== undefined && opts.entryId !== null && opts.entryId !== '')
      || (opts.id !== undefined && opts.id !== null && opts.id !== '')
      || (opts.key !== undefined && opts.key !== null)
      || (opts.handle !== undefined && opts.handle !== null)
      || (opts.texture !== undefined && opts.texture !== null)
      || (opts.texId !== undefined && opts.texId !== null)
      || isObjectLike(opts.entry) || isObjectLike(opts.result);
  }

  function resolveBuiltInSelectorEntry(opts) {
    if (!hasBuiltInSelectorFields(opts)) return null;
    // A '' key is absent for id/entryId purposes but decisive for `key`
    // itself — normalize it away only when a later naming field is present,
    // so { key: '', entryId } reaches entryId while { key: '' } alone stays
    // an unmatched explicit selector (resolved through the key path below).
    const hasLaterNaming = (opts.entryId !== undefined && opts.entryId !== null && opts.entryId !== '')
      || (opts.id !== undefined && opts.id !== null && opts.id !== '')
      || (opts.handle !== undefined && opts.handle !== null)
      || (opts.texture !== undefined && opts.texture !== null)
      || (opts.texId !== undefined && opts.texId !== null)
      || isObjectLike(opts.entry) || isObjectLike(opts.result);
    const view = (opts.key === '' && hasLaterNaming)
      ? { ...opts, key: undefined }
      : opts;
    return resolveReadbackEntry(view);
  }

  function runBuiltInDraw(optionsOrCtx = {}) {
    assertNotDisposed('draw');
    const opts = isObjectLike(optionsOrCtx) ? optionsOrCtx : {};
    const targetGl = resolveBuiltInTargetGl(opts);
    try {
      validateBuiltInGl(targetGl);
    } catch (err) {
      recordError(err);
      throw err;
    }

    const explicitTexture = opts.textureHandle || opts.glTexture || null;
    const explicitBackingRequested = hasExplicitBacking(opts);
    // M860: an explicit entry selector (entryId/id/key/handle/texture/texId,
    // or an { entry } / { result } wrapper) selects the entry to bind through
    // the same guarded vocabulary as the readbacks. A present-context
    // `handle` is the boot assembly handle (not a texture selector) unless
    // it also carries present-context keys — selector detection therefore
    // requires the caller not to be a present-context draw. The assembly
    // handle matches no entry, so an explicit unmatched selector resolves
    // to null and fails TEXTURE_NOT_READY below instead of borrowing the
    // primary texture. Selectors and explicit backings together: the
    // selector wins only when it resolves to the backing's own entry (or
    // when no backing upload ran); a selector naming a different entry
    // than an explicit backing is not silently substituted.
    const isPresentCtxDraw = hasOwn(opts, 'presenter');
    const selectorEntry = (!explicitTexture && !isPresentCtxDraw)
      ? resolveBuiltInSelectorEntry(opts)
      : null;
    const hasExplicitSelector = !explicitTexture && !isPresentCtxDraw
      && hasBuiltInSelectorFields(opts);
    let resolvedEntry = null;
    let resolvedHandle = null;
    if (selectorEntry && !explicitBackingRequested) {
      resolvedEntry = selectorEntry;
      const selectorHandle = getHandleForEntry(selectorEntry, true);
      if (selectorHandle) resolvedHandle = selectorHandle;
    }
    if (!explicitTexture && opts.upload !== false) {
      const backing = resolveBuiltInBackingForUpload(opts);
      if (backing) {
        if (canReuseReadyBackingEntry(opts, backing)) {
          const existing = findUploadedEntryForBacking(opts);
          if (existing) {
            resolvedEntry = existing;
            resolvedHandle = getHandleForEntry(existing, true);
          }
        } else {
          const uploadResult = runUpload(backing.target, backing.opts, false);
          if (uploadResult && uploadResult.entryId !== undefined && uploadResult.entryId !== null) {
            const uploaded = findEntryById(uploadResult.entryId);
            if (uploaded && !uploaded.disposed) {
              resolvedEntry = uploaded;
              resolvedHandle = uploadResult.handle || getHandleForEntry(uploaded, true);
            }
          }
          if (!resolvedHandle && uploadResult && uploadResult.handle) {
            resolvedHandle = uploadResult.handle;
          }
        }
      }
    }
    if (!explicitTexture && !resolvedHandle && !resolvedEntry) {
      const existingEntry = findUploadedEntryForBacking(opts);
      if (existingEntry) {
        // Keep the backing's own entry for info/diagnostics even when it is not ready, so an
        // explicit-backing call never falls through to the global primary texture below.
        resolvedEntry = existingEntry;
        if (existingEntry.ready) {
          const existingHandle = getHandleForEntry(existingEntry, true);
          if (existingHandle) resolvedHandle = existingHandle;
        }
      }
    }

    // M860: selector + explicit backing naming different entries — the
    // backing entry (already uploaded/resolved above) wins; the selector
    // only standing as its own entry was already bound when no backing ran.
    const info = resolvedEntry
      ? buildTextureInfoForEntry(resolvedEntry)
      : (explicitBackingRequested || hasExplicitSelector ? buildTextureInfoForEntry(null) : getTextureInfo());
    const handle = explicitTexture || resolvedHandle || (info.ready ? info.handle : null);
    if (!handle) {
      const err = createCanvasHostError(
        Error,
        CODES.TEXTURE_NOT_READY,
        hasExplicitSelector && !explicitTexture && !explicitBackingRequested
          ? 'createCanvasTexturePresenter.draw: selected entry texture is not ready; the selector matched no live entry (or its entry is not ready) — never substitutes the primary texture'
          : explicitBackingRequested && !explicitTexture
            ? 'createCanvasTexturePresenter.draw: explicit backing texture is not ready; call upload() with a non-empty backing first, or omit upload:false to auto-upload the requested backing — never substitutes another canvas texture'
            : 'createCanvasTexturePresenter.draw: texture is not ready; call upload() with a non-empty backing first (or pass canvasEl/source to built-in draw to auto-upload, or backend with upload:true)',
        { ready: false },
      );
      recordError(err);
      throw err;
    }

    const drawUnit = opts.unit !== undefined ? opts.unit : defaultUnit;
    if (!Number.isInteger(drawUnit) || drawUnit < 0) {
      const err = createCanvasHostError(RangeError, CODES.INVALID_OPTIONS, `createCanvasTexturePresenter.draw: unit must be a non-negative integer, got ${String(opts.unit)}`);
      recordError(err);
      throw err;
    }

    const unitEnum = enumOf('TEXTURE0', targetGl) + drawUnit;
    const snapshot = captureBuiltInDrawState(targetGl, unitEnum);
    let stage = 'builtInQuadProgram';
    try {
      const res = ensureBuiltInProgramResources(targetGl);
      stage = 'builtInQuad';
      targetGl.useProgram(res.program);
      if (typeof targetGl.bindVertexArray === 'function') targetGl.bindVertexArray(res.vao);
      targetGl.bindBuffer(enumOf('ARRAY_BUFFER', targetGl), res.buffer);

      targetGl.activeTexture(unitEnum);
      targetGl.bindTexture(enumOf('TEXTURE_2D', targetGl), handle);
      const u = (loc) => loc !== null && loc !== undefined;
      if (u(res.uTexture) && typeof targetGl.uniform1i === 'function') targetGl.uniform1i(res.uTexture, drawUnit);

      const uvRect = resolveBuiltInUvRect(opts);
      if (u(res.uUvRect) && typeof targetGl.uniform4f === 'function') {
        targetGl.uniform4f(res.uUvRect, uvRect[0], uvRect[1], uvRect[2], uvRect[3]);
      }
      const opacity = typeof opts.opacity === 'number' && Number.isFinite(opts.opacity) ? opts.opacity : 1;
      if (u(res.uOpacity) && typeof targetGl.uniform1f === 'function') targetGl.uniform1f(res.uOpacity, opacity);
      if (u(res.uAlphaFromRed) && typeof targetGl.uniform1f === 'function') {
        targetGl.uniform1f(res.uAlphaFromRed, formatName === 'r8' ? 1 : 0);
      }
      if (u(res.uPremultiply) && typeof targetGl.uniform1f === 'function') {
        targetGl.uniform1f(res.uPremultiply, premultiplyAlpha || formatName === 'r8' ? 0 : 1);
      }

      const vp = resolveBuiltInViewport(opts, targetGl, info);
      targetGl.viewport(vp[0], vp[1], vp[2], vp[3]);

      const e = (name) => enumOf(name, targetGl);
      if (opts.blend !== false) {
        targetGl.enable(e('BLEND'));
        if (typeof targetGl.blendFuncSeparate === 'function') {
          targetGl.blendFuncSeparate(e('ONE'), e('ONE_MINUS_SRC_ALPHA'), e('ONE'), e('ONE_MINUS_SRC_ALPHA'));
        } else {
          targetGl.blendFunc(e('ONE'), e('ONE_MINUS_SRC_ALPHA'));
        }
        if (typeof targetGl.blendEquation === 'function') targetGl.blendEquation(e('FUNC_ADD'));
      } else {
        targetGl.disable(e('BLEND'));
      }
      for (const cap of ['DEPTH_TEST', 'CULL_FACE', 'SCISSOR_TEST']) {
        try { targetGl.disable(e(cap)); } catch { /* optional capability */ }
      }

      targetGl.drawArrays(e('TRIANGLE_STRIP'), 0, QUAD_VERTICES.length / QUAD_VERTEX_FLOATS);
      builtInDrawCalls += 1;
      return {
        ok: true,
        mode: 'builtInQuad',
        via: 'builtInQuad',
        handle,
        texture: handle,
        width: info.width,
        height: info.height,
        viewport: vp,
        uvRect,
        opacity,
        flipY,
        blend: opts.blend !== false,
        unit: drawUnit,
      };
    } catch (err) {
      if (err && err.name === 'AirCanvasHostError' && typeof err.code === 'string') {
        recordError(err);
        throw err;
      }
      const wrapped = createCanvasHostError(
        Error,
        CODES.DRAW_FAILED,
        `createCanvasTexturePresenter.draw: built-in WebGL2 quad draw failed (${stage}): ${err && err.message ? err.message : String(err)}`,
        { target: stage },
        err,
      );
      recordError(wrapped);
      throw wrapped;
    } finally {
      try {
        restoreBuiltInDrawState(targetGl, snapshot);
      } catch (restoreErr) {
        recordError(restoreErr);
      }
      if (externalTextureManager) invalidateManagerBindCache(externalTextureManager);
    }
  }

  function entriesHasLiveHandle(candidate) {
    for (const entry of entries.values()) {
      const liveHandle = entry.manager
        ? getManagerHandle(entry.manager, entry.texId)
        : entry.handle;
      if (liveHandle !== null && liveHandle !== undefined && liveHandle === candidate) return true;
      if (entry.handle !== null && entry.handle !== undefined && entry.handle === candidate) return true;
    }
    return false;
  }

  function looksLikePresentContext(opts) {
    for (const key of PRESENT_CONTEXT_KEYS) {
      if (hasOwn(opts, key)) return true;
    }
    return false;
  }

  function draw(optionsOrTarget) {
    assertNotDisposed('draw');
    if (optionsOrTarget === undefined) {
      return runBuiltInDraw({});
    }
    const opts = isObjectLike(optionsOrTarget) ? optionsOrTarget : {};
    if (opts.builtIn === true) {
      return runBuiltInDraw(opts);
    }

    const hasExplicitDrawTarget = typeof opts.drawFn === 'function'
      || Boolean(opts.renderer && (typeof opts.renderer.drawTextureQuad === 'function' || typeof opts.renderer.compositeLayer === 'function'));
    if (!hasExplicitDrawTarget && looksLikePresentContext(opts)) {
      return runBuiltInDraw(opts);
    }

    // M795: a selector-shaped opts.handle (upload result, { entryId } /
    // { texture } / live entry, live handle or texId) resolves to its owning
    // entry so drawFn/renderer receive that entry's live handle and info —
    // never the wrapper verbatim with the primary's info. A stale selector
    // (upload result whose entry was disposed, stale handle/texId, unknown
    // entryId) is TEXTURE_NOT_READY, like an unready primary; a bare live
    // handle no entry owns keeps the legacy pass-through (explicit override).
    let info = getTextureInfo();
    let handle = opts.handle || (info.ready ? info.handle : null);
    if (opts.handle !== undefined && opts.handle !== null) {
      const resolvedEntry = resolveReadbackEntry(opts.handle);
      if (resolvedEntry) {
        info = buildTextureInfoForEntry(resolvedEntry);
        handle = info.ready ? info.handle : null;
      } else if (isObjectLike(opts.handle) && !entriesHasLiveHandle(opts.handle)) {
        handle = null;
      }
      // A live raw handle opts.handle keeps `handle` as-is and `info` stays
      // the primary's, exactly as before this mission.
    }
    if (!handle) {
      const err = createCanvasHostError(
        Error,
        CODES.TEXTURE_NOT_READY,
        'createCanvasTexturePresenter.draw: texture is not ready; call upload() with a non-empty backing first',
        { ready: false },
      );
      recordError(err);
      throw err;
    }

    try {
      if (typeof opts.drawFn === 'function') {
        const drawOpts = {
          ...opts,
          drawBuiltIn: (overrides) => {
            const ov = overrides && typeof overrides === 'object' ? overrides : {};
            const merged = { ...ov };
            for (const key of ['rect', 'uvRect', 'viewport', 'opacity']) {
              if (merged[key] === undefined && opts[key] !== undefined) merged[key] = opts[key];
            }
            // M860: forward the outer draw's entry selection so
            // opts.drawBuiltIn({}) binds the entry this drawFn was invoked
            // for, not the primary. An inner textureHandle/glTexture (or an
            // inner explicit selector) still wins; an outer raw-handle
            // override is forwarded as textureHandle only when this draw
            // resolved to an entry (a bare foreign handle stays a raw
            // pass-through for drawFn itself and is not re-interpreted).
            const innerHasEntrySelection = merged.textureHandle !== undefined || merged.glTexture !== undefined
              || hasBuiltInSelectorFields(merged);
            if (!innerHasEntrySelection) {
              if (opts.handle !== undefined && opts.handle !== null
                && opts.textureHandle === undefined && opts.glTexture === undefined) {
                merged.handle = opts.handle;
              }
              for (const key of ['entryId', 'id', 'key', 'texture', 'texId', 'entry', 'result']) {
                if (merged[key] === undefined && opts[key] !== undefined) merged[key] = opts[key];
              }
            }
            return runBuiltInDraw(merged);
          },
        };
        return opts.drawFn(handle, info, drawOpts);
      }
      if (opts.renderer && typeof opts.renderer.drawTextureQuad === 'function') {
        return opts.renderer.drawTextureQuad(handle, opts.rect || null, opts);
      }
      if (opts.renderer && typeof opts.renderer.compositeLayer === 'function') {
        return opts.renderer.compositeLayer({
          ...opts,
          texture: handle,
          handle,
          source: handle,
          texId: info.texId,
          width: info.width,
          height: info.height,
          rect: opts.rect || null,
          opacity: opts.opacity !== undefined ? opts.opacity : 1,
          uvRect: opts.uvRect || (flipY ? [0, 0, 1, 1] : [0, 1, 1, 0]),
        });
      }
    } catch (err) {
      if (err && err.name === 'AirCanvasHostError' && typeof err.code === 'string') {
        recordError(err);
        throw err;
      }
      const target = typeof opts.drawFn === 'function'
        ? 'drawFn'
        : (opts.renderer && typeof opts.renderer.drawTextureQuad === 'function' ? 'drawTextureQuad' : 'compositeLayer');
      const wrapped = createCanvasHostError(
        Error,
        CODES.DRAW_FAILED,
        `createCanvasTexturePresenter.draw: ${target} failed: ${err && err.message ? err.message : String(err)}`,
        { target },
        err,
      );
      recordError(wrapped);
      throw wrapped;
    }

    if (looksLikePresentContext(opts)) {
      return runBuiltInDraw(opts);
    }

    throw createCanvasHostError(
      Error,
      CODES.DRAW_TARGET_UNSUPPORTED,
      'createCanvasTexturePresenter.draw: no draw target available; pass { drawFn }, { renderer } (drawTextureQuad/compositeLayer), or a present context ({ gl, viewport }) for the built-in WebGL2 quad draw',
      {},
    );
  }

  function getStats() {
    let readyCount = 0;
    for (const entry of entries.values()) {
      if (!entry.disposed && entry.ready) readyCount += 1;
    }
    return {
      textures: entries.size,
      readyTextures: readyCount,
      uploadCalls,
      uploadedFrames,
      skippedUnchanged,
      storageAllocations,
      resizeReallocations,
      bytesUploaded,
      subRectUploads,
      builtInDrawCalls,
      builtInProgramCreations,
      builtInProgramsActive: builtInPrograms.size,
      format: formatName,
      flipY,
      premultiplyAlpha,
      maxSize: resolveEffectiveMaxSize(),
      lastError: lastError ? { code: lastError.code || null, message: lastError.message } : null,
      errorCount: errors.length,
      disposed,
    };
  }

  function markDirty(target) {
    assertNotDisposed('markDirty');
    if (target === undefined || target === null) {
      // M753: no-argument markDirty targets the same resolved primary entry as the
      // no-argument readbacks (getTextureHandle/getTextureId/getTextureInfo), including
      // presenters whose entries are all keyed.
      const primary = resolvePrimaryEntry();
      if (primary) {
        primary.forceNextUpload = true;
        return true;
      }
      return false;
    }
    // Same selector vocabulary as getTextureHandle/getTextureId/dispose (M719):
    // live entry, { id } / { key } entry-like, key:* string, element/canvas
    // identity, and live handle/texId (handle acceptance added in r2).
    const matched = resolveEntriesFromArg(target);
    if (matched.length === 0) return false;
    for (const entry of matched) entry.forceNextUpload = true;
    return true;
  }

  function disposeEntry(entry) {
    if (!entry || entry.disposed) return false;
    entry.disposed = true;
    destroyEntryGpu(entry);
    entries.delete(entry.key);
    if (primaryEntry === entry) primaryEntry = null;
    return true;
  }

  function dispose(target) {
    if (disposed) return false;
    // M776: an explicit null is an unmatched selector (false), never a
    // whole-presenter teardown — only dispose() with no argument (or an
    // explicit undefined, indistinguishable from it) disposes everything.
    if (target === null) return false;
    if (target !== undefined) {
      // Release every entry the selector resolves to (M719): an element/canvas
      // identity shared by a keyed + unkeyed entry must not leave a sibling
      // texture behind after one dispose(element) call. id/key/handle
      // selectors resolve to at most one entry.
      const matched = resolveEntriesFromArg(target);
      if (matched.length === 0) {
        for (const entry of entries.values()) {
          if ((entry.texId !== null && entry.texId !== undefined && entry.texId === target) || entry.handle === target) {
            return disposeEntry(entry);
          }
        }
        return false;
      }
      let released = false;
      for (const entry of matched) {
        if (disposeEntry(entry)) released = true;
      }
      return released;
    }

    for (const entry of Array.from(entries.values())) {
      disposeEntry(entry);
    }
    entries.clear();
    primaryEntry = null;
    for (const res of builtInPrograms.values()) {
      destroyBuiltInProgramResources(res);
    }
    builtInPrograms.clear();
    disposed = true;
    return true;
  }

  return {
    upload(target, optionsOrFrameId) {
      if (Array.isArray(target)) {
        assertNotDisposed('upload');
        const sharedOpts = isObjectLike(optionsOrFrameId) ? optionsOrFrameId : {};
        const results = [];
        for (const item of target) {
          results.push(runUpload(item, sharedOpts, true));
        }
        return results;
      }
      return runUpload(target, optionsOrFrameId, false);
    },
    uploadAll(targets, opts = {}) {
      assertNotDisposed('uploadAll');
      let list;
      if (Array.isArray(targets)) {
        list = targets;
      } else if (targets && typeof targets.getCanvasElements === 'function') {
        try {
          list = targets.getCanvasElements();
        } catch (err) {
          if (!err || err.code !== CODES.DISPOSED) throw err;
          // M707 F3: a disposed backend cannot enumerate elements; reuse the
          // last element seen for it (if any) so the cached backing still uploads.
          const known = isObjectLike(targets) ? lastKnownBackendElement.get(targets) : null;
          list = known ? [known] : [];
        }
      } else {
        list = [];
      }
      const out = [];
      for (const item of list) {
        out.push(runUpload(item, { backend: targets && typeof targets.getContext === 'function' ? targets : opts.backend, ...opts }, true));
      }
      return out;
    },
    getTextureId,
    getTextureHandle,
    getTextureInfo,
    drawReady,
    getUvTransform,
    getOrientation: () => PRESENTER_ORIENTATION,
    buildQuadInstance,
    getQuadInstance: buildQuadInstance,
    draw,
    drawBuiltIn(optionsOrCtx) {
      return runBuiltInDraw(optionsOrCtx);
    },
    drawQuad(optionsOrCtx) {
      return runBuiltInDraw(optionsOrCtx);
    },
    present(optionsOrCtx) {
      return runBuiltInDraw(optionsOrCtx);
    },
    markDirty,
    getStats,
    getErrors: () => errors.slice(),
    dispose,
  };
}
