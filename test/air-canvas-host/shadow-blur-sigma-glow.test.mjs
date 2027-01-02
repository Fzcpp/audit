// M980: Canvas 2D shadowBlur sigma glow rendering fidelity.
// The backend never synthesizes shadow draws — it forwards
// shadowBlur/shadowColor/shadowOffsetX/Y verbatim to the host 2D context,
// which draws the shadow behind the shape (source-over with the
// shadowColor alpha) per the HTML Canvas spec. The spec maps shadowBlur
// to a Gaussian standard deviation of shadowBlur / 2; downstream AIR
// consumers already speak that convention (air-composite/blur.mjs:
// sigma = blurPx / 2 into buildSeparableKernel(sigma, radius) with
// radiusCap = ceil(3 * sigma); air-render shaders: sigma = blurPx * 0.5).
// These tests pin the verbatim forwarding (no second /2, no missing /2),
// the exact rgba alpha preservation, the user-space offsets, and the
// M943 dirty accounting (active shadows fault 'full' so a sub-rect
// upload can never clip the 3*sigma halo).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createCanvasBackend,
  shadowBlurSigma,
  shadowHaloExtent,
  parseShadowColorAlpha,
} from '../../src/air-canvas-host/canvas-backend.mjs';
import { buildSeparableKernel } from '../../src/air-composite/blur.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createFakeHostCanvas, createVirtualCanvasElement } from './helpers.mjs';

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

function setup({ enhance = false, width = 120, height = 100 } = {}) {
  const backend = createCanvasBackend({
    enhanceContext: enhance,
    createHostCanvas: (w, h) => createFakeHostCanvas(w, h),
  });
  const el = createVirtualCanvasElement({ width, height });
  const ctx = backend.getContext(el, '2d');
  const host = backend.getHostCanvas(el);
  const raw = host.contexts2d[0];
  return { backend, el, ctx, host, raw };
}

test('M980 shadowBlurSigma is exactly shadowBlur / 2 (spec factor, no double /2)', () => {
  // HTML Canvas spec: "let sigma be shadowBlur / 2".
  assert.equal(shadowBlurSigma(20), 10);
  assert.equal(shadowBlurSigma(0), 0);
  assert.equal(shadowBlurSigma(7), 3.5);
  // Guard against the two failure modes: using shadowBlur as sigma (20)
  // would widen the halo 2x; applying /2 twice (5) would tighten it 2x.
  assert.notEqual(shadowBlurSigma(20) === 20, true);
  assert.notEqual(shadowBlurSigma(20) === 5, true);
  assert.equal(shadowBlurSigma(-4), 0, 'negative blur clamps to 0 sigma');
  assert.equal(shadowBlurSigma(NaN), 0);
  assert.equal(shadowBlurSigma(Infinity), 0);
  assert.equal(shadowBlurSigma('20'), 10, 'numeric strings coerce like WebIDL double');
  const sigmaCause = new Error('hostile sigma');
  assert.throws(
    () => shadowBlurSigma({ valueOf() { throw sigmaCause; } }),
    (err) => err.code === 'ERR_AIR_CANVAS_DRAW_FAILED' && err.cause === sigmaCause,
    'hostile valueOf fails closed with typed error',
  );
});

test('M980 shadowHaloExtent is 3 * sigma, matching the downstream kernel radius cap', () => {
  assert.equal(shadowHaloExtent(20), 30);
  assert.equal(shadowHaloExtent(20), 3 * shadowBlurSigma(20));
  assert.equal(shadowHaloExtent(0), 0);
  // Downstream convention (air-composite/blur.mjs + filter-exec.mjs):
  // sigma = blurPx / 2, radiusCap = min(cap, ceil(sigma * 3)). Feeding our
  // sigma into buildSeparableKernel must produce exactly that tap count.
  const sigma = shadowBlurSigma(20);
  const radiusCap = Math.ceil(sigma * 3);
  const kernel = buildSeparableKernel(sigma, radiusCap);
  assert.equal(kernel.length, 2 * radiusCap + 1);
  const sum = kernel.reduce((a, b) => a + b, 0);
  assert.ok(Math.abs(sum - 1) < 1e-12, 'kernel weights normalize to 1');
  assert.equal(kernel[radiusCap], Math.max(...kernel), 'center tap is the peak');
  assert.ok(Math.abs(kernel[0] - kernel[kernel.length - 1]) < 1e-15, 'kernel is symmetric');
});

