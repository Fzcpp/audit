import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { VirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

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

function asciiWidthFromDataUrl(url) {
  const b64 = url.split(',')[1];
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let bytes = '';
  for (let i = 0; i < b64.length; i += 4) {
    const c0 = alphabet.indexOf(b64[i]);
    const c1 = alphabet.indexOf(b64[i + 1]);
    const c2 = alphabet.indexOf(b64[i + 2]);
    const c3 = alphabet.indexOf(b64[i + 3]);
    bytes += String.fromCharCode((c0 << 2) | (c1 >> 4));
    if (b64[i + 2] !== '=') bytes += String.fromCharCode(((c1 & 15) << 4) | (c2 >> 2));
    if (b64[i + 3] !== '=') bytes += String.fromCharCode(((c2 & 3) << 6) | c3);
  }
  const m = bytes.match(/^(\d+)x(\d+):/);
  return m ? { width: Number(m[1]), height: Number(m[2]) } : null;
}

test('P1-1 real M530 VirtualDocument.setCanvasBackend: drawImage(otherVElement) unwraps to host canvas on strict 2D ctx', () => {
  const doc = new VirtualDocument();
  const factory = createFakeHostCanvasFactory({ canvasOptions: { strictImageSource: true } });
  const backend = createCanvasBackend({ createHostCanvas: factory });
  doc.setCanvasBackend(backend);

  const a = doc.createElement('canvas');
  const b = doc.createElement('canvas');
  a.setAttribute('width', '200');
  a.setAttribute('height', '100');
  b.setAttribute('width', '64');
  b.setAttribute('height', '32');

  assert.equal(typeof b.getContext, 'function');
  assert.equal(b.tagName, 'CANVAS');
  assert.equal(typeof a.getContext, 'function', 'M530 VElement has getContext method like host canvas');

  const ctxA = a.getContext('2d');
  assert.ok(ctxA);
  // b has NOT had getContext called yet; drawImage must lazily materialize and unwrap b.
  ctxA.drawImage(b, 10, 20);
  assert.equal(factory.created.length, 2);
  assert.equal(backend.getHostCanvas(b), factory.created[1]);
  const opsA = factory.created[0].contexts2d[0].ops;
  assert.equal(opsA.length, 1);
  assert.equal(opsA[0].args[0], backend.getHostCanvas(b));
  assert.notEqual(opsA[0].args[0], b);

  // Source already has a context -> same host canvas forwarded.
  const ctxB = b.getContext('2d');
  assert.ok(ctxB);
  ctxB.fillRect(0, 0, 10, 10);
  ctxA.drawImage(b, 0, 0, 64, 32, 5, 5, 64, 32);
  assert.equal(opsA[1].args[0], backend.getHostCanvas(b));
  assert.equal(opsA[1].args.length, 9);

  // createPattern must also unwrap (both before and after getContext on another source).
  const c = doc.createElement('canvas');
  c.width = 16;
  c.height = 16;
  const pat = ctxA.createPattern(c, 'repeat');
  assert.equal(pat.source, backend.getHostCanvas(c));
  assert.equal(pat.source.tagName, 'CANVAS');
  assert.equal(backend.getHostCanvas(c), factory.created[2]);
});

test('P1-1 fake VElement with getContext + tagName CANVAS (no getAttribute) is unwrapped; real external host canvas is not', () => {
  const factory = createFakeHostCanvasFactory({ canvasOptions: { strictImageSource: true } });
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const targetEl = createVirtualCanvasElement({ width: 100, height: 100 });
  const ctx = backend.getContext(targetEl, '2d');

  const vLike = {
    tagName: 'CANVAS',
    nodeName: 'CANVAS',
    width: 40,
    height: 30,
    attributes: new Map([['width', '40'], ['height', '30']]),
    getContext(kind) {
      return backend.getContext(vLike, kind);
    },
    toDataURL(type, quality) {
      return backend.toDataURL(vLike, type, quality);
    },
  };
  ctx.drawImage(vLike, 0, 0);
  assert.equal(factory.created[1].contexts2d[0].ops.length, 0);
  assert.equal(factory.created[0].contexts2d[0].ops.at(-1).args[0], backend.getHostCanvas(vLike));
  ctx.createPattern(vLike, 'repeat');

  // A real (non-virtual) host canvas created outside the backend must be passed through as-is.
  const externalHost = createFakeHostCanvas(50, 50);
  ctx.drawImage(externalHost, 1, 2);
  const lastOp = factory.created[0].contexts2d[0].ops.at(-1);
  assert.equal(lastOp.args[0], externalHost);
  assert.equal(externalHost.getContextCalls.length, 0, 'external host canvas not re-initialized by backend');
});

test('P1-1 webgl2-backed canvas VElement passed to drawImage resolves to gl.canvas when available', () => {
  const glHost = createFakeHostCanvas(300, 150);
  const sharedGl = { canvas: glHost };
  const factory = createFakeHostCanvasFactory({ canvasOptions: { strictImageSource: true } });
  const backend = createCanvasBackend({
    createHostCanvas: factory,
    getWebGL2: () => sharedGl,
  });
  const stage = createVirtualCanvasElement({ width: 300, height: 150 });
  backend.getContext(stage, 'webgl2');
  const overlay = createVirtualCanvasElement({ width: 64, height: 64 });
  const ctx = backend.getContext(overlay, '2d');
  ctx.drawImage(stage, 0, 0);
  assert.equal(factory.created[0].contexts2d[0].ops.at(-1).args[0], glHost);
});

test('P1-2 toDataURL syncs host backing size after width/height property mutation without intervening getContext', () => {
  const doc = new VirtualDocument();
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  doc.setCanvasBackend(backend);

  const el = doc.createElement('canvas');
  const ctx = el.getContext('2d');
  assert.equal(el.getAttribute('width'), null);
  assert.equal(backend.getHostCanvas(el).width, 300);

  el.width = 777;
  el.height = 222;
  assert.equal(el.getAttribute('width'), '777', 'M530 reflects width property to attribute');
  const url1 = el.toDataURL('image/png');
  assert.deepEqual(asciiWidthFromDataUrl(url1), { width: 777, height: 222 });
  assert.equal(backend.getHostCanvas(el).width, 777);
  assert.equal(backend.getHostCanvas(el).height, 222);

  el.setAttribute('width', '555');
  const url2 = el.toDataURL();
  assert.deepEqual(asciiWidthFromDataUrl(url2), { width: 555, height: 222 });

  el.setAttribute('height', '333');
  const url3 = el.toDataURL();
  assert.deepEqual(asciiWidthFromDataUrl(url3), { width: 555, height: 333 });

  // Size sync bumps dirty version so presenter uploads after toDataURL-observed resize.
  ctx.fillRect(0, 0, 1, 1);
  const vBefore = backend.getDirtyVersion(el);
  el.width = 640;
  el.toDataURL();
  assert.ok(backend.getDirtyVersion(el) > vBefore);
});

test('P1-2 toDataURL syncs size on plain virtual element fixture after property and setAttribute changes', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 300, height: 150 });
  backend.getContext(el, '2d');

  el.width = 777;
  el.height = 222;
  assert.deepEqual(asciiWidthFromDataUrl(backend.toDataURL(el)), { width: 777, height: 222 });

  el.setAttribute('width', '888');
  assert.deepEqual(asciiWidthFromDataUrl(backend.toDataURL(el)), { width: 888, height: 222 });

  el.height = 99;
  assert.deepEqual(asciiWidthFromDataUrl(backend.toDataURL(el)), { width: 888, height: 99 });
});

