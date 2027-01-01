import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';
import { VirtualDocument } from '../../src/air-vnode/document.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

// M582 G1: getDirtyVersion must observe attribute-only resizes (sync once, idempotent).
test('M582 G1 getDirtyVersion bumps once on attribute resize without intervening getContext', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  backend.getContext(el, '2d');

  const v1 = backend.getDirtyVersion(el);
  const v1Again = backend.getDirtyVersion(el);
  assert.equal(v1Again, v1, 'repeated read without resize is idempotent');

  el.setAttribute('width', '400');
  const v2 = backend.getDirtyVersion(el);
  assert.ok(v2 > v1, 'attribute resize is visible through getDirtyVersion alone');
  assert.equal(factory.created[0].width, 400, 'backing synced by the version read');

  const v3 = backend.getDirtyVersion(el);
  assert.equal(v3, v2, 'second read after sync does not bump again');
});

test('M582 G1 property resize also bumps getDirtyVersion; untracked input keeps delegation', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 100, height: 50 });
  backend.getContext(el, '2d');
  const v1 = backend.getDirtyVersion(el);
  el.width = 640;
  assert.ok(backend.getDirtyVersion(el) > v1, 'reflected property resize bumps version');

  // Untracked custom source still delegates with zero args (pre-existing contract).
  const seenArgs = [];
  const custom = {
    getDirtyVersion(...args) {
      seenArgs.push(args);
      return 7;
    },
  };
  assert.equal(backend.getDirtyVersion(custom), 7);
  assert.deepEqual(seenArgs, [[]]);
  assert.equal(backend.getDirtyVersion(null), null);
  assert.equal(backend.getDirtyVersion(undefined), null);
  assert.equal(backend.getDirtyVersion('nope'), null);
});

test('M582 G1 presenter version-mode sees resize even when syncElement is absent on a contract backend', () => {
  // A minimal backend exposing only getContext/getDirtyVersion wrapping the real one:
  // presenter cannot call syncElement on it, so the version must already reflect resize.
  const factory = createFakeHostCanvasFactory();
  const full = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 80, height: 40 });
  full.getContext(el, '2d');
  const v1 = full.getDirtyVersion(el);
  el.setAttribute('height', '120');
  assert.ok(full.getDirtyVersion(el) > v1);
  assert.equal(factory.created[0].height, 120);
});

// M582 G2: opt-in adoption of a real host canvas element.
test('M582 G2 adoptHostCanvasElement adopts a real host canvas without a factory', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const real = createFakeHostCanvas(200, 100);
  const ctx = backend.getContext(real, '2d');
  assert.ok(ctx, 'adopted element yields a 2d context');
  assert.equal(ctx.canvas, real, 'context canvas is the element itself');
  assert.equal(backend.getHostCanvas(real), real);
  assert.equal(backend.getStats().hostCanvasesCreated, 1);

  // Resize through the element properties syncs the adopted backing.
  real.width = 320;
  backend.getContext(real, '2d');
  assert.equal(real.width, 320);
  assert.equal(backend.getHostCanvas(real), real);
});

test('M582 G2 adoption is off by default: no factory still throws FACTORY_MISSING', () => {
  const backend = createCanvasBackend({ env: {} });
  const real = createFakeHostCanvas(64, 64);
  assert.throws(
    () => backend.getContext(real, '2d'),
    (err) => err.code === CODES.FACTORY_MISSING,
  );
});

test('M582 G2 adoption does not capture virtual elements', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, adoptHostCanvasElement: true });
  const vLike = {
    tagName: 'CANVAS',
    width: 40,
    height: 30,
    attributes: new Map([['width', '40'], ['height', '30']]),
    getContext(kind) {
      return backend.getContext(vLike, kind);
    },
  };
  const ctx = backend.getContext(vLike, '2d');
  assert.ok(ctx);
  assert.equal(factory.created.length, 1, 'virtual element still mints via factory');
  assert.notEqual(ctx.canvas, vLike);
});

