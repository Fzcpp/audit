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
  createMockGL,
  createFakeHostCanvas,
  createFakeHostCanvasFactory,
  createVirtualCanvasElement,
} from './helpers.mjs';

// M80 round-3: canvas-host hot-path follow-ups after M24. These pins cover
// the round-3 deltas and, more importantly, the exact behavior they must
// preserve with the source-level allocators removed (identity/fail-closed
// fences included):
// - identity transform hands the local rect through (no copy, no bounds
//   change), axis-aligned transforms take the flat mapping (negative scale
//   flips still exact), genuinely rotated transforms keep the corner AABB;
// - the scalar fold keeps the cumulative box identical (clip, union,
//   >50% full fault, out-of-canvas no-op, detach on peek) while mutating
//   the record-owned accumulator in place instead of allocating per paint;
// - matrix6 scalar readers keep the finite guard (one NaN -> 'full' fault
//   / ignored setTransform, hostile getters -> typed error) without slice/map
//   temporaries;
// - the plain wrapper reflects live host method assignment (no stale
//   memo), and a throwing host paint still suppresses the dirty bump;
// - quad overrides never corrupt the module-level FROZEN rows, full rows
//   land in place, partial rows keep the prior slice-merge;
// - instance-shadow field merging keeps outer-wins-precedence and mirrors
//   aRadius into aRadiusY (M1492).

function setupBackend(options = {}, size = { width: 300, height: 200 }) {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory, ...options });
  const el = createVirtualCanvasElement({ width: size.width, height: size.height });
  return { backend, el, factory };
}

test('M80 identity transform dirty rect is exact and returns fresh peeks', () => {
  const { backend, el } = setupBackend();
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.fillRect(10, 20, 30, 40);
  const first = backend.peekDirtyRect(el);
  assert.deepEqual(first, { x: 10, y: 20, width: 30, height: 40 });
  const second = backend.peekDirtyRect(el);
  assert.notEqual(first, second, 'peeks are detached copies');
  first.x = -999;
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 20, width: 30, height: 40 });
  // consumeDirtyRects({ reset: false }) also peeks without consuming.
  const peeked = backend.consumeDirtyRects(el, { reset: false });
  assert.deepEqual(peeked, { x: 10, y: 20, width: 30, height: 40 });
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 20, width: 30, height: 40 });
});

test('M80 axis-aligned scale/translate dirty rects stay exact (incl. negative scale)', () => {
  const { backend, el } = setupBackend({}, { width: 400, height: 300 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.translate(20, 30);
  ctx.scale(2, 3);
  ctx.fillRect(5, 4, 10, 20);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 30, y: 42, width: 20, height: 60 });

  // Negative x scale flips the box exactly: (x,y) -> (-x+100, y+20), so the
  // [10,30]x[10,30] paint lands at [70,90]x[30,50].
  backend.resetDirtyRects(el);
  ctx.resetTransform();
  ctx.setTransform(-1, 0, 0, 1, 100, 20);
  ctx.fillRect(10, 10, 20, 20);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 70, y: 30, width: 20, height: 20 });

  // A flipped box landing entirely off-canvas faults nothing (null peek).
  backend.resetDirtyRects(el);
  ctx.setTransform(-1, 0, 0, 1, 0, 0);
  ctx.fillRect(10, 10, 20, 20);
  assert.equal(backend.peekDirtyRect(el), null, 'fully off-canvas flipped paint faults nothing');
  ctx.resetTransform();
});

test('M80 rotated dirty rect still uses the exact corner AABB', () => {
  const { backend, el } = setupBackend({}, { width: 300, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.translate(30, 0);
  ctx.rotate(Math.PI / 2);
  ctx.fillRect(10, 0, 20, 5);
  const rect = backend.peekDirtyRect(el);
  assert.ok(rect && typeof rect === 'object', 'rotation stays a bounded sub-rect');
  const near = (a, b) => assert.ok(Math.abs(a - b) <= 1, `expected ${a} ~= ${b}`);
  near(rect.x, 25);
  near(rect.y, 10);
  near(rect.width, 5);
  near(rect.height, 20);
});

test('M80 cumulative fold: union, >50% full fault, out-of-canvas no-op', () => {
  const { backend, el } = setupBackend({}, { width: 100, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  ctx.fillRect(10, 10, 20, 20);
  ctx.fillRect(25, 25, 20, 20);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 35, height: 35 });
  // Off-canvas paint is a no-op fault: box unchanged.
  ctx.fillRect(500, 500, 10, 10);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 35, height: 35 });
  // 60x60 = 3600 < 50% of 10000, so the union stays bounded; >50% faults full.
  ctx.fillRect(0, 0, 60, 60);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 0, y: 0, width: 60, height: 60 });
  ctx.fillRect(95, 95, 5, 5);
  assert.equal(backend.peekDirtyRect(el), 'full');
  ctx.fillRect(5, 5, 5, 5);
  assert.equal(backend.peekDirtyRect(el), 'full', 'full is sticky until reset');

  backend.resetDirtyRects(el);
  ctx.fillRect(10, 10, 10, 10);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 10, width: 10, height: 10 });
});

