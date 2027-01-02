/**
 * Per-context tracked GL state cache for the composite pipeline and layer
 * compositor.
 *
 * Both modules used to snapshot ~20 GL parameters via getParameter/isEnabled on
 * every frame/group boundary. That is a synchronous state poll per composite,
 * per layer group and per applyGroups call. The state itself only changes
 * through GL setter calls; this cache observes those calls instead of polling:
 *
 *   - the first snapshot seeds the fields once from getParameter/isEnabled;
 *   - state-mutating GL methods on the context are wrapped once per context so
 *     external writers (renderer, Three, host callbacks) keep the cache in sync;
 *   - pixelStorei is wrapped like the other mutators, but a host that replaces
 *     `gl.pixelStorei` after the seed (a common pattern: instrumented contexts,
 *     test doubles, host-side pin wrappers) silently bypasses the mutator, so
 *     the installed wrapper's identity is re-checked before tracked reads —
 *     on mismatch the pixel-store cache is reseeded from GL and the replacement
 *     is wrapped (per-read live queries when it cannot be wrapped);
 *   - pre-installed transform wrappers on viewport/scissor (air-web-boot's
 *     letterbox proxy, marked `__airViewportProxyState`/`__airScissorProxyState`)
 *     map caller args before they reach GL: those methods are left unwrapped
 *     (preserving the proxy and its dispose identity marker). Once boot's
 *     `bypass` flag is observed toggling (withViewportProxyBypassed), proxied
 *     viewport snapshots reuse the last confirmed viewport for the active
 *     mapping signature via a bounded per-mode cache instead of polling
 *     getParameter(VIEWPORT) on every snapshot; `readTrackedViewport` memoises
 *     the proxied viewport for the current microtask tick, and property-access
 *     traps on gl.viewport/gl.scissor drop that memo synchronously on any
 *     write (a proxied call, boot's bypassed call, or an external method
 *     assignment) so the next read re-queries exactly once; proxies whose
 *     `bypass` never toggles keep per-snapshot reads, and once the proxy is
 *     restored the raw methods are wrapped and tracking resumes. Proxied
 *     scissor boxes mirror the same bypassSeen-gated mode cache, observable
 *     signature and write-trap invalidation as proxied viewports;
 *   - snapshots copy cached values only, never call getParameter per frame;
 *   - contexts whose methods cannot be wrapped (frozen/exotic host objects, no
 *     getParameter) transparently fall back to the previous per-snapshot read.
 *
 * The tracker is shared per GL context (WeakMap) so the pipeline, the internal
 * backdrop/filter passes and group-layer see one consistent state.
 *
 * Pure browser/WeChat-safe JS: zero node: imports, zero host globals.
 */
import { RenderContractError } from '../air-contracts/scene-validate.mjs';

const GL_FALLBACK = Object.freeze({
  FRAMEBUFFER: 0x8d40,
  DRAW_FRAMEBUFFER: 0x8ca9,
  READ_FRAMEBUFFER: 0x8ca8,
  FRAMEBUFFER_BINDING: 0x8ca6,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  VIEWPORT: 0x0ba2,
  SCISSOR_BOX: 0x0c10,
  COLOR_CLEAR_VALUE: 0x0c22,
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  RENDERBUFFER_BINDING: 0x8ca7,
  BLEND: 0x0be2,
  SCISSOR_TEST: 0x0c11,
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

const COMPOSITE_CAP_NAMES = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST']);
const GROUP_CAP_NAMES = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']);
const TRACKED_CAP_NAMES = Object.freeze(['BLEND', 'SCISSOR_TEST', 'STENCIL_TEST', 'DEPTH_TEST', 'CULL_FACE']);

function enumOf(gl, key) {
  let value;
  try {
    value = gl ? gl[key] : undefined;
  } catch {
    value = undefined;
  }
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

function callIf(gl, method, arg) {
  if (!gl) return undefined;
  let fn;
  try {
    fn = gl[method];
  } catch {
    return undefined;
  }
  if (typeof fn === 'function') return fn.call(gl, arg);
  return undefined;
}

function stateError(err, pname) {
  const error = new RenderContractError([{
    index: null,
    nodeId: null,
    field: 'gl-state',
    reason: `gl.getParameter threw: ${err && err.message ? err.message : String(err)}`,
    valueSummary: String(pname),
  }], 1);
  error.cause = err;
  return error;
}

// Context-constant hardware limit pnames (GL MAX_* values): they describe the
// context's device/driver limits and never change through GL state setters, so
// one query per context is enough. Dynamic state (VIEWPORT, *_BINDING,
// CURRENT_PROGRAM, CLEAR_COLOR, BLEND_*, pixel-store, ...) is never listed here
// and keeps forwarding to gl.getParameter on every read.
const CONSTANT_PARAM_VALUES = new Set([
  0x0d33, // MAX_TEXTURE_SIZE
  0x0d3a, // MAX_VIEWPORT_DIMS
  0x84e8, // MAX_RENDERBUFFER_SIZE
  0x851c, // MAX_CUBE_MAP_TEXTURE_SIZE
  0x8872, // MAX_TEXTURE_IMAGE_UNITS
  0x8b4c, // MAX_VERTEX_TEXTURE_IMAGE_UNITS
  0x8b4d, // MAX_COMBINED_TEXTURE_IMAGE_UNITS
  0x8869, // MAX_VERTEX_ATTRIBS
  0x8dfb, // MAX_VERTEX_UNIFORM_VECTORS
  0x8dfc, // MAX_VARYING_VECTORS
  0x8dfd, // MAX_FRAGMENT_UNIFORM_VECTORS
  0x8d57, // MAX_SAMPLES
  0x8cdf, // MAX_COLOR_ATTACHMENTS
  0x8824, // MAX_DRAW_BUFFERS
  0x84ff, // MAX_TEXTURE_MAX_ANISOTROPY_EXT
]);
const CONSTANT_PARAM_CACHE = new WeakMap();

function cloneConstantParamValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) && typeof value.slice === 'function') return value.slice();
  if (Array.isArray(value)) return value.slice();
  return value;
}

function isCacheableConstantParam(gl, pname) {
  return (typeof gl === 'object' || typeof gl === 'function') && CONSTANT_PARAM_VALUES.has(pname);
}

function safeGetParameter(gl, pname) {
  if (!gl || typeof gl.getParameter !== 'function' || pname === undefined || pname === null) return undefined;
  const cacheable = isCacheableConstantParam(gl, pname);
  if (cacheable) {
    const perContext = CONSTANT_PARAM_CACHE.get(gl);
    if (perContext && perContext.has(pname)) return cloneConstantParamValue(perContext.get(pname));
  }
  let value;
  try {
    value = gl.getParameter(pname);
  } catch (err) {
    throw stateError(err, pname);
  }
  if (!cacheable || value === undefined) return value;
  const perContext = CONSTANT_PARAM_CACHE.get(gl) || new Map();
  perContext.set(pname, cloneConstantParamValue(value));
  CONSTANT_PARAM_CACHE.set(gl, perContext);
  return cloneConstantParamValue(perContext.get(pname));
}

export function readTrackedConstantParameter(gl, pname) {
  return safeGetParameter(gl, pname);
}

function toQuad(raw) {
  if (!raw || typeof raw.length !== 'number' || raw.length < 4) return null;
  return [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])];
}

function toRawQuad(raw) {
  if (!raw || typeof raw.length !== 'number' || raw.length < 4) return null;
  return [raw[0], raw[1], raw[2], raw[3]];
}

function normalizeBooleanParam(value) {
  if (value === undefined) return undefined;
  return Boolean(value);
}