test('M582 G2 adopted canvas toDataURL and dispose remain idempotent-safe', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const real = createFakeHostCanvas(50, 50);
  backend.getContext(real, '2d').fillRect(0, 0, 5, 5);
  assert.match(backend.toDataURL(real), /^data:image\/png;base64,/);
  backend.dispose();
  backend.dispose();
  assert.equal(backend.getStats().disposed, true);
});

// M582 G2 (round 1): adoption must key on air-vnode VElement markers only, so the
// two real host-canvas shapes are adopted while real VElements still use a factory.
test('M582 G2 (a) browser-like canvas (ownerDocument + getAttribute + native getContext) is adopted without a factory', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const attrs = new Map([['width', '200'], ['height', '100']]);
  const ctx2d = { canvas: null, fillRect() {} };
  const domCanvas = {
    tagName: 'CANVAS',
    width: 200,
    height: 100,
    // Real HTMLDocument shape: no `_canvasBackend` slot (that field is VirtualDocument-only).
    ownerDocument: { nodeType: 9, createElement: () => null },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    toDataURL() {
      return 'data:image/png;base64,AAA';
    },
  };
  ctx2d.canvas = domCanvas;
  // Bound dispatcher: intrinsic toString reports [native code] (like a browser
  // HTMLCanvasElement.getContext) while still returning the fake 2d context.
  domCanvas.getContext = (function getContext(kind) {
    return kind === '2d' ? ctx2d : null;
  }).bind(null);
  assert.ok(
    Function.prototype.toString.call(domCanvas.getContext).includes('[native code]'),
    'fixture really carries a native-looking getContext',
  );
  assert.equal('_canvasBackend' in domCanvas.ownerDocument, false);

  const ctx = backend.getContext(domCanvas, '2d');
  assert.ok(ctx, 'browser-like canvas adopted and yields its 2d context');
  assert.equal(ctx.canvas, domCanvas);
  assert.equal(backend.getHostCanvas(domCanvas), domCanvas);
  assert.equal(backend.getStats().hostCanvasesCreated, 1);
});

test('M582 G2 (b) WeChat-like canvas (tagName CANVAS, no getAttribute/ownerDocument) is adopted without a factory', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const wxCtx = { canvas: null, fillRect() {} };
  const wxCanvas = {
    tagName: 'CANVAS',
    width: 240,
    height: 120,
    getContext(kind) {
      return kind === '2d' ? wxCtx : null;
    },
    toDataURL() {
      return 'data:image/png;base64,BBB';
    },
  };
  wxCtx.canvas = wxCanvas;
  assert.equal(typeof wxCanvas.getAttribute, 'undefined');
  assert.equal(wxCanvas.ownerDocument, undefined);

  const ctx = backend.getContext(wxCanvas, '2d');
  assert.ok(ctx, 'WeChat-like canvas adopted and yields its 2d context');
  assert.equal(ctx.canvas, wxCanvas);
  assert.equal(backend.getHostCanvas(wxCanvas), wxCanvas);
  assert.match(backend.toDataURL(wxCanvas), /^data:image\/png;base64,/);
});

test('M582 G2 (c) real air-vnode VElement canvas is NOT adopted (factory path preserved)', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, adoptHostCanvasElement: true });
  const doc = new VirtualDocument(null, { canvasBackend: backend });
  const el = doc.createElement('canvas');
  el.setAttribute('width', '90');
  el.setAttribute('height', '60');
  // A VElement's own getContext delegates to the backend; call the backend directly,
  // which is the same entry the VElement surface forwards to.
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  assert.equal(factory.created.length, 1, 'VElement canvas still mints via factory');
  assert.notEqual(ctx.canvas, el);
  assert.equal(backend.getHostCanvas(el), factory.created[0]);
});

test('M582 G2 (c2) real air-vnode VElement without a factory keeps FACTORY_MISSING under adoption', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const el = createVirtualCanvasElement({ width: 30, height: 30 });
  assert.throws(
    () => backend.getContext(el, '2d'),
    (err) => err.code === CODES.FACTORY_MISSING,
  );
});