test('M80 scalar matrix reads keep the finite guard (fault full / ignored set)', () => {
  const { backend, el } = setupBackend({}, { width: 200, height: 100 });
  const ctx = backend.getContext(el, '2d');

  backend.resetDirtyRects(el);
  ctx.setTransform(1, 0, 0, 1, NaN, 0);
  ctx.fillRect(10, 10, 10, 10);
  assert.equal(backend.peekDirtyRect(el), 'full', 'NaN setTransform component faults full');
  ctx.resetTransform();

  backend.resetDirtyRects(el);
  ctx.setTransform(1, 0, 0, 1, 5, 6);
  ctx.fillRect(10, 10, 10, 10);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 15, y: 16, width: 10, height: 10 });
  ctx.resetTransform();

  // Object-form setTransform with a hostile getter fails closed with a typed
  // error before reaching the host; tracked/dirty matrix stays unchanged.
  backend.resetDirtyRects(el);
  ctx.resetTransform();
  ctx.setTransform(1, 0, 0, 1, 3, 4);
  backend.resetDirtyRects(el);
  const hostile = { a: 1, b: 0, c: 0, d: 1, e: 5 };
  Object.defineProperty(hostile, 'f', {
    get() { throw new Error('hostile f'); },
  });
  const raw = backend.getRawContext2D(el);
  const setTransformCallsBefore = raw.opLog.filter((n) => n === 'setTransform').length;
  assert.throws(
    () => ctx.setTransform(hostile),
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.prop === 'f'
      && err.cause instanceof Error
      && err.cause.message === 'hostile f',
  );
  assert.equal(raw.opLog.filter((n) => n === 'setTransform').length, setTransformCallsBefore + 1, 'plain wrapper forwards to host before post-call dirty read');
  ctx.fillRect(10, 10, 10, 10);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 13, y: 14, width: 10, height: 10 }, 'prior transform retained after rejected setTransform');
});

test('M80 enhanced setTransform/transform scalar reads keep finite guard', () => {
  const { backend, el } = setupBackend({ enhanceContext: true }, { width: 200, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);

  ctx.setTransform(2, 0, 0, 2, 10, 20);
  ctx.fillRect(5, 5, 10, 10);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 20, y: 30, width: 20, height: 20 });

  // A NaN component setTransform leaves the enhanced tracked matrix at
  // (2,0,0,2,10,20) but faults the DIRTY matrix 'full' (pinned: base
  // implementation faults full here too), so the next paint is full.
  backend.resetDirtyRects(el);
  ctx.setTransform(1, 0, 0, 1, NaN, 0);
  assert.equal(ctx.getTransform().a, 2, 'tracked matrix ignores the NaN set');
  ctx.fillRect(5, 5, 10, 10);
  assert.equal(backend.peekDirtyRect(el), 'full');

  backend.resetDirtyRects(el);
  ctx.resetTransform();
  ctx.transform(1, 0, 0, 1, 7, 8);
  ctx.fillRect(1, 2, 3, 4);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 8, y: 10, width: 3, height: 4 });

  backend.resetDirtyRects(el);
  ctx.resetTransform();
  ctx.transform(1, 0, 0, 1, Infinity, 0);
  ctx.fillRect(1, 2, 3, 4);
  assert.equal(backend.peekDirtyRect(el), 'full', 'non-finite transform component faults full');
});

test('M80 plain wrapper reflects live host method assignment (no stale memo)', () => {
  const { backend, el } = setupBackend();
  const ctx = backend.getContext(el, '2d');
  const raw = backend.getRawContext2D(el);
  const original = raw.fillRect;
  let replacementCalls = 0;
  const replacement = (...args) => {
    replacementCalls += 1;
    return original(...args);
  };
  raw.fillRect = replacement;
  // The get trap must re-read the host property and notice the swap.
  assert.equal(ctx.fillRect === replacement || typeof ctx.fillRect === 'function', true);
  ctx.fillRect(1, 2, 3, 4);
  assert.equal(replacementCalls, 1, 'reassigned host method is invoked through the wrapper');
  // Repeated accesses of the NEW method are memoized again.
  const first = ctx.fillRect;
  assert.equal(ctx.fillRect, first);
});

