// Shared fakes for air-sample-runner tests (pure Node, no Chrome, no network beyond loopback).
// The fake CDP client, fake spawn child, fake page globals, and fake boot factory let every
// test run hermetically: no real Chrome is launched and no real game site is required.

import { EventEmitter } from 'node:events';

export function makeGameDirFiles() {
  return {
    'index.html': '<!doctype html><html><body><canvas id="game-canvas"></canvas><script type="module" src="game.js?v=30"></script></body></html>',
    'game.js': 'globalThis.__gameBooted = true;',
    'styles.css': 'body { margin: 0; }',
  };
}

export function makePassingProbe() {
  return {
    canvasCount: 1,
    visibleCanvasCount: 1,
    canvasId: 'air-canvas',
    canvasVisible: true,
    canvas: { id: 'air-canvas', width: 1000, height: 900, clientWidth: 1000, clientHeight: 900, rectWidth: 1000, rectHeight: 900, visible: true },
    visibleNonCanvasCount: 0,
    visibleNonCanvas: [],
    visibleNonCanvasTruncated: false,
    queryLog: [],
    queryLogSource: 'page-dom-scan',
  };
}

export function makePassingSample() {
  return {
    ready: true,
    error: null,
    diagnostics: {
      version: 'air-web-boot/1',
      state: 'ready',
      mode: 'canvas2d',
      baseUrl: 'http://127.0.0.1:0/game/brick-breaker/',
      viewport: { width: 1000, height: 900, dpr: 1 },
      screenCanvas: { width: 1000, height: 900, cssWidth: '1000px', cssHeight: '900px', dpr: 1, cssApplied: true },
      frames: { renderCalls: 5, renderedFrames: 5, uploadedFrames: 5, presentedFrames: 5 },
      scripts: { executed: 1, failed: 0, skipped: 0, stopped: false, entries: [] },
      errors: [],
    },
    qualityPin: { renderScale: null, autoQuality: null },
    zeroDom: { pass: true, canvasCount: 1, visibleCanvasCount: 1, visibleNonCanvasCount: 0, visibleNonCanvas: [], canvasId: 'air-canvas', canvasVisible: true },
    frameCount: 5,
    mode: 'canvas2d',
    baseUrl: 'http://127.0.0.1:0/game/brick-breaker/',
    runtimeErrors: [],
    runtimeErrorCount: 0,
    webhostErrorCount: 0,
  };
}

export function makePassingScreenshotBytes() {
  // Minimal PNG signature + payload stand-in (report only needs non-empty bytes).
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
}

/**
 * Fake Chrome child process (EventEmitter with stdio streams + kill recording).
 * Emits the DevTools banner on stderr unless `suppressBanner` is set.
 */
export function createFakeChromeChild(options = {}) {
  const child = new EventEmitter();
  child.pid = options.pid || 424242;
  child.exitCode = null;
  child.killedWith = [];
  child.kill = (signal) => {
    child.killedWith.push(signal);
    if (options.exitOnKill !== false) {
      child.exitCode = 0;
      queueMicrotask(() => child.emit('exit', 0, null));
    }
    return true;
  };
  // Minimal writable-ish stubs with .on('data') support via manual emit.
  function makeStream() {
    const listeners = {};
    return {
      on(event, fn) {
        if (!listeners[event]) listeners[event] = [];
        listeners[event].push(fn);
        return this;
      },
      emitData(text) {
        for (const fn of listeners.data || []) fn(Buffer.from(text));
      },
    };
  }
  child.stderr = makeStream();
  child.stdout = makeStream();
  if (!options.suppressBanner) {
    const banner = options.banner || 'DevTools listening on ws://127.0.0.1:9222/devtools/browser/fake\n';
    queueMicrotask(() => child.stderr.emitData(banner));
  }
  if (options.failSpawn) {
    queueMicrotask(() => child.emit('error', new Error('spawn ENOENT')));
  }
  return child;
}

/**
 * Fake CDP client factory result. `send` answers canned responses per method; `on` registers
 * event listeners the test can fire via `emit(method, params)`.
 */
