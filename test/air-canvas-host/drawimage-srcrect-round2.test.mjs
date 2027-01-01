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

// M1016 round-2 review fixes (rev-m1016-k794 verdict fix-then-merge):
//  P1-1: readSourceSize measured width/height only, so <img>/<video> sources
//        mis-clipped (width != naturalWidth), naturalWidth-only sources
//        vanished, and a 0 intrinsic fell back to the layout width. The
//        source bounds are the INTRINSIC size: naturalWidth/naturalHeight,
//        then videoWidth/videoHeight, then width/height; a finite intrinsic
//        0 means broken/no-frame and must drop, only NaN falls through.
//  P1-2: the plain path resolved the source twice (pre-normalization loop,
//        then again inside normalizeDrawImageArgs via ownersResolveSource);
//        the second resolveDrawSourceForBackend pass can mint a host canvas,
//        so the measured object could differ from the forwarded one. The
//        plain path now resolves once and measures/forwards that exact value.
//  P2: seedEnhancedStateFromHost did not seed smoothing from a boolean host
//        imageSmoothingEnabled, so save() could snapshot true over a host
//        preset false and restore() would write true back over it.
function recordingHost(width = 200, height = 200, smoothingValue) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    font: '10px sans-serif',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    globalAlpha: 1,
    measureText(text) { calls.push(['measureText', text]); return { width: String(text).length * 6 }; },
    drawImage(...a) { calls.push(['drawImage', ...a]); },
    fillRect(...a) { calls.push(['fillRect', ...a]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
  };
  if (smoothingValue === undefined) {
    Object.defineProperty(ctx, 'imageSmoothingEnabled', {
      configurable: true,
      enumerable: true,
      get() { return this.__sm; },
      set(v) { this.__sm = v; },
    });
    ctx.__sm = undefined;
  } else {
    ctx.imageSmoothingEnabled = smoothingValue;
  }
  const canvas = {
    width,
    height,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:,'; },
  };
  ctx.canvas = canvas;
  return { canvas, ctx };
}

function setup(enhance, smoothingValue) {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: enhance === true,
    createHostCanvas: (w, h) => {
      const made = recordingHost(w, h, smoothingValue);
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].ctx, calls: hosts[0].ctx.calls };
}

function drawCalls(calls) {
  return calls.filter((c) => c[0] === 'drawImage');
}

// ---- P1-1: intrinsic-size measurement (both wrappers) ----

for (const enhance of [false, true]) {
  const tag = enhance ? 'enhanced' : 'plain';

  test(`M1016 ${tag}: width!=naturalWidth clips against naturalWidth (img source)`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 300, height: 300, naturalWidth: 100, naturalHeight: 80 };
    const before = drawCalls(calls).length;
    ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
    const list = drawCalls(calls);
    assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
    // Spec result against 100x80: [80,0,20,40 -> 10,10,20,40]. The round-1
    // width-only measurement forwarded the unclipped [80,0,40,40,...] rect.
    assert.deepEqual(list.at(-1).slice(1), [src, 80, 0, 20, 40, 10, 10, 20, 40]);
  });

  test(`M1016 ${tag}: naturalWidth-only source still draws the clipped portion`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { naturalWidth: 100, naturalHeight: 80 };
    const before = drawCalls(calls).length;
    ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
    const list = drawCalls(calls);
    assert.equal(list.length, before + 1, 'host drawImage fired (round-1 dropped it)');
    assert.deepEqual(list.at(-1).slice(1), [src, 80, 0, 20, 40, 10, 10, 20, 40]);
  });

  test(`M1016 ${tag}: videoWidth wins over the element width`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 640, height: 360, videoWidth: 100, videoHeight: 80 };
    const before = drawCalls(calls).length;
    ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
    const list = drawCalls(calls);
    assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
    assert.deepEqual(list.at(-1).slice(1), [src, 80, 0, 20, 40, 10, 10, 20, 40]);
  });

  test(`M1016 ${tag}: videoWidth-only source still draws the clipped portion`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { videoWidth: 100, videoHeight: 80 };
    const before = drawCalls(calls).length;
    ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
    const list = drawCalls(calls);
    assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
    assert.deepEqual(list.at(-1).slice(1), [src, 80, 0, 20, 40, 10, 10, 20, 40]);
  });

  test(`M1016 ${tag}: unloaded image (naturalWidth 0, width 300) drops without a host call`, () => {
    const { backend, el, ctx, calls } = setup(enhance);
    const src = { width: 300, height: 300, naturalWidth: 0, naturalHeight: 0 };
    const v0 = backend.getDirtyVersion(el);
    assert.doesNotThrow(() => ctx.drawImage(src, 0, 0, 40, 40, 10, 10, 40, 40));
    assert.deepEqual(drawCalls(calls), [], 'host never sees the broken-image draw');
    assert.equal(backend.getDirtyVersion(el), v0, 'dropped draw does not dirty');
  });

  test(`M1016 ${tag}: video with no frame (videoWidth 0, width 640) drops without a host call`, () => {
    const { backend, el, ctx, calls } = setup(enhance);
    const src = { width: 640, height: 360, videoWidth: 0, videoHeight: 0 };
    const v0 = backend.getDirtyVersion(el);
    assert.doesNotThrow(() => ctx.drawImage(src, 0, 0, 40, 40, 10, 10, 40, 40));
    assert.deepEqual(drawCalls(calls), [], 'host never sees the no-frame video draw');
    assert.equal(backend.getDirtyVersion(el), v0, 'dropped draw does not dirty');
  });

  test(`M1016 ${tag}: canvas-shaped source without natural/video fields still measures width/height`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const before = drawCalls(calls).length;
    ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
    const list = drawCalls(calls);
    assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
    assert.deepEqual(list.at(-1).slice(1), [src, 80, 0, 20, 40, 10, 10, 20, 40]);
  });
}

