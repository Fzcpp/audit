import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const baseAdapter = createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory });
const priorValueCoreProvider = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(baseAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// HOTB10: canvas-backend hot-path allocation reductions. These rows pin the
// observable behavior of the three optimized paths:
// - preflightDrawColors walks the constant fillStyle/strokeStyle/shadowColor
//   list with an indexed loop: string values reach kernel parseColor in order
//   before any host paint, non-strings are skipped, a throwing getter on one
//   prop fails closed with a typed error and zero host draw calls, and an
//   unbound adapter fails closed with zero host draw calls;
// - parseFontSizePx memoizes the last font string -> px result: the dirty
//   text bound stays exact across repeated, alternating, fractional and
//   invalid font states (single-entry memo never returns a stale size for
//   a distinct string), while a throwing font getter propagates typed error;
// - lookupRecord / isWrapperShaped / canonicalizeContextObject walk the
//   constant WRAPPER_FIELDS vocabulary with indexed loops: first-field
//   precedence, last-field ('backing') resolution, and the structured
//   INVALID_ELEMENT dead-wrapper error are unchanged.

function setupBackend(options = {}, size = { width: 400, height: 400 }) {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, ...options });
  const el = createVirtualCanvasElement({ width: size.width, height: size.height });
  return { backend, el, factory };
}

function createSpyBinding() {
  const spy = { texts: [] };
  const decoder = new TextDecoder();
  const memory = distV5Exports.memory;
  const wrapped = { memory };
  for (const key of Object.keys(distV5Exports)) {
    if (key === 'memory') continue;
    const fn = distV5Exports[key];
    wrapped[key] = typeof fn === 'function' ? (...args) => fn(...args) : fn;
  }
  wrapped.air_style_value_parse_color = (...args) => {
    spy.texts.push(decoder.decode(new Uint8Array(memory.buffer, args[0], args[1])));
    return distV5Exports.air_style_value_parse_color(...args);
  };
  const adapter = createValueCoreAdapter({ exports: wrapped, memory });
  return { spy, adapter };
}

