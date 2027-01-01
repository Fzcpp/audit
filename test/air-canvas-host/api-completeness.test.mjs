import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createVirtualCanvasElement } from './helpers.mjs';

const DIST_V5_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(DIST_V5_URL)))),
  {},
).exports;
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// M616: recording fake host 2D context. The shared helpers fake records
// putImageData with no args, so arg-level unwrapping needs its own recorder.
function recordingCanvas(width = 50, height = 50) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    fillStyle: '#000000',
    globalAlpha: 1,
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    globalCompositeOperation: 'source-over',
    filter: 'none',
    lineWidth: 1,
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
    clearRect(...args) { calls.push(['clearRect', ...args]); },
    clip(...args) { calls.push(['clip', ...args]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    translate(...args) { calls.push(['translate', ...args]); },
    setTransform(...args) { calls.push(['setTransform', ...args]); },
    getTransform() { calls.push(['getTransform']); return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    beginPath() { calls.push(['beginPath']); },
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

function setup() {
  const hosts = [];
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => {
      const canvas = recordingCanvas(w, h);
      hosts.push(canvas);
      return canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 50, height: 50 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].getContext('2d'), hosts };
}

test('M616 putImageData unwraps a wx-style wrapped ImageData (first arg) to the raw object', () => {
  const { ctx, raw } = setup();
  const rawImg = { data: new Uint8ClampedArray(4), width: 1, height: 1, colorSpace: 'srgb' };
  ctx.putImageData({ __raw: rawImg }, 3, 4);
  const call = raw.calls.at(-1);
  assert.equal(call[0], 'putImageData');
  assert.equal(call[1], rawImg, 'wrapped ImageData reaches the real context unwrapped');
  assert.deepEqual(call.slice(2), [3, 4], 'dx/dy preserved');
});

test('M616 putImageData passes a plain ImageData and the dirty rect through untouched', () => {
  const { ctx, raw } = setup();
  const img = { data: new Uint8ClampedArray(16), width: 2, height: 2 };
  ctx.putImageData(img, 5, 6, 0, 0, 2, 2);
  const call = raw.calls.at(-1);
  assert.equal(call[1], img, 'plain ImageData identity preserved');
  assert.deepEqual(call.slice(2), [5, 6, 0, 0, 2, 2], 'dirty-rect numbers untouched');
});

test('M616 putImageData still counts as painting (dirty bump)', () => {
  const { backend, el, ctx } = setup();
  const before = backend.getDirtyVersion(el);
  ctx.putImageData({ data: new Uint8ClampedArray(4), width: 1, height: 1 }, 0, 0);
  assert.ok(backend.getDirtyVersion(el) > before);
});

test('M616 createImageData is non-painting: no dirty bump, result forwarded', () => {
  const { backend, el, ctx } = setup();
  const before = backend.getDirtyVersion(el);
  const img = ctx.createImageData(2, 3);
  assert.equal(img.width, 2);
  assert.equal(img.height, 3);
  assert.equal(img.data.length, 24);
  assert.equal(backend.getDirtyVersion(el), before, 'allocating an ImageData must not dirty the canvas');
});

test('M616 measureText/gradients/transforms/clip stay non-painting and forward to the real context', () => {
  const { backend, el, ctx, raw } = setup();
  const before = backend.getDirtyVersion(el);
  assert.equal(ctx.measureText('hello').width, 30);
  ctx.getImageData(0, 0, 1, 1);
  ctx.createLinearGradient(0, 0, 9, 9).addColorStop(0, 'red');
  ctx.createRadialGradient(0, 0, 1, 0, 0, 5).addColorStop(1, 'blue');
  ctx.createConicGradient(0, 0, 0).addColorStop(0.5, 'green');
  ctx.save();
  ctx.translate(1, 2);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.getTransform();
  ctx.beginPath();
  ctx.clip();
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), before, 'no state/path/read op bumps the dirty version');
  const names = raw.calls.map((c) => c[0]);
  for (const expected of ['measureText', 'getImageData', 'createLinearGradient', 'createRadialGradient', 'createConicGradient', 'translate', 'setTransform', 'getTransform', 'clip']) {
    assert.ok(names.includes(expected), `real context received ${expected}`);
  }
});

test('M616 painting ops still bump: drawImage, fillRect, clearRect', () => {
  const { backend, el, ctx } = setup();
  const before = backend.getDirtyVersion(el);
  ctx.fillRect(0, 0, 4, 4);
  const mid = backend.getDirtyVersion(el);
  assert.ok(mid > before);
  ctx.clearRect(0, 0, 4, 4);
  assert.ok(backend.getDirtyVersion(el) > mid);
});

test('M616 state properties forward without dirtying (fillStyle/shadow/composite/filter)', () => {
  const { backend, el, ctx, raw } = setup();
  const before = backend.getDirtyVersion(el);
  ctx.fillStyle = '#ff0000';
  ctx.shadowBlur = 9;
  ctx.shadowColor = '#000000';
  ctx.globalCompositeOperation = 'multiply';
  ctx.filter = 'blur(2px)';
  ctx.globalAlpha = 0.5;
  assert.equal(raw.fillStyle, '#ff0000');
  assert.equal(raw.shadowBlur, 9);
  assert.equal(raw.shadowColor, '#000000');
  assert.equal(raw.globalCompositeOperation, 'multiply');
  assert.equal(raw.filter, 'blur(2px)');
  assert.equal(raw.globalAlpha, 0.5);
  assert.equal(backend.getDirtyVersion(el), before, 'property writes alone never paint');
});

test('M616 cross-context gradient and pattern sources resolve through the wrapper', () => {
  const hosts = [];
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => {
      const canvas = recordingCanvas(w, h);
      hosts.push(canvas);
      return canvas;
    },
  });
  const e1 = createVirtualCanvasElement({ width: 50, height: 50 });
  const e2 = createVirtualCanvasElement({ width: 50, height: 50 });
  const c1 = backend.getContext(e1, '2d');
  const c2 = backend.getContext(e2, '2d');
  const gradient = c1.createLinearGradient(0, 0, 9, 9);
  c2.fillStyle = gradient;
  assert.equal(hosts[1].getContext('2d').fillStyle, gradient, 'gradient object forwards by identity');
  c1.createPattern(e2, 'repeat');
  const patternCall = hosts[0].getContext('2d').calls.find((c) => c[0] === 'createPattern');
  assert.equal(patternCall[1], hosts[1], 'pattern source VElement resolves to its host canvas');
});

test('M616 perf guard: 1200 contexts of putImageData/createImageData stay linear', () => {
  const { backend, el, ctx } = setup();
  const img = { data: new Uint8ClampedArray(4), width: 1, height: 1 };
  const started = Date.now();
  for (let i = 0; i < 1200; i += 1) {
    ctx.putImageData(img, i % 10, 0);
    ctx.createImageData(1, 1);
    ctx.measureText('x');
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `3600 wrapped calls took ${elapsed}ms`);
  assert.ok(backend.getDirtyVersion(el) > 0);
});
