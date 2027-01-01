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
const distV5Instance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: distV5Instance.exports,
  memory: distV5Instance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
import { createCanvasBackend, getUnwrappedContext2D } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { createVirtualCanvasElement, createMockGL } from './helpers.mjs';

// M645 followups to M635:
// - dirty tracking edge cases with nested read/write through the wrapped ctx
// - presenter uploads after gradient/pattern/ImageData paints through the wrapper
// - interactions when two backends (or two elements) share one raw 2D context:
//   source resolution chains every live owner's resolver, and release() /
//   dispose() unregister the owner so a dead backend never resolves or dirties.

function recordingCanvas(width = 50, height = 50, extra = {}) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    fillStyle: '#000000',
    globalAlpha: 1,
    measureText(text) { calls.push(['measureText', text]); return { width: String(text).length * 6 }; },
    getImageData(x, y, w, h) { calls.push(['getImageData', x, y, w, h]); return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
    createImageData(w, h) { calls.push(['createImageData', w, h]); return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }; },
    putImageData(...args) { calls.push(['putImageData', ...args]); },
    createLinearGradient(...args) { calls.push(['createLinearGradient', ...args]); return { addColorStop() {} }; },
    createRadialGradient(...args) { calls.push(['createRadialGradient', ...args]); return { addColorStop() {} }; },
    createConicGradient(...args) { calls.push(['createConicGradient', ...args]); return { addColorStop() {} }; },
    createPattern(...args) { calls.push(['createPattern', ...args]); return { setTransform() {} }; },
    drawImage(...args) { calls.push(['drawImage', ...args]); },
    fillRect(...args) { calls.push(['fillRect', ...args]); },
    fillText(...args) { calls.push(['fillText', ...args]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    getContextAttributes() { calls.push(['getContextAttributes']); return { alpha: true }; },
    ...extra,
  };
  const canvas = {
    width,
    height,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:,'; },
  };
  ctx.canvas = canvas;
  return canvas;
}

function setupOne(extra) {
  const hosts = [];
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => {
      const canvas = recordingCanvas(w, h, extra);
      hosts.push(canvas);
      return canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 50, height: 50 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].getContext('2d'), hosts };
}

// Two host-canvas objects whose getContext returns ONE shared raw context.
// factories count mints so tests can prove a dead backend mints nothing.
function sharedRawSetup() {
  const rawCalls = [];
  const raw = {
    canvas: null,
    fillRect(...args) { rawCalls.push(['fillRect', ...args]); },
    drawImage(...args) { rawCalls.push(['drawImage', ...args]); },
    createPattern(...args) { rawCalls.push(['createPattern', ...args]); return { setTransform() {} }; },
    putImageData(...args) { rawCalls.push(['putImageData', ...args]); },
  };
  const hostA = { width: 50, height: 50, tag: 'hostA', getContext: () => raw, toDataURL: () => 'data:,' };
  const hostB = { width: 50, height: 50, tag: 'hostB', getContext: () => raw, toDataURL: () => 'data:,' };
  raw.canvas = hostA;
  let aMints = 0;
  let bMints = 0;
  const backendA = createCanvasBackend({ createHostCanvas: () => { aMints += 1; return hostA; } });
  const backendB = createCanvasBackend({ createHostCanvas: () => { bMints += 1; return hostB; } });
  const elA = createVirtualCanvasElement({ width: 50, height: 50 });
  const elB = createVirtualCanvasElement({ width: 50, height: 50 });
  const ctxA = backendA.getContext(elA, '2d');
  const ctxB = backendB.getContext(elB, '2d');
  return {
    raw, rawCalls, hostA, hostB, backendA, backendB, elA, elB, ctxA, ctxB,
    mints: () => ({ a: aMints, b: bMints }),
  };
}

function lastCall(calls, name) {
  for (let i = calls.length - 1; i >= 0; i -= 1) {
    if (calls[i][0] === name) return calls[i];
  }
  return null;
}

// ---- nested read/write through the wrapper (single backend) ----

