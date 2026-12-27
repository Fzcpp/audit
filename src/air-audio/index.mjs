// air-audio: minimal silent WebAudio graph shim for host audio.
//
// createAudioShim({ env, output?, decodeAudioData?, sampleRate?, now? }) returns
// { AudioContext, webkitAudioContext, installOn(win), dispose, diagnostics }.
// The returned AudioContext constructor builds a recorded node graph
// (gain / oscillator / buffer-source / biquad / compressor / stereo-panner /
// panner / delay / analyser / channel merger+splitter) whose AudioParam automation is
// captured event-by-event; nothing produces sound unless a real host sink is
// injected via output.sink. installOn(window) wires AudioContext and
// webkitAudioContext onto the given window-like object and returns an
// (M865) createWaveShaper()/createConvolver() factories are available with
// validated curve/buffer accessors.
// uninstall handle; dispose() closes every created context and removes any
// installed globals. diagnostics() snapshots context/node/buffer/decode and
// graph-edge counts plus recent automation events.
//
// Options:
//   env               virtual window / environment bag (clock, performance,
//                     decode hook). Never read from bare globals.
//   output            optional { sink } real-host sink with optional
//                     onConnect/onDisconnect/onOscillatorStart/
//                     onOscillatorStop/onBufferSourceStart/
//                     onBufferSourceStop/onParam/onParamEvent/
//                     onStateChange hooks (all fail-safe).
//   decodeAudioData   injected decoder (data, context) => AudioBuffer|Promise.
//                     Falls back to env.decodeAudioData / env.audioDecode,
//                     then to a silent length estimate (see audio.mjs).
//   sampleRate        context sample rate (default 48000).
//   now               clock returning seconds (tests inject a fake clock).
//   clock             object with now() returning seconds.

import {
  AudioBufferShim,
  AudioContextShim,
  AudioNodeShim,
  AudioParamShim,
  BiquadFilterNodeShim,
  BufferSourceNodeShim,
  DelayNodeShim,
  DestinationNodeShim,
  DynamicsCompressorNodeShim,
  ConvolverNodeShim,
  GainNodeShim,
  OscillatorNodeShim,
  PannerNodeShim,
  StereoPannerNodeShim,
  WaveShaperNodeShim,
} from './audio.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES, createAirAudioError } from './errors.mjs';

export { AIR_AUDIO_ERROR_CODES } from './errors.mjs';
export {
  AudioBufferShim,
  AudioContextShim,
  AudioNodeShim,
  AudioParamShim,
  BiquadFilterNodeShim,
  BufferSourceNodeShim,
  DelayNodeShim,
  DestinationNodeShim,
  DynamicsCompressorNodeShim,
  ConvolverNodeShim,
  GainNodeShim,
  OscillatorNodeShim,
  PannerNodeShim,
  StereoPannerNodeShim,
  WaveShaperNodeShim,
} from './audio.mjs';