export function createFakeCdpClient(options = {}) {
  const listeners = new Map();
  const calls = [];
  let pollCount = 0;
  const sampleByPoll = options.sampleByPoll || null;
  const defaultSample = options.sample !== undefined ? options.sample : makePassingSample();
  const probe = options.probe !== undefined ? options.probe : makePassingProbe();
  const screenshotB64 = options.screenshotB64 || Buffer.from(makePassingScreenshotBytes()).toString('base64');

  const client = {
    calls,
    closed: false,
    connectCount: 0,
    async connect() {
      client.connectCount += 1;
      return client;
    },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, new Set());
      listeners.get(event).add(fn);
      return () => listeners.get(event).delete(fn);
    },
    emit(event, params) {
      const set = listeners.get(event);
      if (set) for (const fn of set) fn(params || {});
    },
    close() {
      client.closed = true;
    },
    async send(method, params = {}, sessionId) {
      calls.push({ method, params, sessionId });
      if (typeof options.onSend === 'function') options.onSend(client, method, params, sessionId);
      switch (method) {
        case 'Target.getTargets':
          return { targetInfos: [{ targetId: 'fake-page-1', type: 'page' }] };
        case 'Target.attachToTarget':
          return { sessionId: 'fake-session-1' };
        case 'Page.enable':
        case 'Runtime.enable':
        case 'Log.enable':
        case 'Emulation.setDeviceMetricsOverride':
        case 'Page.navigate':
          return {};
        case 'Runtime.evaluate': {
          const expr = String(params.expression || '');
          if (expr.includes('__airSampleProbe')) {
            return { result: { value: JSON.stringify(probe) } };
          }
          if (expr.includes('requestAnimationFrame')) {
            return { result: { value: true } };
          }
          if (expr.includes('__airSample')) {
            pollCount += 1;
            let sample = defaultSample;
            if (Array.isArray(sampleByPoll)) {
              sample = sampleByPoll[Math.min(pollCount - 1, sampleByPoll.length - 1)];
            }
            if (sample === null || sample === undefined) {
              return { result: { value: JSON.stringify({ present: false }) } };
            }
            const runtimeErrors = Array.isArray(sample.runtimeErrors) ? sample.runtimeErrors : [];
            return {
              result: {
                value: JSON.stringify({
                  present: true,
                  ready: sample.ready === true,
                  error: sample.error || null,
                  diagnostics: sample.diagnostics || null,
                  zeroDom: sample.zeroDom || null,
                  frameCount: typeof sample.frameCount === 'number' ? sample.frameCount : null,
                  mode: typeof sample.mode === 'string' ? sample.mode : null,
                  baseUrl: typeof sample.baseUrl === 'string' ? sample.baseUrl : null,
                  runtimeErrors,
                  runtimeErrorCount: typeof sample.runtimeErrorCount === 'number' ? sample.runtimeErrorCount : runtimeErrors.length,
                  webhostErrorCount: typeof sample.webhostErrorCount === 'number' ? sample.webhostErrorCount : null,
                  qualityPin: sample.qualityPin && typeof sample.qualityPin === 'object'
                    ? sample.qualityPin
                    : { renderScale: null, autoQuality: null },
                  audioRequested: typeof sample.audioRequested === 'boolean' ? sample.audioRequested : null,
                  embedded: typeof sample.embedded === 'boolean' ? sample.embedded : null,
                  frozenClockMs: typeof sample.frozenClockMs === 'number' ? sample.frozenClockMs : null,
                  bootOptions: sample.bootOptions && typeof sample.bootOptions === 'object' ? sample.bootOptions : null,
                }),
              },
            };
          }
          return { result: { value: null } };
        }
        case 'Page.captureScreenshot':
          return { data: screenshotB64 };
        default:
          return {};
      }
    },
  };
  return client;
}

export function createFakeCdpFactory(options = {}) {
  const created = [];
  const factory = (wsUrl, factoryOptions) => {
    const client = createFakeCdpClient(options);
    client.wsUrl = wsUrl;
    client.factoryOptions = factoryOptions;
    created.push(client);
    return client;
  };
  factory.created = created;
  return factory;
}