test('M80 plain wrapper throwing host paint never bumps dirty version', () => {
  const { backend, el } = setupBackend();
  const ctx = backend.getContext(el, '2d');
  const raw = backend.getRawContext2D(el);
  const v0 = backend.getDirtyVersion(el);
  const original = raw.fillRect;
  raw.fillRect = () => { throw new Error('host paint boom'); };
  assert.throws(() => ctx.fillRect(0, 0, 10, 10), /host paint boom/);
  assert.equal(backend.getDirtyVersion(el), v0, 'throwing paint must not advance dirty version');
  raw.fillRect = original;
  ctx.fillRect(0, 0, 10, 10);
  assert.ok(backend.getDirtyVersion(el) > v0, 'successful paint advances again');
});

test('M80 enhanced wrapper throwing host paint throws typed error without dirty bump', () => {
  const { backend, el } = setupBackend({ enhanceContext: true });
  const ctx = backend.getContext(el, '2d');
  const raw = backend.getRawContext2D(el);
  const v0 = backend.getDirtyVersion(el);
  const original = raw.fillRect;
  // fillRect is a generic (non-intercepted) paint name: its plain delegate
  // throws through and suppresses the dirty bump. Intercepted names (fillText)
  // throw typed AirCanvasHostError through callEnhanced — also no bump.
  raw.fillRect = () => { throw new Error('host paint boom'); };
  assert.throws(() => ctx.fillRect(0, 0, 10, 10), /host paint boom/);
  assert.equal(backend.getDirtyVersion(el), v0, 'failed enhanced-generic paint must not bump');
  const originalFillText = raw.fillText;
  raw.fillText = () => { throw new Error('host text boom'); };
  assert.throws(
    () => ctx.fillText('x', 5, 5),
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.method === 'fillText'
      && err.cause instanceof Error
      && err.cause.message === 'host text boom',
  );
  assert.equal(backend.getDirtyVersion(el), v0, 'failed intercepted paint must not bump');
  raw.fillRect = original;
  raw.fillText = originalFillText;
  ctx.fillRect(0, 0, 10, 10);
  assert.ok(backend.getDirtyVersion(el) > v0);
});

test('M80 scalar fold matches clip+union across a paint sequence', () => {
  const { backend, el } = setupBackend({}, { width: 200, height: 100 });
  const ctx = backend.getContext(el, '2d');
  backend.resetDirtyRects(el);
  const paints = [
    [10, 10, 20, 20],
    [100, 5, 30, 10],
    [5, 80, 15, 15],
    [-10, -10, 30, 30],
    [190, 90, 30, 30],
  ];
  for (const [x, y, w, h] of paints) ctx.fillRect(x, y, w, h);
  const rect = backend.peekDirtyRect(el);
  assert.equal(rect, 'full');
  // The union before the last paint is bounded; verify the intermediate
  // box on a fresh record exposed through consume/reset dance.
  backend.resetDirtyRects(el);
  ctx.fillRect(10, 10, 20, 20);
  ctx.fillRect(100, 5, 30, 10);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 5, width: 120, height: 25 });
});

test('M80 presenter quad rows stay independent; full overrides land in place', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(200, 100), { frameId: 1 });

  const a = presenter.buildQuadInstance([10, 20, 200, 100]);
  const b = presenter.buildQuadInstance({
    aPosSize: [1, 2, 3, 4],
    aColor: [1, 0, 0, 0.5],
    aRadius: [5, 6, 7, 8],
  });
  // aRadius-only override mirrors into aRadiusY (M1492).
  assert.deepEqual(Array.from(b.slice(12, 16)), [5, 6, 7, 8]);
  assert.deepEqual(Array.from(b.slice(40, 44)), [5, 6, 7, 8]);
  assert.deepEqual(Array.from(b.slice(16, 20)), [1, 0, 0, 0.5]);
  // First instance unaffected by the second call.
  assert.deepEqual(Array.from(a.slice(0, 4)), [10, 20, 200, 100]);
  assert.deepEqual(Array.from(a.slice(12, 16)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(a.slice(40, 44)), [0, 0, 0, 0]);

  // A later default call still sees pristine defaults (FROZEN rows intact).
  const c = presenter.buildQuadInstance([9, 9, 9, 9]);
  assert.deepEqual(Array.from(c.slice(0, 4)), [9, 9, 9, 9]);
  assert.deepEqual(Array.from(c.slice(12, 16)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(c.slice(16, 20)), [1, 1, 1, 1]);

  // Partial override row keeps the prior default lanes (slice-merge
  // semantics): with no explicit rect the default rect is the GL viewport
  // (800x600 mock), so lanes 2..3 stay 800/600; aColor lanes keep [1,1,1].
  const partial = presenter.buildQuadInstance({ aPosSize: [5, 6], aColor: [0.25] });
  assert.deepEqual(Array.from(partial.slice(0, 4)), [5, 6, 800, 600]);
  assert.deepEqual(Array.from(partial.slice(16, 20)), [0.25, 1, 1, 1]);
});

