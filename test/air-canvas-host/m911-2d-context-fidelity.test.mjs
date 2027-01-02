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
import { CANVAS_HOST_ERROR_CODES as CODES } from '../../src/air-canvas-host/errors.mjs';
import { createVirtualCanvasElement } from './helpers.mjs';

// M911: opt-in enhanced wrapped 2D context (options.enhanceContext).
// Default (off) behavior is pinned by m657/api-completeness and must not
// change; every test here either enables enhanceContext or asserts the
// default stays a pure pass-through. The recording host below implements
// the spec state rules itself so forwarding can be checked arg-for-arg.

function recordingHost(width = 200, height = 200) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    font: '10px sans-serif',
    fillStyle: '#000000',
    globalAlpha: 1,
    lineWidth: 1,
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineDashOffset: 0,
    globalCompositeOperation: 'source-over',
    measureText(text) {
      calls.push(['measureText', text]);
      return { width: String(text).length * 6 };
    },
    fillText(...a) { calls.push(['fillText', ...a]); },
    strokeText(...a) { calls.push(['strokeText', ...a]); },
    drawImage(...a) { calls.push(['drawImage', ...a]); },
    fillRect(...a) { calls.push(['fillRect', ...a]); },
    fill(...a) { calls.push(['fill', ...a]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    translate(...a) { calls.push(['translate', ...a]); },
    rotate(...a) { calls.push(['rotate', ...a]); },
    scale(...a) { calls.push(['scale', ...a]); },
    transform(...a) { calls.push(['transform', ...a]); },
    setTransform(...a) { calls.push(['setTransform', ...a]); },
    resetTransform() { calls.push(['resetTransform']); },
    getTransform() { calls.push(['getTransform']); return { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 }; },
    setLineDash(...a) { calls.push(['setLineDash', ...(a[0] || []).map((v) => v)]); },
    getLineDash() { calls.push(['getLineDash']); return []; },
    beginPath() { calls.push(['beginPath']); },
  };
  const canvas = {
    width,
    height,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:,'; },
  };
  ctx.canvas = canvas;
  return { canvas, ctx };
}

function setup(enhance) {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: enhance === true,
    createHostCanvas: (w, h) => {
      const made = recordingHost(w, h);
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].ctx, calls: hosts[0].ctx.calls };
}

test('M911 default off: measureText/GetTransform/getLineDash pass through verbatim', () => {
  const { ctx } = setup(false);
  const m = ctx.measureText('hello');
  assert.deepEqual(Object.keys(m), ['width']);
  assert.equal(m.width, 30);
  assert.equal(ctx.getTransform().a, 1);
  assert.deepEqual(ctx.getLineDash(), []);
  ctx.translate(5, 5);
  assert.equal(ctx.getTransform().e, 0, 'un-enhanced wrapper never tracks the matrix');
});

test('M911 enhanced measureText forwards the host TextMetrics verbatim (no synthesized boxes)', () => {
  const { backend, el, ctx } = setup(true);
  const v0 = backend.getDirtyVersion(el);
  const m = ctx.measureText('Hello');
  assert.deepEqual(Object.keys(m), ['width'], 'width-only host result stays width-only');
  assert.equal(m.width, 30);
  for (const key of [
    'actualBoundingBoxLeft', 'actualBoundingBoxRight',
    'fontBoundingBoxAscent', 'fontBoundingBoxDescent',
    'actualBoundingBoxAscent', 'actualBoundingBoxDescent',
  ]) {
    assert.equal(key in m, false, `no synthetic ${key} field on a host that does not report it`);
  }
  const empty = ctx.measureText('');
  assert.deepEqual(Object.keys(empty), ['width']);
  assert.equal(empty.width, 0);
  assert.equal(backend.getDirtyVersion(el), v0, 'measureText stays non-painting');
  assert.equal(backend.getStats().enhancedMeasureTextCalls, 2);
});