function normalizeFiniteNumberParam(value) {
  if (value === undefined) return undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function normalizeBooleanQuad(raw) {
  const quad = toRawQuad(raw);
  if (!quad) return null;
  return [Boolean(quad[0]), Boolean(quad[1]), Boolean(quad[2]), Boolean(quad[3])];
}

function normalizeBinding(value) {
  return value === undefined ? null : value;
}

function createTrackerState() {
  return {
    seeded: false,
    tracked: false,
    hasGetParameter: false,
    hasIsEnabled: false,
    proxyViewport: false,
    proxyScissor: false,
    // Same-tick memo for proxied viewport reads (see markProxyViewportReadFresh).
    proxyViewportFresh: false,
    proxyViewportTickScheduled: false,
    proxyScissorFresh: false,
    proxyScissorTickScheduled: false,
    proxyScissorSigValid: false,
    proxyScissorSigMapping: null,
    proxyScissorSigNativeW: undefined,
    proxyScissorSigNativeH: undefined,
    proxyScissorWriteSeq: 0,
    proxyScissorModeCache: [
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, scissorBox: [0, 0, 0, 0] },
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, scissorBox: [0, 0, 0, 0] },
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, scissorBox: [0, 0, 0, 0] },
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, scissorBox: [0, 0, 0, 0] },
    ],
    proxyScissorModeCount: 0,
    proxyScissorModeCursor: 0,
    // Last applied mapping observed on the viewport proxy, stored as plain
    // fields so steady snapshots compare without allocating a signature object.
    proxyViewportSigValid: false,
    proxyViewportSigMapping: null,
    proxyViewportSigNativeW: undefined,
    proxyViewportSigNativeH: undefined,
    proxyBypassSeen: false,
    proxyBypassLastFlag: undefined,
    proxyViewportWriteSeq: 0,
    proxyViewportModeCache: [
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, viewport: [0, 0, 0, 0] },
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, viewport: [0, 0, 0, 0] },
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, viewport: [0, 0, 0, 0] },
      { mapping: null, nativeW: undefined, nativeH: undefined, writeSeq: -1, viewport: [0, 0, 0, 0] },
    ],
    proxyViewportModeCount: 0,
    proxyViewportModeCursor: 0,
    // Proxy methods whose gl.<method> property access is trapped (see
    // installProxyWriteTrap).
    proxyTraps: new Set(),
    drawFb: null,
    readFb: null,
    viewport: null,
    scissorBox: null,
    activeTex: undefined,
    textures: new Map(),
    renderbuffer: null,
    prog: undefined,
    vao: undefined,
    clearColor: null,
    caps: new Map(),
    blend: [undefined, undefined, undefined, undefined, undefined, undefined],
    pixelStore: new Map(),
    // Identity of the pixelStorei wrapper this tracker installed (null when
    // the method was not wrapped). Re-checked before tracked pixel-store
    // reads: a host replacement bypasses the mutator and would leave the
    // cache stale. `false` = unwrappable: reseed per read instead.
    pixelStoreiWrapped: undefined,
    depthMask: undefined,
    depthFunc: undefined,
    cullFaceMode: undefined,
    frontFace: undefined,
    colorMask: null,
    blendColor: null,
    originalGetParameter: undefined,
    installedWrappers: null,
    extraSeeded: false,
  };
}

const TRACKED_PIXEL_STORE_NAMES = Object.freeze([
  'UNPACK_FLIP_Y_WEBGL',
  'UNPACK_PREMULTIPLY_ALPHA_WEBGL',
  'UNPACK_ROW_LENGTH',
  'UNPACK_SKIP_ROWS',
  'UNPACK_SKIP_PIXELS',
  'UNPACK_ALIGNMENT',
]);

function readPixelStoreFromGL(state, gl) {
  const values = new Map();
  if (!state.hasGetParameter) return values;
  for (const name of TRACKED_PIXEL_STORE_NAMES) {
    const pname = enumOf(gl, name);
    let value;
    try {
      value = safeGetParameter(gl, pname);
    } catch {
      continue;
    }
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      values.set(pname, value);
    }
  }
  return values;
}

// Read every tracked field from the live context (one-time seed, or the
// per-snapshot fallback when the context cannot be wrapped).
function readStateFromGL(state, gl) {
  state.hasGetParameter = Boolean(gl && typeof gl.getParameter === 'function');
  state.hasIsEnabled = Boolean(gl && typeof gl.isEnabled === 'function');
  state.proxyViewport = false;
  state.proxyScissor = false;
  const texture0 = enumOf(gl, 'TEXTURE0');
  if (!state.hasGetParameter) {
    state.drawFb = null;
    state.readFb = null;
    state.viewport = null;
    state.scissorBox = null;
    state.activeTex = texture0;
    state.textures = new Map([[texture0, null]]);
    state.renderbuffer = null;
    state.prog = undefined;
    state.vao = undefined;
    state.clearColor = null;
    state.pixelStore = new Map();
    const caps = new Map();
    if (state.hasIsEnabled) {
      for (const name of TRACKED_CAP_NAMES) {
        caps.set(enumOf(gl, name), Boolean(callIf(gl, 'isEnabled', enumOf(gl, name))));
      }
    }
    state.caps = caps;
    state.blend = [undefined, undefined, undefined, undefined, undefined, undefined];
    state.pixelStore = readPixelStoreFromGL(state, gl);
    return;
  }

  const drawRaw = safeGetParameter(gl, enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING'));
  state.drawFb = drawRaw !== undefined
    ? drawRaw
    : safeGetParameter(gl, enumOf(gl, 'FRAMEBUFFER_BINDING'));
  state.readFb = safeGetParameter(gl, enumOf(gl, 'READ_FRAMEBUFFER_BINDING'));
  state.viewport = toQuad(safeGetParameter(gl, enumOf(gl, 'VIEWPORT')));
  state.scissorBox = toQuad(safeGetParameter(gl, enumOf(gl, 'SCISSOR_BOX')));

  const activeRaw = safeGetParameter(gl, enumOf(gl, 'ACTIVE_TEXTURE'));
  const activeTex = activeRaw === undefined || activeRaw === null ? texture0 : activeRaw;
  state.activeTex = activeTex;
  // GL has no query for an arbitrary unit's binding without selecting the
  // unit first; seed unit 0 and the caller's active unit once and restore the
  // caller's active unit exactly as the previous snapshot did. The restore is
  // in a finally so a throwing binding query never strands ACTIVE_TEXTURE on
  // a loop unit.
  let unit0Raw;
  let activeRawBinding;
  try {
    callIf(gl, 'activeTexture', texture0);
    unit0Raw = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
    if (activeTex !== texture0) {
      callIf(gl, 'activeTexture', activeTex);
      activeRawBinding = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
    }
  } finally {
    callIf(gl, 'activeTexture', activeTex);
  }
  const textures = new Map();
  textures.set(texture0, normalizeBinding(unit0Raw));
  if (activeTex !== texture0) textures.set(activeTex, normalizeBinding(activeRawBinding));
  state.textures = textures;

  state.clearColor = toQuad(safeGetParameter(gl, enumOf(gl, 'COLOR_CLEAR_VALUE')));
  const caps = new Map();
  if (state.hasIsEnabled) {
    for (const name of TRACKED_CAP_NAMES) {
      caps.set(enumOf(gl, name), Boolean(callIf(gl, 'isEnabled', enumOf(gl, name))));
    }
  }
  state.caps = caps;
  state.blend = [
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_SRC_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_DST_ALPHA')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_EQUATION_RGB')),
    safeGetParameter(gl, enumOf(gl, 'BLEND_EQUATION_ALPHA')),
  ];
  state.renderbuffer = normalizeBinding(safeGetParameter(gl, enumOf(gl, 'RENDERBUFFER_BINDING')));
  state.prog = safeGetParameter(gl, enumOf(gl, 'CURRENT_PROGRAM'));
  state.vao = safeGetParameter(gl, enumOf(gl, 'VERTEX_ARRAY_BINDING'));
  state.pixelStore = readPixelStoreFromGL(state, gl);
}

function setBlendFactors(state, srcRgb, dstRgb, srcAlpha, dstAlpha) {
  const blend = state.blend;
  blend[0] = srcRgb;
  blend[1] = dstRgb;
  blend[2] = srcAlpha;
  blend[3] = dstAlpha;
}

function setBlendEquation(state, rgb, alpha) {
  const blend = state.blend;
  blend[4] = rgb;
  blend[5] = alpha;
}

const EXTRA_TRACKED_PARAM_READS = Object.freeze([
  Object.freeze({ key: 'depthMask', name: 'DEPTH_WRITEMASK', quad: false, normalize: normalizeBooleanParam }),
  Object.freeze({ key: 'depthFunc', name: 'DEPTH_FUNC', quad: false, normalize: normalizeFiniteNumberParam }),
  Object.freeze({ key: 'cullFaceMode', name: 'CULL_FACE_MODE', quad: false, normalize: normalizeFiniteNumberParam }),
  Object.freeze({ key: 'frontFace', name: 'FRONT_FACE', quad: false, normalize: normalizeFiniteNumberParam }),
  Object.freeze({ key: 'colorMask', name: 'COLOR_WRITEMASK', quad: true, normalize: normalizeBooleanQuad }),
  Object.freeze({ key: 'blendColor', name: 'BLEND_COLOR', quad: true, normalize: toRawQuad }),
]);

function seedExtraParam(state, gl, entry) {
  try {
    state[entry.key] = entry.normalize(safeGetParameter(gl, enumOf(gl, entry.name)));
  } catch {
    state[entry.key] = entry.quad ? null : undefined;
  }
}

function readExtraTrackedParamsFromGL(state, gl) {
  state.extraSeeded = true;
  for (const entry of EXTRA_TRACKED_PARAM_READS) seedExtraParam(state, gl, entry);
}

const FULL_TRACK_SETTLERS = Object.freeze([
  'pixelStorei',
  'depthMask',
  'depthFunc',
  'cullFace',
  'frontFace',
  'colorMask',
  'blendColor',
  'clearColor',
  'bindFramebuffer',
  'deleteFramebuffer',
  'activeTexture',
  'bindTexture',
  'deleteTexture',
  'blendFunc',
  'blendFuncSeparate',
  'blendEquation',
  'blendEquationSeparate',
  'useProgram',
  'bindVertexArray',
  'deleteVertexArray',
  'bindRenderbuffer',
  'deleteRenderbuffer',
]);