test('M980 shadowBlur/shadowColor/offsets forward VERBATIM to the host (plain wrapper)', () => {
  const { ctx, raw } = setup();
  ctx.shadowBlur = 20;
  ctx.shadowColor = 'rgba(0, 255, 255, 0.35)';
  ctx.shadowOffsetX = 3;
  ctx.shadowOffsetY = -2;
  // Verbatim: the host applies sigma = shadowBlur / 2 itself. Halving here
  // would double-halve downstream (halo 2x too tight); leaving a premult
  // or forced alpha would change the source-over glow brightness.
  assert.equal(raw.shadowBlur, 20);
  assert.equal(raw.shadowColor, 'rgba(0, 255, 255, 0.35)');
  assert.equal(raw.shadowOffsetX, 3);
  assert.equal(raw.shadowOffsetY, -2);
  assert.equal(ctx.shadowBlur, 20);
  assert.equal(ctx.shadowColor, 'rgba(0, 255, 255, 0.35)');
});

test('M980 enhanced shadowBlur forwards verbatim (no /2 in the backend)', () => {
  const { ctx, raw } = setup({ enhance: true });
  ctx.shadowBlur = 20;
  assert.equal(raw.shadowBlur, 20, 'host receives shadowBlur=20; host/composite derives sigma=10');
  assert.equal(ctx.shadowBlur, 20);
  assert.equal(shadowBlurSigma(raw.shadowBlur), 10);
  ctx.shadowBlur = -2;
  assert.equal(ctx.shadowBlur, 20, 'negative shadowBlur ignored per spec (M911 rule retained)');
  assert.equal(raw.shadowBlur, 20);
});

test('M980 enhanced shadowColor preserves the rgba alpha exactly (never forced to 1)', () => {
  const { ctx, raw } = setup({ enhance: true });
  ctx.shadowBlur = 18;
  ctx.shadowColor = 'rgba(120, 240, 255, 0.35)';
  assert.equal(ctx.shadowColor, 'rgba(120, 240, 255, 0.35)');
  assert.equal(raw.shadowColor, 'rgba(120, 240, 255, 0.35)', 'alpha string forwarded verbatim');
  assert.equal(parseShadowColorAlpha(raw.shadowColor), Math.fround(0.35), 'alpha is the f32 kernel record, not overwritten to 1');
  ctx.shadowColor = '#78f0ffd9';
  assert.equal(raw.shadowColor, '#78f0ffd9');
  assert.equal(parseShadowColorAlpha(raw.shadowColor), Math.fround(0xd9 / 255));
  ctx.shadowColor = 'cyan';
  assert.equal(raw.shadowColor, 'cyan');
  assert.equal(parseShadowColorAlpha(raw.shadowColor), 1);
  ctx.shadowColor = 'transparent';
  assert.equal(raw.shadowColor, 'transparent');
  assert.equal(parseShadowColorAlpha(raw.shadowColor), 0);
});

test('M980 parseShadowColorAlpha covers rgba/hex/named forms and never throws', () => {
  assert.equal(parseShadowColorAlpha('rgba(0, 255, 255, 0.5)'), 0.5);
  assert.equal(parseShadowColorAlpha('rgba(0,255,255,50%)'), 0.5);
  assert.equal(parseShadowColorAlpha('rgb(0, 255, 255)'), 1);
  assert.equal(parseShadowColorAlpha('rgb(0 255 255 / 25%)'), 0.25);
  assert.equal(parseShadowColorAlpha('#0ff'), 1);
  assert.equal(parseShadowColorAlpha('#0ff8'), Math.fround(8 / 15));
  assert.equal(parseShadowColorAlpha('#00ffff'), 1);
  assert.equal(parseShadowColorAlpha('#00000000'), 0);
  assert.equal(parseShadowColorAlpha('transparent'), 0);
  assert.equal(parseShadowColorAlpha(''), 0);
  assert.equal(parseShadowColorAlpha('cyan'), 1);
  assert.ok(Number.isNaN(parseShadowColorAlpha('rgba(0,0)')), 'malformed rgba has no alpha verdict');
  assert.ok(Number.isNaN(parseShadowColorAlpha('!!!not-a-color')));
  assert.ok(Number.isNaN(parseShadowColorAlpha(null)));
  assert.ok(Number.isNaN(parseShadowColorAlpha(42)));
  assert.ok(Number.isNaN(parseShadowColorAlpha({ toString() { throw new Error('hostile'); } })));
  assert.ok(Number.isNaN(parseShadowColorAlpha(Symbol('x'))));
});

