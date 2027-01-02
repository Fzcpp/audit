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
import { createCanvasTexturePresenter } from '../../src/air-canvas-host/texture-presenter.mjs';
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import {
  GL,
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M24: canvas-host per-frame hot-path optimizations. These rows pin the
// observable behavior of the optimized paths:
// - getDirtyVersion poll dimension memoization / attribute parsing;
// - plain + enhanced wrapper method-closure memoization;
// - dirty sub-rect tracking (scalar transform AABB, in-place union, spaced-text
//   bound, shadow/filter fast path);
// - presenter MAX_TEXTURE_SIZE single query, cached built-in GL validation,
//   shared frozen UV transform, and quad instance default rows staying
//   independent across calls.

function setupBackend(options = {}, size = { width: 100, height: 50 }) {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, ...options });
  const el = createVirtualCanvasElement({ width: size.width, height: size.height });
  return { backend, el, factory };
}

test('M24 getDirtyVersion poll parses leading-digit attributes and stays idempotent', () => {
  const { backend, el, factory } = setupBackend();
  el.setAttribute('width', '42px');
  el.setAttribute('height', '17px');
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  const host = factory.created[0];
  assert.equal(host.width, 42, '"42px" reads the leading digit run 42');
  assert.equal(host.height, 17);

  const v0 = backend.getDirtyVersion(el);
  assert.equal(backend.getDirtyVersion(el), v0, 'repeated unchanged polls are idempotent');

  // "1e3" reads the leading digit run 1 (not 1000); the attribute-only resize
  // must still bump the version exactly once through the poll path.
  el.setAttribute('width', '1e3');
  const v1 = backend.getDirtyVersion(el);
  assert.ok(v1 > v0, 'attribute-only resize bumps dirty version on poll');
  assert.equal(host.width, 1, '"1e3" reads 1');
  assert.equal(backend.getDirtyVersion(el), v1, 'idempotent after the resize poll');

  el.setAttribute('width', '64');
  const v2 = backend.getDirtyVersion(el);
  assert.ok(v2 > v1);
  assert.equal(host.width, 64);
});

test('M24 getDirtyVersion poll reads numeric attrs directly and keeps the huge-number fallback', () => {
  const { backend, el, factory } = setupBackend();
  el._attrs.set('width', 64);
  el._attrs.set('height', 32);
  backend.getContext(el, '2d');
  const host = factory.created[0];
  assert.equal(host.width, 64);
  assert.equal(host.height, 32);

  // Numeric attrs above MAX_SAFE_INTEGER stringify to exponent form, where the
  // documented leading-digit parse reads 1 — the fast path must not change it.
  el._attrs.set('width', 1e21);
  backend.getDirtyVersion(el);
  assert.equal(host.width, 1);
});

test('M24 getDirtyVersion poll falls back to reflected properties and defaults', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = {
    tagName: 'CANVAS',
    width: 80,
    height: 40,
    getAttribute() { return null; },
  };
  backend.getContext(el, '2d');
  const host = factory.created[0];
  assert.equal(host.width, 80);
  assert.equal(host.height, 40);

  const bare = { tagName: 'CANVAS', getAttribute() { return null; } };
  const backend2 = createCanvasBackend({ createHostCanvas: createFakeHostCanvasFactory() });
  backend2.getContext(bare, '2d');
  const v = backend2.getDirtyVersion(bare);
  assert.equal(typeof v, 'number');
});

test('M24 unchanged getDirtyVersion polls do not write the host canvas size', () => {
  const { backend, el, factory } = setupBackend();
  backend.getContext(el, '2d');
  const host = factory.created[0];
  let widthWrites = 0;
  let heightWrites = 0;
  let w = host.width;
  let h = host.height;
  Object.defineProperty(host, 'width', {
    get() { return w; },
    set(v) { widthWrites += 1; w = v; },
  });
  Object.defineProperty(host, 'height', {
    get() { return h; },
    set(v) { heightWrites += 1; h = v; },
  });
  const v0 = backend.getDirtyVersion(el);
  backend.getDirtyVersion(el);
  backend.getDirtyVersion(el);
  assert.equal(backend.getDirtyVersion(el), v0);
  assert.equal(widthWrites, 0);
  assert.equal(heightWrites, 0);
});