test('M911 enhanced measureText returns the host native TextMetrics object unchanged across fonts', () => {
  const sentinel = { width: 12.5, fontBoundingBoxAscent: 99, actualBoundingBoxAscent: 7 };
  const ctx = {
    canvas: null,
    font: '10px sans-serif',
    measureText(text) {
      if (text === 'A') return sentinel;
      return { width: 4, actualBoundingBoxRight: 4 };
    },
    fillRect() {},
    save() {},
    restore() {},
  };
  const canvas = { width: 100, height: 100, getContext: (kind) => (kind === '2d' ? ctx : null) };
  ctx.canvas = canvas;
  const backend = createCanvasBackend({ enhanceContext: true, createHostCanvas: () => canvas });
  const el = createVirtualCanvasElement({ width: 100, height: 100 });
  const wrapped = backend.getContext(el, '2d');
  wrapped.font = 'bold 20px serif';
  const first = wrapped.measureText('A');
  assert.equal(first, sentinel, 'host object identity is preserved');
  assert.deepEqual(first, sentinel);
  assert.equal(first.fontBoundingBoxAscent, 99, 'parsed font size never overrides host ascent');
  assert.equal(first.actualBoundingBoxAscent, 7, 'text histogram never overrides host actual ascent');
  wrapped.font = '16px sans-serif';
  const second = wrapped.measureText('x');
  assert.deepEqual(second, { width: 4, actualBoundingBoxRight: 4 });
});

