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
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createVirtualCanvasElement } from './helpers.mjs';

// M635: recording fake host 2D context covering the rendering-API surface named
// in the mission (gradients/patterns, ImageData settings, shadow/filter state,
// drawImage source-rect forms, transform stack) plus the two confirmed gaps:
// G1 read-only queries misclassified as painting, G2 a raw context shared by
// two backends only dirtying the first backend's record.
function recordingCanvas(width = 50, height = 50) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    filter: 'none',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
  };
  ctx.getContextAttributes = (...args) => { calls.push(['getContextAttributes', ...args]); return { alpha: true, desynchronized: false }; };
  ctx.isContextLost = (...args) => { calls.push(['isContextLost', ...args]); return false; };
  ctx.measureText = (text) => { calls.push(['measureText', text]); return { width: String(text).length * 6 }; };
  ctx.getImageData = (...args) => { calls.push(['getImageData', ...args]); return { data: new Uint8ClampedArray(args[2] * args[3] * 4), width: args[2], height: args[3] }; };
  ctx.createImageData = (...args) => { calls.push(['createImageData', ...args]); return { data: new Uint8ClampedArray(args[0] * args[1] * 4), width: args[0], height: args[1] }; };
  ctx.putImageData = (...args) => { calls.push(['putImageData', ...args]); };
  ctx.createLinearGradient = (...args) => { calls.push(['createLinearGradient', ...args]); return { addColorStop() {} }; };
  ctx.createRadialGradient = (...args) => { calls.push(['createRadialGradient', ...args]); return { addColorStop() {} }; };
  ctx.createConicGradient = (...args) => { calls.push(['createConicGradient', ...args]); return { addColorStop() {} }; };
  ctx.createPattern = (...args) => { calls.push(['createPattern', ...args]); return { setTransform() {} }; };
  ctx.drawImage = (...args) => { calls.push(['drawImage', ...args]); };
  ctx.fillRect = (...args) => { calls.push(['fillRect', ...args]); };
  ctx.fillText = (...args) => { calls.push(['fillText', ...args]); };
  ctx.strokeText = (...args) => { calls.push(['strokeText', ...args]); };
  ctx.fill = (...args) => { calls.push(['fill', ...args]); };
  ctx.stroke = (...args) => { calls.push(['stroke', ...args]); };
  ctx.save = () => { calls.push(['save']); };
  ctx.restore = () => { calls.push(['restore']); };
  ctx.translate = (...args) => { calls.push(['translate', ...args]); };
  ctx.rotate = (...args) => { calls.push(['rotate', ...args]); };
  ctx.scale = (...args) => { calls.push(['scale', ...args]); };
  ctx.transform = (...args) => { calls.push(['transform', ...args]); };
  ctx.setTransform = (...args) => { calls.push(['setTransform', ...args]); };
  ctx.resetTransform = () => { calls.push(['resetTransform']); };
  ctx.getTransform = () => { calls.push(['getTransform']); return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; };
  ctx.beginPath = () => { calls.push(['beginPath']); };
  ctx.ellipse = (...args) => { calls.push(['ellipse', ...args]); };
  ctx.roundRect = (...args) => { calls.push(['roundRect', ...args]); };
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

test('M635 G1 getContextAttributes/isContextLost are read-only queries, not painting', () => {
  const { backend, el, ctx, raw } = setup();
  const before = backend.getDirtyVersion(el);
  const attrs = ctx.getContextAttributes();
  assert.equal(attrs.alpha, true, 'attributes forwarded from the real context');
  assert.equal(ctx.isContextLost(), false);
  assert.equal(backend.getDirtyVersion(el), before, 'read-only queries must not dirty the canvas');
  const names = raw.calls.map((c) => c[0]);
  assert.ok(names.includes('getContextAttributes'));
  assert.ok(names.includes('isContextLost'));
});

test('M635 G2 a raw context shared by two backends dirties both records on painting', () => {
  const shared = recordingCanvas(50, 50);
  const backendA = createCanvasBackend({ createHostCanvas: () => shared });
  const backendB = createCanvasBackend({ createHostCanvas: () => shared });
  const elA = createVirtualCanvasElement({ width: 50, height: 50 });
  const elB = createVirtualCanvasElement({ width: 50, height: 50 });
  const ctxA = backendA.getContext(elA, '2d');
  const ctxB = backendB.getContext(elB, '2d');
  assert.equal(ctxA, ctxB, 'the wrapper is shared per raw context');
  const a0 = backendA.getDirtyVersion(elA);
  const b0 = backendB.getDirtyVersion(elB);
  ctxA.fillRect(0, 0, 4, 4);
  assert.ok(backendA.getDirtyVersion(elA) > a0, 'first backend dirtied');
  assert.ok(backendB.getDirtyVersion(elB) > b0, 'second backend dirtied by painting through the shared wrapper');
  const a1 = backendA.getDirtyVersion(elA);
  const b1 = backendB.getDirtyVersion(elB);
  ctxB.fillText('x', 0, 0);
  assert.ok(backendA.getDirtyVersion(elA) > a1);
  assert.ok(backendB.getDirtyVersion(elB) > b1);
});