function hasFullTrackCoverage(state) {
  if (!(state.installedWrappers instanceof Map)) return false;
  for (const name of FULL_TRACK_SETTLERS) {
    if (typeof state.installedWrappers.get(name) !== 'function') return false;
  }
  return true;
}

const STATE_MUTATORS = Object.freeze([
  ['bindFramebuffer', (state, gl, args) => {
    const target = args[0];
    const fb = args[1] === undefined ? null : args[1];
    if (target === enumOf(gl, 'FRAMEBUFFER')) {
      state.drawFb = fb;
      state.readFb = fb;
    } else if (target === enumOf(gl, 'DRAW_FRAMEBUFFER')) {
      state.drawFb = fb;
    } else if (target === enumOf(gl, 'READ_FRAMEBUFFER')) {
      state.readFb = fb;
    }
  }],
  ['viewport', (state, gl, args) => {
    if (args.length < 4) return;
    const x = Number(args[0]);
    const y = Number(args[1]);
    const w = Number(args[2]);
    const h = Number(args[3]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return;
    state.viewport = [x, y, w, h];
  }],
  ['scissor', (state, gl, args) => {
    if (args.length < 4) return;
    const x = Number(args[0]);
    const y = Number(args[1]);
    const w = Number(args[2]);
    const h = Number(args[3]);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
    state.scissorBox = [x, y, w, h];
  }],
  ['useProgram', (state, gl, args) => {
    state.prog = args[0] === undefined ? null : args[0];
  }],
  ['bindVertexArray', (state, gl, args) => {
    state.vao = args[0] === undefined ? null : args[0];
  }],
  ['bindRenderbuffer', (state, gl, args) => {
    state.renderbuffer = args[1] === undefined ? null : args[1];
  }],
  ['deleteRenderbuffer', (state, gl, args) => {
    const rb = args[0];
    if (rb && state.renderbuffer === rb) state.renderbuffer = null;
  }],
  ['activeTexture', (state, gl, args) => {
    const unit = args[0];
    if (typeof unit === 'number' && Number.isFinite(unit)) state.activeTex = unit;
  }],
  ['bindTexture', (state, gl, args) => {
    if (args[0] !== enumOf(gl, 'TEXTURE_2D')) return;
    const unit = state.activeTex === undefined ? enumOf(gl, 'TEXTURE0') : state.activeTex;
    state.textures.set(unit, args[1] === undefined ? null : args[1]);
  }],
  ['clearColor', (state, gl, args) => {
    if (args.length < 4) return;
    state.clearColor = [Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])];
  }],
  ['enable', (state, gl, args) => {
    if (!state.hasIsEnabled) return;
    state.caps.set(args[0], true);
  }],
  ['disable', (state, gl, args) => {
    if (!state.hasIsEnabled) return;
    state.caps.set(args[0], false);
  }],
  ['blendFunc', (state, gl, args) => {
    setBlendFactors(state, args[0], args[1], args[0], args[1]);
  }],
  ['blendFuncSeparate', (state, gl, args) => {
    setBlendFactors(state, args[0], args[1], args[2], args[3]);
  }],
  ['blendEquation', (state, gl, args) => {
    setBlendEquation(state, args[0], args[0]);
  }],
  ['blendEquationSeparate', (state, gl, args) => {
    setBlendEquation(state, args[0], args[1]);
  }],
  ['deleteFramebuffer', (state, gl, args) => {
    const fb = args[0];
    if (!fb) return;
    if (state.drawFb === fb) state.drawFb = null;
    if (state.readFb === fb) state.readFb = null;
  }],
  ['deleteProgram', (state, gl, args) => {
    const program = args[0];
    if (program && state.prog === program) state.prog = null;
  }],
  ['deleteTexture', (state, gl, args) => {
    const texture = args[0];
    if (!texture) return;
    for (const entry of state.textures) {
      if (entry[1] === texture) state.textures.set(entry[0], null);
    }
  }],
  ['deleteVertexArray', (state, gl, args) => {
    const vao = args[0];
    if (vao && state.vao === vao) state.vao = null;
  }],
  ['pixelStorei', (state, gl, args) => {
    const pname = args[0];
    const value = args[1];
    if (typeof pname !== 'number' || !Number.isFinite(pname)) return;
    if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      if (!(state.pixelStore instanceof Map)) state.pixelStore = new Map();
      state.pixelStore.set(pname, value);
    }
  }],
  ['depthMask', (state, gl, args) => {
    state.depthMask = Boolean(args[0]);
  }],
  ['depthFunc', (state, gl, args) => {
    state.depthFunc = args[0];
  }],
  ['cullFace', (state, gl, args) => {
    state.cullFaceMode = args[0];
  }],
  ['frontFace', (state, gl, args) => {
    state.frontFace = args[0];
  }],
  ['colorMask', (state, gl, args) => {
    if (args.length < 4) return;
    state.colorMask = [Boolean(args[0]), Boolean(args[1]), Boolean(args[2]), Boolean(args[3])];
  }],
  ['blendColor', (state, gl, args) => {
    if (args.length < 4) return;
    state.blendColor = [args[0], args[1], args[2], args[3]];
  }],
]);

const PROXY_FIELDS = Object.freeze([
  Object.freeze({
    flag: 'proxyViewport',
    method: 'viewport',
    marker: '__airViewportProxyState',
    pname: 'VIEWPORT',
    stateKey: 'viewport',
  }),
  Object.freeze({
    flag: 'proxyScissor',
    method: 'scissor',
    marker: '__airScissorProxyState',
    pname: 'SCISSOR_BOX',
    stateKey: 'scissorBox',
  }),
]);
const PROXY_VIEWPORT_FIELD = PROXY_FIELDS[0];
const PROXY_SCISSOR_FIELD = PROXY_FIELDS[1];
const PROXY_FIELD_BY_METHOD = new Map(PROXY_FIELDS.map((field) => [field.method, field]));
const STATE_MUTATOR_BY_NAME = new Map(STATE_MUTATORS);
// Wrapped mutators after which a proxied viewport/scissor read must re-query:
// the letterbox proxy only maps while the default framebuffer is bound, so a
// framebuffer binding change can flip the applied rect — and it is the usual
// prelude to an external transform write the unwrapped proxy hides from the
// tracker.
const PROXY_BINDING_MUTATORS = new Set(['bindFramebuffer', 'deleteFramebuffer']);

// Internal tracker reads of gl.viewport/gl.scissor run under this counter so
// the write traps below do not treat the tracker's own inspection as an
// external write (which would cost a getParameter on every read).
let internalProxyReads = 0;

// The tracker keeps the pre-installed transform proxy function object in place
// (boot's identity-guarded dispose and the gl-state-tracking contract pin it),
// so calls through the proxy cannot be wrapped. Property-access traps on
// gl.viewport/gl.scissor close that gap: every write path in JS — a direct
// proxied call, boot's withViewportProxyBypassed block (which only flips the
// proxy's internal bypass flag), or another module replacing the method
// reference — reads the property before invoking or assigning it. The getter
// returns the same function object (identity, name, length and markers
// preserved) and drops the proxied-viewport memo; the setter tracks the new
// method reference and drops it too. Descriptors stay configurable so boot's
// dispose/restore assignment keeps working.
function installProxyWriteTrap(gl, state, field) {
  if (!gl || state.proxyTraps.has(field.method)) return false;
  let descriptor;
  try {
    descriptor = Object.getOwnPropertyDescriptor(gl, field.method);
  } catch {
    return false;
  }
  if (descriptor && descriptor.configurable === false) return false;
  const priorGet = descriptor && typeof descriptor.get === 'function' ? descriptor.get : null;
  const priorSet = descriptor && typeof descriptor.set === 'function' ? descriptor.set : null;
  let current;
  internalProxyReads += 1;
  try {
    try {
      current = priorGet ? priorGet.call(gl) : gl[field.method];
    } catch {
      return false;
    }
  } finally {
    internalProxyReads -= 1;
  }
  if (typeof current !== 'function') return false;
  const invalidate = () => {
    if (internalProxyReads > 0) return;
    if (field === PROXY_VIEWPORT_FIELD) {
      dropProxyViewportMemo(state);
      observeProxyBypassFlag(gl, state, field, current);
    } else if (field === PROXY_SCISSOR_FIELD) {
      dropProxyScissorMemo(state);
      observeProxyBypassFlag(gl, state, field, current);
    }
  };
  const get = function trackedProxyAccess() {
    invalidate();
    if (priorGet) {
      try {
        current = priorGet.call(gl);
      } catch {
        // Keep the last readable value.
      }
    }
    return current;
  };
  const set = function trackedProxyAssign(value) {
    invalidate();
    current = value;
    if (priorSet) {
      try {
        priorSet.call(gl, value);
      } catch {
        // Best-effort delegation to the prior accessor.
      }
    }
  };
  try {
    Object.defineProperty(gl, field.method, {
      get,
      set,
      enumerable: descriptor ? descriptor.enumerable !== false : true,
      configurable: true,
    });
  } catch {
    return false;
  }
  state.proxyTraps.add(field.method);
  return true;
}