test('M645 nested read inside a painting argument does not double-bump or paint', () => {
  const { backend, el, ctx } = setupOne();
  const before = backend.getDirtyVersion(el);
  ctx.fillRect(ctx.measureText('xx').width, 0, 1, 1);
  assert.equal(backend.getDirtyVersion(el), before + 1, 'one bump for the outer paint; the nested measureText is a read');
});

test('M645 read-only property access and symbol reads never dirty', () => {
  const { backend, el, ctx } = setupOne();
  const before = backend.getDirtyVersion(el);
  void ctx.fillRect;
  void ctx.fillStyle;
  void ctx[Symbol.toStringTag];
  void ctx[Symbol.iterator];
  assert.equal(backend.getDirtyVersion(el), before, 'gets never bump; only invoked painting methods do');
});

test('M645 detached painting method reference still bumps exactly once', () => {
  const { backend, el, ctx } = setupOne();
  const before = backend.getDirtyVersion(el);
  const fill = ctx.fillRect;
  fill(0, 0, 1, 1);
  assert.equal(backend.getDirtyVersion(el), before + 1);
});

test('M645 re-entrant painting from inside a host call bumps once per invocation', () => {
  let wrapped = null;
  const { backend, el, ctx } = setupOne({
    fillRect(...args) {
      this.calls.push(['fillRect', ...args]);
      if (wrapped && !this._nestedDone) {
        this._nestedDone = true;
        wrapped.fillRect(9, 9, 1, 1);
      }
    },
  });
  wrapped = ctx;
  const before = backend.getDirtyVersion(el);
  ctx.fillRect(0, 0, 1, 1);
  assert.equal(backend.getDirtyVersion(el), before + 2, 'outer + nested invocation, no more, no less');
});

test('M645 painting through the raw escape hatch does not advance the wrapped version (documented opt-out)', () => {
  const { backend, el, ctx, raw } = setupOne();
  const before = backend.getDirtyVersion(el);
  ctx.__raw.fillRect(0, 0, 1, 1);
  raw.fillRect(0, 0, 1, 1);
  assert.equal(getUnwrappedContext2D(ctx), raw, '__raw and getUnwrappedContext2D agree on the raw context');
  assert.equal(backend.getDirtyVersion(el), before, 'raw paints bypass the wrapper by design; callers must not mix the two');
});

test('M645 a method installed through the wrapper set trap paints once and reaches the host', () => {
  const { backend, el, ctx, raw } = setupOne();
  const before = backend.getDirtyVersion(el);
  ctx.customPaint = (...args) => { raw.calls.push(['customPaint', ...args]); };
  ctx.customPaint(7);
  assert.equal(backend.getDirtyVersion(el), before + 1, 'unknown method names are painting calls by default');
  assert.ok(lastCall(raw.calls, 'customPaint'));
});

test('M645 gradient addColorStop after fillStyle assignment does not dirty; the following paint does', () => {
  const { backend, el, ctx, raw } = setupOne();
  const before = backend.getDirtyVersion(el);
  const gradient = ctx.createLinearGradient(0, 0, 9, 9);
  ctx.fillStyle = gradient;
  gradient.addColorStop(0, 'red');
  assert.equal(raw.fillStyle, gradient, 'gradient object forwards by identity');
  assert.equal(backend.getDirtyVersion(el), before, 'building a gradient never paints');
  ctx.fillRect(0, 0, 2, 2);
  assert.equal(backend.getDirtyVersion(el), before + 1);
});

// ---- presenter uploads after gradient/pattern/ImageData paints ----

test('M645 presenter re-uploads after gradient, pattern and putImageData paints through the wrapper', () => {
  const { backend, el, ctx } = setupOne();
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl, backend });
  assert.equal(presenter.upload(el, {}).reason, 'created');
  assert.equal(presenter.upload(el, {}).reason, 'unchanged', 'no paint between uploads skips');

  ctx.fillStyle = ctx.createLinearGradient(0, 0, 9, 9);
  ctx.fillRect(0, 0, 4, 4);
  assert.equal(presenter.upload(el, {}).reason, 'uploaded', 'gradient paint dirties the version, presenter uploads');

  ctx.fillStyle = ctx.createPattern(ctx.canvas, 'repeat');
  ctx.fillRect(0, 0, 4, 4);
  assert.equal(presenter.upload(el, {}).reason, 'uploaded', 'pattern paint dirties the version, presenter uploads');

  ctx.putImageData({ data: new Uint8ClampedArray(16), width: 2, height: 2 }, 0, 0);
  assert.equal(presenter.upload(el, {}).reason, 'uploaded', 'putImageData dirties the version, presenter uploads');
  assert.equal(presenter.getStats().uploadedFrames, 4);
});