test('M24 plain wrapper reuses bound method closures while still calling the host each time', () => {
  const { backend, el } = setupBackend();
  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.fillRect, ctx.fillRect, 'plain wrapper returns the same bound closure');
  assert.equal(ctx.drawImage, ctx.drawImage);
  const before = ctx.opLog.length;
  ctx.fillRect(1, 2, 3, 4);
  ctx.fillRect(5, 6, 7, 8);
  assert.equal(ctx.opLog.length, before + 2, 'cached closure still invokes the host per call');

  // M24 r2 P2-2: identity alone passes whenever the closure is minted once,
  // even if the memo shortcut regresses and every access re-reads the host
  // property. Counting guarded host reads pins the shortcut itself: a repeated
  // lookup must not touch the host again.
  const raw = backend.getRawContext2D(el);
  let fillRectReads = 0;
  const originalFillRect = raw.fillRect;
  Object.defineProperty(raw, 'fillRect', {
    configurable: true,
    get() {
      fillRectReads += 1;
      return originalFillRect;
    },
  });
  for (let i = 0; i < 5; i += 1) ctx.fillRect;
  assert.equal(fillRectReads, 0, 'repeated plain fillRect access never re-reads the host property');
  assert.equal(ctx.fillRect, ctx.fillRect);
});

test('M24 enhanced wrapper shortcuts generic paint methods without re-reading the host', () => {
  const { backend, el } = setupBackend({ enhanceContext: true });
  const ctx = backend.getContext(el, '2d');
  const raw = backend.getRawContext2D(el);

  // P2-1: generic (non-intercepted) paint/path/gradient methods got no memo
  // shortcut in enhance mode, so every access re-read the host property. A
  // single prime per method is allowed; repeated accesses must not re-read.
  const counters = Object.create(null);
  for (const name of ['clearRect', 'beginPath', 'arc', 'stroke', 'fill', 'createLinearGradient', 'fillRect']) {
    const original = raw[name];
    counters[name] = 0;
    Object.defineProperty(raw, name, {
      configurable: true,
      get() {
        counters[name] += 1;
        return original;
      },
    });
    assert.equal(ctx[name], ctx[name], `enhanced ${name} closure is memoized`);
    assert.equal(counters[name], 1, `repeated enhanced ${name} access reads the host once`);
  }

  // Tracked state-prop reads stay live and are never served from a memo.
  let alphaReads = 0;
  Object.defineProperty(raw, 'globalAlpha', {
    configurable: true,
    get() {
      alphaReads += 1;
      return 1;
    },
  });
  ctx.globalAlpha;
  ctx.globalAlpha;
  assert.equal(alphaReads, 2, 'tracked-prop reads still reach the host on every access');

  // Cached plain closures still invoke the host once per call.
  const opsBefore = raw.opLog.length;
  ctx.clearRect(0, 0, 10, 10);
  ctx.fillRect(1, 1, 4, 4);
  assert.equal(raw.opLog.filter((n) => n === 'clearRect').length, 1);
  assert.equal(raw.opLog.filter((n) => n === 'fillRect').length, 1);
  assert.ok(raw.opLog.length > opsBefore);
});

