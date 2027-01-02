/**
 * WebGL2 stencil clip stack — bit-plane operator for subtree clipping (M1484, blueprint §4.4).
 *
 * Blueprint: 「子树裁剪 = stencil clip 栈：多边形/inset/圆/椭圆/圆角矩形均可作裁剪形状。pass 图以
 * CLIP_PUSH/CLIP_POP op 操作 DEPTH24_STENCIL8 target：colorMask(false) 画形状入 stencil、
 * 画子树时 STENCIL_TEST 要求当前深度、嵌套深度计数管理出栈恢复。深度平面用尽（>7 层多边形嵌套）
 * 时溢出到 FBO mask 层（组内递归）。」
 *
 * MATHEMATICS — one stencil bit plane per nesting level (why naive INVERT is wrong):
 * A single stencil bit toggled with INVERT across nested clips computes the SYMMETRIC
 * DIFFERENCE (XOR) of the clip shapes, not their intersection. DEPTH24_STENCIL8 has
 * exactly 8 stencil bits, so nesting level k (0-based) exclusively owns bit `1 << k`:
 *
 *   push(shape) at level k:
 *     1. clear bit k over the shape's bounding box with stencilOp(KEEP, KEEP, ZERO)
 *        and stencilMask(bit) — only bit k is touched, other levels stay intact;
 *     2. draw the shape's triangle list with stencilOp(KEEP, KEEP, INVERT) and
 *        stencilMask(bit). Every pixel inside the shape ends with bit k = 1; outside
 *        stays 0 (its bit was cleared in step 1 and even-odd parity outside is 0).
 *   Nesting uses a distinct bit per level, so levels never interfere.
 *   Content drawn while levels are active uses:
 *     - stencilMask(0x00)  -> content draws can NEVER mutate the stencil buffer;
 *     - stencilFunc(EQUAL, activeMask, activeMask), activeMask = OR of active level bits
 *       -> passes iff (stencil & activeMask) == (activeMask & activeMask) == activeMask,
 *          i.e. ALL active clip levels are 1 at that pixel = exact set INTERSECTION.
 *   pop() at level k clears bit k over the level's bounding box with ZERO (outside the
 *   bbox the final bit was already 0), drops bit k from activeMask and leaves the parent
 *   levels untouched.
 *
 *   Depth budget: MAX_NESTED_STENCIL_DEPTH = 7 active stencil levels (levels 0..6, bits
 *   0x01..0x40; bit 0x80 is spare). Levels 1..7 are drawn in stencil; an 8th nested push
 *   (">7 层") does NOT touch GL and returns `{ mode: 'fbo-overflow', reason:
 *   'clip-depth-exceeded', depth: 8, level: null, bit: 0, ... }` so the pass graph can
 *   route that subtree into an FBO mask layer (recursive within the group per §4.4).
 *   Overflow frames still live on the stack so nested push/pop stay balanced.
 *   With `options.overflowMode === 'throw'` an overflow push instead fails closed with a
 *   typed RangeError (`code: ERR_STENCIL_CLIP_DEPTH_EXCEEDED`, plus `depth`/`maxDepth`/
 *   `activeMask`) before touching GL or the stack. Callers without an FBO mask layer
 *   route (e.g. the flat instance renderer) use that typed error / the overflow
 *   descriptor to raise a typed RenderContractError (blueprint §4.5).
 *   Empty clip regions (`pushEmpty(bounds?)`): a valid-but-empty CSS clip shape covers
 *   no pixels, so it consumes no stencil bit; while active it forces content draws to
 *   STENCIL_TEST NEVER (descriptor `mode: 'empty'`, `empty: true`). push/pop stay
 *   balanced, no mask geometry is issued, and ancestor bits remain intact.
 *
 * FILL RULES / TRIANGULATION:
 *   - `evenodd`: exact parity for ANY closed polygon (concave, clockwise, or
 *     self-intersecting) with zero triangulation cost. Pick an origin O strictly
 *     OUTSIDE the polygon (we derive O = [minX - pad, minY - pad], strictly outside the
 *     axis-aligned bounds) and emit the fan triangle (O, P_i, P_{i+1}) for every edge.
 *     By the ray-crossing identity, a point P lies in triangle (O, P_i, P_{i+1}) iff
 *     segment O->P crosses edge P_i P_{i+1}; XOR over all fan triangles is therefore the
 *     parity of boundary crossings along O->P = inside(P) XOR inside(O) = inside(P),
 *     since O is outside. Drawn with INVERT, the stencil XOR is the exact even-odd
 *     region. (Never use the centroid or [0, 0] as origin: an origin INSIDE the polygon
 *     complements the result. Also note the XOR over the whole plane is 0 outside the
 *     polygon, so clearing only the polygon bounds is sufficient even though individual
 *     fan triangles reach outside them.)
 *   - `nonzero` (default, CSS clip-path default): for a simple polygon even-odd equals
 *     nonzero, so the polygon is ear-clipped into disjoint triangles
 *     (`triangulateSimplePolygon`) and drawn with INVERT. Self-intersecting polygons
 *     with fillRule 'nonzero' are rejected fail-closed with a RangeError (code
 *     ERR_STENCIL_CLIP_SELF_INTERSECTING_NONZERO) rather than silently computing a
 *     wrong region — pass an explicit `triangles` list for parity semantics instead.
 *   - explicit `triangles` override: drawn verbatim with INVERT (XOR parity of the
 *     supplied triangle list; e.g. outer + inner loops carve a hole).
 *   - `rect` / `inset` (optional CSS-order radii [[rx,ry] x4]: TL, TR, BR, BL, with CSS
 *     proportional overlap reduction) and `circle` / `ellipse` are flattened to convex
 *     center fans; arc segment count is max(8, min(64, ceil(max(rx, ry)))) per quarter
 *     circle (>= 8 segments per quarter circle).
 *
 * STATE DISCIPLINE:
 *   Every method that touches GL snapshots the ambient context state on entry
 *   (`captureGlState`: COLOR_WRITEMASK, STENCIL_TEST/DEPTH_TEST/BLEND/CULL_FACE/
 *   SCISSOR_TEST enables, SCISSOR_BOX, STENCIL_WRITEMASK, STENCIL_FUNC/REF/VALUE_MASK,
 *   STENCIL_FAIL/PASS_DEPTH_FAIL/PASS_DEPTH_PASS, plus STENCIL_BACK_* when readable) and
 *   restores ALL of it on both success and exception paths via explicit setters
 *   (getParameter/isEnabled are used when available; contexts without those optional
 *   query methods restore deterministic WebGL defaults).
 *   During mask writes the module sets colorMask(false x4), disables DEPTH_TEST, BLEND,
 *   CULL_FACE and SCISSOR_TEST, and enables STENCIL_TEST. External Three.js stencil /
 *   depth / color state is never left corrupted.
 *   ADR-037/038 fail-closed single path: exceptions from GL state writes/queries,
 *   stencil-mask draws, enum descriptor reads or pre-normalized symbol getters are
 *   NEVER swallowed and NEVER trigger unclipped/fallback drawing. They throw a typed
 *   Error with `code: ERR_STENCIL_CLIP_GL_OPERATION_FAILED` and `cause` set to the
 *   original exception, after restoring the captured GL stencil/color-mask state and
 *   releasing snapshot slots. Callback errors from `drawSubtreeFn`/`drawContent` also
 *   unwind stack and GL state via `try...finally` and propagate unchanged.
 *   push()/pop() restore the ambient state themselves; to draw clipped content between
 *   them call `prepareForContentDraw()` (applies STENCIL_TEST + EQUAL(activeMask) +
 *   stencilMask(0) on top of the ambient state and returns a descriptor with `restore()`)
 *   or use `withClip(shapes, drawSubtreeFn)`, which pushes, applies the content state,
 *   runs the callback, restores state and pops in `finally` even when the callback throws.
 *   `drawClipped(shape, drawContent)` is the single-level hot path: for an empty stack it
 *   captures the ambient state once for push + content overlay + pop/clear (instead of
 *   three snapshot/replay passes) and restores it once at the end; nested stacks use
 *   the exact push/pop sequence. pop() leaves the parent's content stencil state
 *   applied while parent levels remain active, and restores the exact entry ambient
 *   snapshot once the stack becomes empty. M37: flattened triangle vertices and
 *   bounding-box quads are memoized (non-enumerable symbols) on the normalized geometry
 *   arrays, and a shape carrying `STENCIL_CLIP_PRE_NORMALIZED` (attached by the renderer's
 *   clip-shape cache) skips re-normalization unless `options.triangulate` overrides it.
 *
 * DI / RENDERING CONTRACT:
 *   The module owns NO shader program, buffer or VAO. `options.drawGeometry(vertices,
 *   mode)` receives a Float32Array of 2D clip-target coordinates ([x0,y0,x1,y1,...],
 *   3 vertices per triangle) and the TRIANGLES enum; the caller binds its mask shader /
 *   VAO / uniforms and issues drawArrays, mapping clip-target space to NDC. drawGeometry
 *   must not modify color mask, stencil, depth, blend, cull or scissor state.
 *   Optional hooks: `clearStencilBit({ gl, level, bit, bounds, phase })` replaces the
 *   default bounding-box ZERO quad; `setClipScissor(bounds)` is invoked right before the
 *   coverage draw; `triangulate(points)` overrides ear clipping for nonzero polygons;
 *   `maxDepth` (1..7, default 7) allows a smaller stencil depth budget;
 *   `overflowMode` (`'descriptor'` default | `'throw'`) selects the depth>maxDepth contract.
 *
 * Pure browser/WeChat-safe ESM: zero Node built-in imports, zero DOM globals, zero eval, LF.
 */

export const MAX_NESTED_STENCIL_DEPTH = 7;
export const STENCIL_BIT_COUNT = 8;

export const STENCIL_CLIP_SHAPE_KINDS = Object.freeze(['polygon', 'rect', 'inset', 'circle', 'ellipse']);
export const STENCIL_CLIP_FILL_RULES = Object.freeze(['nonzero', 'evenodd']);

export const STENCIL_CLIP_ERROR_CODES = Object.freeze({
  INVALID_GL: 'ERR_STENCIL_CLIP_INVALID_GL',
  INVALID_OPTIONS: 'ERR_STENCIL_CLIP_INVALID_OPTIONS',
  INVALID_DRAW_CALLBACK: 'ERR_STENCIL_CLIP_INVALID_DRAW_CALLBACK',
  INVALID_SHAPE: 'ERR_STENCIL_CLIP_INVALID_SHAPE',
  INVALID_BOUNDS: 'ERR_STENCIL_CLIP_INVALID_BOUNDS',
  INVALID_POLYGON: 'ERR_STENCIL_CLIP_INVALID_POLYGON',
  DEGENERATE_POLYGON: 'ERR_STENCIL_CLIP_DEGENERATE_POLYGON',
  SELF_INTERSECTING_NONZERO: 'ERR_STENCIL_CLIP_SELF_INTERSECTING_NONZERO',
  TRIANGULATION_FAILED: 'ERR_STENCIL_CLIP_TRIANGULATION_FAILED',
  STACK_UNDERFLOW: 'ERR_STENCIL_CLIP_STACK_UNDERFLOW',
  DEPTH_EXCEEDED: 'ERR_STENCIL_CLIP_DEPTH_EXCEEDED',
  GL_OPERATION_FAILED: 'ERR_STENCIL_CLIP_GL_OPERATION_FAILED',
});