test('P2-5 getDirtyVersion calls zero-arg getDirtyVersion with no self argument and throws DISPOSED after dispose', () => {
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const seenArgs = [];
  const customSource = {
    getDirtyVersion(...args) {
      seenArgs.push({ args, receiver: this });
      return 42;
    },
  };
  assert.equal(backend.getDirtyVersion(customSource), 42);
  assert.equal(seenArgs.length, 1);
  assert.deepEqual(seenArgs[0].args, []);
  assert.equal(seenArgs[0].receiver, customSource);

  const el = createVirtualCanvasElement({ width: 10, height: 10 });
  backend.getContext(el, '2d');
  assert.equal(typeof backend.getDirtyVersion(el), 'number');

  backend.dispose();
  assert.throws(() => backend.getDirtyVersion(el), (err) => err.code === CODES.DISPOSED);
  assert.throws(() => backend.getRawContext2D(el), (err) => err.code === CODES.DISPOSED);
  assert.throws(() => backend.getCanvasElements(), (err) => err.code === CODES.DISPOSED);
  assert.throws(() => backend.getPrimaryElement(), (err) => err.code === CODES.DISPOSED);
  assert.throws(() => backend.release(el), (err) => err.code === CODES.DISPOSED);
  assert.doesNotThrow(() => backend.getStats());
});

test('real M530 VirtualDocument integration: context exclusivity, unsupported kinds, webgl2 passthrough and dispose', () => {
  const doc = new VirtualDocument();
  const sharedGl = { canvas: createFakeHostCanvas(800, 600), isSharedGl: true };
  const backend = createCanvasBackend({
    createHostCanvas: createFakeHostCanvasFactory(),
    getWebGL2: () => sharedGl,
  });
  doc.setCanvasBackend(backend);

  const mainCanvas = doc.createElement('canvas');
  const webgl2Main = doc.createElement('canvas');
  assert.equal(mainCanvas.getContext('webgl'), null);
  assert.equal(mainCanvas.getContext('bitmaprenderer'), null);
  const ctx2d = mainCanvas.getContext('2d');
  assert.ok(ctx2d);
  assert.equal(mainCanvas.getContext('webgl2'), null);
  assert.equal(webgl2Main.getContext('webgl2'), sharedGl);
  assert.equal(webgl2Main.getContext('2d'), null);

  doc.setCanvasBackend(null);
  const plain = doc.createElement('canvas');
  assert.equal(plain.getContext('2d'), null);
});