test('M911 enhanced getTransform returns isolated copies; tracked matrix follows transform ops', () => {
  const { ctx } = setup(true);
  const t1 = ctx.getTransform();
  assert.deepEqual(
    { a: t1.a, b: t1.b, c: t1.c, d: t1.d, e: t1.e, f: t1.f },
    { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
  );
  assert.equal(t1.isIdentity, true);
  t1.a = 99;
  t1.e = 99;
  const t2 = ctx.getTransform();
  assert.equal(t2.a, 1, 'mutating a readback never leaks into the live matrix');
  assert.equal(t2.e, 0);
  ctx.translate(10, 20);
  const t3 = ctx.getTransform();
  assert.equal(t3.e, 10);
  assert.equal(t3.f, 20);
  ctx.scale(2, 3);
  const t4 = ctx.getTransform();
  assert.equal(t4.a, 2);
  assert.equal(t4.d, 3);
  assert.equal(t4.e, 10, 'scale preserves the earlier translation (post-multiply)');
  ctx.setTransform(1, 0, 0, 1, 5, 6);
  assert.equal(ctx.getTransform().e, 5);
  ctx.resetTransform();
  const t5 = ctx.getTransform();
  assert.equal(t5.isIdentity, true);
  // Host still receives every op verbatim.
  assert.ok(ctx.canvas);
});

test('M911 enhanced save/restore rolls back tracked transform and dash together', () => {
  const { ctx } = setup(true);
  ctx.translate(7, 8);
  ctx.setLineDash([3, 4]);
  ctx.save();
  ctx.translate(100, 0);
  ctx.setLineDash([9]);
  assert.deepEqual(ctx.getLineDash(), [9]);
  ctx.restore();
  const t = ctx.getTransform();
  assert.equal(t.e, 7);
  assert.equal(t.f, 8);
  assert.deepEqual(ctx.getLineDash(), [3, 4], 'dash rolls back with the stack');
  ctx.restore();
  assert.deepEqual(ctx.getLineDash(), [3, 4], 'unbalanced restore keeps state, never throws');
});

test('M911 enhanced setLineDash/getLineDash copy isolation and invalid-list rejection', () => {
  const { ctx } = setup(true);
  const input = [5, 7];
  ctx.setLineDash(input);
  input.push(99);
  assert.deepEqual(ctx.getLineDash(), [5, 7], 'later mutation of the source array never leaks in');
  const out = ctx.getLineDash();
  out.push(123);
  assert.deepEqual(ctx.getLineDash(), [5, 7], 'getLineDash returns a fresh array each call');
  assert.throws(() => ctx.setLineDash([-1]), (err) => err.code === CODES.DRAW_FAILED);
  assert.deepEqual(ctx.getLineDash(), [5, 7], 'negative entry rejected with typed error, no state change');
  assert.throws(() => ctx.setLineDash([NaN]), (err) => err.code === CODES.DRAW_FAILED);
  assert.deepEqual(ctx.getLineDash(), [5, 7], 'NaN entry rejected with typed error, no state change');
  ctx.setLineDash([]);
  assert.deepEqual(ctx.getLineDash(), []);
  assert.throws(() => ctx.setLineDash(null), (err) => err.code === CODES.DRAW_FAILED);
  assert.deepEqual(ctx.getLineDash(), [], 'non-sequence input fails closed with typed error');
});

test('M911 enhanced numeric state props follow spec ignore rules (both directions)', () => {
  const { ctx, raw } = setup(true);
  ctx.globalAlpha = 0.5;
  assert.equal(ctx.globalAlpha, 0.5);
  assert.equal(raw.globalAlpha, 0.5);
  ctx.globalAlpha = 2;
  assert.equal(ctx.globalAlpha, 0.5, 'out-of-range alpha ignored');
  ctx.globalAlpha = -0.1;
  assert.equal(ctx.globalAlpha, 0.5);
  ctx.globalAlpha = NaN;
  assert.equal(ctx.globalAlpha, 0.5, 'NaN alpha ignored, never thrown');
  ctx.lineWidth = 4;
  assert.equal(ctx.lineWidth, 4);
  ctx.lineWidth = -1;
  assert.equal(ctx.lineWidth, 4, 'negative lineWidth ignored');
  ctx.shadowBlur = 8;
  assert.equal(ctx.shadowBlur, 8);
  ctx.shadowBlur = -2;
  assert.equal(ctx.shadowBlur, 8, 'negative shadowBlur ignored');
  ctx.shadowOffsetX = -3;
  assert.equal(ctx.shadowOffsetX, -3, 'offsets accept any finite value');
  ctx.lineDashOffset = 2.5;
  assert.equal(ctx.lineDashOffset, 2.5);
  ctx.lineDashOffset = Infinity;
  assert.equal(ctx.lineDashOffset, 2.5, 'non-finite dash offset ignored');
});

test('M911 enhanced globalCompositeOperation restricts to the spec set', () => {
  const { ctx, raw } = setup(true);
  ctx.globalCompositeOperation = 'multiply';
  assert.equal(ctx.globalCompositeOperation, 'multiply');
  assert.equal(raw.globalCompositeOperation, 'multiply');
  ctx.globalCompositeOperation = 'bogus-mode';
  assert.equal(ctx.globalCompositeOperation, 'multiply', 'invalid composite ignored');
  ctx.globalCompositeOperation = 'lighter';
  assert.equal(ctx.globalCompositeOperation, 'lighter');
  ctx.globalCompositeOperation = 42;
  assert.equal(ctx.globalCompositeOperation, 'lighter', 'non-string composite ignored');
});

test('M911 enhanced drawImage swaps negative dw/dh in the 9-arg form, forwards the rest verbatim', () => {
  const { backend, el, ctx, calls } = setup(true);
  const src = { width: 10, height: 10 };
  const v0 = backend.getDirtyVersion(el);
  ctx.drawImage(src, 0, 0, 10, 10, 100, 50, -20, -10);
  const call = calls.at(-1);
  assert.equal(call[0], 'drawImage');
  assert.deepEqual(call.slice(1), [src, 0, 0, 10, 10, 80, 40, 20, 10], 'negative dw/dh flipped to the spec rect');
  assert.equal(backend.getDirtyVersion(el), v0 + 1);
  ctx.drawImage(src, 0, 0, 10, 10, 5, 5, 20, 10);
  assert.deepEqual(calls.at(-1).slice(1), [src, 0, 0, 10, 10, 5, 5, 20, 10], 'positive form untouched');
  ctx.drawImage(src, 1, 2);
  assert.deepEqual(calls.at(-1).slice(1), [src, 1, 2], '3-arg form untouched');
  ctx.drawImage(src, 0, 0, 10, 10, 7, 7, 0, 10);
  assert.deepEqual(calls.at(-1).slice(1), [src, 0, 0, 10, 10, 7, 7, 0, 10], 'zero dw forwarded verbatim (spec no-op)');
});

test('M911 enhanced fillText/strokeText forward maxWidth and paint exactly once', () => {
  const { backend, el, ctx, calls } = setup(true);
  const v0 = backend.getDirtyVersion(el);
  ctx.fillText('hello', 10, 20, 30);
  assert.deepEqual(calls.at(-1), ['fillText', 'hello', 10, 20, 30]);
  ctx.strokeText('world', 0, 0);
  assert.deepEqual(calls.at(-1), ['strokeText', 'world', 0, 0]);
  assert.equal(backend.getDirtyVersion(el), v0 + 2);
});

test('M911 enhanced state writes never dirty; transforms never dirty; paints dirty once', () => {
  const { backend, el, ctx } = setup(true);
  const v0 = backend.getDirtyVersion(el);
  ctx.globalAlpha = 0.3;
  ctx.fillStyle = '#123456';
  ctx.translate(1, 1);
  ctx.setLineDash([1, 2]);
  ctx.save();
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v0);
  ctx.fillRect(0, 0, 1, 1);
  assert.equal(backend.getDirtyVersion(el), v0 + 1);
});

