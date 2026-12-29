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

function callIf(gl, method, ...args) {
  if (!gl) return undefined;
  let fn;
  try {
    fn = gl[method];
  } catch {
    return undefined;
  }
  if (typeof fn === 'function') return fn.apply(gl, args);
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

function safeGetParameter(gl, pname) {
  if (!gl || typeof gl.getParameter !== 'function' || pname === undefined || pname === null) return undefined;
  try {
    return gl.getParameter(pname);
  } catch (err) {
    throw stateError(err, pname);
  }
}

function toQuad(raw) {
  if (!raw || typeof raw.length !== 'number' || raw.length < 4) return null;
  return [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])];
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
    drawFb: null,
    readFb: null,
    viewport: null,
    scissorBox: null,
    activeTex: undefined,
    textures: new Map(),
    prog: undefined,
    vao: undefined,
    clearColor: null,
    caps: new Map(),
    blend: [undefined, undefined, undefined, undefined, undefined, undefined],
  };
}

// Read every tracked field from the live context (one-time seed, or the
// per-snapshot fallback when the context cannot be wrapped).
function readStateFromGL(state, gl) {
  state.hasGetParameter = Boolean(gl && typeof gl.getParameter === 'function');
  state.hasIsEnabled = Boolean(gl && typeof gl.isEnabled === 'function');
  const texture0 = enumOf(gl, 'TEXTURE0');
  if (!state.hasGetParameter) {
    state.drawFb = null;
    state.readFb = null;
    state.viewport = null;
    state.scissorBox = null;
    state.activeTex = texture0;
    state.textures = new Map([[texture0, null]]);
    state.prog = undefined;
    state.vao = undefined;
    state.clearColor = null;
    const caps = new Map();
    if (state.hasIsEnabled) {
      for (const name of TRACKED_CAP_NAMES) {
        caps.set(enumOf(gl, name), Boolean(callIf(gl, 'isEnabled', enumOf(gl, name))));
      }
    }
    state.caps = caps;
    state.blend = [undefined, undefined, undefined, undefined, undefined, undefined];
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
  // caller's active unit exactly as the previous snapshot did.
  callIf(gl, 'activeTexture', texture0);
  const unit0Raw = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  let activeRawBinding;
  if (activeTex !== texture0) {
    callIf(gl, 'activeTexture', activeTex);
    activeRawBinding = safeGetParameter(gl, enumOf(gl, 'TEXTURE_BINDING_2D'));
  }
  callIf(gl, 'activeTexture', activeTex);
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
  state.prog = safeGetParameter(gl, enumOf(gl, 'CURRENT_PROGRAM'));
  state.vao = safeGetParameter(gl, enumOf(gl, 'VERTEX_ARRAY_BINDING'));
}

function setBlendFactors(state, factors) {
  const prev = state.blend;
  state.blend = [factors[0], factors[1], factors[2], factors[3], prev[4], prev[5]];
}

function setBlendEquation(state, rgb, alpha) {
  const prev = state.blend;
  state.blend = [prev[0], prev[1], prev[2], prev[3], rgb, alpha];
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
    const [x, y, w, h] = [Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])];
    if (!Number.isFinite(w) || !Number.isFinite(h) || w < 0 || h < 0) return;
    state.viewport = [x, y, w, h];
  }],
  ['scissor', (state, gl, args) => {
    if (args.length < 4) return;
    const [x, y, w, h] = [Number(args[0]), Number(args[1]), Number(args[2]), Number(args[3])];
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) return;
    state.scissorBox = [x, y, w, h];
  }],
  ['useProgram', (state, gl, args) => {
    state.prog = args[0] === undefined ? null : args[0];
  }],
  ['bindVertexArray', (state, gl, args) => {
    state.vao = args[0] === undefined ? null : args[0];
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
    setBlendFactors(state, [args[0], args[1], args[0], args[1]]);
  }],
  ['blendFuncSeparate', (state, gl, args) => {
    setBlendFactors(state, [args[0], args[1], args[2], args[3]]);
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
    for (const [unit, bound] of Array.from(state.textures.entries())) {
      if (bound === texture) state.textures.set(unit, null);
    }
  }],
  ['deleteVertexArray', (state, gl, args) => {
    const vao = args[0];
    if (vao && state.vao === vao) state.vao = null;
  }],
]);

function installStateWrappers(gl, state) {
  const installed = [];
  try {
    for (const [name, update] of STATE_MUTATORS) {
      let original;
      try {
        original = gl[name];
      } catch {
        continue;
      }
      if (typeof original !== 'function') continue;
      const wrapped = function trackedGLStateMutator(...args) {
        const result = original.apply(gl, args);
        try {
          update(state, gl, args);
        } catch {
          // Cache bookkeeping must never turn a successful GL call into a throw.
        }
        return result;
      };
      gl[name] = wrapped;
      if (gl[name] !== wrapped) throw new Error('GL state tracker wrapper was not installed');
      installed.push([name, original]);
    }
    return true;
  } catch {
    for (let i = installed.length - 1; i >= 0; i -= 1) {
      try {
        gl[installed[i][0]] = installed[i][1];
      } catch {
        // Best-effort rollback; snapshots still fall back to raw getParameter reads.
      }
    }
    return false;
  }
}

const TRACKERS = new WeakMap();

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
    readStateFromGL(state, gl);
    state.seeded = true;
    state.tracked = state.hasGetParameter ? installStateWrappers(gl, state) : false;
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
  return state.viewport ? state.viewport.slice() : null;
}

export function readTrackedDrawFramebuffer(gl) {
  const state = ensureState(gl);
  return state.drawFb;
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

const MAX_TEXTURE_SIZE_CACHE = new WeakMap();

export function readTrackedMaxTextureSize(gl) {
  if (MAX_TEXTURE_SIZE_CACHE.has(gl)) return MAX_TEXTURE_SIZE_CACHE.get(gl);
  let value;
  if (gl && typeof gl.getParameter === 'function') {
    const raw = safeGetParameter(gl, enumOf(gl, 'MAX_TEXTURE_SIZE'));
    value = raw === undefined ? undefined : raw;
  }
  MAX_TEXTURE_SIZE_CACHE.set(gl, value);
  return value;
}