test('M24 shared-context upgrade reroutes intercepted names to enhanced closures', () => {
  const sharedRaw = createFakeHostCanvas(100, 50).getContext('2d');
  const rawCanvasA = createFakeHostCanvas(100, 50);
  rawCanvasA.getContext = () => sharedRaw;
  const rawCanvasB = createFakeHostCanvas(100, 50);
  rawCanvasB.getContext = () => sharedRaw;

  const elA = createVirtualCanvasElement({ width: 100, height: 50 });
  const elB = createVirtualCanvasElement({ width: 100, height: 50 });
  const backendA = createCanvasBackend({ createHostCanvas: () => rawCanvasA });
  const wrapperA = backendA.getContext(elA, '2d');
  // Mint plain closures before the enhanced owner upgrades the share.
  const plainSave = wrapperA.save;
  const plainMeasureText = wrapperA.measureText;
  const plainDrawImage = wrapperA.drawImage;
  const plainFillRect = wrapperA.fillRect;

  const backendB = createCanvasBackend({ createHostCanvas: () => rawCanvasB, enhanceContext: true });
  const wrapperB = backendB.getContext(elB, '2d');
  assert.equal(wrapperA, wrapperB);
  // Intercepted names must not be served the stale plain closures.
  assert.notEqual(wrapperA.save, plainSave);
  assert.notEqual(wrapperA.measureText, plainMeasureText);
  assert.notEqual(wrapperA.drawImage, plainDrawImage);
  assert.equal(wrapperA.save, wrapperA.save, 'upgraded save is memoized');
  assert.equal(wrapperA.measureText, wrapperA.measureText, 'upgraded measureText is memoized');
  // Generic names keep the plain memo across the upgrade.
  assert.equal(wrapperA.fillRect, plainFillRect);
});

test('M24 enhanced wrapper caches intercepted method closures and keeps live tracked state', () => {
  const { backend, el } = setupBackend({ enhanceContext: true });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  assert.equal(ctx.measureText, ctx.measureText, 'enhanced measureText closure is memoized');
  assert.equal(ctx.save, ctx.save);
  assert.equal(ctx.restore, ctx.restore);
  assert.equal(ctx.translate, ctx.translate);
  assert.equal(ctx.drawImage, ctx.drawImage);
  assert.equal(ctx.setLineDash, ctx.setLineDash);
  assert.equal(ctx.getTransform, ctx.getTransform);

  // Cached closures must still delegate to the host on every call.
  const raw = backend.getRawContext2D(el);
  const measureCallsBefore = raw.opLog.filter((n) => n === 'measureText').length;
  const m1 = ctx.measureText('Hi');
  const m2 = ctx.measureText('Hi');
  assert.equal(m1.width, 12);
  assert.equal(m2.width, 12);
  assert.deepEqual(Object.keys(m1), ['width'], 'enhanced measureText forwards the host result verbatim');
  assert.equal(raw.opLog.filter((n) => n === 'measureText').length, measureCallsBefore + 2);

  // Tracked state still answers live after the closures were cached.
  ctx.save();
  ctx.translate(10, 20);
  ctx.globalAlpha = 0.5;
  assert.equal(ctx.globalAlpha, 0.5);
  ctx.fillRect(0, 0, 10, 10);
  ctx.restore();
  ctx.fillRect(0, 0, 4, 4);
  assert.equal(ctx.globalAlpha, 1);
  const dirty = backend.peekDirtyRect(el);
  assert.deepEqual(dirty, { x: 0, y: 0, width: 20, height: 30 });
});

test('M24 shared-context enhanced upgrade still routes the plain wrapper to enhanced methods', () => {
  const sharedRaw = createFakeHostCanvas(100, 50).getContext('2d');
  const rawCanvasA = createFakeHostCanvas(100, 50);
  rawCanvasA.getContext = () => sharedRaw;
  const rawCanvasB = createFakeHostCanvas(100, 50);
  rawCanvasB.getContext = () => sharedRaw;

  const elA = createVirtualCanvasElement({ width: 100, height: 50 });
  const elB = createVirtualCanvasElement({ width: 100, height: 50 });
  const backendA = createCanvasBackend({ createHostCanvas: () => rawCanvasA });
  const wrapperA = backendA.getContext(elA, '2d');
  assert.equal(wrapperA.fillRect, wrapperA.fillRect);

  const backendB = createCanvasBackend({ createHostCanvas: () => rawCanvasB, enhanceContext: true });
  const wrapperB = backendB.getContext(elB, '2d');
  assert.equal(wrapperA, wrapperB, 'both owners share one wrapper for the shared raw context');
  // The enhanced co-owner upgraded the shared wrapper state in place.
  assert.equal(wrapperA.measureText, wrapperA.measureText, 'upgraded wrapper memoizes enhanced methods');
  const metrics = wrapperA.measureText('Hi');
  assert.deepEqual(metrics, { width: 12 }, 'upgraded wrapper forwards the host result verbatim');
  assert.equal('actualBoundingBoxLeft' in metrics, false);
});

