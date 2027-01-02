// WebGL2 GL-call instrumentation with UI vs external Three.js draw separation.
// Pure JS, browser-safe. instrumentGL(gl) wraps gl methods in place (fail-closed when
// a method cannot be redefined) and returns a facade proxy exposing both gl methods
// and stats controls (enterScope/exitScope/markExternalThreeFrame/...).
// ADR-037: no swallow catches or fallback paths; failures throw RendererStatsError
// with a UPPER_SNAKE code and cause, and never fabricate counter values.

class RendererStatsError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'RendererStatsError';
    this.code = code;
  }
}

export const UI_SCOPE = 'ui-ir';
export const AUDIT_UI_SCOPE = 'audit-ui';
export const EXTERNAL_THREE_SCOPE = 'external-three';

export const DEFAULT_EXTERNAL_SCOPES = Object.freeze([
  'external-three',
  'external-three-frame',
  'three',
  'game',
  'external',
]);

export const DRAW_METHOD_NAMES = Object.freeze([
  'drawArrays',
  'drawArraysInstanced',
  'drawElements',
  'drawElementsInstanced',
]);

export const COUNTED_METHOD_NAMES = Object.freeze([
  'drawArrays',
  'drawArraysInstanced',
  'drawElements',
  'drawElementsInstanced',
  'useProgram',
  'bindFramebuffer',
  'bufferSubData',
  'bufferData',
  'texSubImage2D',
  'texImage2D',
  'clear',
]);

const COUNTED_SET = new Set(COUNTED_METHOD_NAMES);