// A pre-installed transform wrapper (air-web-boot's M990 letterbox proxy) maps
// caller args before forwarding to GL, so the raw args are not the applied
// state. Boot marks its viewport/scissor wrappers and the context with the
// proxy state object; detect either marker (the scissor wrapper marker is
// best-effort, hence the state.wrappedScissor fallback).
function transformProxyInstalled(gl, field) {
  if (!gl) return false;
  internalProxyReads += 1;
  try {
    let fn;
    try {
      fn = gl[field.method];
    } catch {
      return false;
    }
    if (typeof fn !== 'function') return false;
    try {
      if (fn[field.marker]) return true;
    } catch {
      // Unreadable marker: fall through to the context marker check.
    }
    let marker;
    try {
      marker = gl[field.marker];
    } catch {
      marker = null;
    }
    if (!marker || typeof marker !== 'object') return false;
    try {
      return marker.wrappedScissor === fn || marker.wrapped === fn;
    } catch {
      return false;
    }
  } finally {
    internalProxyReads -= 1;
  }
}

function makeTrackedMutator(gl, state, original, update, invalidatesProxy) {
  return function trackedGLStateMutator() {
    const result = original.apply(gl, arguments);
    try {
      update(state, gl, arguments);
      if (invalidatesProxy) {
        dropProxyViewportMemo(state);
        dropProxyScissorMemo(state);
      }
    } catch {
      // Cache bookkeeping must never turn a successful GL call into a throw.
    }
    return result;
  };
}

function installStateWrappers(gl, state) {
  const installed = [];
  const installedWrappers = new Map();
  state.pixelStoreiWrapped = false;
  state.installedWrappers = null;
  const prevProxyViewport = state.proxyViewport;
  const prevProxyScissor = state.proxyScissor;
  state.proxyViewport = false;
  state.proxyScissor = false;
  dropProxyViewportMemo(state);
  try {
    for (const [name, update] of STATE_MUTATORS) {
      const proxyField = PROXY_FIELD_BY_METHOD.get(name);
      if (proxyField && transformProxyInstalled(gl, proxyField)) {
        // Leave the proxy function object (and its dispose marker) intact and
        // read the applied transform from GL per snapshot instead. Trap the
        // property so any write through or around the proxy drops the memo.
        state[proxyField.flag] = true;
        installProxyWriteTrap(gl, state, proxyField);
        continue;
      }
      let original;
      try {
        original = gl[name];
      } catch {
        continue;
      }
      if (typeof original !== 'function') continue;
      const wrapped = makeTrackedMutator(gl, state, original, update, PROXY_BINDING_MUTATORS.has(name));
      gl[name] = wrapped;
      if (gl[name] !== wrapped) throw new Error('GL state tracker wrapper was not installed');
      installed.push([name, original]);
      installedWrappers.set(name, wrapped);
      if (name === 'pixelStorei') state.pixelStoreiWrapped = wrapped;
    }
    state.installedWrappers = installedWrappers;
    return true;
  } catch {
    for (let i = installed.length - 1; i >= 0; i -= 1) {
      try {
        gl[installed[i][0]] = installed[i][1];
      } catch {
        // Best-effort rollback; snapshots still fall back to raw getParameter reads.
      }
    }
    state.proxyViewport = prevProxyViewport;
    state.proxyScissor = prevProxyScissor;
    state.pixelStoreiWrapped = false;
    state.installedWrappers = null;
    return false;
  }
}

function queryQuad(gl, key) {
  return toQuad(safeGetParameter(gl, enumOf(gl, key)));
}

// The proxy was restored (boot dispose) and the raw method is back: read the
// applied value once, then wrap the raw method so later snapshots are query-free
// again. Returns false (keep querying per snapshot) when wrapping is impossible.
function tryAdoptTransform(gl, state, field) {
  if (!state.hasGetParameter || !gl) return false;
  internalProxyReads += 1;
  try {
    let original;
    try {
      original = gl[field.method];
    } catch {
      return false;
    }
    if (typeof original !== 'function') return false;
    const update = STATE_MUTATOR_BY_NAME.get(field.method);
    if (!update) return false;
    const value = queryQuad(gl, field.pname);
    const wrapped = makeTrackedMutator(gl, state, original, update);
    try {
      gl[field.method] = wrapped;
      if (gl[field.method] !== wrapped) {
        gl[field.method] = original;
        return false;
      }
    } catch {
      try {
        if (gl[field.method] === wrapped) gl[field.method] = original;
      } catch {
        // Best-effort rollback; snapshots keep querying this field.
      }
      return false;
    }
    state[field.stateKey] = value;
    state[field.flag] = false;
    return true;
  } finally {
    internalProxyReads -= 1;
  }
}

// Bounded (<=4) cache of confirmed applied viewport quads keyed by the proxy's
// observable mapping signature (mapping, nativeW, nativeH) and validated by
// writeSeq. Only enabled once the proxy's `bypass` boolean has been observed
// toggling (withViewportProxyBypassed): toggling `bypass` only changes how
// FUTURE gl.viewport calls are mapped — it never writes the applied GL viewport
// itself. writeSeq advances on every external write-trap hit, FBO binding
// mutator and microtask boundary (i.e. whenever dropProxyViewportMemo runs), so
// an unchanged writeSeq proves no intervening write could have bypassed the
// tracker. FBO binding changes and gl.viewport property accesses both call
// dropProxyViewportMemo synchronously, which is what advances writeSeq; the
// existing microtask tick (proxyViewportFresh) remains the conservative bound
// for raw method references captured before the tracker seeded, so cached hits
// are only served while the tick memo is fresh. When `bypass` never toggles,
// snapshots keep their per-snapshot query behavior.
function applyCachedViewportQuad(state, quad) {
  const target = state.viewport;
  if (Array.isArray(target) && target.length === 4) {
    target[0] = quad[0];
    target[1] = quad[1];
    target[2] = quad[2];
    target[3] = quad[3];
  } else {
    state.viewport = [quad[0], quad[1], quad[2], quad[3]];
  }
}

// The proxy rebuilds its `mapping` object on every mapped viewport/scissor call
// (boot's refreshLetterboxMapping returns a fresh object), so slot identity must
// compare the mapping's field values, and stored slots keep a snapshot copy so a
// later in-place mutation of the live mapping object cannot alias the cache.
function snapshotMappingValue(value, depth) {
  if (value === null || typeof value !== 'object') return value;
  if (depth <= 0) return value;
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = snapshotMappingValue(value[i], depth - 1);
    return out;
  }
  const out = {};
  const keys = Object.keys(value);
  for (let i = 0; i < keys.length; i += 1) out[keys[i]] = snapshotMappingValue(value[keys[i]], depth - 1);
  return out;
}

function sameMappingValues(a, b) {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a !== 'object' || typeof b !== 'object') return false;
  const aArray = Array.isArray(a);
  if (aArray !== Array.isArray(b)) return false;
  if (aArray) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!sameMappingValues(a[i], b[i])) return false;
    }
    return true;
  }
  const aKeys = Object.keys(a);
  const bKeys = Object.keys(b);
  if (aKeys.length !== bKeys.length) return false;
  for (let i = 0; i < aKeys.length; i += 1) {
    const key = aKeys[i];
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!sameMappingValues(a[key], b[key])) return false;
  }
  return true;
}

function findProxyViewportModeSlot(state, mapping, nativeW, nativeH, create) {
  const cache = state.proxyViewportModeCache;
  for (let i = 0; i < state.proxyViewportModeCount; i += 1) {
    const entry = cache[i];
    if (sameMappingValues(entry.mapping, mapping) && entry.nativeW === nativeW && entry.nativeH === nativeH) {
      return entry;
    }
  }
  if (!create) return null;
  if (state.proxyViewportModeCount < cache.length) {
    const entry = cache[state.proxyViewportModeCount];
    state.proxyViewportModeCount += 1;
    return entry;
  }
  const entry = cache[state.proxyViewportModeCursor];
  state.proxyViewportModeCursor = (state.proxyViewportModeCursor + 1) % cache.length;
  return entry;
}

function storeProxyViewportModeEntry(state, mapping, nativeW, nativeH, quad) {
  if (!quad) return;
  const entry = findProxyViewportModeSlot(state, mapping, nativeW, nativeH, true);
  if (!entry) return;
  const seq = state.proxyViewportWriteSeq;
  const cache = state.proxyViewportModeCache;
  for (let i = 0; i < state.proxyViewportModeCount; i += 1) {
    const other = cache[i];
    if (other !== entry && other.writeSeq === seq) other.writeSeq = -1;
  }
  entry.mapping = snapshotMappingValue(mapping, 2);
  entry.nativeW = nativeW;
  entry.nativeH = nativeH;
  entry.writeSeq = seq;
  entry.viewport[0] = quad[0];
  entry.viewport[1] = quad[1];
  entry.viewport[2] = quad[2];
  entry.viewport[3] = quad[3];
}