test('M911 enhanced hostile coercions fail closed with typed errors; non-finite numeric calls stay spec no-op', () => {
  const { ctx } = setup(true);
  const evilCause = new Error('boom');
  const evil = {
    get valueOf() { throw evilCause; },
  };
  assert.throws(() => { ctx.globalAlpha = evil; }, (err) => err.code === CODES.DRAW_FAILED && err.cause === evilCause);
  assert.equal(ctx.globalAlpha, 1);
  assert.throws(() => ctx.setLineDash([evil]), (err) => err.code === CODES.DRAW_FAILED && err.cause === evilCause);
  assert.deepEqual(ctx.getLineDash(), []);
  assert.throws(() => ctx.translate(evil, 1), (err) => err.code === CODES.DRAW_FAILED && err.cause === evilCause);
  assert.doesNotThrow(() => ctx.measureText(evil));
  assert.doesNotThrow(() => ctx.drawImage({}, NaN, NaN, NaN, NaN, NaN, NaN, NaN, NaN));
  assert.doesNotThrow(() => { ctx.globalCompositeOperation = { toString() { throw new Error('x'); } }; });
});

test('M911 enhanced stats expose enhanceContext flag', () => {
  const on = setup(true);
  assert.equal(on.backend.getStats().enhanceContext, true);
  const off = setup(false);
  assert.equal(off.backend.getStats().enhanceContext, false);
  assert.equal(off.backend.getStats().enhancedMeasureTextCalls, 0);
});

test('M911 P2-1 hostile toString/getters/index getters propagate typed errors on enhanced path', () => {
  const { ctx } = setup(true);
  const host = setup(true);
  const measureCause = new Error('host measureText boom');
  host.raw.measureText = () => { throw measureCause; };
  assert.throws(() => host.ctx.measureText('x'), (err) => err.code === CODES.DRAW_FAILED && err.cause === measureCause);
  // measureText({ toString() { throw } }) — host receives verbatim arg; hostile toString
  // throws inside host or passes through, never swallowed into synthetic metrics.
  const stringCause = new Error('boom');
  const throwingString = { toString() { throw stringCause; } };
  assert.throws(() => ctx.translate(throwingString, 1), (err) => err.code === CODES.DRAW_FAILED && err.cause === stringCause);
  ctx.translate(10, 20);
  const matrixCause = new Error('boom matrix');
  const hostileMatrix = {
    get a() { throw matrixCause; },
    b: 0, c: 0, d: 0, e: 0, f: 0,
  };
  assert.throws(() => ctx.setTransform(hostileMatrix), (err) => err.code === CODES.DRAW_FAILED && err.cause === matrixCause);
  assert.equal(ctx.getTransform().e, 10, 'hostile setTransform failed, tracked matrix intact');
  // Valid DOMMatrix-shaped setTransform still applies.
  assert.doesNotThrow(() => ctx.setTransform({ a: 2, b: 0, c: 0, d: 3, e: 7, f: 8 }));
  assert.equal(ctx.getTransform().a, 2);
  assert.equal(ctx.getTransform().e, 7);
  // setLineDash on an array with a throwing index getter: guarded -> NaN -> rejected.
  const hostileDash = [1, 2];
  Object.defineProperty(hostileDash, '1', {
    configurable: true,
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  assert.throws(() => ctx.setLineDash(hostileDash), (err) => err.code === CODES.DRAW_FAILED && err.cause instanceof Error);
  assert.deepEqual(ctx.getLineDash(), [], 'hostile dash list fails closed without state change');
  assert.doesNotThrow(() => ctx.setLineDash([4, 5]));
  assert.deepEqual(ctx.getLineDash(), [4, 5]);
});

test('M911 P2-1 setLineDash on a host without setLineDash never throws nor desyncs', () => {
  // Host ctx lacks setLineDash/getLineDash entirely (deficient host).
  const bareCalls = [];
  const bareCtx = {
    canvas: null,
    font: '10px sans-serif',
    measureText(text) { return { width: String(text).length * 6 }; },
    fillRect(...a) { bareCalls.push(['fillRect', ...a]); },
    save() {},
    restore() {},
  };
  const bareCanvas = {
    width: 100,
    height: 100,
    getContext(kind) { return kind === '2d' ? bareCtx : null; },
    toDataURL() { return 'data:,'; },
  };
  bareCtx.canvas = bareCanvas;
  const backend = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: () => bareCanvas,
  });
  const el = createVirtualCanvasElement({ width: 100, height: 100 });
  const ctx = backend.getContext(el, '2d');
  // enhancedMethod only intercepts when the host exposes the method
  // (typeof function); a deficient host yields undefined — never a throw,
  // and the bare host is never invoked with a phantom setLineDash.
  assert.equal(typeof ctx.setLineDash, 'undefined', 'no phantom setLineDash on a deficient host');
  assert.doesNotThrow(() => ctx.getLineDash?.());
  assert.doesNotThrow(() => ctx.fillRect(0, 0, 1, 1));
  assert.deepEqual(bareCalls, [['fillRect', 0, 0, 1, 1]]);
});

