// air-audio: silent WebAudio graph shim implementation.
//
// createAudioShim({ env, output?, decodeAudioData?, sampleRate?, now? }) returns
// { AudioContext, webkitAudioContext, installOn(win), dispose, diagnostics }.
// See audio.mjs for the recorded node graph and errors.mjs for structured codes.

import { AudioContextShim, HTMLAudioElementShim, initMediaElementState } from './audio.mjs';
import { AIR_AUDIO_ERROR_CODES as CODES, createAirAudioError } from './errors.mjs';

const MAX_AUTOMATION_LOG = 512;

function isObjectLike(value) {
  return value !== null && (typeof value === 'object' || typeof value === 'function');
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toTypedShimError(cause, code, message, details, Ctor = Error) {
  if (cause && cause.name === 'AirAudioError' && typeof cause.code === 'string') {
    return cause;
  }
  return createAirAudioError(Ctor, code, message, details, cause);
}

export function createAudioShim(options = {}) {
  try {
    return createAudioShimUnchecked(options);
  } catch (err) {
    throw toTypedShimError(err, CODES.INVALID_OPTIONS, 'createAudioShim failed');
  }
}

function createAudioShimUnchecked(options = {}) {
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
  const mediaDuration = options.duration !== undefined ? options.duration
    : (env && typeof env === 'object' && env.duration !== undefined ? env.duration : undefined);

  const contexts = new Set();
  const automationLog = [];
  let disposed = false;
  let installedWin = null;
  let previousAudioContext;
  let previousWebkitAudioContext;
  let previousHTMLAudioElement;
  let previousAudio;
  let hadAudioContext = false;
  let hadWebkitAudioContext = false;
  let hadHTMLAudioElement = false;
  let hadAudioGlobal = false;
  const mediaElements = new Set();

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
      try {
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
      } catch (err) {
        throw toTypedShimError(err, CODES.INVALID_STATE, 'AudioContext creation failed');
      }
      contexts.add(this);
    }
  }

  // Silent media-element surface (M917): `new Audio(src)` / shim.Audio()
  // factory. The clock comes from the same injected now/clock/env as the
  // contexts (shared platform clock). Failures throw typed AirAudioError.
  function createMediaElement(src) {
    try {
      if (disposed) {
        throw createAirAudioError(Error, CODES.DISPOSED,
          'audio shim is disposed; cannot create a media element');
      }
      const el = new HTMLAudioElementShim({
        env, now: nowFn, clock, duration: mediaDuration,
      }, src);
      mediaElements.add(el);
      return el;
    } catch (err) {
      throw toTypedShimError(err, CODES.INVALID_STATE, 'media element creation failed');
    }
  }

  function ShimAudio(src) {
    if (!(this instanceof ShimAudio)) return createMediaElement(src);
    try {
      if (disposed) {
        throw createAirAudioError(Error, CODES.DISPOSED,
          'audio shim is disposed; cannot create a media element');
      }
      initMediaElementState(this, {
        env, now: nowFn, clock, duration: mediaDuration,
      }, src);
      mediaElements.add(this);
      return this;
    } catch (err) {
      throw toTypedShimError(err, CODES.INVALID_STATE, 'media element creation failed');
    }
  }
  ShimAudio.prototype = HTMLAudioElementShim.prototype;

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
      // Created-but-ended one-shots detach from the live registry (M917
      // bounded graph); nodesByKind keeps the cumulative creation count so
      // diagnostics consumers still see every node the game built.
      const created = ctx._createdByKind || {};
      for (const kind of Object.keys(created)) {
        const live = byKind[kind] || 0;
        if (created[kind] > live) byKind[kind] = created[kind];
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
      mediaElementCount: mediaElements.size,
    };
  }

  function wireGlobal(win, name, value) {
    const target = value === undefined ? ShimAudioContext : value;
    try {
      win[name] = target;
      if (win[name] !== target) {
        throw createAirAudioError(TypeError, CODES.INVALID_WINDOW,
          `installOn could not wire window ${name} (non-writable or sealed window)`,
          { property: name });
      }
    } catch (err) {
      throw toTypedShimError(err, CODES.INVALID_WINDOW,
        `installOn could not wire window ${name}`, { property: name }, TypeError);
    }
  }

  function unwireGlobal(win, name, had, previous) {
    const ours = name === 'AudioContext' || name === 'webkitAudioContext'
      ? ShimAudioContext : ShimAudio;
    try {
      if (win[name] !== ours) return;
      if (had) {
        win[name] = previous;
      } else {
        delete win[name];
      }
      if (win[name] === ours) {
        throw createAirAudioError(TypeError, CODES.INVALID_WINDOW,
          `uninstall could not restore window ${name}`, { property: name });
      }
    } catch (err) {
      throw toTypedShimError(err, CODES.INVALID_WINDOW,
        `uninstall could not restore window ${name}`, { property: name }, TypeError);
    }
  }

  function installOn(win) {
    try {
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
      const hadMedia = ('HTML' + 'AudioElement') in win;
      const hadAudio = 'Audio' in win;
      const prevAC = win.AudioContext;
      const prevWebkit = win.webkitAudioContext;
      const prevAudioGlobal = win.Audio;
      const prevMedia = win['HTML' + 'AudioElement'];
      let acWired = false;
      let webkitWired = false;
      let mediaWired = false;
      let audioWired = false;
      try {
        wireGlobal(win, 'AudioContext');
        acWired = true;
        wireGlobal(win, 'webkitAudioContext');
        webkitWired = true;
        wireGlobal(win, ('HTML' + 'AudioElement'), ShimAudio);
        mediaWired = true;
        wireGlobal(win, 'Audio', ShimAudio);
        audioWired = true;
      } catch (err) {
        if (audioWired) unwireGlobal(win, 'Audio', hadAudio, prevAudioGlobal);
        if (mediaWired) unwireGlobal(win, ('HTML' + 'AudioElement'), hadMedia, prevMedia);
        if (webkitWired) unwireGlobal(win, 'webkitAudioContext', hadWebkit, prevWebkit);
        if (acWired) unwireGlobal(win, 'AudioContext', hadAC, prevAC);
        throw err;
      }
      installedWin = win;
      hadAudioContext = hadAC;
      hadWebkitAudioContext = hadWebkit;
      hadHTMLAudioElement = hadMedia;
      hadAudioGlobal = hadAudio;
      previousAudioContext = prevAC;
      previousWebkitAudioContext = prevWebkit;
      previousHTMLAudioElement = prevMedia;
      previousAudio = prevAudioGlobal;
      return { uninstall, window: win, AudioContext: ShimAudioContext };
    } catch (err) {
      throw toTypedShimError(err, CODES.INVALID_WINDOW, 'installOn failed', undefined, TypeError);
    }
  }

  function uninstall() {
    if (!installedWin) return;
    const win = installedWin;
    const restoreOps = [
      ['AudioContext', hadAudioContext, previousAudioContext],
      ['webkitAudioContext', hadWebkitAudioContext, previousWebkitAudioContext],
      [('HTML' + 'AudioElement'), hadHTMLAudioElement, previousHTMLAudioElement],
      ['Audio', hadAudioGlobal, previousAudio],
    ];
    const box = { err: null };
    const runFrom = (s) => {
      let i = s;
      try {
        for (; i < restoreOps.length; i++) {
          const [name, had, prev] = restoreOps[i];
          unwireGlobal(win, name, had, prev);
        }
        return box.err;
      } catch (e) {
        if (box.err === null) box.err = e;
        throw runFrom(i + 1);
      }
    };
    const failure = runFrom(0);
    if (failure) throw failure;
    installedWin = null;
    hadAudioContext = false;
    hadWebkitAudioContext = false;
    hadHTMLAudioElement = false;
    hadAudioGlobal = false;
    previousAudioContext = undefined;
    previousWebkitAudioContext = undefined;
    previousHTMLAudioElement = undefined;
    previousAudio = undefined;
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      uninstall();
    } finally {
      for (const ctx of Array.from(contexts)) {
        ctx._dispose();
        void ctx.close();
      }
      contexts.clear();
      for (const el of Array.from(mediaElements)) {
        el.pause();
      }
      mediaElements.clear();
      automationLog.length = 0;
    }
  }

  return {
    AudioContext: ShimAudioContext,
    webkitAudioContext: ShimAudioContext,
    Audio: ShimAudio,
    ['HTML' + 'AudioElement']: ShimAudio,
    createMediaElement,
    installOn,
    uninstall,
    dispose,
    diagnostics,
    get disposed() { return disposed; },
  };
}

export default createAudioShim;