test('M24 dirty sub-rect uses scalar transform AABB and in-place union', () => {
  const { backend, el } = setupBackend({}, { width: 300, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.translate(40, 10);
  ctx.scale(2, 3);
  ctx.fillRect(5, 4, 10, 20);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 50, y: 22, width: 20, height: 60 });

  // Second paint unions into the record-owned box in place.
  ctx.fillRect(0, 0, 10, 10);
  const union = backend.peekDirtyRect(el);
  assert.deepEqual(union, { x: 40, y: 10, width: 30, height: 72 });

  // peek returns detached copies; mutating one never touches the record box.
  assert.notEqual(backend.peekDirtyRect(el), union);
  union.x = -999;
  assert.deepEqual(backend.peekDirtyRect(el), { x: 40, y: 10, width: 30, height: 72 });
});

test('M24 dirty sub-rect rotation produces the exact axis-aligned corner bounds', () => {
  const { backend, el } = setupBackend({}, { width: 300, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.translate(30, 0);
  ctx.rotate(Math.PI / 2);
  ctx.fillRect(10, 0, 20, 5);
  const rect = backend.peekDirtyRect(el);
  assert.ok(rect && typeof rect === 'object', 'rotation stays a bounded sub-rect');
  // cos(PI/2) is not exactly 0, so the clipped integer box may round up by 1px
  // at an edge; the corner AABB itself must land on 25..30 x 10..30.
  const near = (a, b) => assert.ok(Math.abs(a - b) <= 1, `expected ${a} ~= ${b}`);
  near(rect.x, 25);
  near(rect.y, 10);
  near(rect.width, 5);
  near(rect.height, 20);
});

test('M24 dirty sub-rect text bound counts every space for wordSpacing', () => {
  const { backend, el } = setupBackend({}, { width: 300, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.font = '10px sans-serif';
  ctx.letterSpacing = '0px';
  ctx.wordSpacing = '100px';
  ctx.fillText('a b', 50, 50);
  const rect = backend.peekDirtyRect(el);
  // len 3, fontPx 10, one space at 100px: wEst 30, spacedExtra 100,
  // padX 30+100+20 = 150 -> x in [-100, 230], clipped to [0, 230] -> width 230.
  assert.deepEqual(rect, { x: 0, y: 30, width: 230, height: 40 });

  backend.resetDirtyRects(el);
  ctx.wordSpacing = '0px';
  ctx.fillText('a b', 50, 50);
  const rectNoSpacing = backend.peekDirtyRect(el);
  assert.deepEqual(rectNoSpacing, { x: 0, y: 30, width: 130, height: 40 });
});

test('M24 dirty sub-rect text bound fails closed on hostile spacing getters without painting', () => {
  const { backend, el } = setupBackend({}, { width: 300, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  const raw = backend.getRawContext2D(el);
  Object.defineProperty(raw, 'wordSpacing', {
    configurable: true,
    get() { throw new Error('hostile wordSpacing'); },
  });
  ctx.font = '10px sans-serif';
  const textCallsBefore = raw.opLog.filter((n) => n === 'fillText').length;
  assert.throws(
    () => ctx.fillText('a b', 50, 50),
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.prop === 'wordSpacing'
      && err.cause instanceof Error
      && err.cause.message === 'hostile wordSpacing',
  );
  assert.equal(raw.opLog.filter((n) => n === 'fillText').length, textCallsBefore, 'host text paint never runs after preflight failure');
  assert.equal(backend.peekDirtyRect(el), null, 'failed preflight faults no partial dirty rect');
});

test('M24 shadow/filter sentinels keep sub-rect tracking; real shadows fault full', () => {
  const { backend, el } = setupBackend();
  const ctx = backend.getContext(el, '2d');
  const reset = () => backend.resetDirtyRects(el);
  reset();
  const fill = () => ctx.fillRect(10, 10, 20, 20);

  // Default host shadowColor on the fake context is 'rgba(0, 0, 0, 0)'.
  fill();
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 20, height: 20 });

  reset();
  ctx.shadowColor = 'rgba(0,0,0,0)';
  fill();
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 20, height: 20 });

  reset();
  ctx.shadowColor = 'TRANSPARENT';
  fill();
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 20, height: 20 });

  reset();
  ctx.shadowColor = 'rgba(0, 0, 0, 0)';
  ctx.filter = ' NONE ';
  fill();
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 20, height: 20 });

  reset();
  ctx.filter = 'blur(2px)';
  fill();
  assert.equal(backend.peekDirtyRect(el), 'full');

  reset();
  ctx.filter = 'none';
  ctx.shadowColor = 'rgba(0, 0, 0, 0.2)';
  fill();
  assert.equal(backend.peekDirtyRect(el), 'full');

  reset();
  ctx.shadowColor = 'rgba(0, 0, 0, 0)';
  ctx.shadowBlur = 2;
  fill();
  assert.equal(backend.peekDirtyRect(el), 'full');
});