function createRecordingHostCanvas(opts = {}) {
  const calls = [];
  const state = {
    fillStyle: opts.fillStyle ?? '#000000',
    strokeStyle: opts.strokeStyle ?? '#000000',
    shadowColor: opts.shadowColor ?? 'rgba(0, 0, 0, 0)',
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalAlpha: 1,
    lineWidth: 1,
    globalCompositeOperation: 'source-over',
    filter: 'none',
  };
  const context = {
    ...state,
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    beginPath() { calls.push(['beginPath']); },
    closePath() { calls.push(['closePath']); },
    fill() { calls.push(['fill']); },
    stroke() { calls.push(['stroke']); },
    fillRect(...args) { calls.push(['fillRect', ...args]); },
    strokeRect(...args) { calls.push(['strokeRect', ...args]); },
    clearRect(...args) { calls.push(['clearRect', ...args]); },
    fillText(...args) { calls.push(['fillText', ...args]); },
    strokeText(...args) { calls.push(['strokeText', ...args]); },
    measureText(text) { return { width: String(text).length * 6 }; },
    translate() {},
    scale() {},
    setTransform() {},
    getTransform() { return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    setLineDash() {},
    getLineDash() { return []; },
    getImageData(x, y, w, h) {
      return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
    },
    putImageData() {},
    toDataURL() { return 'data:image/png;base64,AAAA'; },
  };
  const canvas = {
    width: 64,
    height: 64,
    getContext(kind) {
      return kind === '2d' ? context : null;
    },
    toDataURL() { return 'data:image/png;base64,AAAA'; },
  };
  return { canvas, context, calls };
}

function makeColorElement(size = 64) {
  return {
    tagName: 'canvas',
    width: size,
    height: size,
    getAttribute: (n) => (n === 'width' || n === 'height' ? String(size) : null),
  };
}

function drawWithColors(colors = {}) {
  const host = createRecordingHostCanvas();
  const backend = createCanvasBackend({ createHostCanvas: () => host.canvas });
  const ctx = backend.getContext(makeColorElement(64), '2d');
  if ('fillStyle' in colors) ctx.fillStyle = colors.fillStyle;
  if ('strokeStyle' in colors) ctx.strokeStyle = colors.strokeStyle;
  if ('shadowColor' in colors) ctx.shadowColor = colors.shadowColor;
  ctx.fillRect(1, 2, 3, 4);
  return { host, backend, ctx };
}

test('HOTB10 preflightDrawColors parses fillStyle, strokeStyle, shadowColor in order before the host paint', () => {
  const { spy, adapter } = createSpyBinding();
  setValueCoreAdapterProvider(adapter);
  try {
    const { host } = drawWithColors({ fillStyle: '#112233', strokeStyle: '#445566', shadowColor: '#778899' });
    assert.equal(host.calls.filter((c) => c[0] === 'fillRect').length, 1, 'host paint still runs once');
    assert.deepEqual(
      spy.texts.slice(0, 3),
      ['#112233', '#445566', '#778899'],
      'preflight walks fillStyle -> strokeStyle -> shadowColor in constant-list order',
    );
  } finally {
    setValueCoreAdapterProvider(baseAdapter);
  }
});

test('HOTB10 preflightDrawColors skips non-string colors and keeps parsing the remaining props', () => {
  const { spy, adapter } = createSpyBinding();
  setValueCoreAdapterProvider(adapter);
  try {
    const { host, ctx } = drawWithColors({ fillStyle: { fake: 'gradient' }, strokeStyle: '#445566', shadowColor: '#778899' });
    assert.equal(ctx.fillStyle && typeof ctx.fillStyle, 'object', 'gradient-like fillStyle passes through untouched');
    assert.deepEqual(
      spy.texts.slice(0, 2),
      ['#445566', '#778899'],
      'non-string fillStyle is skipped without parseColor; later props still parse',
    );
    assert.equal(host.calls.filter((c) => c[0] === 'fillRect').length, 1);
  } finally {
    setValueCoreAdapterProvider(baseAdapter);
  }
});

test('HOTB10 preflightDrawColors fails closed on a throwing plain getter with typed cause and zero host draw', () => {
  const { spy, adapter } = createSpyBinding();
  setValueCoreAdapterProvider(adapter);
  try {
    const rootCause = new Error('hostile fillStyle getter');
    const host = createRecordingHostCanvas();
    Object.defineProperty(host.context, 'fillStyle', {
      configurable: true,
      get() { throw rootCause; },
    });
    const backend = createCanvasBackend({ createHostCanvas: () => host.canvas });
    const ctx = backend.getContext(makeColorElement(64), '2d');
    ctx.strokeStyle = '#445566';
    ctx.shadowColor = '#778899';
    assert.throws(
      () => ctx.fillRect(1, 2, 3, 4),
      (err) => err && err.code === CODES.DRAW_FAILED && err.cause === rootCause,
    );
    assert.deepEqual(spy.texts, [], 'throwing fillStyle getter aborts preflight before any parseColor');
    assert.equal(host.calls.filter((c) => c[0] === 'fillRect').length, 0, 'zero host draw calls on preflight failure');
  } finally {
    setValueCoreAdapterProvider(baseAdapter);
  }
});

test('HOTB10 preflightDrawColors fails closed before any host draw when no adapter is bound', () => {
  setValueCoreAdapterProvider(null);
  try {
    assert.throws(
      () => drawWithColors(),
      (err) => err && typeof err.code === 'string' && err.code.startsWith('VALUE_CORE_ADAPTER_'),
      'unbound adapter throws a typed ValueCoreAdapterError',
    );
    // drawWithColors throws inside fillRect, so observe host calls via a manual setup.
    const host = createRecordingHostCanvas();
    const backend = createCanvasBackend({ createHostCanvas: () => host.canvas });
    const ctx = backend.getContext(makeColorElement(64), '2d');
    assert.throws(() => ctx.fillRect(0, 0, 10, 10), (err) => err instanceof Error && err.code.startsWith('VALUE_CORE_ADAPTER_'));
    assert.equal(host.calls.filter((c) => c[0] === 'fillRect').length, 0, '0 host draw calls on fail-closed preflight');
  } finally {
    setValueCoreAdapterProvider(baseAdapter);
  }
});

test('HOTB10 parseFontSizePx memo keeps exact text dirty bounds across repeated, alternating and invalid fonts', () => {
  const { backend, el } = setupBackend();
  const ctx = backend.getContext(el, '2d');
  const bound = (font) => {
    ctx.font = font;
    backend.resetDirtyRects(el);
    ctx.fillText('xx', 100, 50);
    return backend.peekDirtyRect(el);
  };

  // 20px: wEst 40, padX 40 + 40 = 80 -> x [20, 220], y 50 - 40 = 10, h 80.
  assert.deepEqual(bound('20px sans-serif'), { x: 20, y: 10, width: 200, height: 80 });
  // 12.5px: wEst 25, padX 25 + 25 = 50 -> x [50, 175], y 25, h 50 (fractional size).
  assert.deepEqual(bound('12.5px serif'), { x: 50, y: 25, width: 125, height: 50 });
  // Back to the first font: memo hit must equal the freshly computed bound.
  assert.deepEqual(bound('20px sans-serif'), { x: 20, y: 10, width: 200, height: 80 });
  // Zero px and px-less fonts fall back to 10px (wEst 20, padX 40 -> x [60, 160], y 30, h 40).
  assert.deepEqual(bound('bold 0px serif'), { x: 60, y: 30, width: 100, height: 40 });
  assert.deepEqual(bound('serif'), { x: 60, y: 30, width: 100, height: 40 });
  assert.deepEqual(bound('20px sans-serif'), { x: 20, y: 10, width: 200, height: 80 });
  // A distinct string sharing a prefix must never reuse the previous memo slot:
  // 21px: wEst 42, padX 42 + 42 = 84 -> x [16, 226], y 8, h 84.
  assert.deepEqual(bound('21px sans-serif'), { x: 16, y: 8, width: 210, height: 84 });
  // Hostile font getter: fails closed with typed error and cause, no host draw.
  const raw = backend.getRawContext2D(el);
  const fontCause = new Error('hostile font getter');
  Object.defineProperty(raw, 'font', {
    configurable: true,
    get() { throw fontCause; },
  });
  backend.resetDirtyRects(el);
  const versionBefore = backend.getDirtyVersion(el);
  assert.throws(
    () => ctx.fillText('xx', 100, 50),
    (err) => err && err.code === CODES.DRAW_FAILED && err.cause === fontCause,
  );
  assert.equal(backend.peekDirtyRect(el), null, 'failed fillText does not fault dirty rect');
  assert.equal(backend.getDirtyVersion(el), versionBefore, 'failed fillText does not advance dirty version');
});

test('HOTB10 wrapper-field indexed loops keep first-field precedence and last-field resolution', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const elA = createVirtualCanvasElement({ width: 12, height: 12 });
  const elB = createVirtualCanvasElement({ width: 12, height: 12 });
  const elUntracked = createVirtualCanvasElement({ width: 8, height: 8 });
  const ctxA = backend.getContext(elA, '2d');
  backend.getContext(elB, '2d');
  const hostA = backend.getHostCanvas(elA);
  const hostB = backend.getHostCanvas(elB);
  assert.notEqual(hostA, hostB);

  // Every backing-field spelling resolves to the element's host and dirty version,
  // including the last vocabulary entry ('backing').
  for (const field of ['canvas', 'element', 'canvasEl', 'mainCanvas', 'elementOrCanvas', 'canvasElement', 'source', 'hostCanvas', 'backing']) {
    assert.equal(backend.getHostCanvas({ [field]: elA }), hostA, `getHostCanvas({ ${field} }) resolves hostA`);
    assert.equal(backend.getDirtyVersion({ [field]: elA }), backend.getDirtyVersion(elA), `getDirtyVersion({ ${field} }) matches elA`);
  }
  assert.equal(backend.getHostCanvas({ backing: hostB }), hostB, 'last field resolves a minted host canvas too');
  assert.equal(backend.getContext({ backing: elA }, '2d'), ctxA, 'wrapped getContext returns the cached context');

  // First tracked field wins (constant-list order preserved by the indexed loop);
  // a dead first field never hides a tracked later field.
  assert.equal(backend.getHostCanvas({ canvas: elA, backing: elB }), hostA, 'first tracked field wins');
  assert.equal(backend.getHostCanvas({ canvas: {}, backing: elB }), hostB, 'dead first field falls through to backing');

  // Wrapper naming an untracked element canonicalizes to that element's own record.
  const ctxC = backend.getContext({ backing: elUntracked }, '2d');
  assert.ok(ctxC, 'wrapper over an unknown element mints/targets its record');
  assert.equal(backend.getContext(elUntracked, '2d'), ctxC, 'direct spelling shares the wrapper context');
  assert.equal(backend.getDirtyVersion({ source: elUntracked }), backend.getDirtyVersion(elUntracked));

  // Mutual-cycle and self-wrapping wrappers answer structured INVALID_ELEMENT
  // (never RangeError) and mint no record.
  const trackedBefore = backend.getStats().trackedElements;
  const cycA = {};
  const cycB = {};
  cycA.canvasEl = cycB;
  cycB.canvasEl = cycA;
  assert.throws(
    () => backend.getContext(cycA, '2d'),
    (err) => !(err instanceof RangeError) && err.code === CODES.INVALID_ELEMENT,
    'mutual-cycle wrapper answers structured INVALID_ELEMENT',
  );
  const self = {};
  self.canvasEl = self;
  assert.throws(
    () => backend.getContext(self, '2d'),
    (err) => !(err instanceof RangeError) && err.code === CODES.INVALID_ELEMENT,
    'self-wrapping input fails structured',
  );
  assert.equal(backend.getStats().trackedElements, trackedBefore, 'cycle wrappers minted no record');
});