/** Fake page globals for browser-boot unit tests (real document/window stand-ins). */
export function createFakePageGlobals(options = {}) {
  const listeners = new Map();
  function addListener(map, type, fn) {
    if (!map.has(type)) map.set(type, []);
    map.get(type).push(fn);
  }

  const screenCanvas = {
    tagName: 'CANVAS',
    id: 'air-canvas',
    width: 300,
    height: 150,
    clientWidth: 300,
    clientHeight: 150,
    style: {},
    getContext(kind) {
      if (kind === 'webgl2') return options.gl || { __fakeGl: true, canvas: screenCanvas };
      if (kind === '2d') return { canvas: screenCanvas };
      return null;
    },
    addEventListener(type, fn) { addListener(screenCanvas.__listeners, type, fn); },
    removeEventListener() {},
    getBoundingClientRect() {
      return { left: 0, top: 0, width: this.clientWidth, height: this.clientHeight, right: this.clientWidth, bottom: this.clientHeight };
    },
    __listeners: new Map(),
  };

  const body = {
    tagName: 'BODY',
    children: [],
    appendChild(node) {
      this.children.push(node);
      return node;
    },
  };

  const documentObj = {
    body,
    documentElement: { setAttribute() {}, getAttribute() { return null; } },
    createElement(tag) {
      if (String(tag).toLowerCase() === 'canvas') return screenCanvas;
      return { tagName: String(tag).toUpperCase(), style: {}, children: [] };
    },
    getElementsByTagName(tag) {
      if (String(tag).toLowerCase() === 'canvas') return [screenCanvas];
      return [];
    },
    addEventListener(type, fn) { addListener(listeners, type, fn); },
    removeEventListener() {},
  };

  let rafId = 0;
  const pendingRaf = new Map();
  const cancelled = [];
  const windowObj = {
    innerWidth: options.width || 1000,
    innerHeight: options.height || 900,
    devicePixelRatio: 1,
    requestAnimationFrame(cb) {
      const id = ++rafId;
      pendingRaf.set(id, cb);
      return id;
    },
    cancelAnimationFrame(id) {
      cancelled.push(id);
      pendingRaf.delete(id);
    },
    addEventListener(type, fn) { addListener(listeners, type, fn); },
    removeEventListener() {},
    document: documentObj,
    location: { href: 'http://127.0.0.1:0/runner', search: '' },
  };

  const globals = {
    document: documentObj,
    window: windowObj,
    performance: { now: () => 1000 },
    requestAnimationFrame: (cb) => windowObj.requestAnimationFrame(cb),
    cancelAnimationFrame: (id) => windowObj.cancelAnimationFrame(id),
    FontFace: class FakeFontFace {
      constructor(family, source) { this.family = family; this.source = source; }
      load() { return Promise.resolve(this); }
    },
    ResizeObserver: class FakeResizeObserver {
      observe() {}
      disconnect() {}
    },
    Blob: class FakeBlob { constructor(parts) { this.parts = parts; } },
    fetch: options.fetch || ((url) => Promise.resolve({
      ok: true,
      status: 200,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(8)),
      text: () => Promise.resolve(''),
    })),
    createImageBitmap: (blob) => Promise.resolve({ width: 1, height: 1 }),
    location: windowObj.location,
  };
  globals.window.document = documentObj;
  // `window` self-reference like a real page.
  windowObj.window = windowObj;
  windowObj.performance = globals.performance;

  function drainRaf(timestamp = 1000) {
    const entries = [...pendingRaf.entries()];
    pendingRaf.clear();
    for (const [, cb] of entries) cb(timestamp);
    return entries.length;
  }

  function emitWindowEvent(type, event = {}) {
    const list = listeners.get(type) || [];
    for (const fn of [...list]) fn(event);
  }

  return { globals, windowObj, documentObj, screenCanvas, body, pendingRaf, cancelled, drainRaf, emitWindowEvent };
}

/**
 * Small fake scheduler for driving a real air-webhost timer service in pure Node tests.
 * Implements the `createAirWebHost({ scheduler })` subset (`now`, `setTimeout`, `clearTimeout`,
 * `requestFrame`, `cancelFrame`) plus `advance(ms)` / `runFrames()` pumps.
 */
