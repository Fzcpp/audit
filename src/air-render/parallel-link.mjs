// M829: non-blocking KHR_parallel_shader_compile program link warmer.
//
// Fires compileShader(vs) / compileShader(fs) / linkProgram(program) without
// querying any STATUS parameter on the posting path, then polls
// COMPLETION_STATUS_KHR from a timer so ANGLE links on a worker/background
// thread while the main thread stays free. Once complete, the temporary
// program/shader objects are deleted; ANGLE's program cache keeps the linked
// binary, so the later synchronous compileShaderProgram on the same sources
// hits the warm cache. Fail-open: every outcome (unsupported extension,
// compile/link failure, timeout, cancel, hostile GL) resolves `done` to false
// and never rejects.

import { createCompositePrograms } from '../air-composite/blur.mjs';

export const PARALLEL_LINK_DEFAULT_POLL_INTERVAL_MS = 25;
export const PARALLEL_LINK_DEFAULT_TIMEOUT_MS = 12000;

const REQUIRED_GL_METHODS = [
  'createShader',
  'shaderSource',
  'compileShader',
  'createProgram',
  'attachShader',
  'linkProgram',
];

function isFiniteNonNegative(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function resolveHostScope() {
  const root = (typeof GameGlobal !== 'undefined' && GameGlobal) ? GameGlobal : ((typeof window !== 'undefined' && window) ? window : ((typeof self !== 'undefined' && self) ? self : ((typeof global !== 'undefined' && global) ? global : undefined)));
  return root || null;
}

export function startParallelProgramLinkWarmup(gl, vertexSource, fragmentSource, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  return startParallelProgramLinkInternal(gl, vertexSource, fragmentSource, opts, opts.keepProgramOnSuccess === true);
}

// Like startParallelProgramLinkWarmup, but a successfully linked program is
// retained on the handle instead of deleted so the caller can hand the exact
// WebGLProgram directly to the renderer (bypassing ANGLE's bounded LRU cache).
// Ownership transfers only via takeProgram(): after takeProgram() returns a
// program, cancel() never deletes it; otherwise cancel()/failure/timeout cleans it.
export function startParallelProgramCompileLink(gl, vertexSource, fragmentSource, options = {}) {
  return startParallelProgramLinkInternal(gl, vertexSource, fragmentSource, options, true);
}

function startParallelProgramLinkInternal(gl, vertexSource, fragmentSource, options, keepProgramOnSuccess) {
  const opts = options && typeof options === 'object' ? options : {};
  const pollIntervalMs = typeof opts.pollIntervalMs === 'number' && Number.isFinite(opts.pollIntervalMs) && opts.pollIntervalMs > 0
    ? opts.pollIntervalMs
    : PARALLEL_LINK_DEFAULT_POLL_INTERVAL_MS;
  const timeoutMs = isFiniteNonNegative(opts.timeoutMs) ? opts.timeoutMs : PARALLEL_LINK_DEFAULT_TIMEOUT_MS;
  const globalScope = resolveHostScope();
  const setTimeoutFn = typeof opts.setTimeoutFn === 'function'
    ? opts.setTimeoutFn
    : (globalScope && typeof globalScope.setTimeout === 'function' ? globalScope.setTimeout.bind(globalScope) : null);
  const clearTimeoutFn = typeof opts.clearTimeoutFn === 'function'
    ? opts.clearTimeoutFn
    : (globalScope && typeof globalScope.clearTimeout === 'function' ? globalScope.clearTimeout.bind(globalScope) : null);
  const nowFn = typeof opts.now === 'function' ? opts.now : () => Date.now();

  let settled = false;
  let settledOk = false;
  let resolveDone = null;
  const done = new Promise((resolve) => { resolveDone = resolve; });

  let timerId = null;
  let completionStatusPname = null;
  let vs = null;
  let fs = null;
  let program = null;
  let retainedProgram = null;
  let programTransferred = false;
  let startedAt = 0;

  function safeDeleteProgram(p) {
    if (!p) return;
    if (gl && (typeof gl === 'object' || typeof gl === 'function')) {
      try { if (typeof gl.deleteProgram === 'function') gl.deleteProgram(p); } catch { /* best-effort */ }
    }
  }

  // Single exit for every path: clear the timer, delete temporary GL objects
  // (shaders are always released; a linked program is either kept on
  // retainedProgram when keepProgramOnSuccess or deleted here) and settle
  // `done` exactly once. Never queries any blocking GL status.
  function finish(value) {
    if (settled) return;
    settled = true;
    settledOk = Boolean(value);
    if (timerId !== null) {
      const id = timerId;
      timerId = null;
      try { clearTimeoutFn(id); } catch { /* best-effort */ }
    }
    const p = program;
    const v = vs;
    const f = fs;
    program = null;
    vs = null;
    fs = null;
    if (gl && (typeof gl === 'object' || typeof gl === 'function')) {
      try { if (v && typeof gl.deleteShader === 'function') gl.deleteShader(v); } catch { /* best-effort */ }
      try { if (f && typeof gl.deleteShader === 'function') gl.deleteShader(f); } catch { /* best-effort */ }
    }
    const ok = Boolean(value);
    if (programTransferred) {
      // Ownership already handed to the deferred consumer; finish() still
      // releases vs/fs (attached shaders stay alive on the program per GL) and
      // never deletes or retains the program object itself.
    } else if (ok && keepProgramOnSuccess && p) {
      retainedProgram = p;
    } else {
      safeDeleteProgram(p);
    }
    try { resolveDone(ok); } catch { /* listener errors are not ours */ }
  }

  function cancel() {
    if (programTransferred) return;
    if (!settled) {
      finish(false);
      return;
    }
    const p = retainedProgram;
    retainedProgram = null;
    safeDeleteProgram(p);
  }

  function getProgram() {
    return retainedProgram;
  }

  function takeProgram() {
    if (programTransferred) return null;
    const p = retainedProgram;
    retainedProgram = null;
    if (p) programTransferred = true;
    return p;
  }

  function isDoneSettled() {
    return settled;
  }

  function linkState() {
    if (!settled) return 'pending';
    return settledOk ? 'ready' : 'failed';
  }

  function isProgramTransferred() {
    return programTransferred;
  }

  function takePendingProgram() {
    if (programTransferred) return null;
    if (retainedProgram) {
      const retained = retainedProgram;
      retainedProgram = null;
      programTransferred = true;
      return retained;
    }
    if (!settled && program) {
      programTransferred = true;
      return program;
    }
    return null;
  }

  function schedule() {
    if (settled) return;
    try {
      timerId = setTimeoutFn(tick, pollIntervalMs);
    } catch {
      finish(false);
    }
  }

  function tick() {
    timerId = null;
    if (settled) return;
    try {
      let elapsed = 0;
      try { elapsed = nowFn() - startedAt; } catch { elapsed = 0; }
      if (elapsed >= timeoutMs) {
        finish(false);
        return;
      }
      if (completionStatusPname !== null) {
        let complete = false;
        try {
          complete = gl.getProgramParameter(program, completionStatusPname) === true;
        } catch {
          complete = false;
        }
        if (complete !== true) {
          schedule();
          return;
        }
      }
      // Link is complete (or the extension is absent and this async tick is the
      // standard fallback): LINK_STATUS now returns immediately. Shader
      // COMPILE_STATUS needs no separate probe — a successful link implies both
      // shaders compiled.
      let linkOk = false;
      try {
        linkOk = gl.getProgramParameter(program, gl.LINK_STATUS) === true;
      } catch {
        linkOk = false;
      }
      finish(linkOk);
    } catch {
      finish(false);
    }
  }

  const handle = keepProgramOnSuccess
    ? { done, cancel, getProgram, takeProgram }
    : { done, cancel };
  if (typeof Symbol === 'function' && typeof Symbol.for === 'function') {
    Object.defineProperty(handle, Symbol.for('air.parallelLink.internal'), {
      value: Object.freeze({ isDoneSettled, linkState, takePendingProgram, isProgramTransferred }),
      enumerable: false,
      configurable: false,
      writable: false,
    });
  }
  Object.freeze(handle);

  // Posting phase: synchronous, no STATUS queries; KHR_parallel_shader_compile
  // is enabled once before createShader so drivers compile/link off-thread.
  // Any thrown error cleans up and settles false.
  try {
    if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
      finish(false);
      return handle;
    }
    if (typeof setTimeoutFn !== 'function' || typeof clearTimeoutFn !== 'function') {
      finish(false);
      return handle;
    }
    for (const name of REQUIRED_GL_METHODS) {
      if (typeof gl[name] !== 'function') {
        finish(false);
        return handle;
      }
    }
    let ext = null;
    try {
      ext = typeof gl.getExtension === 'function' ? gl.getExtension('KHR_parallel_shader_compile') : null;
    } catch {
      ext = null;
    }
    if (ext && ext.COMPLETION_STATUS_KHR !== undefined && ext.COMPLETION_STATUS_KHR !== null) {
      completionStatusPname = ext.COMPLETION_STATUS_KHR;
    }
    vs = gl.createShader(gl.VERTEX_SHADER);
    if (!vs) {
      finish(false);
      return handle;
    }
    gl.shaderSource(vs, vertexSource);
    gl.compileShader(vs);
    fs = gl.createShader(gl.FRAGMENT_SHADER);
    if (!fs) {
      finish(false);
      return handle;
    }
    gl.shaderSource(fs, fragmentSource);
    gl.compileShader(fs);
    program = gl.createProgram();
    if (!program) {
      finish(false);
      return handle;
    }
    gl.attachShader(program, vs);
    gl.attachShader(program, fs);
    gl.linkProgram(program);
    startedAt = nowFn();
    schedule();
  } catch {
    finish(false);
  }
  return handle;
}