test('M645 presenter uploads an ImageData-shaped source directly (no backend needed)', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const img = { data: new Uint8ClampedArray(16), width: 2, height: 2, colorSpace: 'srgb' };
  const first = presenter.upload(img, {});
  assert.equal(first.reason, 'created');
  assert.equal(first.width, 2);
  const tex = gl.textures.at(-1);
  assert.equal(tex.subUploads.length, 1);
  assert.equal(tex.subUploads[0].overload, '7-arg', 'ImageData-shaped source uses the DOM-source texSubImage2D overload');
  assert.equal(tex.subUploads[0].source, img);
  assert.equal(presenter.upload(img, {}).reason, 'uploaded', 'unversioned sources always upload (never frozen)');
});

test('M645 presenter rejects a bare typed-array source with a structured backing error', () => {
  const presenter = createCanvasTexturePresenter({ gl: createMockGL() });
  assert.throws(
    () => presenter.upload(new Uint8ClampedArray(16), {}),
    (err) => err.code === 'ERR_AIR_CANVAS_BACKING_UNAVAILABLE',
  );
});

// ---- shared raw context across two backends ----

test('M645 shared wrapper: both live backends dirty on paint; sources resolve in registration order', () => {
  const s = sharedRawSetup();
  assert.equal(s.ctxA, s.ctxB, 'one wrapper per raw context');
  const a0 = s.backendA.getDirtyVersion(s.elA);
  const b0 = s.backendB.getDirtyVersion(s.elB);
  s.ctxB.fillRect(0, 0, 1, 1);
  assert.equal(s.backendA.getDirtyVersion(s.elA), a0 + 1);
  assert.equal(s.backendB.getDirtyVersion(s.elB), b0 + 1);

  // First registered owner (A) wins when it can resolve the source; this is
  // the M635-documented order and stays unchanged for live owners.
  s.rawCalls.length = 0;
  s.ctxB.drawImage(s.elA, 0, 0);
  assert.equal(lastCall(s.rawCalls, 'drawImage')[1], s.hostA, 'A resolves its own element');
});

test('M645 shared wrapper: disposing the first backend leaves resolution and dirtying to the survivor', () => {
  const s = sharedRawSetup();
  s.backendA.dispose();
  const mintsAfterDispose = s.mints();

  const b0 = s.backendB.getDirtyVersion(s.elB);
  s.ctxB.fillRect(0, 0, 1, 1);
  assert.equal(s.backendB.getDirtyVersion(s.elB), b0 + 1, 'survivor still dirties through the shared wrapper');

  s.rawCalls.length = 0;
  s.ctxB.drawImage(s.elB, 0, 0);
  assert.equal(lastCall(s.rawCalls, 'drawImage')[1], s.hostB, 'drawImage source resolves through the live backend, not the disposed one');

  s.rawCalls.length = 0;
  s.ctxB.createPattern(s.elB, 'repeat');
  assert.equal(lastCall(s.rawCalls, 'createPattern')[1], s.hostB, 'createPattern source resolves through the live backend');

  assert.deepEqual(s.mints(), mintsAfterDispose, 'the disposed backend minted nothing during resolution');
});

test('M645 shared wrapper: release() of the first owner unregisters it; the survivor resolves its own sources', () => {
  const s = sharedRawSetup();
  assert.equal(s.backendA.release(s.elA), true);
  s.rawCalls.length = 0;
  s.ctxB.drawImage(s.elB, 0, 0);
  assert.equal(lastCall(s.rawCalls, 'drawImage')[1], s.hostB, 'released owner no longer resolves sources for the survivor');
});