// ---- P1-2: resolve-once measurement (plain path) ----

test('M1016 plain: chained source resolves once — forwarded size == measured size', () => {
  const { backend, el, ctx, calls } = setup(false);
  // A foreign canvas-shaped source element with a _source chain. The plain
  // path's single resolveDrawSourceForBackend pass walks the chain and
  // mints a real host canvas via the geometry below; the forwarded value
  // must be that exact resolved host canvas, and the clipping must be
  // measured against ITS size (the factory canvas minted at 200x200 in
  // this harness is not the assertion — the minted canvas mirrors the
  // source element's attrs, see below).
  const inner = createVirtualCanvasElement({ width: 100, height: 80 });
  const src = { _source: inner };
  const before = drawCalls(calls).length;
  ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
  const list = drawCalls(calls);
  assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
  const got = list.at(-1).slice(1);
  // The host must receive the RESOLVED source (not the chained wrapper),
  // and the rect clipped against the resolved source's own size.
  assert.notEqual(got[0], src, 'chained wrapper is not forwarded');
  assert.equal(got[0].width, 100, 'forwarded source is the resolved host canvas');
  assert.equal(got[0].height, 80, 'forwarded source is the resolved host canvas');
  assert.deepEqual(got.slice(1), [80, 0, 20, 40, 10, 10, 20, 40],
    'clipping measured against the forwarded source size');
  void backend; void el;
});

test('M1016 plain: shared-raw two-owner wrap still resolves per-owner (no double mint)', () => {
  // Two backends over one factory canvas share the raw 2D context + wrapper.
  // A drawImage through the shared wrapper resolves the source through the
  // first owner's resolver exactly once per call in measure+forward: the
  // forwarded source identity must be the resolved host canvas, and an
  // overhanging rect must clip against that same object's size.
  const hosts = [];
  const factory = (w, h) => {
    const made = recordingHost(w, h);
    hosts.push(made);
    return made.canvas;
  };
  const b1 = createCanvasBackend({ createHostCanvas: factory });
  const b2 = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx1 = b1.getContext(el, '2d');
  b2.getContext(el, '2d'); // same element record in b2? distinct backend records share the raw ctx via the canvas
  const raw = hosts[0].ctx;
  const calls = raw.calls;
  const inner = createVirtualCanvasElement({ width: 100, height: 80 });
  const src = { _source: inner };
  const before = drawCalls(calls).length;
  ctx1.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
  const list = drawCalls(calls);
  assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
  const got = list.at(-1).slice(1);
  assert.equal(got[0].width, 100, 'forwarded source measured and forwarded are the same object');
  assert.deepEqual(got.slice(1), [80, 0, 20, 40, 10, 10, 20, 40]);
});

// ---- Enhanced path: measure == callEnhanced forwarding (regression pin) ----

test('M1016 enhanced: chained source resolves once — forwarded size == measured size', () => {
  const { ctx, calls } = setup(true);
  const inner = createVirtualCanvasElement({ width: 100, height: 80 });
  const src = { _source: inner };
  const before = drawCalls(calls).length;
  ctx.drawImage(src, 80, 0, 40, 40, 10, 10, 40, 40);
  const list = drawCalls(calls);
  assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
  const got = list.at(-1).slice(1);
  assert.notEqual(got[0], src, 'chained wrapper is not forwarded');
  assert.equal(got[0].width, 100, 'forwarded source is the resolved host canvas');
  assert.deepEqual(got.slice(1), [80, 0, 20, 40, 10, 10, 20, 40],
    'clipping measured against the forwarded source size');
});

// ---- P2: smoothing seed from a boolean host preset ----

test('M1016 enhanced: smoothing seeded from host preset false survives save/restore', () => {
  const { ctx, raw } = setup(true, false);
  assert.equal(raw.imageSmoothingEnabled, false, 'host preset is false');
  assert.equal(ctx.imageSmoothingEnabled, false, 'tracked value seeded from the host');
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  assert.equal(ctx.imageSmoothingEnabled, true);
  ctx.restore();
  assert.equal(ctx.imageSmoothingEnabled, false, 'restore rolls back to the seeded false');
  assert.equal(raw.imageSmoothingEnabled, false, 'restore wrote false back, not the default true');
});

test('M1016 enhanced: non-boolean host preset does not seed (tracked default true)', () => {
  const { ctx, raw } = setup(true, 'yes');
  assert.equal(raw.imageSmoothingEnabled, 'yes', 'host preset is a non-boolean string');
  assert.equal(ctx.imageSmoothingEnabled, true, 'non-boolean preset ignored, spec default tracked');
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.restore();
  assert.equal(ctx.imageSmoothingEnabled, true, 'restore rolls back to the tracked default');
});