test('M980 enhanced invalid shadowColor writes are ignored, never thrown', () => {
  const { ctx, raw } = setup({ enhance: true });
  ctx.shadowColor = 'rgba(10, 20, 30, 0.4)';
  assert.equal(raw.shadowColor, 'rgba(10, 20, 30, 0.4)');
  ctx.shadowColor = 42;
  assert.equal(ctx.shadowColor, 'rgba(10, 20, 30, 0.4)', 'non-string write ignored');
  assert.equal(raw.shadowColor, 'rgba(10, 20, 30, 0.4)');
  ctx.shadowColor = { toString() { throw new Error('hostile'); } };
  assert.equal(ctx.shadowColor, 'rgba(10, 20, 30, 0.4)', 'non-string hostile object write ignored per CSSOM');
  const blurCause = new Error('hostile blur');
  assert.throws(
    () => { ctx.shadowBlur = { valueOf() { throw blurCause; } }; },
    (err) => err.code === 'ERR_AIR_CANVAS_DRAW_FAILED' && err.cause === blurCause,
    'hostile shadowBlur valueOf propagates typed error',
  );
  assert.equal(ctx.shadowBlur, 0, 'failed shadowBlur write leaves tracked value unchanged');
  assert.equal(raw.shadowBlur, 0);
});

test('M980 enhanced hsla() glow color forwards verbatim and reads back (P1 regression)', () => {
  const { ctx, raw } = setup({ enhance: true });
  // parseShadowColorAlpha does not classify hsl()/lab()/color() forms;
  // the alpha helper must not gate forwarding or these glow colors vanish.
  ctx.shadowColor = 'hsla(180, 100%, 50%, 0.35)';
  assert.equal(raw.shadowColor, 'hsla(180, 100%, 50%, 0.35)', 'host receives the hsla write verbatim');
  assert.equal(ctx.shadowColor, 'hsla(180, 100%, 50%, 0.35)');
  for (const color of [
    'lab(88% -45 -12 / 0.35)',
    'oklch(0.85 0.15 190 / 0.5)',
    'color(display-p3 0.2 0.9 1 / 0.35)',
  ]) {
    ctx.shadowColor = color;
    assert.equal(raw.shadowColor, color, `host receives ${color} verbatim`);
    assert.equal(ctx.shadowColor, color);
  }
});

test('M980 enhanced empty-string shadowColor write leaves the previous color untouched (P1 regression)', () => {
  const { ctx, raw } = setup({ enhance: true });
  ctx.shadowColor = 'rgba(10, 20, 30, 0.4)';
  assert.equal(raw.shadowColor, 'rgba(10, 20, 30, 0.4)');
  // CSSOM: an unparseable assignment is ignored — the previous color is
  // kept, tracked and host-side alike; '' must not become a valid write.
  ctx.shadowColor = '';
  assert.equal(ctx.shadowColor, 'rgba(10, 20, 30, 0.4)', 'empty write ignored, previous color kept');
  assert.equal(raw.shadowColor, 'rgba(10, 20, 30, 0.4)');
  ctx.shadowColor = null;
  ctx.shadowColor = undefined;
  ctx.shadowColor = ['cyan'];
  assert.equal(ctx.shadowColor, 'rgba(10, 20, 30, 0.4)', 'non-string writes ignored without throwing');
  assert.equal(raw.shadowColor, 'rgba(10, 20, 30, 0.4)');
});

test('M980 enhanced save/restore round-trips the full shadow quad incl. host write-back', () => {
  const { ctx, raw } = setup({ enhance: true });
  // The fake host has no real save stack, so only the M980 write-back can
  // restore the host-side shadow state — exactly the shared-wrapper /
  // stackless-host case the fix targets.
  ctx.shadowBlur = 20;
  ctx.shadowColor = 'rgba(0, 255, 255, 0.35)';
  ctx.shadowOffsetX = 4;
  ctx.shadowOffsetY = 5;
  ctx.save();
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  ctx.fillRect(10, 10, 20, 20);
  ctx.restore();
  assert.equal(ctx.shadowBlur, 20);
  assert.equal(ctx.shadowColor, 'rgba(0, 255, 255, 0.35)');
  assert.equal(ctx.shadowOffsetX, 4);
  assert.equal(ctx.shadowOffsetY, 5);
  assert.equal(raw.shadowBlur, 20, 'host shadow state restored by write-back');
  assert.equal(raw.shadowColor, 'rgba(0, 255, 255, 0.35)');
  assert.equal(raw.shadowOffsetX, 4);
  assert.equal(raw.shadowOffsetY, 5);
});

test('M980 shadow offsets forward in user space, unscaled by the current transform', () => {
  for (const enhance of [false, true]) {
    const { ctx, raw } = setup({ enhance });
    ctx.scale(2, 3);
    ctx.shadowOffsetX = 3;
    ctx.shadowOffsetY = -2;
    ctx.shadowBlur = 20;
    // Per spec the host applies offsets unaffected by CTM scale/rotation;
    // the backend must not pre-scale them (3 stays 3, never 6 / -6).
    assert.equal(raw.shadowOffsetX, 3, `enhance=${enhance}: offsetX verbatim under scale(2,3)`);
    assert.equal(raw.shadowOffsetY, -2, `enhance=${enhance}: offsetY verbatim under scale(2,3)`);
    assert.equal(raw.shadowBlur, 20);
    ctx.fillRect(10, 10, 10, 10);
  }
});