// M37: renderer-side clip-shape caches attach an already-normalized geometry
// under this symbol so repeated clipped runs of the same clip shape skip
// validation + ear-clip triangulation. Shapes without it normalize exactly as
// before; a stack with `options.triangulate` always re-normalizes with the
// override so the cached geometry can never bypass it.
export const STENCIL_CLIP_PRE_NORMALIZED = Symbol('air-render.stencilClipPreNormalized');
// M37: flattened triangle vertices / bounding-box quads are pure functions of
// the (cached) normalized triangles array / bounds array; memoize them on the
// source array (non-enumerable, so deep comparisons ignore the extra key).
const FLAT_TRIANGLES_CACHE = Symbol('air-render.flatTriangles');
const BBOX_QUAD_CACHE = Symbol('air-render.bboxQuad');

const GL_FALLBACK = Object.freeze({
  STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71,
  BLEND: 0x0be2,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  COLOR_WRITEMASK: 0x0c23,
  STENCIL_WRITEMASK: 0x0b98,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  STENCIL_FUNC: 0x0b92,
  STENCIL_REF: 0x0b97,
  STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94,
  STENCIL_PASS_DEPTH_FAIL: 0x0b95,
  STENCIL_PASS_DEPTH_PASS: 0x0b96,
  STENCIL_BACK_FUNC: 0x8800,
  STENCIL_BACK_REF: 0x8ca3,
  STENCIL_BACK_VALUE_MASK: 0x8ca4,
  STENCIL_BACK_FAIL: 0x8801,
  STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802,
  STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
  SCISSOR_BOX: 0x0c10,
  VIEWPORT: 0x0ba2,
  FRONT: 0x0404,
  BACK: 0x0405,
  KEEP: 0x1e00,
  ZERO: 0,
  REPLACE: 0x1e01,
  INCR: 0x1e02,
  DECR: 0x1e03,
  INVERT: 0x150a,
  INCR_WRAP: 0x8507,
  DECR_WRAP: 0x8508,
  NEVER: 0x0200,
  LESS: 0x0201,
  EQUAL: 0x0202,
  LEQUAL: 0x0203,
  GREATER: 0x0204,
  NOTEQUAL: 0x0205,
  GEQUAL: 0x0206,
  ALWAYS: 0x0207,
  TRIANGLES: 0x0004,
});

const DEFAULT_EMPTY_OPTIONS = Object.freeze({});
const DEFAULT_STENCIL_FUNC = Object.freeze({ func: GL_FALLBACK.ALWAYS, ref: 0, mask: 0xff });
const DEFAULT_STENCIL_OP = Object.freeze({
  sfail: GL_FALLBACK.KEEP,
  dpfail: GL_FALLBACK.KEEP,
  dppass: GL_FALLBACK.KEEP,
});

const REQUIRED_GL_METHODS = Object.freeze(['enable', 'disable', 'colorMask', 'stencilMask', 'stencilFunc', 'stencilOp']);

const GL_ENUM_CACHE = new WeakMap();
const GL_ENUM_DIRECT = Symbol('stencil-clip.enum-direct');

function readEnumDirectly(gl, key) {
  const value = gl[key];
  return value === undefined || value === null ? GL_FALLBACK[key] : value;
}

function immutableEnumValue(gl, key) {
  let desc;
  try {
    desc = Object.getOwnPropertyDescriptor(gl, key);
  } catch (err) {
    throw clipGlError('Object.getOwnPropertyDescriptor', err);
  }
  if (desc !== undefined && 'value' in desc
    && desc.writable === false && desc.configurable === false
    && desc.value !== undefined && desc.value !== null) {
    return desc.value;
  }
  return undefined;
}

function enumOf(gl, key) {
  if (!gl) return GL_FALLBACK[key];
  if (!isObjectLike(gl)) return readEnumDirectly(gl, key);
  let table = GL_ENUM_CACHE.get(gl);
  if (table !== undefined) {
    const entry = table.get(key);
    if (entry !== undefined) {
      return entry === GL_ENUM_DIRECT ? readEnumDirectly(gl, key) : entry;
    }
  } else {
    table = new Map();
    GL_ENUM_CACHE.set(gl, table);
  }
  const immutable = immutableEnumValue(gl, key);
  if (immutable !== undefined) {
    table.set(key, immutable);
    return immutable;
  }
  table.set(key, GL_ENUM_DIRECT);
  return readEnumDirectly(gl, key);
}

function call1(gl, method, a) {
  const fn = gl[method];
  if (typeof fn === 'function') return fn.call(gl, a);
  return undefined;
}

function call2(gl, method, a, b) {
  const fn = gl[method];
  if (typeof fn === 'function') return fn.call(gl, a, b);
  return undefined;
}

function call3(gl, method, a, b, c) {
  const fn = gl[method];
  if (typeof fn === 'function') return fn.call(gl, a, b, c);
  return undefined;
}

function call4(gl, method, a, b, c, d) {
  const fn = gl[method];
  if (typeof fn === 'function') return fn.call(gl, a, b, c, d);
  return undefined;
}

const NOOP_RESTORE = function restore() {};