const DRAW_INFO = new Map();
for (const name of DRAW_METHOD_NAMES) {
  const cap = name[0].toUpperCase() + name.slice(1);
  DRAW_INFO.set(name, Object.freeze({
    uiField: `ui${cap}`,
    externalField: `external${cap}`,
    uiInstancesField: 'uiInstancesDrawn',
    externalInstancesField: 'externalInstancesDrawn',
    instancesIndex: name === 'drawArraysInstanced' ? 3 : (name === 'drawElementsInstanced' ? 4 : -1),
  }));
}

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function toFiniteCount(value) {
  let n;
  try {
    n = Number(value);
  } catch (err) {
    throw new RendererStatsError('RSTATS_INVALID_COUNT', `renderer-stats: count conversion failed: ${err?.message || err}`, { cause: err });
  }
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function sourceByteLength(data) {
  if (typeof data === 'number') return toFiniteCount(data);
  let byteLength;
  try {
    byteLength = data && data.byteLength;
  } catch (err) {
    throw new RendererStatsError('RSTATS_SOURCE_BYTES_UNMEASURED', `renderer-stats: byteLength read failed: ${err?.message || err}`, { cause: err });
  }
  return typeof byteLength === 'number' ? toFiniteCount(byteLength) : 0;
}

function createFrameCounters() {
  const methodCounts = {};
  const uiMethodCounts = {};
  const externalMethodCounts = {};
  for (const name of COUNTED_METHOD_NAMES) {
    methodCounts[name] = 0;
    uiMethodCounts[name] = 0;
    externalMethodCounts[name] = 0;
  }
  return {
    drawArrays: 0,
    drawArraysInstanced: 0,
    drawElements: 0,
    drawElementsInstanced: 0,
    uiDrawArrays: 0,
    uiDrawArraysInstanced: 0,
    uiDrawElements: 0,
    uiDrawElementsInstanced: 0,
    externalDrawArrays: 0,
    externalDrawArraysInstanced: 0,
    externalDrawElements: 0,
    externalDrawElementsInstanced: 0,
    uiDrawCalls: 0,
    externalDrawCalls: 0,
    drawCalls: 0,
    drawCallsTotal: 0,
    glDrawCallsTotal: 0,
    drawCallsUi: 0,
    drawCallsExternal: 0,
    drawCallsOther: 0,
    drawArraysTotal: 0,
    drawElementsTotal: 0,
    instancedDrawCalls: 0,
    instancesDrawn: 0,
    uiInstancesDrawn: 0,
    externalInstancesDrawn: 0,
    useProgram: 0,
    programSwitches: 0,
    bindFramebuffer: 0,
    fboSwitches: 0,
    fboSwitchCount: 0,
    framebufferSwitches: 0,
    bindFramebufferSwitches: 0,
    bufferSubData: 0,
    bufferSubDataBytes: 0,
    bufferData: 0,
    bufferDataBytes: 0,
    texSubImage2D: 0,
    texImage2D: 0,
    clear: 0,
    uniformCalls: 0,
    methodCounts,
    uiMethodCounts,
    externalMethodCounts,
  };
}

function deriveCounters(stats) {
  stats.drawCalls = stats.drawArrays + stats.drawArraysInstanced + stats.drawElements + stats.drawElementsInstanced;
  stats.drawCallsTotal = stats.drawCalls;
  stats.glDrawCallsTotal = stats.drawCalls;
  stats.uiDrawCalls = stats.uiDrawArrays + stats.uiDrawArraysInstanced + stats.uiDrawElements + stats.uiDrawElementsInstanced;
  stats.externalDrawCalls = stats.externalDrawArrays
    + stats.externalDrawArraysInstanced
    + stats.externalDrawElements
    + stats.externalDrawElementsInstanced;
  stats.drawCallsUi = stats.uiDrawCalls;
  stats.drawCallsExternal = stats.externalDrawCalls;
  stats.drawCallsOther = stats.externalDrawCalls;
  stats.drawArraysTotal = stats.drawArrays + stats.drawArraysInstanced;
  stats.drawElementsTotal = stats.drawElements + stats.drawElementsInstanced;
  stats.instancedDrawCalls = stats.drawArraysInstanced + stats.drawElementsInstanced;
  stats.fboSwitchCount = stats.fboSwitches;
  stats.framebufferSwitches = stats.fboSwitches;
  stats.bindFramebufferSwitches = stats.fboSwitches;
  return stats;
}

function snapshotCounters(src) {
  deriveCounters(src);
  return {
    ...src,
    draws: {
      drawArrays: src.drawArrays,
      drawArraysInstanced: src.drawArraysInstanced,
      drawElements: src.drawElements,
      drawElementsInstanced: src.drawElementsInstanced,
    },
    methodCounts: { ...src.methodCounts },
    uiMethodCounts: { ...src.uiMethodCounts },
    externalMethodCounts: { ...src.externalMethodCounts },
  };
}

function isExternalScope(name, externalScopeSet) {
  if (name === UI_SCOPE || name === AUDIT_UI_SCOPE || name === 'ui' || name === 'ui-ir-frame') return false;
  return externalScopeSet.has(name);
}

const RESERVED_SCOPE_NAMES = new Set([UI_SCOPE, AUDIT_UI_SCOPE, 'ui', 'ui-ir-frame']);

function resolveDefaultScope(options) {
  let value;
  try {
    value = options?.defaultScope;
  } catch (err) {
    throw new RendererStatsError('RSTATS_INVALID_OPTIONS', `renderer-stats: defaultScope read failed: ${err?.message || err}`, { cause: err });
  }
  return typeof value === 'string' && value.length > 0 ? value : UI_SCOPE;
}

function resolveOnDraw(options) {
  let value;
  try {
    value = options?.onDraw;
  } catch (err) {
    throw new RendererStatsError('RSTATS_INVALID_OPTIONS', `renderer-stats: onDraw read failed: ${err?.message || err}`, { cause: err });
  }
  return typeof value === 'function' ? value : null;
}

export function instrumentGL(gl, options = {}) {
  if (!isObjectLike(gl)) throw new TypeError('instrumentGL: gl must be a WebGL2 context or mock object');
  if (options == null) options = {};
  if (!isObjectLike(options)) throw new TypeError('instrumentGL: options must be an object');

  const defaultScope = resolveDefaultScope(options);
  const onDraw = resolveOnDraw(options);
  const externalScopeSet = new Set(DEFAULT_EXTERNAL_SCOPES);
  if (options.externalScopes) {
    if (typeof options.externalScopes === 'string') {
      externalScopeSet.add(options.externalScopes);
    } else {
      let sawNonString = false;
      for (const name of options.externalScopes) {
        if (typeof name === 'string') externalScopeSet.add(name);
        else sawNonString = true;
      }
      if (sawNonString) throw new TypeError('instrumentGL: options.externalScopes entries must be strings');
    }
  }
  for (const reserved of RESERVED_SCOPE_NAMES) externalScopeSet.delete(reserved);
  const scopeStack = [defaultScope];

  let currentFrame = createFrameCounters();
  let cumulative = createFrameCounters();
  let frameIndex = 0;
  let lastProgram;
  let hasProgram = false;
  let lastBoundFramebuffer;
  let hasBoundFramebuffer = false;
  let drawFramebuffer;
  let hasDrawFramebuffer = false;
  let readFramebuffer;
  let hasReadFramebuffer = false;

  function currentScope() {
    return scopeStack[scopeStack.length - 1];
  }

  function recordCall(name, args) {
    const scope = currentScope();
    const external = isExternalScope(scope, externalScopeSet);
    const scopeLabel = scope;

    const draw = DRAW_INFO.get(name);
    if (draw !== undefined) {
      const instances = draw.instancesIndex >= 0 ? toFiniteCount(args[draw.instancesIndex]) : 0;
      if (onDraw) {
        try {
          onDraw(name, args.slice(), scopeLabel);
        } catch (err) {
          throw new RendererStatsError('RSTATS_ON_DRAW_FAILED', `renderer-stats: onDraw observer failed: ${err?.message || err}`, { cause: err });
        }
      }

      currentFrame[name] += 1;
      cumulative[name] += 1;
      const scopeField = external ? draw.externalField : draw.uiField;
      currentFrame[scopeField] += 1;
      cumulative[scopeField] += 1;
      currentFrame.methodCounts[name] += 1;
      cumulative.methodCounts[name] += 1;
      if (external) {
        currentFrame.externalMethodCounts[name] += 1;
        cumulative.externalMethodCounts[name] += 1;
      } else {
        currentFrame.uiMethodCounts[name] += 1;
        cumulative.uiMethodCounts[name] += 1;
      }

      if (instances > 0) {
        currentFrame.instancesDrawn += instances;
        cumulative.instancesDrawn += instances;
        const instancesField = external ? draw.externalInstancesField : draw.uiInstancesField;
        currentFrame[instancesField] += instances;
        cumulative[instancesField] += instances;
      }
      return;
    }

    if (name.startsWith('uniform')) {
      currentFrame.uniformCalls += 1;
      cumulative.uniformCalls += 1;
      return;
    }

    if (!COUNTED_SET.has(name)) return;

    let uploadBytes = 0;
    if (name === 'bufferData') {
      uploadBytes = sourceByteLength(args[1]);
    } else if (name === 'bufferSubData') {
      if (args.length >= 5) {
        let elemSize = 1;
        try {
          const raw = args[2] && args[2].BYTES_PER_ELEMENT;
          if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) elemSize = Math.floor(raw);
        } catch (err) {
          throw new RendererStatsError('RSTATS_SOURCE_BYTES_UNMEASURED', `renderer-stats: BYTES_PER_ELEMENT read failed: ${err?.message || err}`, { cause: err });
        }
        uploadBytes = toFiniteCount(args[4]) * elemSize;
      } else {
        uploadBytes = sourceByteLength(args[2]);
      }
    }

    currentFrame.methodCounts[name] += 1;
    cumulative.methodCounts[name] += 1;
    if (external) {
      currentFrame.externalMethodCounts[name] += 1;
      cumulative.externalMethodCounts[name] += 1;
    } else {
      currentFrame.uiMethodCounts[name] += 1;
      cumulative.uiMethodCounts[name] += 1;
    }

    switch (name) {
      case 'useProgram': {
        currentFrame.useProgram += 1;
        cumulative.useProgram += 1;
        if (!hasProgram || !Object.is(args[0], lastProgram)) {
          currentFrame.programSwitches += 1;
          cumulative.programSwitches += 1;
          lastProgram = args[0];
          hasProgram = true;
        }
        break;
      }
      case 'bindFramebuffer': {
        currentFrame.bindFramebuffer += 1;
        cumulative.bindFramebuffer += 1;
        const target = args[0];
        const fb = args[1];
        const isDefaultTarget = target === gl.FRAMEBUFFER || gl.FRAMEBUFFER === undefined;
        const isDrawTarget = target === gl.DRAW_FRAMEBUFFER || isDefaultTarget;
        const isReadTarget = target === gl.READ_FRAMEBUFFER || isDefaultTarget;
        let switched = false;
        if (isDrawTarget) {
          if (!hasDrawFramebuffer || !Object.is(drawFramebuffer, fb)) switched = true;
          drawFramebuffer = fb;
          hasDrawFramebuffer = true;
        }
        if (isReadTarget) {
          if (!hasReadFramebuffer || !Object.is(readFramebuffer, fb)) switched = true;
          readFramebuffer = fb;
          hasReadFramebuffer = true;
        }
        if (switched) {
          currentFrame.fboSwitches += 1;
          cumulative.fboSwitches += 1;
        }
        if (!hasBoundFramebuffer || !Object.is(lastBoundFramebuffer, fb)) {
          lastBoundFramebuffer = fb;
          hasBoundFramebuffer = true;
        }
        break;
      }
      case 'bufferSubData': {
        currentFrame.bufferSubData += 1;
        cumulative.bufferSubData += 1;
        currentFrame.bufferSubDataBytes += uploadBytes;
        cumulative.bufferSubDataBytes += uploadBytes;
        break;
      }
      case 'bufferData': {
        currentFrame.bufferData += 1;
        cumulative.bufferData += 1;
        currentFrame.bufferDataBytes += uploadBytes;
        cumulative.bufferDataBytes += uploadBytes;
        break;
      }
      case 'texSubImage2D':
        currentFrame.texSubImage2D += 1;
        cumulative.texSubImage2D += 1;
        break;
      case 'texImage2D':
        currentFrame.texImage2D += 1;
        cumulative.texImage2D += 1;
        break;
      case 'clear':
        currentFrame.clear += 1;
        cumulative.clear += 1;
        break;
      default:
        break;
    }
  }

  const controls = {
    enterScope(name) {
      if (typeof name !== 'string' || name.length === 0) {
        throw new TypeError('enterScope: scope name must be a non-empty string');
      }
      scopeStack.push(name);
      return name;
    },

    exitScope() {
      if (scopeStack.length <= 1) return scopeStack[0];
      return scopeStack.pop();
    },

    getScope() {
      return currentScope();
    },

    getScopeStack() {
      return scopeStack.slice();
    },

    markExternalThreeFrame(fn) {
      if (typeof fn !== 'function') {
        throw new TypeError('markExternalThreeFrame: fn must be a function');
      }
      const savedLength = scopeStack.length;
      const frameAtEntry = frameIndex;
      scopeStack.push(EXTERNAL_THREE_SCOPE);
      try {
        return fn();
      } finally {
        // A re-entrant resetFrameCounters collapses the stack to the single
        // default entry; honour that reset instead of truncating back to a
        // depth the stack no longer has (which would leave a hole entry).
        if (frameIndex !== frameAtEntry) {
          scopeStack.length = 1;
          scopeStack[0] = defaultScope;
        } else if (scopeStack.length > savedLength) {
          scopeStack.length = savedLength;
        }
      }
    },

    enterExternalThree() {
      scopeStack.push(EXTERNAL_THREE_SCOPE);
      return EXTERNAL_THREE_SCOPE;
    },

    exitExternalThree() {
      if (scopeStack.length > 1 && currentScope() === EXTERNAL_THREE_SCOPE) {
        return scopeStack.pop();
      }
      return currentScope();
    },

    resetFrameCounters() {
      deriveCounters(currentFrame);
      currentFrame = createFrameCounters();
      // Restore the stack in place; a reset triggered from inside
      // markExternalThreeFrame leaves this valid single-entry stack for
      // the finally block to honour.
      scopeStack.length = 1;
      scopeStack[0] = defaultScope;
      frameIndex += 1;
      return snapshotCounters(currentFrame);
    },

    getFrameStats() {
      const result = snapshotCounters(currentFrame);
      result.frameIndex = frameIndex;
      result.scope = currentScope();
      return result;
    },

    getCumulativeStats() {
      return snapshotCounters(cumulative);
    },

    resetCumulativeStats() {
      cumulative = createFrameCounters();
    },

    rawGL: gl,
  };

  const allWrappable = new Set(COUNTED_METHOD_NAMES);
  const extraMethods = options.methods;
  if (Array.isArray(extraMethods)) for (const name of extraMethods) allWrappable.add(name);

  const boundOriginals = new Map();
  for (const name of allWrappable) {
    let member;
    try {
      member = gl[name];
    } catch (err) {
      throw new RendererStatsError('RSTATS_GL_WRAP_FAILED', `renderer-stats: failed to read gl.${name}: ${err?.message || err}`, { cause: err });
    }
    if (typeof member === 'function') boundOriginals.set(name, member.bind(gl));
  }

  for (const [name, original] of boundOriginals) {
    const wrapped = function (...args) {
      recordCall(name, args);
      return original(...args);
    };
    try {
      Object.defineProperty(gl, name, { configurable: true, writable: true, enumerable: true, value: wrapped });
      if (gl[name] !== wrapped) {
        throw new RendererStatsError('RSTATS_GL_WRAP_FAILED', `renderer-stats: failed to install wrapper for gl.${name}`);
      }
    } catch (err) {
      if (err instanceof RendererStatsError) throw err;
      throw new RendererStatsError('RSTATS_GL_WRAP_FAILED', `renderer-stats: failed to instrument gl.${name}: ${err?.message || err}`, { cause: err });
    }
  }

  const proxyMethodCache = new Map();
  const proxy = new Proxy(controls, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      if (proxyMethodCache.has(prop)) return proxyMethodCache.get(prop);
      let value;
      try {
        value = Reflect.get(gl, prop, gl);
      } catch (err) {
        throw new RendererStatsError('RSTATS_GL_PROXY_FAILED', `renderer-stats: gl.${String(prop)} read failed: ${err?.message || err}`, { cause: err });
      }
      if (typeof value !== 'function') return value;
      if (boundOriginals.has(String(prop))) return value;
      const key = String(prop);
      const method = (...args) => {
        recordCall(key, args);
        return value.apply(gl, args);
      };
      proxyMethodCache.set(prop, method);
      return method;
    },
    has(target, prop) {
      return Reflect.has(target, prop) || Reflect.has(gl, prop);
    },
    set(target, prop, value) {
      if (Reflect.has(target, prop)) return Reflect.set(target, prop, value);
      return Reflect.set(gl, prop, value, gl);
    },
  });

  return proxy;
}

export function createRendererStats(gl, options = {}) {
  return instrumentGL(gl, options);
}

export const wrapGLStats = instrumentGL;