const MAX_AUTOMATION_LOG = 512;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export function createAudioShim(options = {}) {
  if (!options || typeof options !== 'object') {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim requires an options object');
  }
  const env = options.env === undefined || options.env === null ? {} : options.env;
  if (!isObjectLike(env)) {
    throw createAirAudioError(TypeError, CODES.INVALID_ENV,
      'createAudioShim env must be an object when provided');
  }
  if (options.output !== undefined && options.output !== null
    && !isObjectLike(options.output)) {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim output must be an object when provided');
  }
  if (options.output && options.output.sink !== undefined && options.output.sink !== null
    && !isObjectLike(options.output.sink)) {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim output.sink must be an object when provided');
  }
  if (options.decodeAudioData !== undefined && options.decodeAudioData !== null
    && typeof options.decodeAudioData !== 'function') {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim decodeAudioData must be a function when provided');
  }
  if (options.sampleRate !== undefined
    && (!finiteNumber(options.sampleRate) || options.sampleRate <= 0)) {
    throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
      'createAudioShim sampleRate must be positive and finite',
      { sampleRate: options.sampleRate });
  }
  if (options.env && options.env.sampleRate !== undefined
    && options.sampleRate === undefined
    && (!finiteNumber(options.env.sampleRate) || options.env.sampleRate <= 0)) {
    throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
      'createAudioShim env.sampleRate must be positive and finite when provided',
      { sampleRate: options.env.sampleRate });
  }
  if (options.now !== undefined && options.now !== null
    && typeof options.now !== 'function') {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim now must be a function when provided');
  }
  if (options.clock !== undefined && options.clock !== null
    && (!isObjectLike(options.clock) || typeof options.clock.now !== 'function')) {
    throw createAirAudioError(TypeError, CODES.INVALID_OPTIONS,
      'createAudioShim clock must be an object with now() when provided');
  }
  const output = options.output && isObjectLike(options.output) ? options.output : null;
  const sink = output && output.sink && isObjectLike(output.sink) ? output.sink : null;
  let decodeHook = null;
  let decodeOwner = null;
  if (typeof options.decodeAudioData === 'function') {
    decodeHook = options.decodeAudioData;
    decodeOwner = options;
  } else if (typeof env.decodeAudioData === 'function') {
    decodeHook = env.decodeAudioData;
    decodeOwner = env;
  } else if (typeof env.audioDecode === 'function') {
    decodeHook = env.audioDecode;
    decodeOwner = env;
  }
  const sampleRate = finiteNumber(options.sampleRate) && options.sampleRate > 0
    ? options.sampleRate
    : (finiteNumber(env.sampleRate) && env.sampleRate > 0 ? env.sampleRate : 48000);
  const nowFn = typeof options.now === 'function' ? options.now : null;
  const clock = options.clock && isObjectLike(options.clock) && typeof options.clock.now === 'function'
    ? options.clock : null;

  const contexts = new Set();
  const automationLog = [];
  let disposed = false;
  let installedWin = null;
  let previousAudioContext;
  let previousWebkitAudioContext;
  let hadAudioContext = false;
  let hadWebkitAudioContext = false;

  function recordParam(event, nodeKindHint) {
    const rec = { ...event };
    if (nodeKindHint !== undefined && rec.nodeKind === undefined) rec.nodeKind = nodeKindHint;
    automationLog.push(rec);
    if (automationLog.length > MAX_AUTOMATION_LOG) {
      automationLog.splice(0, automationLog.length - MAX_AUTOMATION_LOG);
    }
  }

  class ShimAudioContext extends AudioContextShim {
    constructor(contextOptions) {
      if (disposed) {
        throw createAirAudioError(Error, CODES.DISPOSED,
          'audio shim is disposed; cannot create a new AudioContext');
      }
      let ctxSampleRate = sampleRate;
      if (contextOptions !== undefined && contextOptions !== null) {
        if (!isObjectLike(contextOptions)) {
          throw createAirAudioError(TypeError, CODES.INVALID_ARGUMENT,
            'AudioContext options must be an object when provided');
        }
        if (contextOptions.sampleRate !== undefined) {
          if (!finiteNumber(contextOptions.sampleRate) || contextOptions.sampleRate <= 0) {
            throw createAirAudioError(RangeError, CODES.INVALID_ARGUMENT,
              'AudioContext sampleRate must be positive and finite',
              { sampleRate: contextOptions.sampleRate });
          }
          ctxSampleRate = contextOptions.sampleRate;
        }
      }
      super({
        env,
        now: nowFn,
        clock,
        sampleRate: ctxSampleRate,
        sink,
        decodeAudioData: decodeHook ? decodeHook.bind(decodeOwner) : null,
        onParam: (event) => recordParam(event, undefined),
        onConnect: null,
        onDisconnect: null,
        onStateChange: null,
      });
      contexts.add(this);
    }
  }

  function diagnostics() {
    let nodeCount = 0;
    let bufferCount = 0;
    let edgeCount = 0;
    let paramEdgeCount = 0;
    const byKind = {};
    const ctxSummaries = [];
    for (const ctx of contexts) {
      let ctxNodes = 0;
      let ctxEdges = 0;
      let ctxParamEdges = 0;
      for (const node of ctx._nodes) {
        ctxNodes += 1;
        byKind[node.kind] = (byKind[node.kind] || 0) + 1;
        ctxEdges += node._connections.size;
        ctxParamEdges += node._paramConnections.size;
      }
      // Destination connections live on source nodes; count edges from sources.
      // Param edges (node -> AudioParam) are counted separately so edgeCount
      // keeps its node-edge meaning for existing consumers.
      ctxSummaries.push({
        state: ctx.state,
        sampleRate: ctx.sampleRate,
        currentTime: ctx.currentTime,
        nodes: ctxNodes,
        edges: ctxEdges,
        paramEdges: ctxParamEdges,
        buffers: ctx._buffers.length,
        decodes: ctx._decodes.length,
        decodeFailures: ctx._decodeFailures || 0,
      });
      nodeCount += ctxNodes;
      bufferCount += ctx._buffers.length;
      edgeCount += ctxEdges;
      paramEdgeCount += ctxParamEdges;
    }
    return {
      disposed,
      sampleRate,
      hasSink: Boolean(sink),
      hasDecoder: Boolean(decodeHook),
      contexts: ctxSummaries,
      contextCount: ctxSummaries.length,
      nodeCount,
      bufferCount,
      edgeCount,
      paramEdgeCount,
      decodeFailures: ctxSummaries.reduce((sum, c) => sum + (c.decodeFailures || 0), 0),
      nodesByKind: byKind,
      automation: automationLog.map((e) => ({ ...e })),
      automationCount: automationLog.length,
      installed: installedWin !== null,
    };
  }

  function wireGlobal(win, name) {
    let descriptor = null;
    try { descriptor = Object.getOwnPropertyDescriptor(win, name); } catch { descriptor = null; }
    try { win[name] = ShimAudioContext; } catch { /* fall through to defineProperty/verify */ }
    if (win[name] === ShimAudioContext) return true;
    try {
      Object.defineProperty(win, name, {
        value: ShimAudioContext, writable: true, configurable: true, enumerable: true,
      });
    } catch { /* sealed/frozen windows still fail verification below */ }
    if (win[name] === ShimAudioContext) return true;
    // A non-configurable accessor (e.g. native getter-only) may expose our
    // constructor through a getter; accept only an exact match, else fail.
    void descriptor;
    return win[name] === ShimAudioContext;
  }

  function unwireGlobal(win, name, had, previous) {
    try {
      if (win[name] !== ShimAudioContext) return;
      if (had) {
        try { win[name] = previous; } catch { /* try defineProperty below */ }
        if (win[name] === ShimAudioContext) {
          try {
            Object.defineProperty(win, name, {
              value: previous, writable: true, configurable: true, enumerable: true,
            });
          } catch { /* ignore read-only */ }
        }
      } else {
        try { delete win[name]; } catch { /* ignore */ }
        if (win[name] === ShimAudioContext) {
          try {
            Object.defineProperty(win, name, {
              value: undefined, writable: true, configurable: true, enumerable: true,
            });
          } catch { /* ignore read-only */ }
        }
      }
    } catch { /* ignore read-only */ }
  }

  function installOn(win) {
    if (disposed) {
      throw createAirAudioError(Error, CODES.DISPOSED, 'audio shim is disposed');
    }
    if (!isObjectLike(win)) {
      throw createAirAudioError(TypeError, CODES.INVALID_WINDOW,
        'installOn requires a window-like object');
    }
    if (installedWin === win) {
      return { uninstall, window: win, AudioContext: ShimAudioContext };
    }
    if (installedWin && installedWin !== win) uninstall();
    const hadAC = 'AudioContext' in win;
    const hadWebkit = 'webkitAudioContext' in win;
    const prevAC = win.AudioContext;
    const prevWebkit = win.webkitAudioContext;
    const wiredAC = wireGlobal(win, 'AudioContext');
    if (!wiredAC) {
      throw createAirAudioError(TypeError, CODES.INVALID_WINDOW,
        'installOn could not wire window AudioContext (non-writable or sealed window)',
        { property: 'AudioContext' });
    }
    const wiredWebkit = wireGlobal(win, 'webkitAudioContext');
    if (!wiredWebkit) {
      unwireGlobal(win, 'AudioContext', hadAC, prevAC);
      throw createAirAudioError(TypeError, CODES.INVALID_WINDOW,
        'installOn could not wire window webkitAudioContext (non-writable or sealed window)',
        { property: 'webkitAudioContext' });
    }
    installedWin = win;
    hadAudioContext = hadAC;
    hadWebkitAudioContext = hadWebkit;
    previousAudioContext = prevAC;
    previousWebkitAudioContext = prevWebkit;
    return { uninstall, window: win, AudioContext: ShimAudioContext };
  }

  function uninstall() {
    if (!installedWin) return;
    const win = installedWin;
    installedWin = null;
    unwireGlobal(win, 'AudioContext', hadAudioContext, previousAudioContext);
    unwireGlobal(win, 'webkitAudioContext', hadWebkitAudioContext, previousWebkitAudioContext);
    hadAudioContext = false;
    hadWebkitAudioContext = false;
    previousAudioContext = undefined;
    previousWebkitAudioContext = undefined;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    uninstall();
    for (const ctx of Array.from(contexts)) {
      try { ctx._dispose(); } catch { /* ignore */ }
      try { void ctx.close(); } catch { /* ignore */ }
    }
    contexts.clear();
    automationLog.length = 0;
  }

  return {
    AudioContext: ShimAudioContext,
    webkitAudioContext: ShimAudioContext,
    installOn,
    uninstall,
    dispose,
    diagnostics,
    get disposed() { return disposed; },
  };
}

export default createAudioShim;