function safeGetParameter(gl, pname) {
  if (!gl || typeof gl.getParameter !== 'function' || pname === undefined || pname === null) return undefined;
  try {
    return gl.getParameter(pname);
  } catch (err) {
    throw clipGlError('gl.getParameter', err);
  }
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function isListLike(value) {
  return Array.isArray(value) || (ArrayBuffer.isView(value) && typeof value.length === 'number');
}

function isArrayLike4(value) {
  return isListLike(value) && value.length >= 4;
}

function clampByte(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0xff;
  const int = Math.trunc(value);
  return ((int % 256) + 256) % 256;
}

function clipRangeError(codeKey, message) {
  const code = STENCIL_CLIP_ERROR_CODES[codeKey];
  const err = new RangeError(`${code}: ${message}`);
  err.code = code;
  return err;
}

function clipTypeError(codeKey, message) {
  const code = STENCIL_CLIP_ERROR_CODES[codeKey];
  const err = new TypeError(`${code}: ${message}`);
  err.code = code;
  return err;
}

function clipStateError(codeKey, message) {
  const code = STENCIL_CLIP_ERROR_CODES[codeKey];
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  return err;
}

function clipGlError(operation, cause) {
  const code = STENCIL_CLIP_ERROR_CODES.GL_OPERATION_FAILED;
  const detail = cause && typeof cause.message === 'string' ? `: ${cause.message}` : '';
  const err = new Error(`${code}: ${operation} failed${detail}`);
  err.code = code;
  err.cause = cause;
  return err;
}

// ---------------------------------------------------------------------------
// GL state capture / restore
// ---------------------------------------------------------------------------

function readNumericParam(gl, key, fallback) {
  const pname = enumOf(gl, key);
  const value = safeGetParameter(gl, pname);
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function readOptionalNumericParam(gl, key) {
  const pname = enumOf(gl, key);
  const value = safeGetParameter(gl, pname);
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readColorMask(gl, fallback) {
  const pname = enumOf(gl, 'COLOR_WRITEMASK');
  const value = safeGetParameter(gl, pname);
  if (isArrayLike4(value)) return [!!value[0], !!value[1], !!value[2], !!value[3]];
  return fallback.slice();
}

function readBoxParam(gl, key) {
  const pname = enumOf(gl, key);
  const value = safeGetParameter(gl, pname);
  if (!isArrayLike4(value)) return null;
  const out = [Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3])];
  for (let i = 0; i < 4; i += 1) {
    if (!Number.isFinite(out[i])) return null;
  }
  return out;
}

function readEnabled(gl, key) {
  const pname = enumOf(gl, key);
  if (typeof gl.isEnabled === 'function') {
    try {
      const value = gl.isEnabled(pname);
      if (typeof value === 'boolean') return value;
    } catch (err) {
      throw clipGlError('gl.isEnabled', err);
    }
  }
  const viaParam = safeGetParameter(gl, pname);
  return typeof viaParam === 'boolean' ? viaParam : false;
}

const DEFAULT_GL_STATE = Object.freeze({
  colorMask: Object.freeze([true, true, true, true]),
  stencilTest: false,
  depthTest: false,
  blend: false,
  cullFace: false,
  scissorTest: false,
  scissorBox: null,
  stencilWriteMask: 0xff,
  stencilFunc: DEFAULT_STENCIL_FUNC,
  stencilOp: DEFAULT_STENCIL_OP,
  stencilBack: null,
});

function defaultGlState() {
  return DEFAULT_GL_STATE;
}

function captureGlState(gl) {
  const defaults = DEFAULT_GL_STATE;
  const stencilFunc = {
    func: readNumericParam(gl, 'STENCIL_FUNC', defaults.stencilFunc.func),
    ref: clampByte(readNumericParam(gl, 'STENCIL_REF', defaults.stencilFunc.ref)),
    mask: clampByte(readNumericParam(gl, 'STENCIL_VALUE_MASK', defaults.stencilFunc.mask)),
  };
  const stencilOp = {
    sfail: readNumericParam(gl, 'STENCIL_FAIL', defaults.stencilOp.sfail),
    dpfail: readNumericParam(gl, 'STENCIL_PASS_DEPTH_FAIL', defaults.stencilOp.dpfail),
    dppass: readNumericParam(gl, 'STENCIL_PASS_DEPTH_PASS', defaults.stencilOp.dppass),
  };
  let stencilBack = null;
  const backFunc = readOptionalNumericParam(gl, 'STENCIL_BACK_FUNC');
  if (backFunc !== undefined) {
    stencilBack = {
      writeMask: clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_WRITEMASK') ?? 0xff),
      func: {
        func: backFunc,
        ref: clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_REF') ?? 0),
        mask: clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_VALUE_MASK') ?? 0xff),
      },
      op: {
        sfail: readOptionalNumericParam(gl, 'STENCIL_BACK_FAIL') ?? DEFAULT_STENCIL_OP.sfail,
        dpfail: readOptionalNumericParam(gl, 'STENCIL_BACK_PASS_DEPTH_FAIL') ?? DEFAULT_STENCIL_OP.dpfail,
        dppass: readOptionalNumericParam(gl, 'STENCIL_BACK_PASS_DEPTH_PASS') ?? DEFAULT_STENCIL_OP.dppass,
      },
    };
  }
  return {
    colorMask: readColorMask(gl, defaults.colorMask),
    stencilTest: readEnabled(gl, 'STENCIL_TEST'),
    depthTest: readEnabled(gl, 'DEPTH_TEST'),
    blend: readEnabled(gl, 'BLEND'),
    cullFace: readEnabled(gl, 'CULL_FACE'),
    scissorTest: readEnabled(gl, 'SCISSOR_TEST'),
    scissorBox: readBoxParam(gl, 'SCISSOR_BOX'),
    stencilWriteMask: clampByte(readNumericParam(gl, 'STENCIL_WRITEMASK', defaults.stencilWriteMask)),
    stencilFunc,
    stencilOp,
    stencilBack,
  };
}

function createSnapshotSlot() {
  const back = {
    writeMask: 0,
    func: { func: 0, ref: 0, mask: 0 },
    op: { sfail: 0, dpfail: 0, dppass: 0 },
  };
  return {
    colorMask: [true, true, true, true],
    stencilTest: false,
    depthTest: false,
    blend: false,
    cullFace: false,
    scissorTest: false,
    scissorBox: null,
    stencilWriteMask: 0xff,
    stencilFunc: { func: 0, ref: 0, mask: 0xff },
    stencilOp: { sfail: 0, dpfail: 0, dppass: 0 },
    stencilBack: null,
    _back: back,
  };
}

function captureInto(snap, gl) {
  const defaults = DEFAULT_GL_STATE;
  const sf = snap.stencilFunc;
  sf.func = readNumericParam(gl, 'STENCIL_FUNC', defaults.stencilFunc.func);
  sf.ref = clampByte(readNumericParam(gl, 'STENCIL_REF', defaults.stencilFunc.ref));
  sf.mask = clampByte(readNumericParam(gl, 'STENCIL_VALUE_MASK', defaults.stencilFunc.mask));
  const so = snap.stencilOp;
  so.sfail = readNumericParam(gl, 'STENCIL_FAIL', defaults.stencilOp.sfail);
  so.dpfail = readNumericParam(gl, 'STENCIL_PASS_DEPTH_FAIL', defaults.stencilOp.dpfail);
  so.dppass = readNumericParam(gl, 'STENCIL_PASS_DEPTH_PASS', defaults.stencilOp.dppass);
  const backFunc = readOptionalNumericParam(gl, 'STENCIL_BACK_FUNC');
  if (backFunc !== undefined) {
    const back = snap._back;
    back.writeMask = clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_WRITEMASK') ?? 0xff);
    back.func.func = backFunc;
    back.func.ref = clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_REF') ?? 0);
    back.func.mask = clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_VALUE_MASK') ?? 0xff);
    back.op.sfail = readOptionalNumericParam(gl, 'STENCIL_BACK_FAIL') ?? DEFAULT_STENCIL_OP.sfail;
    back.op.dpfail = readOptionalNumericParam(gl, 'STENCIL_BACK_PASS_DEPTH_FAIL') ?? DEFAULT_STENCIL_OP.dpfail;
    back.op.dppass = readOptionalNumericParam(gl, 'STENCIL_BACK_PASS_DEPTH_PASS') ?? DEFAULT_STENCIL_OP.dppass;
    snap.stencilBack = back;
  } else {
    snap.stencilBack = null;
  }
  const cmValue = safeGetParameter(gl, enumOf(gl, 'COLOR_WRITEMASK'));
  const cm = snap.colorMask;
  if (isArrayLike4(cmValue)) {
    cm[0] = !!cmValue[0];
    cm[1] = !!cmValue[1];
    cm[2] = !!cmValue[2];
    cm[3] = !!cmValue[3];
  } else {
    cm[0] = defaults.colorMask[0];
    cm[1] = defaults.colorMask[1];
    cm[2] = defaults.colorMask[2];
    cm[3] = defaults.colorMask[3];
  }
  snap.stencilTest = readEnabled(gl, 'STENCIL_TEST');
  snap.depthTest = readEnabled(gl, 'DEPTH_TEST');
  snap.blend = readEnabled(gl, 'BLEND');
  snap.cullFace = readEnabled(gl, 'CULL_FACE');
  snap.scissorTest = readEnabled(gl, 'SCISSOR_TEST');
  const boxValue = safeGetParameter(gl, enumOf(gl, 'SCISSOR_BOX'));
  if (isArrayLike4(boxValue)) {
    const n0 = Number(boxValue[0]);
    const n1 = Number(boxValue[1]);
    const n2 = Number(boxValue[2]);
    const n3 = Number(boxValue[3]);
    if (Number.isFinite(n0) && Number.isFinite(n1) && Number.isFinite(n2) && Number.isFinite(n3)) {
      const box = snap.scissorBox;
      if (box) {
        box[0] = n0;
        box[1] = n1;
        box[2] = n2;
        box[3] = n3;
      } else {
        snap.scissorBox = [n0, n1, n2, n3];
      }
    } else {
      snap.scissorBox = null;
    }
  } else {
    snap.scissorBox = null;
  }
  snap.stencilWriteMask = clampByte(readNumericParam(gl, 'STENCIL_WRITEMASK', defaults.stencilWriteMask));
  return snap;
}

function captureTouchedInto(snap, gl, includeScissor) {
  const defaults = DEFAULT_GL_STATE;
  const cmValue = safeGetParameter(gl, enumOf(gl, 'COLOR_WRITEMASK'));
  const cm = snap.colorMask;
  if (isArrayLike4(cmValue)) {
    cm[0] = !!cmValue[0];
    cm[1] = !!cmValue[1];
    cm[2] = !!cmValue[2];
    cm[3] = !!cmValue[3];
  } else {
    cm[0] = defaults.colorMask[0];
    cm[1] = defaults.colorMask[1];
    cm[2] = defaults.colorMask[2];
    cm[3] = defaults.colorMask[3];
  }
  snap.stencilTest = readEnabled(gl, 'STENCIL_TEST');
  snap.depthTest = readEnabled(gl, 'DEPTH_TEST');
  snap.blend = readEnabled(gl, 'BLEND');
  snap.cullFace = readEnabled(gl, 'CULL_FACE');
  snap.scissorTest = readEnabled(gl, 'SCISSOR_TEST');
  snap.stencilWriteMask = clampByte(readNumericParam(gl, 'STENCIL_WRITEMASK', defaults.stencilWriteMask));
  const sf = snap.stencilFunc;
  sf.func = readNumericParam(gl, 'STENCIL_FUNC', defaults.stencilFunc.func);
  sf.ref = clampByte(readNumericParam(gl, 'STENCIL_REF', defaults.stencilFunc.ref));
  sf.mask = clampByte(readNumericParam(gl, 'STENCIL_VALUE_MASK', defaults.stencilFunc.mask));
  const so = snap.stencilOp;
  so.sfail = readNumericParam(gl, 'STENCIL_FAIL', defaults.stencilOp.sfail);
  so.dpfail = readNumericParam(gl, 'STENCIL_PASS_DEPTH_FAIL', defaults.stencilOp.dpfail);
  so.dppass = readNumericParam(gl, 'STENCIL_PASS_DEPTH_PASS', defaults.stencilOp.dppass);
  const backFunc = readOptionalNumericParam(gl, 'STENCIL_BACK_FUNC');
  if (backFunc !== undefined) {
    const back = snap._back;
    back.writeMask = clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_WRITEMASK') ?? 0xff);
    back.func.func = backFunc;
    back.func.ref = clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_REF') ?? 0);
    back.func.mask = clampByte(readOptionalNumericParam(gl, 'STENCIL_BACK_VALUE_MASK') ?? 0xff);
    back.op.sfail = readOptionalNumericParam(gl, 'STENCIL_BACK_FAIL') ?? DEFAULT_STENCIL_OP.sfail;
    back.op.dpfail = readOptionalNumericParam(gl, 'STENCIL_BACK_PASS_DEPTH_FAIL') ?? DEFAULT_STENCIL_OP.dpfail;
    back.op.dppass = readOptionalNumericParam(gl, 'STENCIL_BACK_PASS_DEPTH_PASS') ?? DEFAULT_STENCIL_OP.dppass;
    snap.stencilBack = back;
  } else {
    snap.stencilBack = null;
  }
  if (includeScissor) {
    const boxValue = safeGetParameter(gl, enumOf(gl, 'SCISSOR_BOX'));
    if (isArrayLike4(boxValue)) {
      const n0 = Number(boxValue[0]);
      const n1 = Number(boxValue[1]);
      const n2 = Number(boxValue[2]);
      const n3 = Number(boxValue[3]);
      if (Number.isFinite(n0) && Number.isFinite(n1) && Number.isFinite(n2) && Number.isFinite(n3)) {
        const box = snap.scissorBox;
        if (box) {
          box[0] = n0;
          box[1] = n1;
          box[2] = n2;
          box[3] = n3;
        } else {
          snap.scissorBox = [n0, n1, n2, n3];
        }
      } else {
        snap.scissorBox = null;
      }
    } else {
      snap.scissorBox = null;
    }
  } else {
    snap.scissorBox = null;
  }
  return snap;
}

function createSnapshotPool() {
  return { free: [], count: 0 };
}

function acquireSnapshot(pool) {
  const top = pool.count;
  if (top > 0) {
    const slot = pool.free[top - 1];
    pool.free[top - 1] = undefined;
    pool.count = top - 1;
    return slot;
  }
  return createSnapshotSlot();
}

function releaseSnapshot(pool, slot) {
  pool.free[pool.count] = slot;
  pool.count += 1;
}

function setCapability(gl, key, enabled) {
  const pname = enumOf(gl, key);
  if (enabled) call1(gl, 'enable', pname);
  else call1(gl, 'disable', pname);
}

function restoreGlState(gl, snap) {
  call4(gl, 'colorMask', snap.colorMask[0], snap.colorMask[1], snap.colorMask[2], snap.colorMask[3]);
  setCapability(gl, 'STENCIL_TEST', snap.stencilTest);
  setCapability(gl, 'DEPTH_TEST', snap.depthTest);
  setCapability(gl, 'BLEND', snap.blend);
  setCapability(gl, 'CULL_FACE', snap.cullFace);
  call1(gl, 'stencilMask', snap.stencilWriteMask);
  call3(gl, 'stencilFunc', snap.stencilFunc.func, snap.stencilFunc.ref, snap.stencilFunc.mask);
  call3(gl, 'stencilOp', snap.stencilOp.sfail, snap.stencilOp.dpfail, snap.stencilOp.dppass);
  if (snap.stencilBack) {
    const back = enumOf(gl, 'BACK');
    if (typeof gl.stencilFuncSeparate === 'function') {
      call4(gl, 'stencilFuncSeparate', back, snap.stencilBack.func.func, snap.stencilBack.func.ref, snap.stencilBack.func.mask);
    }
    if (typeof gl.stencilMaskSeparate === 'function') {
      call2(gl, 'stencilMaskSeparate', back, snap.stencilBack.writeMask);
    }
    if (typeof gl.stencilOpSeparate === 'function') {
      call4(gl, 'stencilOpSeparate', back, snap.stencilBack.op.sfail, snap.stencilBack.op.dpfail, snap.stencilBack.op.dppass);
    }
  }
  if (snap.scissorBox) call4(gl, 'scissor', snap.scissorBox[0], snap.scissorBox[1], snap.scissorBox[2], snap.scissorBox[3]);
  setCapability(gl, 'SCISSOR_TEST', snap.scissorTest);
}

// Lean snapshot for the drawClipped hot path: only the fields that mask-build,
// stencil writes, scissor hooks and content callbacks can mutate. The exported
// captureGlState/restoreGlState pair stays untouched for standalone callers.
function restoreClipTouchedState(gl, snap) {
  if (!snap) return;
  if (snap.colorMask) {
    call4(gl, 'colorMask', snap.colorMask[0], snap.colorMask[1], snap.colorMask[2], snap.colorMask[3]);
  }
  if (typeof snap.stencilTest === 'boolean') setCapability(gl, 'STENCIL_TEST', snap.stencilTest);
  if (typeof snap.depthTest === 'boolean') setCapability(gl, 'DEPTH_TEST', snap.depthTest);
  if (typeof snap.blend === 'boolean') setCapability(gl, 'BLEND', snap.blend);
  if (typeof snap.cullFace === 'boolean') setCapability(gl, 'CULL_FACE', snap.cullFace);
  if (typeof snap.stencilWriteMask === 'number') call1(gl, 'stencilMask', snap.stencilWriteMask);
  if (snap.stencilFunc) {
    call3(gl, 'stencilFunc', snap.stencilFunc.func, snap.stencilFunc.ref, snap.stencilFunc.mask);
  }
  if (snap.stencilOp) {
    call3(gl, 'stencilOp', snap.stencilOp.sfail, snap.stencilOp.dpfail, snap.stencilOp.dppass);
  }
  const back = snap.stencilBack;
  if (back) {
    const backDiffers = back.writeMask !== snap.stencilWriteMask
      || back.func.func !== snap.stencilFunc.func
      || back.func.ref !== snap.stencilFunc.ref
      || back.func.mask !== snap.stencilFunc.mask
      || back.op.sfail !== snap.stencilOp.sfail
      || back.op.dpfail !== snap.stencilOp.dpfail
      || back.op.dppass !== snap.stencilOp.dppass;
    if (backDiffers) {
      const backEnum = enumOf(gl, 'BACK');
      if (typeof gl.stencilFuncSeparate === 'function') {
        call4(gl, 'stencilFuncSeparate', backEnum, back.func.func, back.func.ref, back.func.mask);
      }
      if (typeof gl.stencilMaskSeparate === 'function') {
        call2(gl, 'stencilMaskSeparate', backEnum, back.writeMask);
      }
      if (typeof gl.stencilOpSeparate === 'function') {
        call4(gl, 'stencilOpSeparate', backEnum, back.op.sfail, back.op.dpfail, back.op.dppass);
      }
    }
  }
  if (snap.scissorBox) call4(gl, 'scissor', snap.scissorBox[0], snap.scissorBox[1], snap.scissorBox[2], snap.scissorBox[3]);
  if (typeof snap.scissorTest === 'boolean') setCapability(gl, 'SCISSOR_TEST', snap.scissorTest);
}

// Mask-build state: no color writes, 2D overlay (no depth, blend, culling or scissor).
function applyMaskBuildState(gl) {
  call1(gl, 'enable', enumOf(gl, 'STENCIL_TEST'));
  call1(gl, 'disable', enumOf(gl, 'DEPTH_TEST'));
  call1(gl, 'disable', enumOf(gl, 'BLEND'));
  call1(gl, 'disable', enumOf(gl, 'CULL_FACE'));
  call1(gl, 'disable', enumOf(gl, 'SCISSOR_TEST'));
  call4(gl, 'colorMask', false, false, false, false);
}

// Content state: enforce intersection of all active level bits, never write stencil.
function applyContentOverlay(gl, activeMask) {
  call1(gl, 'enable', enumOf(gl, 'STENCIL_TEST'));
  call1(gl, 'stencilMask', 0);
  call3(gl, 'stencilFunc', enumOf(gl, 'EQUAL'), activeMask, activeMask);
  const keep = enumOf(gl, 'KEEP');
  call3(gl, 'stencilOp', keep, keep, keep);
}

// Empty clip region state: every content fragment fails the stencil test, nothing paints.
function applyEmptyContentOverlay(gl) {
  call1(gl, 'enable', enumOf(gl, 'STENCIL_TEST'));
  call1(gl, 'stencilMask', 0);
  call3(gl, 'stencilFunc', enumOf(gl, 'NEVER'), 0, 0xff);
  const keep = enumOf(gl, 'KEEP');
  call3(gl, 'stencilOp', keep, keep, keep);
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------

function readFinite(value, label, codeKey = 'INVALID_SHAPE') {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw clipRangeError(codeKey, `${label} must be a finite number, got ${String(value)}`);
  }
  return value;
}

function readPoint(point, label) {
  if (!isListLike(point) || point.length < 2) {
    throw clipRangeError('INVALID_SHAPE', `${label} must be [x, y]`);
  }
  return [readFinite(point[0], `${label}[0]`), readFinite(point[1], `${label}[1]`)];
}

function readPointList(points, label, minLen, codeKey) {
  if (!isListLike(points)) {
    throw clipRangeError(codeKey, `${label} must be an array of [x, y] points`);
  }
  if (points.length < minLen) {
    throw clipRangeError(codeKey, `${label} requires at least ${minLen} points, got ${points.length}`);
  }
  const out = new Array(points.length);
  for (let i = 0; i < points.length; i += 1) out[i] = readPoint(points[i], `${label}[${i}]`);
  return out;
}

function readRect(value, label) {
  if (!isListLike(value) || value.length !== 4) {
    throw clipRangeError('INVALID_SHAPE', `${label} must be [x, y, w, h]`);
  }
  const x = readFinite(value[0], `${label}[0]`);
  const y = readFinite(value[1], `${label}[1]`);
  const w = readFinite(value[2], `${label}[2]`);
  const h = readFinite(value[3], `${label}[3]`);
  if (!(w > 0) || !(h > 0)) {
    throw clipRangeError('INVALID_SHAPE', `${label} width and height must be > 0, got w=${w} h=${h}`);
  }
  return [x, y, w, h];
}

function readTriangleList(triangles, label, codeKey) {
  if (!isListLike(triangles) || triangles.length === 0) {
    throw clipRangeError(codeKey, `${label} must be a non-empty array of triangles`);
  }
  const out = new Array(triangles.length);
  for (let i = 0; i < triangles.length; i += 1) {
    const tri = triangles[i];
    if (!isListLike(tri) || tri.length !== 3) {
      throw clipRangeError(codeKey, `${label}[${i}] must be [[x,y], [x,y], [x,y]]`);
    }
    out[i] = [
      readPoint(tri[0], `${label}[${i}][0]`),
      readPoint(tri[1], `${label}[${i}][1]`),
      readPoint(tri[2], `${label}[${i}][2]`),
    ];
  }
  return out;
}

function cleanPolygonPoints(rawPoints) {
  const eps = 1e-12;
  const n = rawPoints.length;
  const cleaned = new Array(n);
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const p = rawPoints[i];
    if (count > 0) {
      const last = cleaned[count - 1];
      if (Math.abs(last[0] - p[0]) <= eps && Math.abs(last[1] - p[1]) <= eps) continue;
    }
    cleaned[count] = [p[0], p[1]];
    count += 1;
  }
  while (count > 1) {
    const first = cleaned[0];
    const last = cleaned[count - 1];
    if (Math.abs(first[0] - last[0]) <= eps && Math.abs(first[1] - last[1]) <= eps) count -= 1;
    else break;
  }
  cleaned.length = count;
  return cleaned;
}