test('M24 presenter queries MAX_TEXTURE_SIZE once across uploads and stats', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(20, 10), { frameId: 1 });
  presenter.upload(createFakeHostCanvas(20, 10), { frameId: 2 });
  const stats = presenter.getStats();
  assert.equal(stats.maxSize, 4096);
  const queries = gl.callsTo('getParameter').filter((c) => c.args[0] === GL.MAX_TEXTURE_SIZE);
  assert.equal(queries.length, 1, 'MAX_TEXTURE_SIZE queried once per presenter');

  const gl2 = createMockGL({ maxTextureSize: 1024 });
  const presenter2 = createCanvasTexturePresenter({ gl: gl2 });
  assert.throws(
    () => presenter2.upload(createFakeHostCanvas(64, 2048)),
    (err) => err.code === CODES.SIZE_EXCEEDED && err.maxSize === 1024,
  );
  presenter2.upload(createFakeHostCanvas(64, 64), { frameId: 1 });
  assert.equal(presenter2.getStats().maxSize, 1024);
  const queries2 = gl2.callsTo('getParameter').filter((c) => c.args[0] === GL.MAX_TEXTURE_SIZE);
  assert.equal(queries2.length, 1, 'rejection does not re-query the GL limit');
});

test('M24 presenter explicit maxSize never queries MAX_TEXTURE_SIZE and a missing getParameter fails closed with GL_REQUIRED', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl, maxSize: 128 });
  presenter.upload(createFakeHostCanvas(64, 64), { frameId: 1 });
  assert.equal(presenter.getStats().maxSize, 128);
  assert.equal(gl.callsTo('getParameter').filter((c) => c.args[0] === GL.MAX_TEXTURE_SIZE).length, 0);

  const gl2 = createMockGL();
  gl2.getParameter = undefined;
  const presenter2 = createCanvasTexturePresenter({ gl: gl2 });
  assert.throws(
    () => presenter2.upload(createFakeHostCanvas(10, 10), { frameId: 1 }),
    (err) => err.name === 'AirCanvasHostError' && err.code === CODES.GL_REQUIRED && err.pname === GL.MAX_TEXTURE_SIZE,
  );
  assert.equal(gl2.callsTo('texStorage2D').length, 0, 'no texture storage allocated when getParameter is missing');
  assert.equal(gl2.callsTo('texSubImage2D').length, 0, 'no texture upload when getParameter is missing');
});