test('M635 G2b single-backend dirty behavior is unchanged (one bump per painting call)', () => {
  const { backend, el, ctx } = setup();
  const before = backend.getDirtyVersion(el);
  ctx.fillRect(0, 0, 4, 4);
  assert.equal(backend.getDirtyVersion(el), before + 1);
  ctx.fillRect(0, 0, 4, 4);
  assert.equal(backend.getDirtyVersion(el), before + 2);
});

test('M635 drawImage 9-arg and 3-arg forms preserve every numeric argument', () => {
  const { ctx, raw } = setup();
  const src = { width: 8, height: 8 };
  ctx.drawImage(src, 1, 2, 3, 4, 5, 6, 7, 8);
  const call9 = raw.calls.at(-1);
  assert.equal(call9[0], 'drawImage');
  assert.equal(call9[1], src);
  assert.deepEqual(call9.slice(2), [1, 2, 3, 4, 5, 6, 7, 8]);
  ctx.drawImage(src, 10, 20);
  const call3 = raw.calls.at(-1);
  assert.deepEqual(call3.slice(2), [10, 20]);
  ctx.drawImage({ __raw: src }, 0, 0, 8, 8, 30, 40, 16, 16);
  const callWrapped = raw.calls.at(-1);
  assert.equal(callWrapped[1], src, 'wrapped source unwraps in the 9-arg form too');
  assert.deepEqual(callWrapped.slice(2), [0, 0, 8, 8, 30, 40, 16, 16]);
});

test('M635 ImageData colorSpace settings objects forward untouched and stay non-painting', () => {
  const { backend, el, ctx, raw } = setup();
  const before = backend.getDirtyVersion(el);
  const settings = { colorSpace: 'display-p3' };
  const created = ctx.createImageData(2, 2, settings);
  assert.equal(created.width, 2);
  const read = ctx.getImageData(0, 0, 3, 3, settings);
  assert.equal(read.width, 3);
  const createCall = raw.calls.find((c) => c[0] === 'createImageData');
  const getCall = raw.calls.find((c) => c[0] === 'getImageData');
  assert.equal(createCall[3], settings, 'createImageData settings object forwarded by identity');
  assert.equal(getCall[5], settings, 'getImageData settings object forwarded by identity');
  assert.equal(backend.getDirtyVersion(el), before, 'allocating/reading ImageData never paints');
});

test('M635 transform stack ops forward and stay non-painting; text paint ops bump', () => {
  const { backend, el, ctx, raw } = setup();
  const before = backend.getDirtyVersion(el);
  ctx.save();
  ctx.translate(5, 6);
  ctx.rotate(0.5);
  ctx.scale(2, 2);
  ctx.transform(1, 0, 0, 1, 9, 9);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.resetTransform();
  assert.equal(ctx.getTransform().a, 1);
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), before, 'transform stack manipulation never paints');
  const names = raw.calls.map((c) => c[0]);
  for (const expected of ['save', 'translate', 'rotate', 'scale', 'transform', 'setTransform', 'resetTransform', 'getTransform', 'restore']) {
    assert.ok(names.includes(expected), `real context received ${expected}`);
  }
  ctx.fillText('hi', 0, 0);
  assert.ok(backend.getDirtyVersion(el) > before, 'fillText paints');
  const mid = backend.getDirtyVersion(el);
  ctx.strokeText('hi', 0, 0);
  assert.ok(backend.getDirtyVersion(el) > mid, 'strokeText paints');
});

test('M635 shadow/filter/composite state forwards, then painting bumps exactly once per call', () => {
  const { backend, el, ctx, raw } = setup();
  const before = backend.getDirtyVersion(el);
  ctx.shadowBlur = 12;
  ctx.shadowColor = '#123456';
  ctx.shadowOffsetX = 3;
  ctx.shadowOffsetY = -2;
  ctx.filter = 'brightness(1.2)';
  ctx.globalCompositeOperation = 'screen';
  assert.equal(raw.shadowBlur, 12);
  assert.equal(raw.shadowColor, '#123456');
  assert.equal(raw.shadowOffsetX, 3);
  assert.equal(raw.shadowOffsetY, -2);
  assert.equal(raw.filter, 'brightness(1.2)');
  assert.equal(raw.globalCompositeOperation, 'screen');
  assert.equal(backend.getDirtyVersion(el), before, 'state writes alone never paint');
  ctx.fill();
  assert.equal(backend.getDirtyVersion(el), before + 1);
  ctx.stroke();
  assert.equal(backend.getDirtyVersion(el), before + 2);
});

test('M635 perf guard: 1200 shared-context painting calls stay linear', () => {
  const shared = recordingCanvas(50, 50);
  const backendA = createCanvasBackend({ createHostCanvas: () => shared });
  const backendB = createCanvasBackend({ createHostCanvas: () => shared });
  const elA = createVirtualCanvasElement({ width: 50, height: 50 });
  const elB = createVirtualCanvasElement({ width: 50, height: 50 });
  const ctxA = backendA.getContext(elA, '2d');
  backendB.getContext(elB, '2d');
  const started = Date.now();
  for (let i = 0; i < 1200; i += 1) {
    ctxA.fillRect(i % 10, 0, 1, 1);
    ctxA.getContextAttributes();
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `2400 wrapped calls took ${elapsed}ms`);
  assert.ok(backendA.getDirtyVersion(elA) > 0);
  assert.ok(backendB.getDirtyVersion(elB) > 0);
});