function signedAreaOf(points) {
  let sum = 0;
  const n = points.length;
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum / 2;
}

// Sum of absolute fan triangle areas from points[0]: strictly > 0 unless every
// point is collinear (or the polygon is empty). Unlike the signed shoelace sum
// (which cancels to 0 for symmetric self-intersecting paths such as a bowtie),
// this detects true degeneracy for even-odd polygons too.
function fanAbsoluteArea(points) {
  const n = points.length;
  if (n < 3) return 0;
  const p0 = points[0];
  let sum = 0;
  for (let i = 1; i < n - 1; i += 1) {
    sum += Math.abs(cross3(p0, points[i], points[i + 1])) / 2;
  }
  return sum;
}

/**
 * Signed shoelace area of a closed polygon (`> 0` for counter-clockwise in a y-up
 * frame, `< 0` for clockwise). Points are `[x, y]` arrays with finite numbers.
 */
export function polygonSignedArea(points) {
  const raw = readPointList(points, 'polygonSignedArea.points', 3, 'INVALID_POLYGON');
  return signedAreaOf(raw);
}

function cross3(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function orient2(ox, oy, a, b) {
  return (a[0] - ox) * (b[1] - oy) - (a[1] - oy) * (b[0] - ox);
}

function boundsOfPoints(points) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < points.length; i += 1) {
    const p = points[i];
    if (p[0] < minX) minX = p[0];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[1] > maxY) maxY = p[1];
  }
  return [minX, minY, maxX, maxY];
}

function boundsOfTriangles(triangles) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let i = 0; i < triangles.length; i += 1) {
    const tri = triangles[i];
    for (let j = 0; j < tri.length; j += 1) {
      const p = tri[j];
      if (p[0] < minX) minX = p[0];
      if (p[0] > maxX) maxX = p[0];
      if (p[1] < minY) minY = p[1];
      if (p[1] > maxY) maxY = p[1];
    }
  }
  return [minX, minY, maxX, maxY];
}

function normalizeEmptyClipBounds(inputBounds) {
  if (inputBounds === undefined || inputBounds === null) return [0, 0, 0, 0];
  if (!isListLike(inputBounds) || inputBounds.length !== 4) {
    throw clipRangeError('INVALID_BOUNDS', 'pushEmpty bounds must be [x, y, w, h]');
  }
  const bx = readFinite(inputBounds[0], 'pushEmpty.bounds[0]', 'INVALID_BOUNDS');
  const by = readFinite(inputBounds[1], 'pushEmpty.bounds[1]', 'INVALID_BOUNDS');
  const bw = readFinite(inputBounds[2], 'pushEmpty.bounds[2]', 'INVALID_BOUNDS');
  const bh = readFinite(inputBounds[3], 'pushEmpty.bounds[3]', 'INVALID_BOUNDS');
  if (bw < 0 || bh < 0) {
    throw clipRangeError('INVALID_BOUNDS', `pushEmpty bounds width/height must be >= 0, got w=${bw} h=${bh}`);
  }
  return [bx, by, bw, bh];
}

function normalizeBounds(inputBounds, geometryBounds, label) {
  const [gx0, gy0, gx1, gy1] = geometryBounds;
  const gw = gx1 - gx0;
  const gh = gy1 - gy0;
  if (!(gw > 0) || !(gh > 0)) {
    throw clipRangeError('DEGENERATE_POLYGON', `${label} geometry has zero extent (${gw} x ${gh})`);
  }
  const computed = [gx0, gy0, gw, gh];
  if (inputBounds === undefined) return computed;
  if (!isListLike(inputBounds) || inputBounds.length !== 4) {
    throw clipRangeError('INVALID_BOUNDS', `${label}.bounds must be [x, y, w, h]`);
  }
  const bx = readFinite(inputBounds[0], `${label}.bounds[0]`, 'INVALID_BOUNDS');
  const by = readFinite(inputBounds[1], `${label}.bounds[1]`, 'INVALID_BOUNDS');
  const bw = readFinite(inputBounds[2], `${label}.bounds[2]`, 'INVALID_BOUNDS');
  const bh = readFinite(inputBounds[3], `${label}.bounds[3]`, 'INVALID_BOUNDS');
  if (bw < 0 || bh < 0) {
    throw clipRangeError('INVALID_BOUNDS', `${label}.bounds width/height must be >= 0, got w=${bw} h=${bh}`);
  }
  const eps = 1e-6 * Math.max(1, Math.abs(gx0), Math.abs(gy0), Math.abs(gx1), Math.abs(gy1));
  if (bx > gx0 + eps || by > gy0 + eps || bx + bw < gx1 - eps || by + bh < gy1 - eps) {
    throw clipRangeError(
      'INVALID_BOUNDS',
      `${label}.bounds [${bx}, ${by}, ${bw}, ${bh}] does not cover geometry bounds [${gx0}, ${gy0}, ${gx1}, ${gy1}]`,
    );
  }
  return [bx, by, bw, bh];
}

// ---- self-intersection detection (for nonzero simple-polygon contract) ----