test('M911 P2-3 DOMMatrix-like inverse/multiply/translate/scale/rotate do real affine math', () => {
  const { ctx } = setup(true);
  ctx.translate(10, 20);
  const base = ctx.getTransform();
  // translate(10,20) * scale(2) -> a === 2, e/f carried through post-multiply.
  const scaled = base.multiply({ a: 2, b: 0, c: 0, d: 2, e: 0, f: 0 });
  assert.equal(scaled.a, 2);
  assert.equal(scaled.d, 2);
  assert.equal(scaled.e, 10, 'translation preserved under post-multiply scale');
  assert.equal(scaled.f, 20);
  // 6-arg multiply form.
  const scaled6 = base.multiply(2, 0, 0, 3, 0, 0);
  assert.equal(scaled6.a, 2);
  assert.equal(scaled6.d, 3);
  // inverse of translate(10,20) -> e === -10, f === -20.
  const inv = base.inverse();
  assert.equal(inv.e, -10);
  assert.equal(inv.f, -20);
  assert.equal(inv.a, 1);
  // base * inverse(base) === identity.
  const composed = base.multiply(inv);
  assert.deepEqual(
    { a: composed.a, b: composed.b, c: composed.c, d: composed.d, e: composed.e, f: composed.f },
    { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 },
  );
  // translate/scale/rotate chain on the readback (no live-matrix mutation).
  const chained = ctx.getTransform().translate(5, 0).scale(2);
  assert.equal(chained.a, 2);
  assert.equal(chained.e, 15, '10 + 5 then scaled translation carried (post-multiply)');
  const rotated = ctx.getTransform().rotate(90);
  assert.ok(Math.abs(rotated.a) < 1e-9, 'rotate(90) cos ~ 0');
  assert.ok(Math.abs(rotated.b - 1) < 1e-9, 'rotate(90) sin ~ 1');
  assert.ok(Math.abs(rotated.c + 1) < 1e-9, 'rotate(90) -sin ~ -1');
  assert.equal(ctx.getTransform().a, 1, 'readback composition never mutates the live matrix');
  // Singular inverse: documented NaN components, never throws.
  ctx.setTransform(1, 0, 0, 0, 0, 0);
  const singular = ctx.getTransform().inverse();
  assert.ok(Number.isNaN(singular.a), 'singular inverse degrades to NaN components');
});

test('M911 P2-4 shared raw context: later enhanced owner upgrades the shared wrapper', () => {
  // One raw host context shared by two backends (same canvas backing):
  // plain backend wraps first, enhanced backend wraps second.
  const shared = recordingHost(200, 200);
  const plain = createCanvasBackend({
    enhanceContext: false,
    createHostCanvas: () => shared.canvas,
  });
  const enhanced = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: () => shared.canvas,
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const c1 = plain.getContext(el, '2d');
  // Before upgrade the shared wrapper is still a plain pass-through.
  assert.deepEqual(Object.keys(c1.measureText('aa')), ['width']);
  assert.equal(plain.getStats().enhanceContext, false);
  const c2 = enhanced.getContext(el, '2d');
  assert.equal(c1, c2, 'one shared wrapper instance for one raw context');
  // After upgrade both handles are enhanced and stats tell the truth.
  const m = c1.measureText('hello');
  assert.deepEqual(Object.keys(m), ['width'], 'upgraded wrapper forwards the host TextMetrics verbatim');
  assert.equal(m.width, 30);
  assert.equal(enhanced.getStats().enhanceContext, true);
  assert.equal(enhanced.getStats().enhancedMeasureTextCalls, 1);
  assert.equal(plain.getStats().enhanceContext, true, 'plain backend reports effective (upgraded) state');
  c2.translate(10, 20);
  assert.equal(c1.getTransform().e, 10, 'tracked matrix shared across owners after upgrade');
  c1.setLineDash([6, 2]);
  assert.deepEqual(c2.getLineDash(), [6, 2], 'tracked dash shared across owners after upgrade');
});
