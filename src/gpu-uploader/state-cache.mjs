// Cached WebGL2 state setters with redundant-call elimination.
// Pure JS, browser-safe: no Node built-ins and no host globals.
// External code that mutates raw gl state behind this cache must call invalidateAll()
// or invalidate(scope) for the affected state group (no argument clears everything).

const UNKNOWN = Symbol('gpu-uploader.state-cache.unknown');
const ABSENT_CONSTANT = Symbol('gpu-uploader.state-cache.absent-constant');
const STATE_CACHE_BIND_EPOCHS = new WeakMap();

export function stateCacheBindEpoch(cache) {
  return cache && (typeof cache === 'object' || typeof cache === 'function')
    ? (STATE_CACHE_BIND_EPOCHS.get(cache) || 0)
    : 0;
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

// Snapshot dictionaries are keyed by String(target/unit) for primitives and
// plain objects with default prototype coercion. Keys requiring user coercion
// hooks or null-prototype stringification fail closed with TypeError; a
// '__proto__' key becomes an own data property rather than invoking the
// Object.prototype setter on the fresh result object.
function safeSnapshotKey(value) {
  const t = typeof value;
  if (t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (Object.getPrototypeOf(value) === Object.prototype
    && Object.getOwnPropertyDescriptor(value, 'toString') === undefined
    && Object.getOwnPropertyDescriptor(value, 'valueOf') === undefined) {
    return String(value);
  }
  throw new TypeError('createGLStateCache: snapshot key must be primitive or a plain object without own coercion hooks');
}

function setSnapshotEntry(dict, key, value) {
  Object.defineProperty(dict, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

// Canonicalize -0 to +0 in snapshot output (Object.is distinguishes them);
// stored cache identity/comparison semantics are unchanged.
function normalizeZero(value) {
  return value === 0 ? 0 : value;
}

export function createGLStateCache(gl) {
  if (!isObjectLike(gl)) throw new TypeError('createGLStateCache: gl must be a WebGL2 context or mock object');
  let currentGl = gl;

  let program = UNKNOWN;
  let drawFramebuffer = UNKNOWN;
  let readFramebuffer = UNKNOWN;
  let activeTextureUnit = UNKNOWN;
  let blendSrc = UNKNOWN;
  let blendDst = UNKNOWN;
  let blendEquationMode = UNKNOWN;
  let stencilFuncValue = UNKNOWN;
  let stencilRef = UNKNOWN;
  let stencilMaskValue = UNKNOWN;
  let stencilOpSfail = UNKNOWN;
  let stencilOpDpfail = UNKNOWN;
  let stencilOpDppass = UNKNOWN;
  let stencilWriteMask = UNKNOWN;
  let colorMaskR = UNKNOWN;
  let colorMaskG = UNKNOWN;
  let colorMaskB = UNKNOWN;
  let colorMaskA = UNKNOWN;
  let viewportX = UNKNOWN;
  let viewportY = UNKNOWN;
  let viewportW = UNKNOWN;
  let viewportH = UNKNOWN;
  let scissorX = UNKNOWN;
  let scissorY = UNKNOWN;
  let scissorW = UNKNOWN;
  let scissorH = UNKNOWN;
  let currentVao = UNKNOWN;

  const enabledCaps = new Map();
  const bufferBindings = new Map();
  const elementBufferByVao = new Map();
  const vaoAttribPointers = new Map();
  const vaoAttribEnabled = new Map();
  const textureBindingsByUnit = new Map();

  let skippedRedundantCalls = 0;
  let appliedCalls = 0;
  let invalidations = 0;

  function callGL(method, args) {
    let fn;
    try {
      fn = currentGl[method];
    } catch (err) {
      throw new TypeError(`createGLStateCache: underlying gl.${method} is not a function`, { cause: err });
    }
    if (typeof fn !== 'function') {
      throw new TypeError(`createGLStateCache: underlying gl.${method} is not a function`);
    }
    fn.apply(currentGl, args);
    appliedCalls += 1;
  }

  function skip() {
    skippedRedundantCalls += 1;
  }

  // Throwing gl constant getters fail closed with a typed TypeError carrying
  // the getter's error on cause (never leaking raw host errors or degrading).
  // Reads return the raw constant (or ABSENT_CONSTANT) so the hot query path
  // allocates no wrapper object per read.
  function readGlConstant(name) {
    try {
      return currentGl[name];
    } catch (err) {
      throw new TypeError(`createGLStateCache: gl.${name} constant getter threw`, { cause: err });
    }
  }

  function isFramebufferTarget(target, kind) {
    if (kind === 'draw') {
      const constant = readGlConstant('DRAW_FRAMEBUFFER');
      return constant !== ABSENT_CONSTANT && constant !== undefined && target === constant;
    }
    if (kind === 'read') {
      const constant = readGlConstant('READ_FRAMEBUFFER');
      return constant !== ABSENT_CONSTANT && constant !== undefined && target === constant;
    }
    const constant = readGlConstant('FRAMEBUFFER');
    return constant !== ABSENT_CONSTANT && constant !== undefined && target === constant;
  }

  function isElementArrayBufferTarget(target) {
    const constant = readGlConstant('ELEMENT_ARRAY_BUFFER');
    return constant !== ABSENT_CONSTANT && constant !== undefined && target === constant;
  }

  function isArrayBufferTarget(target) {
    const constant = readGlConstant('ARRAY_BUFFER');
    return constant !== ABSENT_CONSTANT && constant !== undefined && target === constant;
  }

  function currentArrayBufferBinding() {
    const constant = readGlConstant('ARRAY_BUFFER');
    if (constant === ABSENT_CONSTANT || !isArrayBufferTarget(constant)) return UNKNOWN;
    return bufferBindings.has(constant) ? bufferBindings.get(constant) : UNKNOWN;
  }

  function textureBucketForCurrentUnit() {
    let bucket = textureBindingsByUnit.get(activeTextureUnit);
    if (!bucket) {
      bucket = new Map();
      textureBindingsByUnit.set(activeTextureUnit, bucket);
    }
    return bucket;
  }

  function attribPointerBucketForCurrentVao() {
    let bucket = vaoAttribPointers.get(currentVao);
    if (!bucket) {
      bucket = new Map();
      vaoAttribPointers.set(currentVao, bucket);
    }
    return bucket;
  }

  function attribEnabledBucketForCurrentVao() {
    let bucket = vaoAttribEnabled.get(currentVao);
    if (!bucket) {
      bucket = new Map();
      vaoAttribEnabled.set(currentVao, bucket);
    }
    return bucket;
  }

  let recordBindingChange = () => {};

  // Single source of truth for cache clearing: invalidateAll() and scoped
  // invalidate(scope) share these reset groups so a partial clear can never
  // drift from the full reset.
  const SCOPE_ALIASES = new Map([
    ['program', 'program'],
    ['framebuffers', 'framebuffers'],
    ['framebuffer', 'framebuffers'],
    ['fbo', 'framebuffers'],
    ['textures', 'textures'],
    ['texture', 'textures'],
    ['textureUnits', 'textures'],
    ['activeTexture', 'activeTexture'],
    ['buffers', 'buffers'],
    ['buffer', 'buffers'],
    ['vao', 'vao'],
    ['vertexArray', 'vao'],
    ['vertexArrays', 'vao'],
    ['attribs', 'attribs'],
    ['vertexAttribs', 'attribs'],
    ['caps', 'caps'],
    ['capabilities', 'caps'],
    ['blend', 'blend'],
    ['stencil', 'stencil'],
    ['colorMask', 'colorMask'],
    ['viewport', 'viewport'],
    ['scissor', 'scissor'],
    ['fixedFunction', 'fixedFunction'],
    ['fixed', 'fixedFunction'],
    ['pipeline', 'fixedFunction'],
  ]);

  const SCOPE_RESETS = new Map([
    ['program', () => { program = UNKNOWN; }],
    ['framebuffers', () => { drawFramebuffer = UNKNOWN; readFramebuffer = UNKNOWN; }],
    ['textures', () => { activeTextureUnit = UNKNOWN; textureBindingsByUnit.clear(); }],
    ['activeTexture', () => { activeTextureUnit = UNKNOWN; }],
    ['buffers', () => { bufferBindings.clear(); elementBufferByVao.clear(); }],
    ['vao', () => {
      currentVao = UNKNOWN;
      elementBufferByVao.clear();
      vaoAttribPointers.clear();
      vaoAttribEnabled.clear();
    }],
    ['attribs', () => { vaoAttribPointers.clear(); vaoAttribEnabled.clear(); }],
    ['caps', () => { enabledCaps.clear(); }],
    ['blend', () => { blendSrc = UNKNOWN; blendDst = UNKNOWN; blendEquationMode = UNKNOWN; }],
    ['stencil', () => {
      stencilFuncValue = UNKNOWN;
      stencilRef = UNKNOWN;
      stencilMaskValue = UNKNOWN;
      stencilOpSfail = UNKNOWN;
      stencilOpDpfail = UNKNOWN;
      stencilOpDppass = UNKNOWN;
      stencilWriteMask = UNKNOWN;
    }],
    ['colorMask', () => {
      colorMaskR = UNKNOWN;
      colorMaskG = UNKNOWN;
      colorMaskB = UNKNOWN;
      colorMaskA = UNKNOWN;
    }],
    ['viewport', () => {
      viewportX = UNKNOWN;
      viewportY = UNKNOWN;
      viewportW = UNKNOWN;
      viewportH = UNKNOWN;
    }],
    ['scissor', () => {
      scissorX = UNKNOWN;
      scissorY = UNKNOWN;
      scissorW = UNKNOWN;
      scissorH = UNKNOWN;
    }],
    ['fixedFunction', () => {
      SCOPE_RESETS.get('blend')();
      SCOPE_RESETS.get('stencil')();
      SCOPE_RESETS.get('colorMask')();
      SCOPE_RESETS.get('viewport')();
      SCOPE_RESETS.get('scissor')();
    }],
  ]);
  const INVALIDATE_ALL_SCOPES = [
    'program', 'framebuffers', 'textures', 'buffers', 'vao',
    'caps', 'blend', 'stencil', 'colorMask', 'viewport', 'scissor',
  ];

  const api = {
    get gl() {
      return currentGl;
    },

    setContext(nextGl) {
      if (!isObjectLike(nextGl)) throw new TypeError('createGLStateCache.setContext: nextGl must be a WebGL2 context or mock object');
      currentGl = nextGl;
      api.invalidateAll();
    },

    get skippedRedundantCalls() {
      return skippedRedundantCalls;
    },

    useProgram(nextProgram) {
      if (program !== UNKNOWN && Object.is(program, nextProgram)) return skip();
      callGL('useProgram', [nextProgram]);
      program = nextProgram;
    },

    bindFramebuffer(target, framebuffer) {
      if (isFramebufferTarget(target, 'framebuffer')) {
        if (drawFramebuffer !== UNKNOWN && readFramebuffer !== UNKNOWN
          && Object.is(drawFramebuffer, framebuffer) && Object.is(readFramebuffer, framebuffer)) {
          return skip();
        }
        callGL('bindFramebuffer', [target, framebuffer]);
        drawFramebuffer = framebuffer;
        readFramebuffer = framebuffer;
        return undefined;
      }
      if (isFramebufferTarget(target, 'draw')) {
        if (drawFramebuffer !== UNKNOWN && Object.is(drawFramebuffer, framebuffer)) return skip();
        callGL('bindFramebuffer', [target, framebuffer]);
        drawFramebuffer = framebuffer;
        return undefined;
      }
      if (isFramebufferTarget(target, 'read')) {
        if (readFramebuffer !== UNKNOWN && Object.is(readFramebuffer, framebuffer)) return skip();
        callGL('bindFramebuffer', [target, framebuffer]);
        readFramebuffer = framebuffer;
        return undefined;
      }
      callGL('bindFramebuffer', [target, framebuffer]);
      return undefined;
    },

    enable(cap) {
      if (enabledCaps.get(cap) === true) return skip();
      callGL('enable', [cap]);
      enabledCaps.set(cap, true);
    },

    disable(cap) {
      if (enabledCaps.get(cap) === false) return skip();
      callGL('disable', [cap]);
      enabledCaps.set(cap, false);
    },

    blendFunc(sfactor, dfactor) {
      if (blendSrc !== UNKNOWN && Object.is(blendSrc, sfactor) && Object.is(blendDst, dfactor)) return skip();
      callGL('blendFunc', [sfactor, dfactor]);
      blendSrc = sfactor;
      blendDst = dfactor;
    },

    blendEquation(mode) {
      if (blendEquationMode !== UNKNOWN && Object.is(blendEquationMode, mode)) return skip();
      callGL('blendEquation', [mode]);
      blendEquationMode = mode;
    },

    stencilFunc(func, ref, mask) {
      if (stencilFuncValue !== UNKNOWN && Object.is(stencilFuncValue, func)
        && Object.is(stencilRef, ref) && Object.is(stencilMaskValue, mask)) {
        return skip();
      }
      callGL('stencilFunc', [func, ref, mask]);
      stencilFuncValue = func;
      stencilRef = ref;
      stencilMaskValue = mask;
    },

    stencilOp(sfail, dpfail, dppass) {
      if (stencilOpSfail !== UNKNOWN && Object.is(stencilOpSfail, sfail)
        && Object.is(stencilOpDpfail, dpfail) && Object.is(stencilOpDppass, dppass)) {
        return skip();
      }
      callGL('stencilOp', [sfail, dpfail, dppass]);
      stencilOpSfail = sfail;
      stencilOpDpfail = dpfail;
      stencilOpDppass = dppass;
    },

    stencilMask(mask) {
      if (stencilWriteMask !== UNKNOWN && Object.is(stencilWriteMask, mask)) return skip();
      callGL('stencilMask', [mask]);
      stencilWriteMask = mask;
    },

    colorMask(red, green, blue, alpha) {
      if (colorMaskR !== UNKNOWN && Object.is(colorMaskR, red) && Object.is(colorMaskG, green)
        && Object.is(colorMaskB, blue) && Object.is(colorMaskA, alpha)) {
        return skip();
      }
      callGL('colorMask', [red, green, blue, alpha]);
      colorMaskR = red;
      colorMaskG = green;
      colorMaskB = blue;
      colorMaskA = alpha;
    },

    viewport(x, y, width, height) {
      if (viewportX !== UNKNOWN && Object.is(viewportX, x) && Object.is(viewportY, y)
        && Object.is(viewportW, width) && Object.is(viewportH, height)) {
        return skip();
      }
      callGL('viewport', [x, y, width, height]);
      viewportX = x;
      viewportY = y;
      viewportW = width;
      viewportH = height;
    },

    scissor(x, y, width, height) {
      if (scissorX !== UNKNOWN && Object.is(scissorX, x) && Object.is(scissorY, y)
        && Object.is(scissorW, width) && Object.is(scissorH, height)) {
        return skip();
      }
      callGL('scissor', [x, y, width, height]);
      scissorX = x;
      scissorY = y;
      scissorW = width;
      scissorH = height;
    },

    bindBuffer(target, buffer) {
      if (isElementArrayBufferTarget(target)) {
        if (currentVao === UNKNOWN) {
          callGL('bindBuffer', [target, buffer]);
          recordBindingChange();
          return undefined;
        }
        if (elementBufferByVao.has(currentVao) && Object.is(elementBufferByVao.get(currentVao), buffer)) return skip();
        callGL('bindBuffer', [target, buffer]);
        recordBindingChange();
        elementBufferByVao.set(currentVao, buffer);
        return undefined;
      }
      if (bufferBindings.has(target) && Object.is(bufferBindings.get(target), buffer)) return skip();
      callGL('bindBuffer', [target, buffer]);
      recordBindingChange();
      bufferBindings.set(target, buffer);
      return undefined;
    },

    bindVertexArray(vao) {
      if (currentVao !== UNKNOWN && Object.is(currentVao, vao)) return skip();
      callGL('bindVertexArray', [vao]);
      currentVao = vao;
      recordBindingChange();
    },

    vertexAttribPointer(index, size, type, normalized, stride, offset) {
      const arrayBuffer = currentArrayBufferBinding();
      if (currentVao === UNKNOWN) {
        callGL('vertexAttribPointer', [index, size, type, normalized, stride, offset]);
        return undefined;
      }
      const bucket = attribPointerBucketForCurrentVao();
      const prev = bucket.get(index);
      // An UNKNOWN bound ARRAY_BUFFER cannot prove the pointer still sources
      // the same buffer (never-bound or unreadable constant), so never skip.
      if (prev
        && arrayBuffer !== UNKNOWN
        && prev.size === size
        && prev.type === type
        && prev.normalized === normalized
        && prev.stride === stride
        && prev.offset === offset
        && Object.is(prev.buffer, arrayBuffer)) {
        return skip();
      }
      callGL('vertexAttribPointer', [index, size, type, normalized, stride, offset]);
      if (prev) {
        prev.size = size;
        prev.type = type;
        prev.normalized = normalized;
        prev.stride = stride;
        prev.offset = offset;
        prev.buffer = arrayBuffer;
      } else {
        bucket.set(index, { size, type, normalized, stride, offset, buffer: arrayBuffer });
      }
    },

    enableVertexAttribArray(index) {
      if (currentVao === UNKNOWN) {
        callGL('enableVertexAttribArray', [index]);
        return undefined;
      }
      const bucket = attribEnabledBucketForCurrentVao();
      if (bucket.get(index) === true) return skip();
      callGL('enableVertexAttribArray', [index]);
      bucket.set(index, true);
    },

    disableVertexAttribArray(index) {
      if (currentVao === UNKNOWN) {
        callGL('disableVertexAttribArray', [index]);
        return undefined;
      }
      const bucket = attribEnabledBucketForCurrentVao();
      if (bucket.get(index) === false) return skip();
      callGL('disableVertexAttribArray', [index]);
      bucket.set(index, false);
    },

    activeTexture(unit) {
      if (activeTextureUnit !== UNKNOWN && Object.is(activeTextureUnit, unit)) return skip();
      callGL('activeTexture', [unit]);
      activeTextureUnit = unit;
    },

    bindTexture(target, texture) {
      if (activeTextureUnit === UNKNOWN) {
        // Active unit unknown: never dedupe, and never pollute a real
        // unit's bucket (same UNKNOWN rule as VAO-scoped state). A
        // dedicated UNKNOWN bucket keeps snapshot() reporting honest
        // without claiming a unit binding cache cannot verify.
        const bucket = textureBucketForCurrentUnit();
        callGL('bindTexture', [target, texture]);
        bucket.set(target, texture);
        return undefined;
      }
      const bucket = textureBucketForCurrentUnit();
      if (bucket.has(target) && Object.is(bucket.get(target), texture)) return skip();
      callGL('bindTexture', [target, texture]);
      bucket.set(target, texture);
    },

    invalidate(scope) {
      if (scope === undefined || scope === null || scope === 'all') return api.invalidateAll();
      const entries = typeof scope === 'string' ? [scope] : scope;
      if (!Array.isArray(entries)) {
        throw new TypeError('createGLStateCache.invalidate: scope must be a string or an array of strings');
      }
      const resolved = new Set();
      for (const raw of entries) {
        if (typeof raw !== 'string') {
          throw new TypeError('createGLStateCache.invalidate: scope entries must be strings');
        }
        if (raw === 'all') return api.invalidateAll();
        const canonical = SCOPE_ALIASES.get(raw);
        if (canonical === undefined) {
          throw new RangeError(`createGLStateCache.invalidate: unknown scope ${JSON.stringify(raw)}`);
        }
        resolved.add(canonical);
      }
      if (resolved.size === 0) return undefined;
      for (const key of resolved) SCOPE_RESETS.get(key)();
      invalidations += 1;
      recordBindingChange();
      return undefined;
    },

    invalidateAll() {
      for (const key of INVALIDATE_ALL_SCOPES) SCOPE_RESETS.get(key)();
      invalidations += 1;
      recordBindingChange();
    },

    resetStats() {
      skippedRedundantCalls = 0;
      appliedCalls = 0;
      invalidations = 0;
    },

    snapshot() {
      const enabled = [];
      const disabled = [];
      for (const [cap, value] of enabledCaps) {
        if (value === true) enabled.push(cap);
        else if (value === false) disabled.push(cap);
      }
      const buffers = {};
      for (const [target, buf] of bufferBindings) {
        setSnapshotEntry(buffers, safeSnapshotKey(target), buf);
      }
      const elementConstant = readGlConstant('ELEMENT_ARRAY_BUFFER');
      if (currentVao !== UNKNOWN && elementConstant !== ABSENT_CONSTANT
        && isElementArrayBufferTarget(elementConstant)
        && elementBufferByVao.has(currentVao)) {
        setSnapshotEntry(buffers, safeSnapshotKey(elementConstant), elementBufferByVao.get(currentVao));
      }
      const textures = {};
      for (const [unit, bucket] of textureBindingsByUnit) {
        const entry = {};
        for (const [target, tex] of bucket) setSnapshotEntry(entry, safeSnapshotKey(target), tex);
        // Distinct units whose String() keys collide (hostile toString) share
        // one dictionary key by design; entries are still snapshots.
        setSnapshotEntry(textures, safeSnapshotKey(unit === UNKNOWN ? 'default' : unit), entry);
      }
      return {
        skippedRedundantCalls,
        appliedCalls,
        invalidations,
        program: program === UNKNOWN ? null : program,
        programKnown: program !== UNKNOWN,
        drawFramebuffer: drawFramebuffer === UNKNOWN ? null : drawFramebuffer,
        readFramebuffer: readFramebuffer === UNKNOWN ? null : readFramebuffer,
        framebufferKnown: drawFramebuffer !== UNKNOWN && readFramebuffer !== UNKNOWN,
        enabledCaps: enabled,
        disabledCaps: disabled,
        blendFunc: blendSrc === UNKNOWN ? null : [normalizeZero(blendSrc), normalizeZero(blendDst)],
        blendEquation: blendEquationMode === UNKNOWN ? null : normalizeZero(blendEquationMode),
        stencilFunc: stencilFuncValue === UNKNOWN ? null : [normalizeZero(stencilFuncValue), normalizeZero(stencilRef), normalizeZero(stencilMaskValue)],
        stencilOp: stencilOpSfail === UNKNOWN ? null : [normalizeZero(stencilOpSfail), normalizeZero(stencilOpDpfail), normalizeZero(stencilOpDppass)],
        stencilMask: stencilWriteMask === UNKNOWN ? null : normalizeZero(stencilWriteMask),
        colorMask: colorMaskR === UNKNOWN ? null : [normalizeZero(colorMaskR), normalizeZero(colorMaskG), normalizeZero(colorMaskB), normalizeZero(colorMaskA)],
        viewport: viewportX === UNKNOWN ? null : [normalizeZero(viewportX), normalizeZero(viewportY), normalizeZero(viewportW), normalizeZero(viewportH)],
        scissor: scissorX === UNKNOWN ? null : [normalizeZero(scissorX), normalizeZero(scissorY), normalizeZero(scissorW), normalizeZero(scissorH)],
        bindBuffer: buffers,
        bindVertexArray: currentVao === UNKNOWN ? null : currentVao,
        bindVertexArrayKnown: currentVao !== UNKNOWN,
        activeTexture: activeTextureUnit === UNKNOWN ? null : normalizeZero(activeTextureUnit),
        bindTexture: textures,
      };
    },
  };

  STATE_CACHE_BIND_EPOCHS.set(api, 0);
  recordBindingChange = () => {
    STATE_CACHE_BIND_EPOCHS.set(api, (STATE_CACHE_BIND_EPOCHS.get(api) || 0) + 1);
  };
  return api;
}

export const GLStateCache = Object.freeze({ create: createGLStateCache });