function signEps(value, eps) {
  if (value > eps) return 1;
  if (value < -eps) return -1;
  return 0;
}

function pointOnSegment(a, b, p, eps) {
  return (
    p[0] >= Math.min(a[0], b[0]) - eps
    && p[0] <= Math.max(a[0], b[0]) + eps
    && p[1] >= Math.min(a[1], b[1]) - eps
    && p[1] <= Math.max(a[1], b[1]) + eps
  );
}

function segmentsIntersectClosed(a, b, c, d, eps) {
  const o1 = signEps(cross3(a, b, c), eps);
  const o2 = signEps(cross3(a, b, d), eps);
  const o3 = signEps(cross3(c, d, a), eps);
  const o4 = signEps(cross3(c, d, b), eps);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && pointOnSegment(a, b, c, eps)) return true;
  if (o2 === 0 && pointOnSegment(a, b, d, eps)) return true;
  if (o3 === 0 && pointOnSegment(c, d, a, eps)) return true;
  if (o4 === 0 && pointOnSegment(c, d, b, eps)) return true;
  return false;
}

function polygonSelfIntersects(points) {
  const n = points.length;
  let scale = 1;
  for (let i = 0; i < n; i += 1) {
    const p = points[i];
    scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]));
  }
  const eps = 1e-12 * scale;
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    for (let j = i + 1; j < n; j += 1) {
      if (j === i + 1 || (i === 0 && j === n - 1)) continue;
      const c = points[j];
      const d = points[(j + 1) % n];
      if (segmentsIntersectClosed(a, b, c, d, eps)) return true;
    }
  }
  return false;
}

// ---- ear clipping triangulation ----

function pointInTriangle(p, a, b, c, tol) {
  return cross3(a, b, p) >= -tol && cross3(b, c, p) >= -tol && cross3(c, a, p) >= -tol;
}

function earClipTriangulate(ccwPoints) {
  const n = ccwPoints.length;
  if (n === 3) {
    return [[
      [ccwPoints[0][0], ccwPoints[0][1]],
      [ccwPoints[1][0], ccwPoints[1][1]],
      [ccwPoints[2][0], ccwPoints[2][1]],
    ]];
  }
  let scale = 1;
  for (let i = 0; i < n; i += 1) {
    const p = ccwPoints[i];
    scale = Math.max(scale, Math.abs(p[0]), Math.abs(p[1]));
  }
  const polyArea = Math.abs(signedAreaOf(ccwPoints));
  const eps = Math.max(1e-15, scale * scale * 1e-13, polyArea * 1e-13);
  const idx = new Array(n);
  for (let i = 0; i < n; i += 1) idx[i] = i;
  const triangles = new Array(n > 2 ? n - 2 : 0);
  let triangleCount = 0;
  let guard = 0;
  while (idx.length > 3) {
    const m = idx.length;
    let clipped = false;
    for (let i = 0; i < m; i += 1) {
      const ia = idx[(i - 1 + m) % m];
      const ib = idx[i];
      const ic = idx[(i + 1) % m];
      const a = ccwPoints[ia];
      const b = ccwPoints[ib];
      const c = ccwPoints[ic];
      const cr = cross3(a, b, c);
      if (cr <= eps) continue; // reflex, collinear or spike vertex
      let blocked = false;
      for (let j = 0; j < m; j += 1) {
        const ij = idx[j];
        if (ij === ia || ij === ib || ij === ic) continue;
        if (pointInTriangle(ccwPoints[ij], a, b, c, eps)) {
          blocked = true;
          break;
        }
      }
      if (blocked) continue;
      triangles[triangleCount] = [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]];
      triangleCount += 1;
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    guard += 1;
    if (guard > 2 * n + 4) {
      throw clipRangeError('TRIANGULATION_FAILED', 'ear clipping exceeded iteration budget');
    }
    if (clipped) continue;
    // No ear: drop a collinear vertex (zero local cross) without changing area.
    let removed = false;
    for (let i = 0; i < idx.length; i += 1) {
      const m2 = idx.length;
      const a = ccwPoints[idx[(i - 1 + m2) % m2]];
      const b = ccwPoints[idx[i]];
      const c = ccwPoints[idx[(i + 1) % m2]];
      if (Math.abs(cross3(a, b, c)) <= eps) {
        idx.splice(i, 1);
        removed = true;
        break;
      }
    }
    if (!removed) {
      throw clipRangeError('TRIANGULATION_FAILED', 'ear clipping found no valid ear; polygon may be self-intersecting or numerically degenerate');
    }
  }
  if (idx.length === 3) {
    const a = ccwPoints[idx[0]];
    const b = ccwPoints[idx[1]];
    const c = ccwPoints[idx[2]];
    if (Math.abs(cross3(a, b, c)) > eps) {
      triangles[triangleCount] = [[a[0], a[1]], [b[0], b[1]], [c[0], c[1]]];
      triangleCount += 1;
    }
  }
  triangles.length = triangleCount;
  let sum = 0;
  for (let i = 0; i < triangles.length; i += 1) sum += Math.abs(signedAreaOf(triangles[i]));
  if (Math.abs(sum - polyArea) > Math.max(1e-9, polyArea * 1e-6)) {
    throw clipRangeError('TRIANGULATION_FAILED', `ear clipping area mismatch (triangles=${sum}, polygon=${polyArea})`);
  }
  return triangles;
}

/**
 * Pure ear-clipping triangulation for a simple polygon (convex or concave).
 * Returns an array of triangles `[[[x,y],[x,y],[x,y]], ...]` (exactly n - 2), each
 * oriented like the input polygon, with area sum equal to the shoelace area.
 * Throws RangeError on invalid, degenerate or self-intersecting input.
 */
export function triangulateSimplePolygon(points) {
  const raw = readPointList(points, 'triangulateSimplePolygon.points', 3, 'INVALID_POLYGON');
  const cleaned = cleanPolygonPoints(raw);
  if (cleaned.length < 3) {
    throw clipRangeError('DEGENERATE_POLYGON', 'triangulateSimplePolygon requires at least 3 distinct points');
  }
  if (polygonSelfIntersects(cleaned)) {
    throw clipRangeError('INVALID_POLYGON', 'triangulateSimplePolygon requires a simple (non-self-intersecting) polygon');
  }
  const area = signedAreaOf(cleaned);
  if (!(Math.abs(area) > 0)) {
    throw clipRangeError('DEGENERATE_POLYGON', 'triangulateSimplePolygon polygon area is zero');
  }
  let ccw;
  if (area > 0) {
    ccw = cleaned;
  } else {
    const n = cleaned.length;
    ccw = new Array(n);
    for (let i = 0; i < n; i += 1) ccw[i] = cleaned[n - 1 - i];
  }
  const triangles = earClipTriangulate(ccw);
  if (area < 0) {
    const out = new Array(triangles.length);
    for (let i = 0; i < triangles.length; i += 1) {
      const t = triangles[i];
      out[i] = [[t[0][0], t[0][1]], [t[2][0], t[2][1]], [t[1][0], t[1][1]]];
    }
    return out;
  }
  return triangles;
}

// ---- analytic shape builders ----

function arcSegments(rx, ry) {
  const maxRadius = Math.max(rx, ry);
  return Math.max(8, Math.min(64, Math.ceil(maxRadius)));
}

function dedupeConsecutive(points, length = points.length) {
  const eps = 1e-12;
  const out = new Array(length);
  let count = 0;
  for (let i = 0; i < length; i += 1) {
    const p = points[i];
    if (count > 0) {
      const last = out[count - 1];
      if (Math.abs(last[0] - p[0]) <= eps && Math.abs(last[1] - p[1]) <= eps) continue;
    }
    out[count] = p;
    count += 1;
  }
  while (count > 1) {
    const first = out[0];
    const last = out[count - 1];
    if (Math.abs(first[0] - last[0]) <= eps && Math.abs(first[1] - last[1]) <= eps) count -= 1;
    else break;
  }
  out.length = count;
  return out;
}

function fanFromCenter(boundary, cx, cy) {
  const n = boundary.length;
  const triangles = new Array(n);
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const a = boundary[i];
    const b = boundary[(i + 1) % n];
    if (orient2(cx, cy, a, b) === 0) continue;
    triangles[count] = [[cx, cy], [a[0], a[1]], [b[0], b[1]]];
    count += 1;
  }
  triangles.length = count;
  return triangles;
}

function normalizeRadii4(radiiInput, w, h) {
  if (radiiInput === undefined) return [[0, 0], [0, 0], [0, 0], [0, 0]];
  if (!isListLike(radiiInput) || radiiInput.length !== 4) {
    throw clipRangeError('INVALID_SHAPE', 'radii must be [[rx, ry] x 4] in CSS order (TL, TR, BR, BL)');
  }
  const radii = new Array(4);
  for (let i = 0; i < 4; i += 1) {
    const pair = radiiInput[i];
    if (!isListLike(pair) || pair.length !== 2) {
      throw clipRangeError('INVALID_SHAPE', `radii[${i}] must be [rx, ry]`);
    }
    const rx = readFinite(pair[0], `radii[${i}][0]`);
    const ry = readFinite(pair[1], `radii[${i}][1]`);
    if (rx < 0 || ry < 0) {
      throw clipRangeError('INVALID_SHAPE', `radii[${i}] must be >= 0`);
    }
    radii[i] = [rx, ry];
  }
  // CSS border-radius overlap correction: scale all radii uniformly so adjacent corner
  // radii never overlap along any side.
  let factor = 1;
  const h0 = radii[0][0] + radii[1][0];
  if (h0 > w) factor = Math.min(factor, w / h0);
  const h1 = radii[3][0] + radii[2][0];
  if (h1 > w) factor = Math.min(factor, w / h1);
  const v0 = radii[0][1] + radii[3][1];
  if (v0 > h) factor = Math.min(factor, h / v0);
  const v1 = radii[1][1] + radii[2][1];
  if (v1 > h) factor = Math.min(factor, h / v1);
  for (let i = 0; i < 4; i += 1) {
    const rx = radii[i][0];
    const ry = radii[i][1];
    radii[i] = [rx * factor, ry * factor];
  }
  return radii;
}

function buildRoundedRectBoundary(x, y, w, h, radii) {
  // CCW (y-up) boundary: BL arc -> BR arc -> TR arc -> TL arc.
  const points = new Array(260);
  let count = 0;
  for (let c = 0; c < 4; c += 1) {
    const r = radii[3 - c];
    const rx = r[0];
    const ry = r[1];
    if (!(rx > 0 && ry > 0)) {
      let sx;
      let sy;
      if (c === 0) {
        sx = x;
        sy = y;
      } else if (c === 1) {
        sx = x + w;
        sy = y;
      } else if (c === 2) {
        sx = x + w;
        sy = y + h;
      } else {
        sx = x;
        sy = y + h;
      }
      points[count] = [sx, sy];
      count += 1;
      continue;
    }
    let cx;
    let cy;
    let start;
    let end;
    if (c === 0) {
      cx = x + rx;
      cy = y + ry;
      start = Math.PI;
      end = Math.PI * 1.5;
    } else if (c === 1) {
      cx = x + w - rx;
      cy = y + ry;
      start = Math.PI * 1.5;
      end = Math.PI * 2;
    } else if (c === 2) {
      cx = x + w - rx;
      cy = y + h - ry;
      start = 0;
      end = Math.PI * 0.5;
    } else {
      cx = x + rx;
      cy = y + h - ry;
      start = Math.PI * 0.5;
      end = Math.PI;
    }
    const segments = arcSegments(rx, ry);
    for (let i = 0; i <= segments; i += 1) {
      const t = start + ((end - start) * i) / segments;
      points[count] = [cx + rx * Math.cos(t), cy + ry * Math.sin(t)];
      count += 1;
    }
  }
  return dedupeConsecutive(points, count);
}