// A confirmed quad is served only when its writeSeq is unchanged AND its
// snapshotted mapping values, nativeW and nativeH all match the observable
// signature: any mismatch falls back to a native query (fail-safe), so a raw
// write followed by a mapping refresh can never return a stale cached quad.
function findFreshProxyViewportEntry(state, mapping, nativeW, nativeH, writeSeq) {
  const cache = state.proxyViewportModeCache;
  for (let i = 0; i < state.proxyViewportModeCount; i += 1) {
    const entry = cache[i];
    if (entry.writeSeq !== writeSeq) continue;
    if (sameMappingValues(entry.mapping, mapping) && entry.nativeW === nativeW && entry.nativeH === nativeH) return entry;
  }
  return null;
}

function refreshProxiedViewportFromModeCache(gl, state, observableHint) {
  const observable = observableHint === undefined ? readProxyViewportSignature(gl) : observableHint;
  if (!observable) return false;
  noteProxyBypassObservation(state);
  const mapping = proxyViewportSigScratch.mapping;
  const nativeW = proxyViewportSigScratch.nativeW;
  const nativeH = proxyViewportSigScratch.nativeH;
  const writeSeq = state.proxyViewportWriteSeq;
  const cached = state.proxyViewportFresh
    ? findFreshProxyViewportEntry(state, mapping, nativeW, nativeH, writeSeq)
    : null;
  if (cached) {
    applyCachedViewportQuad(state, cached.viewport);
    return true;
  }
  const quad = queryQuad(gl, PROXY_VIEWPORT_FIELD.pname);
  state.viewport = quad;
  storeProxyViewportModeEntry(state, mapping, nativeW, nativeH, quad);
  markProxyViewportReadFresh(state);
  return true;
}

// Scissor twin of the bounded viewport mode cache: keyed by the proxy's
// observable mapping signature (mapping, nativeW, nativeH) and validated by
// proxyScissorWriteSeq, served only while the same-tick memo is fresh and only
// once `bypass` has been observed toggling. Untoggled or non-observable proxies
// keep per-snapshot query behavior, matching VIEWPORT.
function applyCachedScissorQuad(state, quad) {
  const target = state.scissorBox;
  if (Array.isArray(target) && target.length === 4) {
    target[0] = quad[0];
    target[1] = quad[1];
    target[2] = quad[2];
    target[3] = quad[3];
  } else {
    state.scissorBox = [quad[0], quad[1], quad[2], quad[3]];
  }
}

function findProxyScissorModeSlot(state, mapping, nativeW, nativeH, create) {
  const cache = state.proxyScissorModeCache;
  for (let i = 0; i < state.proxyScissorModeCount; i += 1) {
    const entry = cache[i];
    if (sameMappingValues(entry.mapping, mapping) && entry.nativeW === nativeW && entry.nativeH === nativeH) {
      return entry;
    }
  }
  if (!create) return null;
  if (state.proxyScissorModeCount < cache.length) {
    const entry = cache[state.proxyScissorModeCount];
    state.proxyScissorModeCount += 1;
    return entry;
  }
  const entry = cache[state.proxyScissorModeCursor];
  state.proxyScissorModeCursor = (state.proxyScissorModeCursor + 1) % cache.length;
  return entry;
}

function storeProxyScissorModeEntry(state, mapping, nativeW, nativeH, quad) {
  if (!quad) return;
  const entry = findProxyScissorModeSlot(state, mapping, nativeW, nativeH, true);
  if (!entry) return;
  const seq = state.proxyScissorWriteSeq;
  const cache = state.proxyScissorModeCache;
  for (let i = 0; i < state.proxyScissorModeCount; i += 1) {
    const other = cache[i];
    if (other !== entry && other.writeSeq === seq) other.writeSeq = -1;
  }
  entry.mapping = snapshotMappingValue(mapping, 2);
  entry.nativeW = nativeW;
  entry.nativeH = nativeH;
  entry.writeSeq = seq;
  entry.scissorBox[0] = quad[0];
  entry.scissorBox[1] = quad[1];
  entry.scissorBox[2] = quad[2];
  entry.scissorBox[3] = quad[3];
}

// Twin of findFreshProxyViewportEntry: a confirmed scissor box is served only
// when writeSeq and the snapshotted mapping values / native size all match;
// any mismatch falls back to a native query (fail-safe).
function findFreshProxyScissorEntry(state, mapping, nativeW, nativeH, writeSeq) {
  const cache = state.proxyScissorModeCache;
  for (let i = 0; i < state.proxyScissorModeCount; i += 1) {
    const entry = cache[i];
    if (entry.writeSeq !== writeSeq) continue;
    if (sameMappingValues(entry.mapping, mapping) && entry.nativeW === nativeW && entry.nativeH === nativeH) return entry;
  }
  return null;
}

function refreshProxiedScissorFromModeCache(gl, state, observableHint) {
  const observable = observableHint === undefined ? readProxyScissorSignature(gl) : observableHint;
  if (!observable) return false;
  noteProxyScissorBypassObservation(state);
  const mapping = proxyScissorSigScratch.mapping;
  const nativeW = proxyScissorSigScratch.nativeW;
  const nativeH = proxyScissorSigScratch.nativeH;
  const writeSeq = state.proxyScissorWriteSeq;
  const cached = state.proxyScissorFresh
    ? findFreshProxyScissorEntry(state, mapping, nativeW, nativeH, writeSeq)
    : null;
  if (cached) {
    applyCachedScissorQuad(state, cached.scissorBox);
    return true;
  }
  const quad = queryQuad(gl, PROXY_SCISSOR_FIELD.pname);
  state.scissorBox = quad;
  storeProxyScissorModeEntry(state, mapping, nativeW, nativeH, quad);
  markProxyScissorReadFresh(state);
  return true;
}

function refreshProxiedTransform(gl, state, field) {
  if (!state[field.flag]) return;
  if (!transformProxyInstalled(gl, field) && tryAdoptTransform(gl, state, field)) return;
  if (state.proxyBypassSeen) {
    if (field === PROXY_VIEWPORT_FIELD && refreshProxiedViewportFromModeCache(gl, state)) return;
    if (field === PROXY_SCISSOR_FIELD && refreshProxiedScissorFromModeCache(gl, state)) return;
  }
  state[field.stateKey] = queryQuad(gl, field.pname);
}

function markProxyScissorReadFresh(state) {
  state.proxyScissorFresh = true;
  if (state.proxyScissorTickScheduled) return;
  state.proxyScissorTickScheduled = true;
  try {
    Promise.resolve().then(() => {
      state.proxyScissorTickScheduled = false;
      state.proxyScissorFresh = false;
    });
  } catch {
    state.proxyScissorTickScheduled = false;
    state.proxyScissorFresh = false;
  }
}

// Same-tick memo for proxied viewport reads. The memo is dropped
// synchronously by the property-access traps installed on gl.viewport/
// gl.scissor (any write path) and by every wrapped framebuffer-binding
// mutator (the proxy's mapping decision depends on the bound framebuffer);
// the microtask tick remains as a conservative bound for writes made through
// a raw method reference captured before the tracker seeded.
function markProxyViewportReadFresh(state) {
  state.proxyViewportFresh = true;
  if (state.proxyViewportTickScheduled) return;
  state.proxyViewportTickScheduled = true;
  try {
    Promise.resolve().then(() => {
      state.proxyViewportTickScheduled = false;
      state.proxyViewportFresh = false;
    });
  } catch {
    state.proxyViewportTickScheduled = false;
    state.proxyViewportFresh = false;
  }
}

// Cheap (no getParameter) observable of the proxy's applied mapping: boot's
// letterbox proxy replaces `mapping` on every mapped call and stores the
// native size, so an identity change proves the applied rect moved and the
// memo must be dropped before the read. Proxies without a `mapping` field are
// not observable and rely on the tick memo alone. The observed fields land in
// a module-level scratch record and are compared/copied as primitives into the
// tracker state, so steady proxy snapshots allocate no signature object.
const proxyViewportSigScratch = { mapping: null, nativeW: undefined, nativeH: undefined, bypass: undefined, hasBypassFlag: false };
const proxyScissorSigScratch = { mapping: null, nativeW: undefined, nativeH: undefined, bypass: undefined, hasBypassFlag: false };

function readProxySignatureInto(gl, field, scratch) {
  if (!gl) return false;
  internalProxyReads += 1;
  scratch.bypass = undefined;
  scratch.hasBypassFlag = false;
  try {
    let fn;
    try {
      fn = gl[field.method];
    } catch {
      fn = null;
    }
    const marker = readProxyMarkerForField(gl, field, fn);
    if (!marker) return false;
    try {
      scratch.bypass = marker.bypass;
      scratch.hasBypassFlag = typeof marker.bypass === 'boolean';
      if (!('mapping' in marker)) return false;
      scratch.mapping = marker.mapping;
      scratch.nativeW = marker.nativeW;
      scratch.nativeH = marker.nativeH;
      return true;
    } catch {
      return false;
    }
  } finally {
    internalProxyReads -= 1;
  }
}

function readProxyViewportSignature(gl) {
  return readProxySignatureInto(gl, PROXY_VIEWPORT_FIELD, proxyViewportSigScratch);
}

