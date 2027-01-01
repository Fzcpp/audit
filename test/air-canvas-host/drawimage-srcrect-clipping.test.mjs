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

// M1016: WHATWG drawImage source-rectangle clipping. The backend used to
// forward 9-arg calls verbatim (plain wrapper) or only flip negative sizes
// (enhanced wrapper); neither clipped an overhanging source rect, so a
// mock/wx host received a rect still naming outside pixels (squashed
// sprites) and fully-outside rects reached the host at all. Both wrappers
// must now forward an already-normalized rect: source clipped to the image
// bounds, destination clipped in the same proportion (per axis, including
// opposite-sign flip directions), and fully-outside / zero-area / broken
// sources dropped without any host drawImage call.
function recordingHost(width = 200, height = 200) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    font: '10px sans-serif',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    imageSmoothingEnabled: true,
    measureText(text) { calls.push(['measureText', text]); return { width: String(text).length * 6 }; },
    drawImage(...a) { calls.push(['drawImage', ...a]); },
    fillRect(...a) { calls.push(['fillRect', ...a]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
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

function drawCalls(calls) {
  return calls.filter((c) => c[0] === 'drawImage');
}

function lastDraw(backendCtx, calls, ...args) {
  const before = drawCalls(calls).length;
  backendCtx.drawImage(...args);
  const list = drawCalls(calls);
  assert.equal(list.length, before + 1, 'host drawImage fired exactly once');
  return list.at(-1).slice(1);
}

for (const enhance of [false, true]) {
  const tag = enhance ? 'enhanced' : 'plain';

  test(`M1016 ${tag}: right-edge overhang clips source and destination proportionally`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    // sx=80, sw=40 overhangs the 100px-wide image by 20px: half retained.
    const got = lastDraw(ctx, calls, src, 80, 0, 40, 40, 10, 10, 40, 40);
    assert.deepEqual(got, [src, 80, 0, 20, 40, 10, 10, 20, 40]);
  });

  test(`M1016 ${tag}: left-edge overhang shifts destination, never squashes`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    // sx=-20, sw=40: left half is outside; retained half is source [0,20],
    // destination shifts to dx=10+20=30 with half width 20 (same proportion,
    // half of the sprite drawn at full scale — not the whole sprite squashed).
    const got = lastDraw(ctx, calls, src, -20, 0, 40, 40, 10, 10, 40, 40);
    assert.deepEqual(got, [src, 0, 0, 20, 40, 30, 10, 20, 40]);
  });

  test(`M1016 ${tag}: bottom overhang anchors destination top-left unchanged`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const got = lastDraw(ctx, calls, src, 0, 60, 40, 40, 10, 10, 40, 40);
    assert.deepEqual(got, [src, 0, 60, 40, 20, 10, 10, 40, 20]);
  });

  test(`M1016 ${tag}: top underflow shifts destination down proportionally`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const got = lastDraw(ctx, calls, src, 0, -10, 40, 40, 10, 10, 40, 40);
    assert.deepEqual(got, [src, 0, 0, 40, 30, 10, 20, 40, 30]);
  });

  test(`M1016 ${tag}: fully-outside source rects never reach the host`, () => {
    const { backend, el, ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const v0 = backend.getDirtyVersion(el);
    ctx.drawImage(src, 150, 0, 40, 40, 0, 0, 40, 40); // entirely right of image
    ctx.drawImage(src, -60, 0, 40, 40, 0, 0, 40, 40); // entirely left of image
    ctx.drawImage(src, 0, 120, 40, 40, 0, 0, 40, 40); // entirely below image
    ctx.drawImage(src, 100, 0, 10, 10, 0, 0, 10, 10); // starts exactly at right edge
    ctx.drawImage(src, -10, 0, 10, 10, 0, 0, 10, 10); // ends exactly at left edge
    assert.deepEqual(drawCalls(calls), [], 'host drawImage never called for outside sources');
    assert.equal(backend.getDirtyVersion(el), v0, 'dropped draws do not dirty');
  });

  test(`M1016 ${tag}: zero-area source (sw/sh 0) is dropped without a host call`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    ctx.drawImage(src, 0, 0, 0, 40, 0, 0, 40, 40);
    ctx.drawImage(src, 0, 0, 40, 0, 0, 0, 40, 40);
    assert.deepEqual(drawCalls(calls), []);
  });

  test(`M1016 ${tag}: broken source (unreadable size) draws nothing, never throws`, () => {
    const { ctx, calls } = setup(enhance);
    assert.doesNotThrow(() => ctx.drawImage({}, 0, 0, 10, 10, 0, 0, 10, 10));
    assert.doesNotThrow(() => ctx.drawImage({ width: 0, height: 10 }, 0, 0, 10, 10, 0, 0, 10, 10));
    assert.deepEqual(drawCalls(calls), [], 'host never sees a broken-source draw');
  });

  test(`M1016 ${tag}: in-bounds 9-arg forwards verbatim (sprite sub-rectangle)`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 256, height: 128 };
    const got = lastDraw(ctx, calls, src, 64, 32, 32, 32, 100, 100, 32, 32);
    assert.deepEqual(got, [src, 64, 32, 32, 32, 100, 100, 32, 32]);
  });

  test(`M1016 ${tag}: negative sw flips the source rectangle before clipping`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    // sx=60, sw=-40 covers source x in [20,60]; destination unchanged.
    const got = lastDraw(ctx, calls, src, 60, 0, -40, 40, 10, 10, 40, 40);
    assert.deepEqual(got, [src, 20, 0, 40, 40, 10, 10, 40, 40]);
  });

  test(`M1016 ${tag}: negative sw with right overhang clips in the retained direction`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    // sx=120, sw=-40 covers [80,120]: the overhang is on the source's
    // right (the interval start). Retained source [80,100] is the LAST
    // half traversed in the negative direction, so the destination's
    // left half is clipped and dx shifts 10 -> 30.
    const got = lastDraw(ctx, calls, src, 120, 0, -40, 40, 10, 10, 40, 40);
    assert.deepEqual(got, [src, 80, 0, 20, 40, 30, 10, 20, 40]);
  });

  test(`M1016 ${tag}: negative dw flips the destination rectangle`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const got = lastDraw(ctx, calls, src, 0, 0, 40, 40, 100, 50, -40, -40);
    assert.deepEqual(got, [src, 0, 0, 40, 40, 60, 10, 40, 40]);
  });

  test(`M1016 ${tag}: negative dw with left overhang keeps the destination's right edge`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    // Source left half outside (retained: source [0,20] at fraction
    // [0.5,1] of the traversal). Destination is flipped (dw<0) over
    // [10,50]: the traversed end of the destination (x=50, the dx edge)
    // maps the untouched source right edge, and clipping the source head
    // keeps the destination's TRAVERSED end region — the retained half
    // lands at [10,30] anchored to the dx edge, not mirrored to [30,50].
    // (M911's positive-size assumption clipped the interval's left edge
    // instead; the spec clips in traversal proportion.)
    const got = lastDraw(ctx, calls, src, -20, 0, 40, 40, 50, 10, -40, 40);
    assert.deepEqual(got, [src, 0, 0, 20, 40, 10, 10, 20, 40]);
  });

  test(`M1016 ${tag}: negative sh/dh flip vertically`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const got = lastDraw(ctx, calls, src, 0, 60, 40, -40, 10, 50, 40, -40);
    assert.deepEqual(got, [src, 0, 20, 40, 40, 10, 10, 40, 40]);
  });

  test(`M1016 ${tag}: zero dw/dh forwarded verbatim (spec paints nothing, host decides)`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    const got = lastDraw(ctx, calls, src, 0, 0, 40, 40, 7, 7, 0, 40);
    assert.deepEqual(got, [src, 0, 0, 40, 40, 7, 7, 0, 40]);
  });

  test(`M1016 ${tag}: 3-arg and 5-arg overloads forward untouched`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    assert.deepEqual(lastDraw(ctx, calls, src, 1, 2), [src, 1, 2]);
    assert.deepEqual(lastDraw(ctx, calls, src, 3, 4, 50, 60), [src, 3, 4, 50, 60]);
  });

  test(`M1016 ${tag}: non-finite numbers forward verbatim (host owns the no-op)`, () => {
    const { ctx, calls } = setup(enhance);
    const src = { width: 100, height: 80 };
    assert.doesNotThrow(() => ctx.drawImage(src, NaN, 0, 10, 10, 0, 0, 10, 10));
    const list = drawCalls(calls);
    assert.equal(list.length, 1);
    assert.ok(Number.isNaN(list.at(-1)[2]), 'NaN sx forwarded to the host untouched');
  });

  test(`M1016 ${tag}: __raw-wrapped source is measured through the wrapper, forwarded unwrapped`, () => {
    const { ctx, calls } = setup(enhance);
    const raw = { width: 100, height: 80 };
    const got = lastDraw(ctx, calls, { __raw: raw }, 80, 0, 40, 40, 10, 10, 40, 40);
    assert.equal(got[0], raw, 'host receives the unwrapped raw source');
    assert.deepEqual(got.slice(1), [80, 0, 20, 40, 10, 10, 20, 40]);
  });
}