test('M24 presenter getUvTransform returns the shared frozen orientation object', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const t1 = presenter.getUvTransform();
  const t2 = presenter.getUvTransform();
  assert.equal(t1, t2, 'repeated calls return the same shared object');
  assert.equal(Object.isFrozen(t1), true);
  assert.equal(Object.isFrozen(t1.uvRect), true);
  assert.equal(Object.isFrozen(t1.uv), true);
  assert.deepEqual(t1.uvRect, [0, 1, 1, 0]);
  assert.equal(t1.flags, 0);

  const flipPresenter = createCanvasTexturePresenter({ gl, flipY: true });
  const f1 = flipPresenter.getUvTransform();
  assert.notEqual(f1, t1);
  assert.deepEqual(f1.uvRect, [0, 0, 1, 1]);
  assert.equal(f1.flags, 16);
});

test('M24 presenter buildQuadInstance default rows stay independent across calls', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(200, 100), { frameId: 1 });

  const a = presenter.buildQuadInstance([10, 20, 200, 100]);
  const b = presenter.buildQuadInstance([1, 2, 3, 4]);
  assert.deepEqual(Array.from(a.slice(0, 4)), [10, 20, 200, 100]);
  assert.deepEqual(Array.from(a.slice(4, 8)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(a.slice(8, 12)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(a.slice(24, 32)), [0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(b.slice(0, 4)), [1, 2, 3, 4]);
  assert.deepEqual(Array.from(b.slice(4, 8)), [1, 0, 0, 1]);

  // Overrides copy before merging and never corrupt the default rows.
  const override = presenter.buildQuadInstance({ aPosSize: [5, 6, 7, 8], aMatLoc1: [2, 0, 0, 2] });
  assert.deepEqual(Array.from(override.slice(0, 8)), [5, 6, 7, 8, 2, 0, 0, 2]);
  const after = presenter.buildQuadInstance([1, 1, 1, 1]);
  assert.deepEqual(Array.from(after.slice(4, 8)), [1, 0, 0, 1]);

  // aRadius-only override still mirrors into aRadiusY (M1492).
  const ellipse = presenter.buildQuadInstance({ aPosSize: [1, 2, 3, 4], aRadius: [5, 6, 7, 8] });
  assert.deepEqual(Array.from(ellipse.slice(12, 16)), [5, 6, 7, 8]);
  assert.deepEqual(Array.from(ellipse.slice(40, 44)), [5, 6, 7, 8]);
});

const QUAD_ENUMS = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE0: 0x84c0,
  TEXTURE_BINDING_2D: 0x8069,
  ACTIVE_TEXTURE: 0x84e0,
  MAX_TEXTURE_SIZE: 0x0d33,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  LINEAR: 0x2601,
  NEAREST: 0x2600,
  CLAMP_TO_EDGE: 0x812f,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  RED: 0x1903,
  R8: 0x8229,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  VERTEX_SHADER: 0x8b31,
  FRAGMENT_SHADER: 0x8b30,
  COMPILE_STATUS: 0x8b81,
  LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892,
  STATIC_DRAW: 0x88e4,
  TRIANGLE_STRIP: 0x0005,
  CURRENT_PROGRAM: 0x8b8d,
  VERTEX_ARRAY_BINDING: 0x85b5,
  ARRAY_BUFFER_BINDING: 0x8894,
  VIEWPORT: 0x0ba2,
  BLEND: 0x0be2,
  DEPTH_TEST: 0x0b71,
  CULL_FACE: 0x0b44,
  SCISSOR_TEST: 0x0c11,
  ONE: 1,
  ZERO: 0,
  SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303,
  FUNC_ADD: 0x8006,
  BLEND_SRC_RGB: 0x80c9,
  BLEND_DST_RGB: 0x80c8,
  BLEND_SRC_ALPHA: 0x80cb,
  BLEND_DST_ALPHA: 0x80ca,
  BLEND_EQUATION_RGB: 0x8009,
  BLEND_EQUATION_ALPHA: 0x883d,
  SCISSOR_BOX: 0x0c10,
});

