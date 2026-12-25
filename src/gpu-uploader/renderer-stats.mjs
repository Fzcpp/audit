// WebGL2 GL-call instrumentation with UI vs external Three.js draw separation.
// Pure JS, browser-safe. instrumentGL(gl) wraps gl methods (in place when extensible,
// via returned proxy otherwise) and returns an instrumented facade/proxy exposing both
// gl methods and stats controls (enterScope/exitScope/markExternalThreeFrame/...).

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

const DRAW_SET = new Set(DRAW_METHOD_NAMES);
const COUNTED_SET = new Set(COUNTED_METHOD_NAMES);

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function sourceByteLength(data) {
  if (typeof data === 'number') return data;
  if (data && typeof data.byteLength === 'number') return data.byteLength;
  return 0;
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

export function instrumentGL(gl, options = {}) {
  if (!isObjectLike(gl)) throw new TypeError('instrumentGL: gl must be a WebGL2 context or mock object');
  if (!isObjectLike(options)) throw new TypeError('instrumentGL: options must be an object');

  const externalScopeSet = new Set(DEFAULT_EXTERNAL_SCOPES);
  if (options.externalScopes) {
    if (typeof options.externalScopes === 'string') {
      externalScopeSet.add(options.externalScopes);
    } else {
      for (const name of options.externalScopes) externalScopeSet.add(name);
    }
  }
  const scopeStack = [options.defaultScope || UI_SCOPE];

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
    const external = isExternalScope(currentScope(), externalScopeSet);
    const scopeLabel = currentScope();

    if (DRAW_SET.has(name)) {
      const cap = name[0].toUpperCase() + name.slice(1);
      const prefix = external ? 'external' : 'ui';
      currentFrame[name] += 1;
      cumulative[name] += 1;
      currentFrame[`${prefix}${cap}`] += 1;
      cumulative[`${prefix}${cap}`] += 1;
      currentFrame.methodCounts[name] += 1;
      cumulative.methodCounts[name] += 1;
      if (external) {
        currentFrame.externalMethodCounts[name] += 1;
        cumulative.externalMethodCounts[name] += 1;
      } else {
        currentFrame.uiMethodCounts[name] += 1;
        cumulative.uiMethodCounts[name] += 1;
      }

      let instances = 0;
      if (name === 'drawArraysInstanced') instances = Number(args[3]) || 0;
      else if (name === 'drawElementsInstanced') instances = Number(args[4]) || 0;
      instances = typeof instances === 'number' && Number.isFinite(instances) && instances > 0 ? instances : 0;
      if (instances > 0) {
        currentFrame.instancesDrawn += instances;
        cumulative.instancesDrawn += instances;
        currentFrame[`${prefix}InstancesDrawn`] += instances;
        cumulative[`${prefix}InstancesDrawn`] += instances;
      }
      if (typeof options.onDraw === 'function') {
        try {
          options.onDraw(name, args, scopeLabel);
        } catch {
          // Observer errors must never suppress the underlying draw call.
        }
      }
      return;
    }

    if (name.startsWith('uniform')) {
      currentFrame.uniformCalls += 1;
      cumulative.uniformCalls += 1;
      return;
    }

    if (!COUNTED_SET.has(name)) return;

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
        if (!hasProgram || args[0] !== lastProgram) {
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
        let bytes = 0;
        if (args.length >= 5) {
          const elemSize = (args[2] && args[2].BYTES_PER_ELEMENT) || 1;
          bytes = (args[4] || 0) * elemSize;
        } else {
          bytes = sourceByteLength(args[2]);
        }
        currentFrame.bufferSubDataBytes += bytes;
        cumulative.bufferSubDataBytes += bytes;
        break;
      }
      case 'bufferData': {
        currentFrame.bufferData += 1;
        cumulative.bufferData += 1;
        const bytes = sourceByteLength(args[1]);
        currentFrame.bufferDataBytes += bytes;
        cumulative.bufferDataBytes += bytes;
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
      scopeStack.push(EXTERNAL_THREE_SCOPE);
      try {
        return fn();
      } finally {
        scopeStack.length = savedLength;
      }
    },

    enterExternalThree() {
      scopeStack.push(EXTERNAL_THREE_SCOPE);
    },

    exitExternalThree() {
      if (scopeStack.length > 1) scopeStack.pop();
    },

    resetFrameCounters() {
      deriveCounters(currentFrame);
      currentFrame = createFrameCounters();
      scopeStack.length = 1;
      scopeStack[0] = options.defaultScope || UI_SCOPE;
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
    if (typeof gl[name] === 'function') boundOriginals.set(name, gl[name].bind(gl));
  }

  const wrappedInPlace = new Set();
  for (const [name, original] of boundOriginals) {
    const wrapped = function (...args) {
      recordCall(name, args);
      return original(...args);
    };
    try {
      Object.defineProperty(gl, name, { configurable: true, writable: true, enumerable: true, value: wrapped });
      if (gl[name] === wrapped) wrappedInPlace.add(name);
    } catch {
      // Non-extensible context: proxy below intercepts calls instead.
    }
  }

  const proxy = new Proxy(controls, {
    get(target, prop, receiver) {
      if (Reflect.has(target, prop)) {
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      const value = Reflect.get(gl, prop, gl);
      if (typeof value !== 'function') return value;
      if (wrappedInPlace.has(String(prop))) return value;
      return (...args) => {
        recordCall(String(prop), args);
        return value.apply(gl, args);
      };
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