const RETAINED_PREWARM_GL_METHODS = Object.freeze([
  'getExtension',
  'createProgram',
  'createShader',
  'shaderSource',
  'compileShader',
  'attachShader',
  'linkProgram',
  'getProgramParameter',
  'deleteProgram',
  'deleteShader',
]);

function retainedPrewarmError(code, message) {
  const err = new Error(message);
  err.name = 'RetainedPrewarmError';
  err.code = code;
  return err;
}

// ADR-037 single-path adapter prewarm contract: only retained composite prewarm
// exists. Bad GL/contract fails closed with RETAINED_PREWARM_UNAVAILABLE before
// any program is posted; startPrewarm errors propagate uncaught and any false
// result (e.g. unsupported KHR_parallel_shader_compile) throws
// RETAINED_PREWARM_FAILED. There is never a cancel-and-sync-compile or
// delete-on-finish fallback bridge.
function startAdapterRetainedCompositePrewarm(gl) {
  if (!gl || (typeof gl !== 'object' && typeof gl !== 'function')) {
    throw retainedPrewarmError('RETAINED_PREWARM_UNAVAILABLE', 'Retained composite prewarm requires a WebGL2 context object');
  }
  for (let i = 0; i < RETAINED_PREWARM_GL_METHODS.length; i += 1) {
    if (typeof gl[RETAINED_PREWARM_GL_METHODS[i]] !== 'function') {
      throw retainedPrewarmError('RETAINED_PREWARM_UNAVAILABLE', `Retained composite prewarm requires gl.${RETAINED_PREWARM_GL_METHODS[i]}`);
    }
  }
  const fn = createCompositePrograms && createCompositePrograms[Symbol.for('air.composite.startPrewarm')];
  if (typeof fn !== 'function') {
    throw retainedPrewarmError('RETAINED_PREWARM_UNAVAILABLE', 'createCompositePrograms.startPrewarm is unavailable');
  }
  const started = fn(gl);
  if (started !== true) {
    throw retainedPrewarmError('RETAINED_PREWARM_FAILED', 'Retained composite prewarm failed to start (requires KHR_parallel_shader_compile and uncached GL)');
  }
  return true;
}

const prewarmHostScope = resolveHostScope();
if (!prewarmHostScope) {
  throw retainedPrewarmError('RETAINED_PREWARM_UNAVAILABLE', 'Retained composite prewarm requires a host global scope');
}
Object.defineProperty(prewarmHostScope, Symbol.for('air.adapter.retained-composite-prewarm'), {
  value: Object.freeze({ startRetainedCompositePrewarm: startAdapterRetainedCompositePrewarm }),
  enumerable: false,
  configurable: true,
  writable: true,
});