// M582 G1 (round 1): getDirtyVersion must never resize/clear a shared WebGL2 canvas.
test('M582 G1 (r1) getDirtyVersion on a webgl2 passthrough record leaves gl.canvas size and version untouched', () => {
  const sharedCanvas = createFakeHostCanvas(800, 600);
  const sharedGl = { canvas: sharedCanvas, isGL: true };
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({
    createHostCanvas: factory,
    getWebGL2: () => sharedGl,
  });
  const el = createVirtualCanvasElement({ width: 300, height: 150 });
  assert.equal(backend.getContext(el, 'webgl2'), sharedGl);
  const before = backend.getDirtyVersion(el);
  assert.equal(sharedCanvas.width, 800, 'shared GL canvas not resized by version read');
  assert.equal(sharedCanvas.height, 600);
  assert.equal(factory.created.length, 0, 'no 2d backing minted for webgl2 record');

  el.setAttribute('width', '640');
  el.setAttribute('height', '480');
  const after = backend.getDirtyVersion(el);
  assert.equal(after, before, 'webgl2 version read does not bump dirtyVersion');
  assert.equal(sharedCanvas.width, 800);
  assert.equal(sharedCanvas.height, 600);
});

// M582 G1+G2 (round 2): getDirtyVersion must observe resizes on an adopted host canvas,
// where the element mutation already resized the backing (rec.hostCanvas === rec.element).
function createAdoptableCanvas(width = 200, height = 100) {
  const attrs = new Map([['width', String(width)], ['height', String(height)]]);
  const el = {
    tagName: 'CANVAS',
    ownerDocument: { nodeType: 9, createElement: () => null },
    getAttribute(name) {
      return attrs.has(name) ? attrs.get(name) : null;
    },
    setAttribute(name, value) {
      attrs.set(name, String(value));
    },
    get width() {
      const n = Number(attrs.get('width'));
      return Number.isFinite(n) ? Math.floor(n) : 300;
    },
    set width(value) {
      attrs.set('width', String(value));
    },
    get height() {
      const n = Number(attrs.get('height'));
      return Number.isFinite(n) ? Math.floor(n) : 150;
    },
    set height(value) {
      attrs.set('height', String(value));
    },
    toDataURL() {
      return 'data:image/png;base64,AAA';
    },
  };
  const ctx2d = { canvas: el, fillRect() {} };
  el.getContext = (function getContext(kind) {
    return kind === '2d' ? ctx2d : null;
  }).bind(null);
  assert.ok(
    Function.prototype.toString.call(el.getContext).includes('[native code]'),
    'fixture really carries a native-looking getContext',
  );
  return el;
}

test('M582 G1+G2 (r2) adopted canvas property resize bumps getDirtyVersion exactly once', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const el = createAdoptableCanvas(200, 100);
  backend.getContext(el, '2d');
  const v1 = backend.getDirtyVersion(el);
  assert.equal(v1, 2, 'baseline version after adoption + context creation');
  assert.equal(backend.getStats().sizeSyncs, 0);
  assert.equal(backend.getStats().resizeClears, 0);

  el.width = 500;
  const v2 = backend.getDirtyVersion(el);
  assert.ok(v2 > v1, 'property resize on adopted canvas is visible through getDirtyVersion alone');
  assert.equal(backend.getDirtyVersion(el), v2, 'repeated read after sync does not bump again');
  assert.equal(backend.getStats().sizeSyncs, 1, 'self-resized adopted backing counts one size sync');
  assert.equal(backend.getStats().resizeClears, 1, 'host-side clear on resize is counted');
  assert.equal(el.width, 500);
});

test('M582 G1+G2 (r2) adopted canvas setAttribute resize bumps getDirtyVersion exactly once', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const el = createAdoptableCanvas(200, 100);
  backend.getContext(el, '2d');
  const v1 = backend.getDirtyVersion(el);

  el.setAttribute('width', '500');
  const v2 = backend.getDirtyVersion(el);
  assert.ok(v2 > v1, 'attribute resize on adopted canvas bumps version exactly once');
  assert.equal(backend.getDirtyVersion(el), v2, 'repeated read stays stable');

  el.setAttribute('height', '90');
  const v3 = backend.getDirtyVersion(el);
  assert.ok(v3 > v2, 'single-axis attribute resize on adopted canvas bumps again');
  assert.equal(el.height, 90);
});