function readProxyScissorSignature(gl) {
  return readProxySignatureInto(gl, PROXY_SCISSOR_FIELD, proxyScissorSigScratch);
}

function storeProxyViewportSignature(state) {
  state.proxyViewportSigValid = true;
  state.proxyViewportSigMapping = proxyViewportSigScratch.mapping;
  state.proxyViewportSigNativeW = proxyViewportSigScratch.nativeW;
  state.proxyViewportSigNativeH = proxyViewportSigScratch.nativeH;
}

function clearProxyViewportSignature(state) {
  state.proxyViewportSigValid = false;
  state.proxyViewportSigMapping = null;
}

function storeProxyScissorSignature(state) {
  state.proxyScissorSigValid = true;
  state.proxyScissorSigMapping = proxyScissorSigScratch.mapping;
  state.proxyScissorSigNativeW = proxyScissorSigScratch.nativeW;
  state.proxyScissorSigNativeH = proxyScissorSigScratch.nativeH;
}

function clearProxyScissorSignature(state) {
  state.proxyScissorSigValid = false;
  state.proxyScissorSigMapping = null;
}

function dropProxyViewportMemo(state) {
  state.proxyViewportFresh = false;
  state.proxyViewportSigValid = false;
  state.proxyViewportSigMapping = null;
  state.proxyViewportWriteSeq += 1;
}

function dropProxyScissorMemo(state) {
  state.proxyScissorFresh = false;
  state.proxyScissorSigValid = false;
  state.proxyScissorSigMapping = null;
  state.proxyScissorWriteSeq += 1;
}

function readProxyMarkerForField(gl, field, fnHint) {
  if (!gl) return null;
  let marker = null;
  try {
    if (typeof fnHint === 'function') marker = fnHint[field.marker];
  } catch {
    marker = null;
  }
  if (!marker || typeof marker !== 'object') {
    try {
      marker = gl[field.marker];
    } catch {
      marker = null;
    }
  }
  return marker && typeof marker === 'object' ? marker : null;
}

function readViewportProxyMarker(gl, fnHint) {
  return readProxyMarkerForField(gl, PROXY_VIEWPORT_FIELD, fnHint);
}

function recordBypassFlag(state, bypass) {
  if (typeof bypass !== 'boolean') return;
  if (state.proxyBypassLastFlag === undefined) {
    state.proxyBypassLastFlag = bypass;
  } else if (state.proxyBypassLastFlag !== bypass) {
    state.proxyBypassLastFlag = bypass;
    state.proxyBypassSeen = true;
  }
}

function noteProxyBypassObservation(state) {
  if (!proxyViewportSigScratch.hasBypassFlag) return;
  recordBypassFlag(state, proxyViewportSigScratch.bypass);
}

function observeProxyBypassFlag(gl, state, field, fnHint) {
  try {
    const marker = readProxyMarkerForField(gl, field, fnHint);
    if (!marker) return;
    recordBypassFlag(state, marker.bypass);
  } catch {
    // Best-effort observation only.
  }
}

function noteProxyScissorBypassObservation(state) {
  if (!proxyScissorSigScratch.hasBypassFlag) return;
  recordBypassFlag(state, proxyScissorSigScratch.bypass);
}

function sameProxyViewportSignature(state) {
  return state.proxyViewportSigValid
    && state.proxyViewportSigMapping === proxyViewportSigScratch.mapping
    && state.proxyViewportSigNativeW === proxyViewportSigScratch.nativeW
    && state.proxyViewportSigNativeH === proxyViewportSigScratch.nativeH;
}

function sameProxyScissorSignature(state) {
  return state.proxyScissorSigValid
    && state.proxyScissorSigMapping === proxyScissorSigScratch.mapping
    && state.proxyScissorSigNativeW === proxyScissorSigScratch.nativeW
    && state.proxyScissorSigNativeH === proxyScissorSigScratch.nativeH;
}

function refreshProxiedViewportForRead(gl, state) {
  if (!transformProxyInstalled(gl, PROXY_VIEWPORT_FIELD)) {
    if (tryAdoptTransform(gl, state, PROXY_VIEWPORT_FIELD)) return;
    state.viewport = queryQuad(gl, PROXY_VIEWPORT_FIELD.pname);
    clearProxyViewportSignature(state);
    return;
  }
  const observable = readProxyViewportSignature(gl);
  noteProxyBypassObservation(state);
  if (state.proxyBypassSeen && observable) {
    if (refreshProxiedViewportFromModeCache(gl, state, observable)) {
      storeProxyViewportSignature(state);
      return;
    }
  }
  if (state.proxyViewportFresh) {
    if (!observable || sameProxyViewportSignature(state)) return;
  }
  state.viewport = queryQuad(gl, PROXY_VIEWPORT_FIELD.pname);
  if (observable) {
    storeProxyViewportSignature(state);
    if (state.proxyBypassSeen) {
      storeProxyViewportModeEntry(
        state,
        proxyViewportSigScratch.mapping,
        proxyViewportSigScratch.nativeW,
        proxyViewportSigScratch.nativeH,
        state.viewport,
      );
    }
  } else clearProxyViewportSignature(state);
  markProxyViewportReadFresh(state);
}

function refreshProxiedScissorForRead(gl, state) {
  if (!transformProxyInstalled(gl, PROXY_SCISSOR_FIELD)) {
    if (tryAdoptTransform(gl, state, PROXY_SCISSOR_FIELD)) return;
    state.scissorBox = queryQuad(gl, PROXY_SCISSOR_FIELD.pname);
    clearProxyScissorSignature(state);
    return;
  }
  const observable = readProxyScissorSignature(gl);
  noteProxyScissorBypassObservation(state);
  if (state.proxyBypassSeen && observable) {
    if (refreshProxiedScissorFromModeCache(gl, state, observable)) {
      storeProxyScissorSignature(state);
      return;
    }
  }
  if (state.proxyScissorFresh) {
    if (!observable || sameProxyScissorSignature(state)) return;
  }
  state.scissorBox = queryQuad(gl, PROXY_SCISSOR_FIELD.pname);
  if (observable) {
    storeProxyScissorSignature(state);
    if (state.proxyBypassSeen) {
      storeProxyScissorModeEntry(
        state,
        proxyScissorSigScratch.mapping,
        proxyScissorSigScratch.nativeW,
        proxyScissorSigScratch.nativeH,
        state.scissorBox,
      );
    }
  } else clearProxyScissorSignature(state);
  markProxyScissorReadFresh(state);
}

const TRACKERS = new WeakMap();
const TRACKER_BRIDGE_SYMBOL = Symbol.for('air.gl-state-tracker.bridge');

// Non-enumerable symbol bridge so modules whose import allowlist is frozen
// (air-render/batch.mjs) can consult the tracker without importing this module.
function installTrackerBridge(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return;
  try {
    if (gl[TRACKER_BRIDGE_SYMBOL]) return;
    Object.defineProperty(gl, TRACKER_BRIDGE_SYMBOL, {
      value: Object.freeze({
        isFullyTracked: () => isFullyTrackedContext(gl),
        readCached: (pname) => readCachedTrackedParameter(gl, pname),
      }),
      enumerable: false,
      configurable: true,
      writable: false,
    });
  } catch {
    // Non-extensible context: batch keeps the raw-query fallback.
  }
}

function getTracker(gl) {
  let tracker = TRACKERS.get(gl);
  if (!tracker) {
    tracker = { state: createTrackerState() };
    TRACKERS.set(gl, tracker);
  }
  return tracker;
}

// Ensure the cache holds the live state for this snapshot. First call seeds and
// installs the mutator wrappers; unwrappable contexts refresh via getParameter.
function ensureState(gl) {
  const tracker = getTracker(gl);
  const state = tracker.state;
  if (!state.seeded) {
    try {
      state.originalGetParameter = gl && typeof gl.getParameter === 'function' ? gl.getParameter : undefined;
    } catch {
      state.originalGetParameter = undefined;
    }
    readStateFromGL(state, gl);
    state.seeded = true;
    state.tracked = state.hasGetParameter ? installStateWrappers(gl, state) : false;
    if (state.tracked && !state.extraSeeded && hasFullTrackCoverage(state)) {
      readExtraTrackedParamsFromGL(state, gl);
    }
    installTrackerBridge(gl);
  } else if (!state.tracked) {
    readStateFromGL(state, gl);
  }
  return state;
}