test('M645 shared wrapper: a still-live owner behind a source it cannot mint falls through to the next owner', () => {
  // B is created first but never paints elB (record exists without a context);
  // A owns elB's context. The shared wrapper must ask A, not mint via B.
  const rawCalls = [];
  const raw = {
    canvas: null,
    drawImage(...args) { rawCalls.push(['drawImage', ...args]); },
    fillRect(...args) { rawCalls.push(['fillRect', ...args]); },
  };
  const hostA = { width: 50, height: 50, tag: 'hostA', getContext: () => raw, toDataURL: () => 'data:,' };
  raw.canvas = hostA;
  let bMints = 0;
  const backendB = createCanvasBackend({ createHostCanvas: () => { bMints += 1; return { width: 50, height: 50, getContext: () => raw, toDataURL: () => 'data:,' }; } });
  const backendA = createCanvasBackend({ createHostCanvas: () => hostA });
  const elB = createVirtualCanvasElement({ width: 50, height: 50 });
  const elA = createVirtualCanvasElement({ width: 50, height: 50 });
  // Seed a B record for elB without a context (via a webgl2 probe returning null).
  backendB.getContext(elB, 'webgl2');
  const ctxA = backendA.getContext(elA, '2d');
  const ctxB = backendA.getContext(elB, '2d');
  assert.equal(ctxA, ctxB);
  rawCalls.length = 0;
  ctxA.drawImage(elB, 0, 0);
  const call = lastCall(rawCalls, 'drawImage');
  assert.equal(call[1], hostA, 'source resolved by the owner that holds the context');
  assert.equal(bMints, 0, 'the context-less owner minted nothing');
});

test('M645 one backend, two elements sharing one raw context: paint dirties both records, sources resolve per element', () => {
  const rawCalls = [];
  const raw = {
    canvas: null,
    fillRect(...args) { rawCalls.push(['fillRect', ...args]); },
    drawImage(...args) { rawCalls.push(['drawImage', ...args]); },
  };
  const host1 = { width: 50, height: 50, tag: 'host1', getContext: () => raw, toDataURL: () => 'data:,' };
  const host2 = { width: 50, height: 50, tag: 'host2', getContext: () => raw, toDataURL: () => 'data:,' };
  raw.canvas = host1;
  const hosts = [host1, host2];
  let next = 0;
  const backend = createCanvasBackend({ createHostCanvas: () => hosts[next++] });
  const e1 = createVirtualCanvasElement({ width: 50, height: 50 });
  const e2 = createVirtualCanvasElement({ width: 50, height: 50 });
  const c1 = backend.getContext(e1, '2d');
  const c2 = backend.getContext(e2, '2d');
  assert.equal(c1, c2, 'same raw context, one wrapper');
  const v1 = backend.getDirtyVersion(e1);
  const v2 = backend.getDirtyVersion(e2);
  c2.fillRect(0, 0, 1, 1);
  assert.equal(backend.getDirtyVersion(e1), v1 + 1, 'sibling element record dirtied by the shared pixels');
  assert.equal(backend.getDirtyVersion(e2), v2 + 1);
  rawCalls.length = 0;
  c1.drawImage(e2, 0, 0);
  assert.equal(lastCall(rawCalls, 'drawImage')[1], host2, 'each element resolves to its own host canvas');
});

test('M645 getUnwrappedContext2D on a shared wrapper returns the single raw context', () => {
  const s = sharedRawSetup();
  assert.equal(getUnwrappedContext2D(s.ctxA), s.raw);
  assert.equal(getUnwrappedContext2D(s.ctxB), s.raw);
});

test('M645 shared-context mutation stays linear (owner fan-out is per owner, not per call site)', () => {
  const s = sharedRawSetup();
  const started = Date.now();
  for (let i = 0; i < 600; i += 1) {
    s.ctxA.fillRect(i % 10, 0, 1, 1);
    s.ctxA.drawImage(s.elB, 0, 0);
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `1200 shared calls took ${elapsed}ms`);
  assert.ok(s.backendB.getDirtyVersion(s.elB) > 0);
});