test('M980 active shadow faults the dirty rect full so sub-rect upload never clips the halo', () => {
  const { backend, el, ctx } = setup();
  backend.resetDirtyRects(el);
  ctx.shadowBlur = 20;
  ctx.shadowColor = 'rgba(0, 255, 255, 0.35)';
  ctx.shadowOffsetX = 4;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(40, 40, 10, 10);
  // 'full' covers every extent, in particular shape + offset + 3*sigma
  // (40-30 … 54+30), so the M943 sub-rect path can never clip the glow.
  const halo = shadowHaloExtent(20);
  assert.equal(halo, 30);
  assert.equal(backend.peekDirtyRect(el), 'full');
  // Text with an active shadow faults full too (glow extents unbounded).
  backend.resetDirtyRects(el);
  ctx.fillStyle = '#ffffff';
  ctx.fillText('HI', 40, 40);
  assert.equal(backend.peekDirtyRect(el), 'full');
});

test('M980 clearing the shadow (blur=0 + transparent) restores tight sub-rect dirty bounds', () => {
  const { backend, el, ctx, raw } = setup({ enhance: true });
  ctx.shadowBlur = 20;
  ctx.shadowColor = 'rgba(0, 255, 255, 0.35)';
  ctx.fillRect(40, 40, 10, 10);
  assert.equal(backend.peekDirtyRect(el), 'full');
  // Clearing must not corrupt subsequent shapes: dirty tracking returns
  // to the exact shape rect.
  ctx.shadowBlur = 0;
  ctx.shadowColor = 'transparent';
  ctx.shadowOffsetX = 0;
  ctx.shadowOffsetY = 0;
  assert.equal(raw.shadowBlur, 0);
  assert.equal(raw.shadowColor, 'transparent');
  backend.resetDirtyRects(el);
  ctx.fillStyle = '#00ff00';
  ctx.fillRect(10, 20, 30, 40);
  assert.deepEqual(backend.peekDirtyRect(el), { x: 10, y: 20, width: 30, height: 40 });
  // Clearing via blur=0 alone with the default transparent-black host
  // color behaves the same on the plain wrapper.
  const plain = setup();
  plain.ctx.shadowBlur = 12;
  plain.ctx.fillRect(2, 3, 5, 5);
  assert.equal(plain.backend.peekDirtyRect(plain.el), 'full');
  plain.ctx.shadowBlur = 0;
  plain.backend.resetDirtyRects(plain.el);
  plain.ctx.fillRect(7, 8, 6, 7);
  assert.deepEqual(plain.backend.peekDirtyRect(plain.el), { x: 7, y: 8, width: 6, height: 7 });
});

test('M980 hostile shadowColor getter on the host fails closed with typed DRAW_FAILED error and cause', () => {
  let stored = 'rgba(0, 255, 255, 0.35)';
  const rootCause = new Error('hostile getter');
  let throwOnRead = false;
  const rawCtx = {
    fillStyle: '#000000',
    globalAlpha: 1,
    lineWidth: 1,
    shadowBlur: 0,
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    globalCompositeOperation: 'source-over',
    font: '10px sans-serif',
    fillRect() {},
    fillText() {},
    save() {},
    restore() {},
  };
  Object.defineProperty(rawCtx, 'shadowColor', {
    configurable: true,
    get() { if (throwOnRead) throw rootCause; return stored; },
    set(v) { stored = v; },
  });
  const hostCanvas = {
    width: 80,
    height: 60,
    getContext(kind) { return kind === '2d' ? rawCtx : null; },
    toDataURL() { return 'data:,'; },
  };
  const backend = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: () => hostCanvas,
  });
  const el = createVirtualCanvasElement({ width: 80, height: 60 });
  const ctx = backend.getContext(el, '2d');
  assert.equal(ctx.shadowColor, 'rgba(0, 255, 255, 0.35)');
  throwOnRead = true;
  assert.throws(() => ctx.shadowColor, (err) => err.code === 'ERR_AIR_CANVAS_DRAW_FAILED' && err.cause === rootCause);
  assert.throws(() => ctx.fillRect(1, 1, 5, 5), (err) => err.code === 'ERR_AIR_CANVAS_DRAW_FAILED' && err.cause === rootCause);
  assert.equal(stored, 'rgba(0, 255, 255, 0.35)', 'no fallback state written');
});