export function createFakeWebhostScheduler(initialNow = 0) {
  let now = initialNow;
  let nextTimerId = 1;
  let nextFrameId = 1;
  let seq = 0;
  const timers = new Map();
  const frames = new Map();
  return {
    now: () => now,
    setTimeout(cb, delay = 0) {
      const id = nextTimerId;
      nextTimerId += 1;
      const d = Number.isFinite(Number(delay)) && Number(delay) > 0 ? Number(delay) : 0;
      timers.set(id, { cb, due: now + d, seq });
      seq += 1;
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
    requestFrame(cb) {
      const id = nextFrameId;
      nextFrameId += 1;
      frames.set(id, cb);
      return id;
    },
    cancelFrame(id) { frames.delete(id); },
    advance(ms = 0) {
      const target = now + (Number.isFinite(Number(ms)) ? Number(ms) : 0);
      let guard = 0;
      for (;;) {
        let hit = null;
        for (const [id, rec] of timers) {
          if (rec.due > target) continue;
          if (hit === null || rec.due < hit.rec.due || (rec.due === hit.rec.due && rec.seq < hit.rec.seq)) {
            hit = { id, rec };
          }
        }
        if (!hit) break;
        timers.delete(hit.id);
        now = hit.rec.due;
        hit.rec.cb();
        guard += 1;
        if (guard > 10000) throw new Error('fake scheduler advance guard exceeded');
      }
      now = target;
      return now;
    },
    runFrames(timestamp) {
      const entries = [...frames.entries()];
      frames.clear();
      const t = typeof timestamp === 'number' ? timestamp : now;
      for (const [, cb] of entries) cb(t);
      return entries.length;
    },
  };
}

/** Fake `createAirGameBoot` factory recording its input and simulating frame accrual. */
function framesOf(options) {
  return options.frames !== undefined ? options.frames : 5;
}

export function createFakeBootFactory(options = {}) {
  const calls = [];
  const instances = [];
  function createBoot(input) {
    calls.push(input);
    const boot = {
      input,
      renderCalls: 0,
      disposed: false,
      async init() {
        if (options.initError) throw options.initError;
        return boot;
      },
      async start() {
        if (options.startError) throw options.startError;
        boot.started = true;
        return boot;
      },
      render() {
        boot.renderCalls += 1;
        return { rendered: true };
      },
      getDiagnostics() {
        if (typeof options.diagnostics === 'function') return options.diagnostics(input, framesOf(options));
        const frames = framesOf(options);
        return {
          version: 'air-web-boot/1',
          state: options.state || 'ready',
          mode: options.mode || 'canvas2d',
          baseUrl: input.baseUrl,
          viewport: { width: 1000, height: 900, dpr: 1 },
          frames: { renderCalls: frames, renderedFrames: frames, uploadedFrames: frames, presentedFrames: frames },
          scripts: options.scripts || { executed: 1, failed: 0, skipped: 0, stopped: false, entries: [] },
          errors: options.errors || [],
        };
      },
      dispose() {
        boot.disposed = true;
        return { disposed: true };
      },
    };
    instances.push(boot);
    return boot;
  }
  createBoot.calls = calls;
  createBoot.instances = instances;
  return createBoot;
}

export function createFakeSlot(options = {}) {
  const state = { released: 0 };
  return {
    ok: options.ok !== false,
    reason: options.reason || null,
    slotPath: options.ok === false ? null : '/fake/.team/slots/fake.lock',
    state,
    async release() {
      state.released += 1;
      return { released: true };
    },
  };
}

export function createFakeSampleServer(options = {}) {
  const state = { closed: 0, url: options.url || 'http://127.0.0.1:0' };
  return {
    url: state.url,
    host: '127.0.0.1',
    port: 0,
    gameId: options.gameId || 'brick-breaker',
    gameDir: options.gameDir || '/fake/games/brick-breaker/site',
    state,
    async close() {
      state.closed += 1;
    },
  };
}