function buildEvenOddFan(points, bbox) {
  const [minX, minY, maxX, maxY] = bbox;
  const span = Math.max(maxX - minX, maxY - minY, 1e-300);
  let pad = Math.max(1, span * 0.05);
  let ox = minX - pad;
  let oy = minY - pad;
  if (!(ox < minX)) {
    pad = Math.abs(minX) * 1e-6 + 1e-9;
    ox = minX - pad;
  }
  if (!(oy < minY)) {
    pad = Math.abs(minY) * 1e-6 + 1e-9;
    oy = minY - pad;
  }
  if (!(ox < minX) || !(oy < minY)) {
    throw clipRangeError('INVALID_POLYGON', 'polygon coordinates are too large to derive an exterior fan origin');
  }
  const n = points.length;
  const triangles = new Array(n);
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    const a = points[i];
    const b = points[(i + 1) % n];
    if (orient2(ox, oy, a, b) === 0) continue;
    triangles[count] = [[ox, oy], [a[0], a[1]], [b[0], b[1]]];
    count += 1;
  }
  triangles.length = count;
  return triangles;
}

function sumTriangleAreas(triangles) {
  let sum = 0;
  for (let i = 0; i < triangles.length; i += 1) sum += Math.abs(signedAreaOf(triangles[i]));
  return sum;
}

function normalizePolygonShape(shape, triangulateOverride) {
  let fillRule = 'nonzero';
  if (shape.fillRule !== undefined) {
    if (shape.fillRule !== 'nonzero' && shape.fillRule !== 'evenodd') {
      throw clipRangeError('INVALID_SHAPE', `fillRule must be 'nonzero' or 'evenodd', got ${String(shape.fillRule)}`);
    }
    fillRule = shape.fillRule;
  }
  let cleanedPoints = null;
  let triangles;
  let geometryBounds;
  if (shape.triangles !== undefined) {
    triangles = readTriangleList(shape.triangles, 'polygon.triangles', 'INVALID_SHAPE');
    geometryBounds = boundsOfTriangles(triangles);
  } else {
    if (shape.points === undefined) {
      throw clipRangeError('INVALID_POLYGON', 'polygon shape requires `points` or `triangles`');
    }
    const rawPoints = readPointList(shape.points, 'polygon.points', 3, 'INVALID_POLYGON');
    cleanedPoints = cleanPolygonPoints(rawPoints);
    if (cleanedPoints.length < 3) {
      throw clipRangeError('INVALID_POLYGON', 'polygon requires at least 3 distinct points');
    }
    const bbox = boundsOfPoints(cleanedPoints);
    if (!(bbox[2] - bbox[0] > 0) || !(bbox[3] - bbox[1] > 0)) {
      throw clipRangeError('DEGENERATE_POLYGON', 'polygon bounds have zero extent');
    }
    if (!(fanAbsoluteArea(cleanedPoints) > 0)) {
      throw clipRangeError('DEGENERATE_POLYGON', 'polygon has zero enclosed area (all points collinear)');
    }
    geometryBounds = bbox;
    if (fillRule === 'evenodd') {
      // Even-odd supports self-intersecting paths (e.g. bowtie) whose signed
      // shoelace area can cancel to zero, so degeneracy used fanAbsoluteArea above.
      triangles = buildEvenOddFan(cleanedPoints, bbox);
    } else {
      if (polygonSelfIntersects(cleanedPoints)) {
        throw clipRangeError(
          'SELF_INTERSECTING_NONZERO',
          'self-intersecting polygon is not supported with fillRule "nonzero"; use fillRule "evenodd" (exact fan parity) or supply explicit `triangles`',
        );
      }
      const area = signedAreaOf(cleanedPoints);
      if (!(Math.abs(area) > 0)) {
        throw clipRangeError('DEGENERATE_POLYGON', 'polygon shoelace area is zero');
      }
      if (triangulateOverride) {
        const overridePoints = new Array(cleanedPoints.length);
        for (let i = 0; i < cleanedPoints.length; i += 1) {
          const p = cleanedPoints[i];
          overridePoints[i] = [p[0], p[1]];
        }
        triangles = readTriangleList(
          triangulateOverride(overridePoints),
          'options.triangulate()',
          'TRIANGULATION_FAILED',
        );
      } else if (area > 0) {
        triangles = earClipTriangulate(cleanedPoints);
      } else {
        const n = cleanedPoints.length;
        const ccw = new Array(n);
        for (let i = 0; i < n; i += 1) ccw[i] = cleanedPoints[n - 1 - i];
        triangles = earClipTriangulate(ccw);
      }
    }
  }
  if (triangles.length === 0 || !(sumTriangleAreas(triangles) > 0)) {
    throw clipRangeError('DEGENERATE_POLYGON', 'polygon produced only degenerate triangles');
  }
  const bounds = normalizeBounds(shape.bounds, geometryBounds, 'polygon');
  return { kind: 'polygon', fillRule, bounds, triangles, points: cleanedPoints };
}