// One-time query for a texture unit the cache has not observed yet. Switching
// to the unit is restored immediately (finally) so the physical ACTIVE_TEXTURE
// is unchanged when the snapshot returns.
function bindingForUnit(gl, state, unit) {
  if (state.textures.has(unit)) return state.textures.get(unit);
  if (!state.hasGetParameter) return null;
  const texture0 = enumOf(gl, 'TEXTURE0');
  const restoreActive = state.activeTex === undefined ? texture0 : state.activeTex;
  let value = null;
  try {
    callIf(gl, 'activeTexture', unit);
    value = normalizeBinding(safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D')));
  } finally {
    callIf(gl, 'activeTexture', restoreActive);
    state.activeTex = restoreActive;
  }
  state.textures.set(unit, value);
  return value;
}

function capsFor(state, gl, names, present) {
  const caps = {};
  if (!present) return caps;
  for (const name of names) {
    caps[name] = state.caps.get(enumOf(gl, name)) === true;
  }
  return caps;
}

function baseSnapshotFields(gl, state) {
  for (const field of PROXY_FIELDS) refreshProxiedTransform(gl, state, field);
  if (state.proxyViewport || state.proxyScissor) {
    if (state.proxyViewport) {
      const observable = readProxyViewportSignature(gl);
      noteProxyBypassObservation(state);
      if (observable) storeProxyViewportSignature(state);
      else clearProxyViewportSignature(state);
      markProxyViewportReadFresh(state);
    }
    if (state.proxyScissor) {
      const observable = readProxyScissorSignature(gl);
      noteProxyScissorBypassObservation(state);
      if (observable) storeProxyScissorSignature(state);
      else clearProxyScissorSignature(state);
      markProxyScissorReadFresh(state);
    }
  }
  const texture0 = enumOf(gl, 'TEXTURE0');
  const activeTex = state.activeTex === undefined ? texture0 : state.activeTex;
  const unit0Binding = bindingForUnit(gl, state, texture0);
  let activeBinding = null;
  if (activeTex !== texture0) activeBinding = bindingForUnit(gl, state, activeTex);
  return {
    viewport: state.viewport ? state.viewport.slice() : null,
    scissorBox: state.scissorBox ? state.scissorBox.slice() : null,
    activeTex,
    unit0Binding,
    activeBinding,
    clearColor: state.clearColor ? state.clearColor.slice() : null,
    blend: state.blend.slice(),
  };
}

/**
 * Snapshot shape consumed by composite-pipeline's restoreGLState(): 4 caps
 * plus `hasStateQuery`; matches the former per-call getParameter snapshot.
 */
export function snapshotPipelineGLState(gl) {
  const state = ensureState(gl);
  const base = baseSnapshotFields(gl, state);
  const hasStateQuery = Boolean(gl && typeof gl.getParameter === 'function');
  if (!hasStateQuery) {
    return {
      hasStateQuery,
      drawFb: null,
      readFb: null,
      viewport: null,
      scissorBox: null,
      activeTex: base.activeTex,
      unit0Binding: null,
      activeBinding: null,
      prog: null,
      vao: undefined,
      clearColor: null,
      caps: state.hasIsEnabled && typeof gl.isEnabled === 'function'
        ? capsFor(state, gl, COMPOSITE_CAP_NAMES, true)
        : {},
      blend: [undefined, undefined, undefined, undefined, undefined, undefined],
    };
  }
  const drawFb = state.drawFb !== undefined ? state.drawFb : null;
  const readFb = state.readFb !== undefined ? state.readFb : drawFb;
  return {
    hasStateQuery,
    drawFb,
    readFb,
    viewport: base.viewport,
    scissorBox: base.scissorBox,
    activeTex: base.activeTex,
    unit0Binding: base.unit0Binding,
    activeBinding: base.activeBinding,
    prog: state.prog || null,
    vao: state.vao,
    clearColor: base.clearColor,
    caps: capsFor(state, gl, COMPOSITE_CAP_NAMES, state.hasIsEnabled),
    blend: base.blend,
  };
}

/**
 * Snapshot shape consumed by group-layer's restoreState(): 5 caps (adds
 * CULL_FACE) without the composite pipeline's `hasStateQuery` flag.
 */
export function snapshotLayerCompositorGLState(gl) {
  const state = ensureState(gl);
  const base = baseSnapshotFields(gl, state);
  const drawFb = state.drawFb === undefined ? null : state.drawFb;
  const readFb = state.readFb === undefined ? drawFb : state.readFb;
  const caps = {};
  for (const name of GROUP_CAP_NAMES) {
    caps[name] = state.hasIsEnabled ? state.caps.get(enumOf(gl, name)) === true : undefined;
  }
  return {
    drawFb,
    readFb,
    viewport: base.viewport,
    scissorBox: base.scissorBox,
    activeTex: base.activeTex,
    unit0Binding: base.unit0Binding,
    activeBinding: base.activeBinding,
    prog: state.prog === undefined ? null : state.prog,
    vao: state.vao === undefined ? null : state.vao,
    clearColor: base.clearColor,
    caps,
    blend: base.blend,
  };
}

export function readTrackedViewport(gl) {
  const state = ensureState(gl);
  if (state.proxyViewport) refreshProxiedViewportForRead(gl, state);
  return state.viewport ? state.viewport.slice() : null;
}

export function readTrackedDrawFramebuffer(gl) {
  const state = ensureState(gl);
  return state.drawFb;
}

export function readTrackedReadFramebuffer(gl) {
  const state = ensureState(gl);
  return state.readFb;
}

export function readTrackedClearColor(gl) {
  const state = ensureState(gl);
  return state.clearColor ? state.clearColor.slice() : null;
}

export function readTrackedCapEnabled(gl, capName) {
  const state = ensureState(gl);
  if (!state.hasIsEnabled) return false;
  return state.caps.get(enumOf(gl, capName)) === true;
}

export function readTrackedCurrentProgram(gl) {
  const state = ensureState(gl);
  return state.prog;
}

export function readTrackedActiveTexture(gl) {
  const state = ensureState(gl);
  return state.activeTex === undefined ? enumOf(gl, 'TEXTURE0') : state.activeTex;
}

export function readTrackedBlend(gl) {
  const state = ensureState(gl);
  return Array.isArray(state.blend) ? state.blend.slice() : [undefined, undefined, undefined, undefined, undefined, undefined];
}

export function readTrackedVao(gl) {
  const state = ensureState(gl);
  return state.vao === undefined ? null : state.vao;
}

export function readTrackedScissorBox(gl) {
  const state = ensureState(gl);
  if (state.proxyScissor) refreshProxiedScissorForRead(gl, state);
  return state.scissorBox ? state.scissorBox.slice() : null;
}

export function readTrackedTextureBinding(gl, unit) {
  const state = ensureState(gl);
  return bindingForUnit(gl, state, unit);
}

export function readTrackedRenderbuffer(gl) {
  const state = ensureState(gl);
  return state.renderbuffer === undefined ? null : state.renderbuffer;
}

function hasUnwrappedSetterSurface(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return false;
  try {
    if (typeof gl.getParameter !== 'function') return false;
    for (const name of FULL_TRACK_SETTLERS) {
      if (typeof gl[name] !== 'function') return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * True only when every setter feeding the cached parameter mirror below is
 * still the exact wrapper this tracker installed and getParameter was not
 * replaced after seeding. Prechecks the method surface before seeding so bare
 * or partial mock contexts never get seeded/wrapped just to answer false.
 */
export function isFullyTrackedContext(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return false;
  const existing = TRACKERS.get(gl);
  if (existing && existing.state.seeded && !existing.state.tracked) return false;
  if (!hasUnwrappedSetterSurface(gl)) return false;
  const state = ensureState(gl);
  if (!state.tracked || !state.hasGetParameter || !state.extraSeeded) return false;
  if (!state.installedWrappers || !(state.installedWrappers instanceof Map)) return false;
  if (!hasFullTrackCoverage(state)) return false;
  try {
    if (typeof state.originalGetParameter !== 'function' || gl.getParameter !== state.originalGetParameter) {
      return false;
    }
    if (!state.pixelStoreiWrapped || gl.pixelStorei !== state.pixelStoreiWrapped) {
      return false;
    }
    for (const name of FULL_TRACK_SETTLERS) {
      if (gl[name] !== state.installedWrappers.get(name)) return false;
    }
  } catch {
    return false;
  }
  return true;
}

function cloneCachedValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof value.slice === 'function') return value.slice();
  if (ArrayBuffer.isView(value)) return Array.from(value);
  return value;
}

function cachedBlendSlot(state, index) {
  if (!Array.isArray(state.blend) || state.blend[index] === undefined) return { hit: false };
  return { hit: true, value: state.blend[index] };
}

/**
 * Pure cache lookup for a parameter tracked by this module: never queries GL
 * and never seeds an unseeded context. Arrays/typed arrays come back as fresh
 * copies. Callers use isFullyTrackedContext first to guarantee cache currency.
 */
export function readCachedTrackedParameter(gl, pname) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) return { hit: false };
  const tracker = TRACKERS.get(gl);
  if (!tracker || !tracker.state.seeded) return { hit: false };
  const state = tracker.state;
  if (pname === undefined || pname === null) return { hit: false };
  if (state.pixelStore instanceof Map && state.pixelStore.has(pname)) {
    return { hit: true, value: state.pixelStore.get(pname) };
  }
  if (pname === enumOf(gl, 'DEPTH_WRITEMASK')) {
    return state.depthMask === undefined ? { hit: false } : { hit: true, value: state.depthMask };
  }
  if (pname === enumOf(gl, 'DEPTH_FUNC')) {
    return state.depthFunc === undefined ? { hit: false } : { hit: true, value: state.depthFunc };
  }
  if (pname === enumOf(gl, 'CULL_FACE_MODE')) {
    return state.cullFaceMode === undefined ? { hit: false } : { hit: true, value: state.cullFaceMode };
  }
  if (pname === enumOf(gl, 'FRONT_FACE')) {
    return state.frontFace === undefined ? { hit: false } : { hit: true, value: state.frontFace };
  }
  if (pname === enumOf(gl, 'COLOR_WRITEMASK')) {
    return Array.isArray(state.colorMask) ? { hit: true, value: state.colorMask.slice() } : { hit: false };
  }
  if (pname === enumOf(gl, 'BLEND_COLOR')) {
    return Array.isArray(state.blendColor) ? { hit: true, value: state.blendColor.slice() } : { hit: false };
  }
  if (pname === enumOf(gl, 'COLOR_CLEAR_VALUE')) {
    return Array.isArray(state.clearColor) ? { hit: true, value: state.clearColor.slice() } : { hit: false };
  }
  if (pname === enumOf(gl, 'DRAW_FRAMEBUFFER_BINDING') || pname === enumOf(gl, 'FRAMEBUFFER_BINDING')) {
    return state.drawFb !== undefined ? { hit: true, value: state.drawFb } : { hit: false };
  }
  if (pname === enumOf(gl, 'READ_FRAMEBUFFER_BINDING')) {
    return state.readFb !== undefined ? { hit: true, value: state.readFb } : { hit: false };
  }
  if (pname === enumOf(gl, 'ACTIVE_TEXTURE')) {
    return state.activeTex !== undefined ? { hit: true, value: state.activeTex } : { hit: false };
  }
  if (pname === enumOf(gl, 'TEXTURE_BINDING_2D')) {
    const unit = state.activeTex === undefined ? enumOf(gl, 'TEXTURE0') : state.activeTex;
    if (state.textures instanceof Map && state.textures.has(unit)) {
      return { hit: true, value: state.textures.get(unit) };
    }
    return { hit: false };
  }
  if (pname === enumOf(gl, 'BLEND_SRC_RGB')) return cachedBlendSlot(state, 0);
  if (pname === enumOf(gl, 'BLEND_DST_RGB')) return cachedBlendSlot(state, 1);
  if (pname === enumOf(gl, 'BLEND_SRC_ALPHA')) return cachedBlendSlot(state, 2);
  if (pname === enumOf(gl, 'BLEND_DST_ALPHA')) return cachedBlendSlot(state, 3);
  if (pname === enumOf(gl, 'BLEND_EQUATION_RGB')) return cachedBlendSlot(state, 4);
  if (pname === enumOf(gl, 'BLEND_EQUATION_ALPHA')) return cachedBlendSlot(state, 5);
  if (pname === enumOf(gl, 'CURRENT_PROGRAM')) {
    return state.prog !== undefined ? { hit: true, value: state.prog } : { hit: false };
  }
  if (pname === enumOf(gl, 'VERTEX_ARRAY_BINDING')) {
    return state.vao !== undefined ? { hit: true, value: state.vao } : { hit: false };
  }
  if (pname === enumOf(gl, 'RENDERBUFFER_BINDING')) {
    return state.renderbuffer !== undefined ? { hit: true, value: state.renderbuffer } : { hit: false };
  }
  if (pname === enumOf(gl, 'VIEWPORT') && !state.proxyViewport) {
    return Array.isArray(state.viewport) ? { hit: true, value: cloneCachedValue(state.viewport) } : { hit: false };
  }
  if (pname === enumOf(gl, 'SCISSOR_BOX') && !state.proxyScissor) {
    return Array.isArray(state.scissorBox) ? { hit: true, value: cloneCachedValue(state.scissorBox) } : { hit: false };
  }
  return { hit: false };
}