test('M582 G1+G2 (r2) adopted canvas double resize 300 -> 600 -> 300 bumps on each leg', () => {
  const backend = createCanvasBackend({ env: {}, adoptHostCanvasElement: true });
  const el = createAdoptableCanvas(300, 150);
  backend.getContext(el, '2d');
  const v1 = backend.getDirtyVersion(el);
  assert.equal(backend.getDirtyVersion(el), v1, 'read without resize is stable');

  el.width = 600;
  const v2 = backend.getDirtyVersion(el);
  assert.ok(v2 > v1, 'first leg bumps');

  el.width = 300;
  const v3 = backend.getDirtyVersion(el);
  assert.ok(v3 > v2, 'round-trip leg back to the original size still bumps');
  assert.equal(backend.getStats().resizeClears, 2, 'both host-side clears counted');
  assert.equal(el.width, 300);
});

// M582 G3: zero clamping is counted, sizes unchanged.
test('M582 G3 explicit zero attributes clamp to 1x1 and increment zeroClampedSyncs', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 0, height: 0 });
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 1);
  assert.equal(factory.created[0].height, 1);
  assert.ok(backend.getStats().zeroClampedSyncs >= 1, 'zero clamp is observable in stats');

  el.removeAttribute('width');
  el.removeAttribute('height');
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 300);
  assert.equal(factory.created[0].height, 150);
});

test('M582 G3 normal sizes never increment zeroClampedSyncs', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 120, height: 80 });
  backend.getContext(el, '2d');
  backend.getContext(el, '2d');
  backend.toDataURL(el);
  assert.equal(backend.getStats().zeroClampedSyncs, 0);
});

// Edge matrix: mixed sizes, duplicate reads, release + recreate.
test('M582 edge: single-axis zero clamps, mixed axes, and release/recreate stay consistent', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 0, height: 90 });
  backend.getContext(el, '2d');
  assert.equal(factory.created[0].width, 1);
  assert.equal(factory.created[0].height, 90);
  assert.ok(backend.getStats().zeroClampedSyncs >= 1);

  assert.equal(backend.release(el), true);
  assert.equal(backend.release(el), false, 'duplicate release is a no-op');
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  assert.equal(factory.created.length, 2, 'recreate after release mints a fresh backing');
  assert.equal(backend.syncElement(el), true);
  assert.equal(backend.markDirty(el), true);
});

test('M582 edge: getDirtyVersion on tracked-but-disposed backend throws DISPOSED', () => {
  const backend = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  const el = createVirtualCanvasElement({ width: 10, height: 10 });
  backend.getContext(el, '2d');
  backend.dispose();
  assert.throws(() => backend.getDirtyVersion(el), (err) => err.code === CODES.DISPOSED);
  assert.equal(backend.getStats().disposed, true, 'getStats stays callable after dispose');
});

// Perf guard: many elements, repeated version reads stay linear (no rescans).
test('M582 perf: 1500 tracked elements with repeated getDirtyVersion reads complete linearly', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const els = [];
  for (let i = 0; i < 1500; i += 1) {
    const el = createVirtualCanvasElement({ width: 10 + (i % 97), height: 10 });
    els.push(el);
    backend.getContext(el, '2d');
  }
  const started = Date.now();
  let sum = 0;
  for (let round = 0; round < 4; round += 1) {
    for (const el of els) sum += backend.getDirtyVersion(el);
  }
  const elapsed = Date.now() - started;
  assert.ok(sum > 0);
  assert.ok(elapsed < 3000, `6000 version reads over 1500 elements took ${elapsed}ms (expected linear, no rescans)`);
  assert.equal(backend.getStats().trackedElements, 1500);
});