function normalizeRectShape(shape, kind) {
  const [x, y, w, h] = readRect(shape.rect, `${kind}.rect`);
  const radii = normalizeRadii4(shape.radii, w, h);
  let anyRounded = false;
  for (let i = 0; i < 4; i += 1) {
    if (radii[i][0] > 0 && radii[i][1] > 0) {
      anyRounded = true;
      break;
    }
  }
  const boundary = anyRounded
    ? buildRoundedRectBoundary(x, y, w, h, radii)
    : [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  const triangles = fanFromCenter(boundary, x + w / 2, y + h / 2);
  if (triangles.length === 0) {
    throw clipRangeError('DEGENERATE_POLYGON', `${kind} produced no triangles`);
  }
  const bounds = normalizeBounds(shape.bounds, [x, y, x + w, y + h], kind);
  return { kind, fillRule: null, bounds, triangles, radii };
}

function normalizeEllipseShape(shape, kind) {
  const cx = readFinite(shape.cx, `${kind}.cx`);
  const cy = readFinite(shape.cy, `${kind}.cy`);
  const rx = readFinite(shape.rx, `${kind}.rx`);
  let ry;
  if (shape.ry === undefined && kind === 'circle') ry = rx;
  else ry = readFinite(shape.ry, `${kind}.ry`);
  if (!(rx > 0) || !(ry > 0)) {
    throw clipRangeError('INVALID_SHAPE', `${kind} radii must be > 0, got rx=${rx} ry=${ry}`);
  }
  const total = arcSegments(rx, ry) * 4;
  const boundary = new Array(total);
  for (let i = 0; i < total; i += 1) {
    const angle = (i / total) * Math.PI * 2;
    boundary[i] = [cx + rx * Math.cos(angle), cy + ry * Math.sin(angle)];
  }
  const triangles = fanFromCenter(boundary, cx, cy);
  if (triangles.length === 0) {
    throw clipRangeError('DEGENERATE_POLYGON', `${kind} produced no triangles`);
  }
  const bounds = normalizeBounds(shape.bounds, [cx - rx, cy - ry, cx + rx, cy + ry], kind);
  return { kind, fillRule: null, bounds, triangles, center: [cx, cy], rx, ry };
}

/**
 * Validate and flatten a clip shape into triangle geometry.
 * Shapes:
 *   { kind: 'polygon', points: [[x,y],...], fillRule?: 'nonzero'|'evenodd', bounds?, triangles? }
 *   { kind: 'rect' | 'inset', rect: [x,y,w,h], radii?: [[rx,ry] x4], bounds? }
 *   { kind: 'circle' | 'ellipse', cx, cy, rx, ry?, bounds? }
 * `bounds` is optional; when provided it must cover the shape geometry.
 * Returns `{ kind, fillRule, bounds: [x,y,w,h], triangles: [[[x,y],[x,y],[x,y]],...] }`.
 */
export function normalizeClipShape(shape, options = {}) {
  if (!isObjectLike(shape)) {
    throw clipRangeError('INVALID_SHAPE', 'clip shape must be an object');
  }
  const opts = isObjectLike(options) ? options : {};
  const triangulate = opts.triangulate;
  if (triangulate !== undefined && triangulate !== null && typeof triangulate !== 'function') {
    throw clipRangeError('INVALID_OPTIONS', 'options.triangulate must be a function');
  }
  const kind = shape.kind;
  if (typeof kind !== 'string' || !STENCIL_CLIP_SHAPE_KINDS.includes(kind)) {
    throw clipRangeError('INVALID_SHAPE', `unsupported clip shape kind ${String(kind)}; expected one of ${STENCIL_CLIP_SHAPE_KINDS.join(', ')}`);
  }
  if (kind === 'polygon') return normalizePolygonShape(shape, triangulate || null);
  if (kind === 'rect' || kind === 'inset') return normalizeRectShape(shape, kind);
  return normalizeEllipseShape(shape, kind);
}

function flattenTriangles(triangles) {
  if (triangles && typeof triangles === 'object') {
    const cached = triangles[FLAT_TRIANGLES_CACHE];
    if (cached !== undefined) return cached;
  }
  const out = new Float32Array(triangles.length * 6);
  let o = 0;
  for (let i = 0; i < triangles.length; i += 1) {
    const tri = triangles[i];
    for (let k = 0; k < 3; k += 1) {
      const p = tri[k];
      out[o] = p[0];
      out[o + 1] = p[1];
      o += 2;
    }
  }
  if (triangles && typeof triangles === 'object' && Object.isExtensible(triangles)) {
    Object.defineProperty(triangles, FLAT_TRIANGLES_CACHE, { value: out, enumerable: false, configurable: true });
  }
  return out;
}

function bboxQuadVertices(bounds) {
  if (bounds && typeof bounds === 'object') {
    const cached = bounds[BBOX_QUAD_CACHE];
    if (cached !== undefined) return cached;
  }
  const [x, y, w, h] = bounds;
  const x1 = x + w;
  const y1 = y + h;
  const out = new Float32Array(12);
  out[0] = x;
  out[1] = y;
  out[2] = x1;
  out[3] = y;
  out[4] = x1;
  out[5] = y1;
  out[6] = x;
  out[7] = y;
  out[8] = x1;
  out[9] = y1;
  out[10] = x;
  out[11] = y1;
  if (bounds && typeof bounds === 'object' && Object.isExtensible(bounds)) {
    Object.defineProperty(bounds, BBOX_QUAD_CACHE, { value: out, enumerable: false, configurable: true });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * Create a stencil clip stack bound to a WebGL2 context and a geometry draw callback.
 * See the module header for the full protocol, mathematics and state discipline.
 */
export function createStencilClipStack(gl, options = {}) {
  if (!isObjectLike(gl)) {
    throw clipTypeError('INVALID_GL', 'createStencilClipStack requires a GL context object');
  }
  for (let mi = 0; mi < REQUIRED_GL_METHODS.length; mi += 1) {
    const method = REQUIRED_GL_METHODS[mi];
    if (typeof gl[method] !== 'function') {
      throw clipTypeError('INVALID_GL', `gl.${method} must be a function`);
    }
  }
  if (!isObjectLike(options)) {
    throw clipTypeError('INVALID_OPTIONS', 'createStencilClipStack options must be an object');
  }
  const drawGeometry = options.drawGeometry;
  if (typeof drawGeometry !== 'function') {
    throw clipTypeError('INVALID_DRAW_CALLBACK', 'options.drawGeometry must be a function');
  }
  const clearStencilBit = options.clearStencilBit === undefined ? null : options.clearStencilBit;
  if (clearStencilBit !== null && typeof clearStencilBit !== 'function') {
    throw clipTypeError('INVALID_OPTIONS', 'options.clearStencilBit must be a function');
  }
  const setClipScissor = options.setClipScissor === undefined ? null : options.setClipScissor;
  if (setClipScissor !== null && typeof setClipScissor !== 'function') {
    throw clipTypeError('INVALID_OPTIONS', 'options.setClipScissor must be a function');
  }
  const triangulateOverride = options.triangulate === undefined ? null : options.triangulate;
  if (triangulateOverride !== null && typeof triangulateOverride !== 'function') {
    throw clipTypeError('INVALID_OPTIONS', 'options.triangulate must be a function');
  }
  let maxDepth = MAX_NESTED_STENCIL_DEPTH;
  if (options.maxDepth !== undefined) {
    if (!Number.isInteger(options.maxDepth) || options.maxDepth < 1 || options.maxDepth > MAX_NESTED_STENCIL_DEPTH) {
      throw clipRangeError('INVALID_OPTIONS', `options.maxDepth must be an integer in 1..${MAX_NESTED_STENCIL_DEPTH}, got ${String(options.maxDepth)}`);
    }
    maxDepth = options.maxDepth;
  }
  const overflowMode = options.overflowMode === undefined ? 'descriptor' : options.overflowMode;
  if (overflowMode !== 'descriptor' && overflowMode !== 'throw') {
    throw clipRangeError('INVALID_OPTIONS', `options.overflowMode must be 'descriptor' or 'throw', got ${String(overflowMode)}`);
  }

  const frames = [];
  const snapshotPool = createSnapshotPool();
  let stencilLevelCount = 0;
  let activeMask = 0;
  let overflowDepth = 0;
  let emptyDepth = 0;
  let entryState = null;
  let drawClippedFrame = null;

  const normalizeOptions = triangulateOverride === null ? DEFAULT_EMPTY_OPTIONS : Object.freeze({ triangulate: triangulateOverride });

  function normalizeShapeOrThrow(shape) {
    if (triangulateOverride === null && shape !== null && typeof shape === 'object') {
      let pre;
      try {
        pre = shape[STENCIL_CLIP_PRE_NORMALIZED];
      } catch (err) {
        throw clipGlError('shape[STENCIL_CLIP_PRE_NORMALIZED] read', err);
      }
      if (pre !== undefined && pre !== null && typeof pre === 'object') return pre;
    }
    return normalizeClipShape(shape, normalizeOptions);
  }

  function recomputeCounts() {
    let mask = 0;
    let overflow = 0;
    let empty = 0;
    let stencil = 0;
    for (let i = 0; i < frames.length; i += 1) {
      const frame = frames[i];
      if (frame.mode === 'stencil') {
        mask |= frame.bit;
        stencil += 1;
      } else if (frame.mode === 'fbo-overflow') overflow += 1;
      else empty += 1;
    }
    activeMask = mask;
    overflowDepth = overflow;
    emptyDepth = empty;
    stencilLevelCount = stencil;
    return mask;
  }

  function captureEntryState() {
    if (entryState !== null) {
      captureInto(entryState, gl);
      return;
    }
    const slot = acquireSnapshot(snapshotPool);
    let captured = false;
    try {
      captureInto(slot, gl);
      captured = true;
    } finally {
      if (captured) entryState = slot;
      else releaseSnapshot(snapshotPool, slot);
    }
  }

  // Clear one level's stencil bit over its bounds. The caller has already applied the
  // mask-build state; this configures stencil state, then either delegates to the
  // optional clearStencilBit hook or draws the bounding-box quad with ZERO.
  function clearBitRegion(level, bit, bounds, phase) {
    call1(gl, 'stencilMask', bit);
    call3(gl, 'stencilFunc', enumOf(gl, 'ALWAYS'), 0, 0xff);
    const keep = enumOf(gl, 'KEEP');
    call3(gl, 'stencilOp', keep, keep, enumOf(gl, 'ZERO'));
    if (clearStencilBit) {
      clearStencilBit({ gl, level, bit, bounds: bounds.slice(), phase });
    } else {
      drawGeometry(bboxQuadVertices(bounds), enumOf(gl, 'TRIANGLES'));
    }
  }

  function pushNormalized(normalized, internalOnly = false) {
    const stencilLevel = stencilLevelCount;
    const depth = frames.length + 1;
    if (stencilLevel >= maxDepth) {
      if (overflowMode === 'throw') {
        const err = clipRangeError(
          'DEPTH_EXCEEDED',
          `clip nesting depth ${depth} exceeds the stencil bit budget of ${maxDepth} levels; an FBO mask overflow layer is required for deeper nesting`,
        );
        err.depth = depth;
        err.maxDepth = maxDepth;
        err.activeMask = activeMask;
        throw err;
      }
      // Depth budget exhausted: no GL work; the caller routes the subtree into an FBO
      // mask layer (blueprint §4.4). The overflow frame keeps push/pop balanced.
      const overflowFrame = {
        mode: 'fbo-overflow',
        level: null,
        bit: 0,
        depth,
        bounds: normalized.bounds.slice(),
        activeMask,
      };
      frames.push(overflowFrame);
      overflowDepth += 1;
      if (internalOnly) return undefined;
      return {
        mode: 'fbo-overflow',
        reason: 'clip-depth-exceeded',
        depth,
        level: null,
        bit: 0,
        activeMask,
        bounds: normalized.bounds.slice(),
        maxDepth,
      };
    }
    const level = stencilLevel;
    const bit = 1 << level;
    const before = acquireSnapshot(snapshotPool);
    let keepEntrySnapshot = false;
    try {
      captureInto(before, gl);
      try {
        applyMaskBuildState(gl);
        clearBitRegion(level, bit, normalized.bounds, 'push');
        call1(gl, 'stencilMask', bit);
        call3(gl, 'stencilFunc', enumOf(gl, 'ALWAYS'), 0, 0);
        const keep = enumOf(gl, 'KEEP');
        call3(gl, 'stencilOp', keep, keep, enumOf(gl, 'INVERT'));
        if (setClipScissor) setClipScissor(normalized.bounds.slice());
        drawGeometry(flattenTriangles(normalized.triangles), enumOf(gl, 'TRIANGLES'));
      } finally {
        restoreGlState(gl, before);
      }
      keepEntrySnapshot = frames.length === 0;
      if (keepEntrySnapshot) entryState = before;
    } finally {
      if (!keepEntrySnapshot) releaseSnapshot(snapshotPool, before);
    }
    stencilLevelCount += 1;
    activeMask |= bit;
    const stored = {
      mode: 'stencil',
      level,
      bit,
      depth,
      bounds: normalized.bounds,
      activeMask,
    };
    frames.push(stored);
    if (internalOnly) return undefined;
    return {
      mode: 'stencil',
      depth,
      level,
      bit,
      activeMask,
      bounds: normalized.bounds.slice(),
      fillRule: normalized.fillRule,
      triangleCount: normalized.triangles.length,
    };
  }

  function push(shape) {
    return pushNormalized(normalizeShapeOrThrow(shape));
  }

  // Push an empty clip region (valid CSS shape with zero coverage). No stencil bit
  // is consumed and no GL work is issued; content draws under it use STENCIL_TEST
  // NEVER until pop().
  function pushEmpty(boundsInput) {
    const bounds = normalizeEmptyClipBounds(boundsInput);
    if (frames.length === 0) captureEntryState();
    const depth = frames.length + 1;
    frames.push({ mode: 'empty', level: null, bit: 0, depth, bounds, activeMask });
    emptyDepth += 1;
    return {
      mode: 'empty',
      reason: 'empty-clip',
      depth,
      level: null,
      bit: 0,
      activeMask,
      bounds: bounds.slice(),
      emptyDepth,
    };
  }

  function pop() {
    if (frames.length === 0) {
      throw clipStateError('STACK_UNDERFLOW', 'pop() called with an empty stencil clip stack');
    }
    const frame = frames[frames.length - 1];
    if (frame.mode === 'fbo-overflow') {
      frames.pop();
      overflowDepth -= 1;
      return {
        mode: 'fbo-overflow',
        reason: 'clip-depth-exceeded',
        depth: frame.depth,
        level: null,
        bit: 0,
        activeMask,
        bounds: frame.bounds.slice(),
      };
    }
    if (frame.mode === 'empty') {
      frames.pop();
      emptyDepth -= 1;
      if (emptyDepth > 0) {
        applyEmptyContentOverlay(gl);
      } else if (activeMask !== 0) {
        applyContentOverlay(gl, activeMask);
      } else {
        const restoreTarget = entryState;
        entryState = null;
        try {
          restoreGlState(gl, restoreTarget || defaultGlState());
        } finally {
          if (restoreTarget) releaseSnapshot(snapshotPool, restoreTarget);
        }
      }
      return {
        mode: 'empty',
        reason: 'empty-clip',
        depth: frame.depth,
        level: null,
        bit: 0,
        activeMask,
        bounds: frame.bounds.slice(),
      };
    }
    const before = acquireSnapshot(snapshotPool);
    try {
      captureInto(before, gl);
      try {
        applyMaskBuildState(gl);
        clearBitRegion(frame.level, frame.bit, frame.bounds, 'pop');
      } finally {
        restoreGlState(gl, before);
      }
    } finally {
      releaseSnapshot(snapshotPool, before);
    }
    frames.pop();
    stencilLevelCount -= 1;
    activeMask &= ~frame.bit;
    if (emptyDepth > 0) {
      applyEmptyContentOverlay(gl);
    } else if (activeMask !== 0) {
      applyContentOverlay(gl, activeMask);
    } else {
      const restoreTarget = entryState;
      entryState = null;
      try {
        restoreGlState(gl, restoreTarget || defaultGlState());
      } finally {
        if (restoreTarget) releaseSnapshot(snapshotPool, restoreTarget);
      }
    }
    return {
      mode: 'stencil',
      depth: frame.depth,
      level: frame.level,
      bit: frame.bit,
      activeMask,
      bounds: frame.bounds.slice(),
      cleared: true,
    };
  }

  function buildDescriptor() {
    const depth = frames.length;
    const overflowCount = overflowDepth;
    const emptyCount = emptyDepth;
    const overflow = overflowCount > 0;
    if (depth === 0) {
      const keep = enumOf(gl, 'KEEP');
      return {
        stencilTest: false,
        stencilFunc: enumOf(gl, 'ALWAYS'),
        ref: 0,
        mask: 0xff,
        stencilMask: 0xff,
        stencilOp: [keep, keep, keep],
        depth: 0,
        activeStencilDepth: 0,
        overflowDepth: 0,
        emptyDepth: 0,
        activeMask: 0,
        overflow: false,
        empty: false,
        mode: 'none',
        bits: [],
        restore: NOOP_RESTORE,
      };
    }
    const mask = activeMask;
    if (emptyCount > 0) {
      const bits = new Array(stencilLevelCount);
      let bitCount = 0;
      for (let i = 0; i < depth; i += 1) {
        const frame = frames[i];
        if (frame.mode === 'stencil') {
          bits[bitCount] = frame.bit;
          bitCount += 1;
        }
      }
      const before = captureGlState(gl);
      applyEmptyContentOverlay(gl);
      const keep = enumOf(gl, 'KEEP');
      return {
        stencilTest: true,
        stencilFunc: enumOf(gl, 'NEVER'),
        ref: 0,
        mask: 0xff,
        stencilMask: 0,
        stencilOp: [keep, keep, keep],
        depth,
        activeStencilDepth: bitCount,
        overflowDepth: overflowCount,
        emptyDepth: emptyCount,
        activeMask: mask,
        overflow,
        empty: true,
        mode: 'empty',
        bits,
        restore() {
          restoreGlState(gl, before);
        },
      };
    }
    if (mask === 0) {
      const keep = enumOf(gl, 'KEEP');
      return {
        stencilTest: false,
        stencilFunc: enumOf(gl, 'ALWAYS'),
        ref: 0,
        mask: 0xff,
        stencilMask: 0xff,
        stencilOp: [keep, keep, keep],
        depth,
        activeStencilDepth: 0,
        overflowDepth: overflowCount,
        emptyDepth: 0,
        activeMask: 0,
        overflow,
        empty: false,
        mode: overflow ? 'fbo-overflow' : 'none',
        bits: [],
        restore: NOOP_RESTORE,
      };
    }
    const bits = new Array(stencilLevelCount);
    let bitCount = 0;
    for (let i = 0; i < depth; i += 1) {
      const frame = frames[i];
      if (frame.mode === 'stencil') {
        bits[bitCount] = frame.bit;
        bitCount += 1;
      }
    }
    const before = captureGlState(gl);
    applyContentOverlay(gl, mask);
    const keep = enumOf(gl, 'KEEP');
    return {
      stencilTest: true,
      stencilFunc: enumOf(gl, 'EQUAL'),
      ref: mask,
      mask,
      stencilMask: 0,
      stencilOp: [keep, keep, keep],
      depth,
      activeStencilDepth: bitCount,
      overflowDepth: overflowCount,
      emptyDepth: 0,
      activeMask: mask,
      overflow,
      empty: false,
      mode: overflow ? 'fbo-overflow' : 'stencil',
      bits,
      restore() {
        restoreGlState(gl, before);
      },
    };
  }

  /**
   * Apply the content-draw stencil state on top of the current GL state and return a
   * descriptor `{ stencilTest, stencilFunc, ref, mask, stencilMask: 0, depth,
   * activeStencilDepth, overflowDepth, emptyDepth, activeMask, overflow, empty, mode,
   * bits, restore() }`. Non-empty shapes use stencilFunc(EQUAL, activeMask, activeMask);
   * an active pushEmpty() frame uses stencilFunc(NEVER, 0, 0xff) so nothing paints.
   * With an empty stack no GL state is touched and `stencilTest` is false. Caller draws
   * content before calling `restore()` (or before `pop()`; pop() restores parent/entry
   * state).
   */
  function prepareForContentDraw() {
    return buildDescriptor();
  }

  /**
   * Push one shape (or an array of shapes), run `drawSubtreeFn(descriptor)` with the
   * content stencil state applied, then restore state and pop every pushed level in
   * `finally` — including when `drawSubtreeFn` throws. Returns `drawSubtreeFn`'s result.
   */
  function withClip(shapeOrShapes, drawSubtreeFn) {
    if (typeof drawSubtreeFn !== 'function') {
      throw clipTypeError('INVALID_OPTIONS', 'withClip requires a draw callback function');
    }
    const isList = Array.isArray(shapeOrShapes);
    const listLength = isList ? shapeOrShapes.length : 1;
    if (listLength === 0) {
      throw clipRangeError('INVALID_SHAPE', 'withClip requires at least one clip shape');
    }
    // Validate and normalize every shape before touching GL so invalid input never
    // leaves partial stack or GL state behind.
    const normalizedList = new Array(listLength);
    if (isList) {
      for (let i = 0; i < listLength; i += 1) normalizedList[i] = normalizeShapeOrThrow(shapeOrShapes[i]);
    } else {
      normalizedList[0] = normalizeShapeOrThrow(shapeOrShapes);
    }
    const beforeState = acquireSnapshot(snapshotPool);
    let capturedBefore = false;
    try {
      captureInto(beforeState, gl);
      capturedBefore = true;
      let pushedCount = 0;
      try {
        for (let i = 0; i < normalizedList.length; i += 1) {
          pushNormalized(normalizedList[i], true);
          pushedCount += 1;
        }
        const descriptor = buildDescriptor();
        try {
          return drawSubtreeFn(descriptor);
        } finally {
          restoreGlState(gl, beforeState);
        }
      } finally {
        try {
          unwindPops(pushedCount);
        } finally {
          restoreGlState(gl, beforeState);
        }
      }
    } finally {
      if (capturedBefore) releaseSnapshot(snapshotPool, beforeState);
    }
  }

  function unwindPops(count) {
    if (count <= 0) return;
    try {
      pop();
    } finally {
      unwindPops(count - 1);
    }
  }

  function getActiveMask() {
    return activeMask;
  }

  // Single-shape clipped draw with a single ambient-state capture for
  // push(mask clear + coverage) + content overlay + pop(clear), instead of
  // capturing/replaying a full GL snapshot for every phase. Only valid for a
  // fresh (empty) stack; nested stacks use the exact push/pop
  // sequence so parent-level content overlays stay intact. Returns a push-like
  // result ({ mode: 'stencil' | 'fbo-overflow', depth, ... }); overflow never
  // touches GL or leaves a frame on the stack (net same as push + pop).
  function drawClipped(shape, drawContent) {
    if (typeof drawContent !== 'function') {
      throw clipTypeError('INVALID_OPTIONS', 'drawClipped requires a draw callback function');
    }
    const normalized = normalizeShapeOrThrow(shape);
    const stencilLevel = stencilLevelCount;
    const depth = frames.length + 1;
    if (stencilLevel >= maxDepth) {
      if (overflowMode === 'throw') {
        const err = clipRangeError(
          'DEPTH_EXCEEDED',
          `clip nesting depth ${depth} exceeds the stencil bit budget of ${maxDepth} levels; an FBO mask overflow layer is required for deeper nesting`,
        );
        err.depth = depth;
        err.maxDepth = maxDepth;
        err.activeMask = activeMask;
        throw err;
      }
      return {
        mode: 'fbo-overflow',
        reason: 'clip-depth-exceeded',
        depth,
        level: null,
        bit: 0,
        activeMask,
        bounds: normalized.bounds.slice(),
        maxDepth,
      };
    }
    if (frames.length > 0) {
      const pushed = pushNormalized(normalized);
      if (pushed.mode !== 'stencil') return pushed;
      try {
        const descriptor = buildDescriptor();
        try {
          drawContent(descriptor);
        } finally {
          if (descriptor && typeof descriptor.restore === 'function') descriptor.restore();
        }
      } finally {
        pop();
      }
      return pushed;
    }
    const level = 0;
    const bit = 1;
    // M37: bounds stays the (possibly cached) normalized bounds array for the
    // internal clears so the bbox-quad memo hits across runs; the returned
    // descriptor slices it so callers never alias cached geometry.
    const bounds = normalized.bounds;
    const before = acquireSnapshot(snapshotPool);
    let maskFailed = true;
    try {
      captureTouchedInto(before, gl, setClipScissor !== null || clearStencilBit !== null);
      try {
        applyMaskBuildState(gl);
        clearBitRegion(level, bit, bounds, 'push');
        call1(gl, 'stencilMask', bit);
        call3(gl, 'stencilFunc', enumOf(gl, 'ALWAYS'), 0, 0);
        const keep = enumOf(gl, 'KEEP');
        call3(gl, 'stencilOp', keep, keep, enumOf(gl, 'INVERT'));
        if (setClipScissor) setClipScissor(bounds.slice());
        drawGeometry(flattenTriangles(normalized.triangles), enumOf(gl, 'TRIANGLES'));
        maskFailed = false;
      } finally {
        if (maskFailed) restoreClipTouchedState(gl, before);
      }
    } finally {
      if (maskFailed) releaseSnapshot(snapshotPool, before);
    }
    stencilLevelCount = 1;
    activeMask |= bit;
    const stored = drawClippedFrame || (drawClippedFrame = { mode: 'stencil', level, bit, depth: 1, bounds, activeMask });
    stored.bounds = bounds;
    stored.activeMask = activeMask;
    frames.push(stored);
    const keep = enumOf(gl, 'KEEP');
    const descriptor = {
      stencilTest: true,
      stencilFunc: enumOf(gl, 'EQUAL'),
      ref: activeMask,
      mask: activeMask,
      stencilMask: 0,
      stencilOp: [keep, keep, keep],
      depth,
      activeStencilDepth: 1,
      overflowDepth: 0,
      emptyDepth: 0,
      activeMask,
      overflow: false,
      empty: false,
      mode: 'stencil',
      bits: [bit],
      restore: NOOP_RESTORE,
    };
    try {
      restoreClipTouchedState(gl, before);
      applyContentOverlay(gl, activeMask);
      drawContent(descriptor);
    } finally {
      try {
        // M37: applyMaskBuildState + clearBitRegion overwrite every cap,
        // colorMask and (front/back) stencil field the pop clear depends on,
        // so the intermediate ambient restore is only observable to a custom
        // clearStencilBit hook; keep it for that hook and skip it on the
        // default bounding-box-quad path (one fewer full state replay).
        if (clearStencilBit) restoreClipTouchedState(gl, before);
        applyMaskBuildState(gl);
        clearBitRegion(level, bit, bounds, 'pop');
      } finally {
        frames.pop();
        entryState = null;
        recomputeCounts();
        try {
          restoreClipTouchedState(gl, before);
        } finally {
          releaseSnapshot(snapshotPool, before);
        }
      }
    }
    return {
      mode: 'stencil',
      depth,
      level,
      bit,
      activeMask: bit,
      bounds: bounds.slice(),
      fillRule: normalized.fillRule,
      triangleCount: normalized.triangles.length,
    };
  }

  function getState() {
    const depth = frames.length;
    const bits = new Array(stencilLevelCount);
    let bitCount = 0;
    const replay = new Array(depth);
    for (let i = 0; i < depth; i += 1) {
      const frame = frames[i];
      if (frame.mode === 'stencil') {
        bits[bitCount] = frame.bit;
        bitCount += 1;
      }
      replay[i] = {
        mode: frame.mode,
        level: frame.level,
        bit: frame.bit,
        depth: frame.depth,
        bounds: frame.bounds.slice(),
        activeMask: frame.activeMask,
      };
    }
    const overflowCount = overflowDepth;
    const emptyCount = emptyDepth;
    return {
      depth,
      activeStencilDepth: bitCount,
      overflowDepth: overflowCount,
      emptyDepth: emptyCount,
      overflow: overflowCount > 0,
      empty: emptyCount > 0,
      activeMask,
      bits,
      maxDepth,
      frames: replay,
    };
  }

  return {
    push,
    pushEmpty,
    pop,
    withClip,
    drawClipped,
    prepareForContentDraw,
    getActiveMask,
    getState,
  };
}