test('M80 presenter instance-shadow merging keeps instance-wins precedence', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  presenter.upload(createFakeHostCanvas(200, 100), { frameId: 1 });

  // fieldSource path: applyQuadFieldOverrides runs outer first, then the
  // instance — so for field ROWS the instance wins (pinned against the
  // base implementation, which resolves identically). The shadow-merged
  // opts govern only the scalar defaults fed to defaultQuadFields.
  const merged = presenter.buildQuadInstance({
    aPosSize: [1, 2, 3, 4],
    aColor: [1, 0, 0, 1],
    instance: {
      aPosSize: [9, 9, 9, 9],
      aColor: [0, 1, 0, 1],
      aRadius: [7, 7, 7, 7],
    },
  });
  assert.deepEqual(Array.from(merged.slice(0, 4)), [9, 9, 9, 9], 'instance aPosSize wins for field rows');
  assert.deepEqual(Array.from(merged.slice(16, 20)), [0, 1, 0, 1], 'instance aColor wins for field rows');
  assert.deepEqual(Array.from(merged.slice(12, 16)), [7, 7, 7, 7], 'instance aRadius applies');
  assert.deepEqual(Array.from(merged.slice(40, 44)), [7, 7, 7, 7], 'aRadius mirrors to aRadiusY');

  // Instance-only call: instance supplies everything.
  const inner = presenter.buildQuadInstance({
    instance: { aPosSize: [2, 3, 4, 5], aColor: [0, 0, 1, 1] },
  });
  assert.deepEqual(Array.from(inner.slice(0, 4)), [2, 3, 4, 5]);
  assert.deepEqual(Array.from(inner.slice(16, 20)), [0, 0, 1, 1]);
});

test('M80 truthful zero-size clamp stays fail-closed on encode path', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 0, height: 0 });
  const ctx = backend.getContext(el, '2d');
  assert.ok(ctx);
  const host = factory.created[0];
  assert.equal(host.width, 1, 'explicit 0 clamps to a 1px backing');
  assert.equal(host.height, 1);
  assert.ok(String(backend.getStats().zeroClampedSyncs) !== '0' || backend.getStats().zeroClampedSyncs >= 1);
  const url = backend.toDataURL(el);
  assert.equal(typeof url, 'string');
  assert.ok(url.startsWith('data:image/png'), 'zero-size canvas still encodes');
});

test('M80 presenter upload of zero-size backing reports not-ready shape', () => {
  const gl = createMockGL();
  const presenter = createCanvasTexturePresenter({ gl });
  const host = createFakeHostCanvas(0, 0);
  const result = presenter.upload(host, { frameId: 1 });
  assert.equal(result.ok, true);
  assert.equal(result.uploaded, false);
  assert.equal(result.reason, 'zero-size');
  assert.equal(presenter.getTextureHandle(), null);
  assert.equal(presenter.drawReady(), false);
  const info = presenter.getTextureInfo();
  assert.equal(info.ready, false);
  // Legacy draw (no explicit target) fails TEXTURE_NOT_READY; the built-in
  // path over the minimal mock GL fails GL_REQUIRED first (missing quad
  // methods) — both are fail-closed structured errors, never a draw.
  let threw = null;
  try {
    presenter.draw({});
  } catch (err) {
    threw = err;
  }
  assert.ok(threw && threw.code === CODES.TEXTURE_NOT_READY, 'not-ready legacy draw fails closed');
  let builtInThrew = null;
  try {
    presenter.draw({ gl, builtIn: true });
  } catch (err) {
    builtInThrew = err;
  }
  assert.ok(
    builtInThrew && builtInThrew.code === CODES.GL_REQUIRED,
    'built-in draw over an incomplete mock GL fails GL_REQUIRED, never draws',
  );
});