// The wrapped pixelStorei mutator is the only thing keeping the pixel-store
// cache current, so a post-seed replacement of `gl.pixelStorei` (host-side
// instrumentation, test doubles, another module's pin wrapper) silently
// writes around the tracker. Detect that by identity — mirroring the
// viewport-proxy handling — and re-establish tracking: reseed from GL, then
// wrap the replacement so later writes stay tracked. When the replacement
// cannot be wrapped (or there is no getParameter to read from), the cache is
// refreshed from GL per read via the `false` sentinel; `undefined` means the
// method was never wrapped and the untracked per-snapshot path owns the seed.
function refreshPixelStoreTracking(gl, state) {
  let current;
  try {
    current = gl ? gl.pixelStorei : undefined;
  } catch {
    current = undefined;
  }
  if (current === state.pixelStoreiWrapped) return;
  state.pixelStore = readPixelStoreFromGL(state, gl);
  state.pixelStoreiWrapped = false;
  if (state.installedWrappers) state.installedWrappers.delete('pixelStorei');
  if (typeof current !== 'function') return;
  const update = STATE_MUTATOR_BY_NAME.get('pixelStorei');
  if (!update) return;
  const wrapped = makeTrackedMutator(gl, state, current, update);
  try {
    gl.pixelStorei = wrapped;
    if (gl.pixelStorei === wrapped) {
      state.pixelStoreiWrapped = wrapped;
      if (state.installedWrappers) state.installedWrappers.set('pixelStorei', wrapped);
    }
  } catch {
    // Unwrappable replacement: the `false` sentinel keeps later reads live.
  }
}

export function readTrackedPixelStorei(gl, pname) {
  const state = ensureState(gl);
  if (state.pixelStoreiWrapped !== undefined) refreshPixelStoreTracking(gl, state);
  if (!(state.pixelStore instanceof Map) || !state.pixelStore.has(pname)) return undefined;
  return state.pixelStore.get(pname);
}

/**
 * Full snapshot in the legacy per-module shape (hasStateQuery + draw/read
 * framebuffers, viewport/scissor quads, active texture + unit-0/active
 * bindings, program, VAO, renderbuffer, clear color, caps by name and the
 * 6-entry blend array). Backdrop-blur, filter-exec and blur keep their own
 * restore/transition helpers but read entry state through this one cache, so
 * a frame that runs pipeline + backdrop + filter + blur issues the seed
 * queries once instead of once per internal snapshot.
 *
 * `capNames` selects which caps are materialised (backdrop/blur use the 4
 * composite caps, filter-exec adds CULL_FACE); `finiteQuads` applies the
 * backdrop module's finite-only quad validation (a non-finite viewport
 * component snapshots as null there); `clearColorFiniteGuard: true` nulls a
 * clear color with any non-finite component. The default (omitted/false)
 * passes any length>=4 clear color through verbatim, non-finite components
 * included — that is the legacy per-module read (backdrop/filter/blur all
 * kept `[Number(raw[0]), ...]` exactly as queried), so restore re-applies
 * even a hostile wrapper's non-finite value exactly as before. Real WebGL
 * clear colors are finite.
 */
export function snapshotTrackedGLState(gl, options = {}) {
  const state = ensureState(gl);
  const base = baseSnapshotFields(gl, state);
  const hasStateQuery = Boolean(gl && typeof gl.getParameter === 'function');
  if (!hasStateQuery) {
    return {
      hasStateQuery,
      drawFb: null,
      readFb: null,
      viewport: null,
      scissorBox: null,
      activeTex: base.activeTex,
      unit0Binding: null,
      activeBinding: null,
      prog: null,
      vao: undefined,
      renderbuffer: null,
      clearColor: null,
      caps: state.hasIsEnabled && typeof gl.isEnabled === 'function'
        ? capsFor(state, gl, options.capNames || COMPOSITE_CAP_NAMES, true)
        : {},
      blend: [undefined, undefined, undefined, undefined, undefined, undefined],
    };
  }
  const drawFb = state.drawFb !== undefined ? state.drawFb : null;
  const readFb = state.readFb !== undefined ? state.readFb : drawFb;
  let { viewport, scissorBox, clearColor } = base;
  if (options.finiteQuads) {
    if (viewport && !viewport.every(Number.isFinite)) viewport = null;
    if (scissorBox && !scissorBox.every(Number.isFinite)) scissorBox = null;
  }
  if (options.clearColorFiniteGuard && clearColor && !clearColor.every(Number.isFinite)) {
    clearColor = null;
  }
  return {
    hasStateQuery,
    drawFb: drawFb || null,
    readFb: readFb === undefined ? (drawFb || null) : readFb,
    viewport,
    scissorBox,
    activeTex: base.activeTex,
    unit0Binding: base.unit0Binding,
    activeBinding: base.activeBinding,
    prog: state.prog || null,
    vao: state.vao,
    renderbuffer: state.renderbuffer === undefined ? null : state.renderbuffer,
    clearColor,
    caps: capsFor(state, gl, options.capNames || COMPOSITE_CAP_NAMES, state.hasIsEnabled),
    blend: base.blend,
  };
}

export function readTrackedMaxTextureSize(gl) {
  return safeGetParameter(gl, enumOf(gl, 'MAX_TEXTURE_SIZE'));
}