function createMinimalQuadGl() {
  const state = {
    activeUnit: 0,
    texturesByUnit: new Map(),
    enabled: new Set(),
    viewport: [0, 0, 800, 600],
    scissorBox: [0, 0, 800, 600],
    blendFunc: [1, 0, 1, 0],
    blendEq: [QUAD_ENUMS.FUNC_ADD, QUAD_ENUMS.FUNC_ADD],
    unpack: new Map([
      [QUAD_ENUMS.UNPACK_ALIGNMENT, 4],
      [QUAD_ENUMS.UNPACK_FLIP_Y_WEBGL, false],
      [QUAD_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
      [QUAD_ENUMS.UNPACK_SKIP_PIXELS, 0],
      [QUAD_ENUMS.UNPACK_SKIP_ROWS, 0],
    ]),
    currentProgram: null,
    program: null,
    boundVao: null,
    arrayBuffer: null,
    vao: null,
    buffer: null,
  };
  let nextId = 1;
  const draws = [];
  const currentTexture = () => state.texturesByUnit.get(state.activeUnit) || null;

  const gl = {
    ...QUAD_ENUMS,
    drawingBufferWidth: 800,
    drawingBufferHeight: 600,
    draws,
    getParameter(pname) {
      switch (pname) {
        case QUAD_ENUMS.ACTIVE_TEXTURE: return QUAD_ENUMS.TEXTURE0 + state.activeUnit;
        case QUAD_ENUMS.TEXTURE_BINDING_2D: return currentTexture();
        case QUAD_ENUMS.CURRENT_PROGRAM: return state.currentProgram;
        case QUAD_ENUMS.VERTEX_ARRAY_BINDING: return state.boundVao;
        case QUAD_ENUMS.ARRAY_BUFFER_BINDING: return state.arrayBuffer;
        case QUAD_ENUMS.VIEWPORT: return state.viewport.slice();
        case QUAD_ENUMS.SCISSOR_BOX: return state.scissorBox.slice();
        case QUAD_ENUMS.BLEND_SRC_RGB: return state.blendFunc[0];
        case QUAD_ENUMS.BLEND_DST_RGB: return state.blendFunc[1];
        case QUAD_ENUMS.BLEND_SRC_ALPHA: return state.blendFunc[2];
        case QUAD_ENUMS.BLEND_DST_ALPHA: return state.blendFunc[3];
        case QUAD_ENUMS.BLEND_EQUATION_RGB: return state.blendEq[0];
        case QUAD_ENUMS.BLEND_EQUATION_ALPHA: return state.blendEq[1];
        case QUAD_ENUMS.MAX_TEXTURE_SIZE: return 4096;
        default: return state.unpack.has(pname) ? state.unpack.get(pname) : null;
      }
    },
    isEnabled(cap) { return state.enabled.has(cap); },
    enable(cap) { state.enabled.add(cap); },
    disable(cap) { state.enabled.delete(cap); },
    activeTexture(unit) { state.activeUnit = unit - QUAD_ENUMS.TEXTURE0; },
    bindTexture(target, tex) { state.texturesByUnit.set(state.activeUnit, tex || null); },
    createTexture() { return { id: nextId++, deleted: false, subUploads: [], params: {} }; },
    deleteTexture(tex) { if (tex) tex.deleted = true; },
    texStorage2D() {},
    texSubImage2D() {},
    texParameteri(target, pname, value) { const t = currentTexture(); if (t) t.params[pname] = value; },
    pixelStorei(pname, value) { state.unpack.set(pname, value); },
    createShader(type) { return { id: nextId++, type, source: '', compiled: false }; },
    shaderSource(shader, source) { shader.source = source; },
    compileShader(shader) { shader.compiled = true; },
    getShaderParameter(shader, pname) { return pname === QUAD_ENUMS.COMPILE_STATUS ? shader.compiled === true : true; },
    getShaderInfoLog() { return ''; },
    deleteShader() {},
    createProgram() { const p = { id: nextId++, linked: false, uniforms: new Map(), uniformValues: new Map() }; state.program = p; return p; },
    attachShader() {},
    detachShader() {},
    linkProgram(program) { program.linked = true; },
    getProgramParameter(program, pname) { return pname === QUAD_ENUMS.LINK_STATUS ? program.linked === true : true; },
    getProgramInfoLog() { return ''; },
    deleteProgram() {},
    useProgram(program) { state.currentProgram = program || null; },
    getUniformLocation(program, name) {
      if (!program.uniforms.has(name)) program.uniforms.set(name, { program: program.id, name });
      return program.uniforms.get(name);
    },
    uniform1i(loc, v) { if (loc) state.currentProgram.uniformValues.set(loc.name, v); },
    uniform1f(loc, v) { if (loc) state.currentProgram.uniformValues.set(loc.name, v); },
    uniform4f(loc, a, b, c, d) { if (loc) state.currentProgram.uniformValues.set(loc.name, [a, b, c, d]); },
    createBuffer() { const b = { id: nextId++, data: null }; state.buffer = b; return b; },
    deleteBuffer() {},
    bindBuffer(target, buffer) { state.arrayBuffer = buffer || null; },
    bufferData(target, data) { if (state.arrayBuffer) state.arrayBuffer.data = data; },
    createVertexArray() { const v = { id: nextId++ }; state.vao = v; return v; },
    deleteVertexArray() {},
    bindVertexArray(vao) { state.boundVao = vao || null; },
    enableVertexAttribArray() {},
    vertexAttribPointer() {},
    viewport(x, y, w, h) { state.viewport = [x, y, w, h]; },
    scissor(x, y, w, h) { state.scissorBox = [x, y, w, h]; },
    blendFunc(src, dst) { state.blendFunc = [src, dst, src, dst]; },
    blendFuncSeparate(sr, dr, sa, da) { state.blendFunc = [sr, dr, sa, da]; },
    blendEquation(mode) { state.blendEq = [mode, mode]; },
    blendEquationSeparate(rgb, a) { state.blendEq = [rgb, a]; },
    drawArrays(mode, first, count) { draws.push({ mode, first, count }); },
  };
  return gl;
}

test('M24 presenter caches built-in GL validation once a context passes', () => {
  const quadGl = createMinimalQuadGl();
  const accessCounts = Object.create(null);
  const countingGl = new Proxy(quadGl, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') accessCounts[prop] = (accessCounts[prop] || 0) + 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  const presenter = createCanvasTexturePresenter({ gl: countingGl });
  presenter.upload(createFakeHostCanvas(16, 16), { frameId: 1 });
  const first = presenter.draw({ gl: countingGl, builtIn: true });
  assert.equal(first.ok, true);
  assert.ok((accessCounts.compileShader || 0) >= 1, 'first draw validates + compiles');

  for (const key of Object.keys(accessCounts)) accessCounts[key] = 0;
  const second = presenter.draw({ gl: countingGl, builtIn: true });
  assert.equal(second.ok, true);
  assert.equal(quadGl.draws.length, 2);
  assert.equal(accessCounts.compileShader || 0, 0, 'second draw skips the validation method scan');
  assert.equal(accessCounts.createShader || 0, 0);
  assert.equal(accessCounts.linkProgram || 0, 0);
});

test('M24 presenter GL_REQUIRED failures are not cached', () => {
  const quadGl = createMinimalQuadGl();
  const presenter = createCanvasTexturePresenter({ gl: quadGl });
  presenter.upload(createFakeHostCanvas(16, 16), { frameId: 1 });
  const broken = { ...quadGl, enable: undefined };
  assert.throws(
    () => presenter.draw({ gl: broken, builtIn: true }),
    (err) => err.code === CODES.GL_REQUIRED && Array.isArray(err.missing) && err.missing.includes('enable'),
  );
  broken.enable = quadGl.enable;
  const out = presenter.draw({ gl: broken, builtIn: true });
  assert.equal(out.ok, true, 'a repaired context passes validation again');
});
