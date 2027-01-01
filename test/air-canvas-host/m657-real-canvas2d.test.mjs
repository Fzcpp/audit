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
import { createFakeHostCanvasFactory, createVirtualCanvasElement } from './helpers.mjs';

// M657: real brick-breaker Canvas2D sequences through the wrapped host context.
// brick src uses createLinearGradient (11) / createRadialGradient (8) fills,
// roundRect paths (5), globalAlpha (~30) inside save/restore (~66), and
// translate/rotate/scale; shadowBlur/shadowColor, ellipse and
// globalCompositeOperation have zero brick hits but are named in the mission,
// so they are pinned here as pass-through behavior. The stateful fake below
// actually restores drawing state on restore() (the shared helpers fake is
// stateless), mirroring a real host context's save/restore stack.

const STATE_PROPS = [
  'fillStyle', 'strokeStyle', 'globalAlpha', 'globalCompositeOperation',
  'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY', 'lineWidth', 'lineCap',
];

function statefulCanvas(width = 200, height = 200, opts = {}) {
  const calls = [];
  const stack = [];
  const gradKinds = new WeakMap();
  const snapshot = () => Object.fromEntries(STATE_PROPS.map((p) => [p, ctx[p]]));
  const makeGradient = (kind, args) => {
    const stops = [];
    const grad = { kind, args, stops, addColorStop(offset, color) { stops.push([offset, color]); } };
    gradKinds.set(grad, kind);
    return grad;
  };
  const ctx = {
    canvas: null,
    calls,
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineWidth: 1,
    lineCap: 'butt',
    save() { calls.push(['save']); stack.push(snapshot()); },
    restore() { calls.push(['restore']); const s = stack.pop(); if (s) Object.assign(ctx, s); },
    translate(...a) { calls.push(['translate', ...a]); },
    rotate(...a) { calls.push(['rotate', ...a]); },
    scale(...a) { calls.push(['scale', ...a]); },
    beginPath() { calls.push(['beginPath']); },
    closePath() { calls.push(['closePath']); },
    moveTo(...a) { calls.push(['moveTo', ...a]); },
    lineTo(...a) { calls.push(['lineTo', ...a]); },
    arc(...a) { calls.push(['arc', ...a]); },
    fill(...a) { calls.push(['fill', ...a]); },
    stroke(...a) { calls.push(['stroke', ...a]); },
    fillText(...a) { calls.push(['fillText', ...a]); },
    createLinearGradient(...a) { calls.push(['createLinearGradient', ...a]); return makeGradient('linear', a); },
    createRadialGradient(...a) { calls.push(['createRadialGradient', ...a]); return makeGradient('radial', a); },
    createConicGradient(...a) { calls.push(['createConicGradient', ...a]); return makeGradient('conic', a); },
  };
  if (!opts.missingRoundRect) ctx.roundRect = (...a) => { calls.push(['roundRect', ...a]); };
  if (!opts.missingEllipse) ctx.ellipse = (...a) => { calls.push(['ellipse', ...a]); };
  const canvas = {
    width,
    height,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:,'; },
  };
  ctx.canvas = canvas;
  return { canvas, ctx, calls, gradKinds };
}

function setup(opts = {}) {
  const hosts = [];
  const backend = createCanvasBackend({
    createHostCanvas: (w, h) => {
      const made = statefulCanvas(w, h, opts);
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const wrapped = backend.getContext(el, '2d');
  return { backend, el, ctx: wrapped, raw: hosts[0].ctx, calls: hosts[0].calls, gradKinds: hosts[0].gradKinds };
}

test('M657 brick body sequence: linear gradient + roundRect fill inside save/restore bumps once and restores state', () => {
  const { backend, el, ctx, raw, calls } = setup();
  ctx.fillStyle = '#112233';
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  ctx.globalAlpha = 0.34;
  const body = ctx.createLinearGradient(10, 10, 10, 30);
  body.addColorStop(0, '#ffffff');
  body.addColorStop(1, '#000000');
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.roundRect(10, 10, 100, 20, 4);
  ctx.fill();
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v0 + 1, 'only fill() paints in the whole sequence');
  assert.equal(raw.fillStyle, '#112233', 'host restore brings back the pre-save fillStyle');
  assert.equal(raw.globalAlpha, 1, 'host restore brings back the pre-save globalAlpha');
  assert.deepEqual(body.stops, [[0, '#ffffff'], [1, '#000000']], 'gradient stops recorded on the returned object');
  assert.deepEqual(body.args, [10, 10, 10, 30]);
  const rr = calls.find((c) => c[0] === 'roundRect');
  assert.deepEqual(rr.slice(1), [10, 10, 100, 20, 4], 'roundRect args forwarded verbatim');
});

test('M657 brick ball glow: radial gradient + arc fill, then translate/rotate/scale paint; transforms never bump', () => {
  const { backend, el, ctx, calls } = setup();
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  const glow = ctx.createRadialGradient(50, 60, 1, 50, 60, 30);
  glow.addColorStop(0, 'rgba(255,255,255,0.9)');
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(50, 60, 30, 0, Math.PI * 2);
  assert.equal(backend.getDirtyVersion(el), v0, 'gradient/path construction does not paint');
  ctx.fill();
  assert.equal(backend.getDirtyVersion(el), v0 + 1);
  ctx.translate(50, 60);
  ctx.rotate(0.3);
  ctx.scale(1.2, 0.9);
  assert.equal(backend.getDirtyVersion(el), v0 + 1, 'transforms inside save do not paint');
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(5, 5);
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v0 + 3, 'fill + fill + stroke bump exactly once each');
  assert.ok(calls.some((c) => c[0] === 'createRadialGradient'));
});

test('M657 brick trail: globalAlpha strokes inside save/restore; alpha reset by restore, per-stroke bumps', () => {
  const { backend, el, ctx, raw } = setup();
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  ctx.lineCap = 'round';
  for (let i = 0; i < 3; i += 1) {
    ctx.globalAlpha = 0.25 * (i + 1);
    ctx.strokeStyle = '#ff7a2f';
    ctx.lineWidth = 2 + i;
    ctx.beginPath();
    ctx.moveTo(i * 10, 0);
    ctx.lineTo(i * 10 + 5, 5);
    ctx.stroke();
  }
  assert.equal(backend.getDirtyVersion(el), v0 + 3, 'property writes between strokes do not add bumps');
  ctx.restore();
  assert.equal(raw.globalAlpha, 1, 'restore resets trail alpha');
  assert.equal(raw.lineCap, 'butt', 'restore resets lineCap set inside the block');
});

test('M657 capsule sequence: translate/rotate + roundRect fill/stroke + fillText under restored transforms', () => {
  const { backend, el, ctx, calls } = setup();
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  ctx.translate(80, 90);
  ctx.rotate(0.35);
  ctx.fillStyle = '#ffd166';
  ctx.beginPath();
  ctx.roundRect(-20, -10, 40, 20, 8);
  ctx.fill();
  ctx.beginPath();
  ctx.roundRect(-17, -8, 34, 3, 2);
  ctx.fill();
  ctx.fillStyle = '#071018';
  ctx.fillText('?', 0, 1);
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v0 + 3, 'fill + fill + fillText paint; transforms/paths do not');
  const rects = calls.filter((c) => c[0] === 'roundRect');
  assert.deepEqual(rects[0].slice(1), [-20, -10, 40, 20, 8]);
  assert.deepEqual(rects[1].slice(1), [-17, -8, 34, 3, 2]);
});

test('M657 shadow and composite state forward, paint once, and restore with the stack', () => {
  const { backend, el, ctx, raw } = setup();
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  ctx.shadowBlur = 12;
  ctx.shadowColor = '#123456';
  ctx.shadowOffsetX = 3;
  ctx.shadowOffsetY = -2;
  ctx.globalCompositeOperation = 'multiply';
  assert.equal(backend.getDirtyVersion(el), v0, 'shadow/composite writes alone never paint');
  ctx.fill();
  assert.equal(backend.getDirtyVersion(el), v0 + 1);
  ctx.restore();
  assert.equal(raw.shadowBlur, 0);
  assert.equal(raw.shadowColor, 'rgba(0, 0, 0, 0)');
  assert.equal(raw.shadowOffsetX, 0);
  assert.equal(raw.shadowOffsetY, 0);
  assert.equal(raw.globalCompositeOperation, 'source-over');
});

test('M657 ellipse is a non-painting path op; roundRect stays non-painting until fill', () => {
  const { backend, el, ctx, calls } = setup();
  const v0 = backend.getDirtyVersion(el);
  ctx.beginPath();
  ctx.ellipse(10, 10, 5, 3, 0.2, 0, Math.PI * 2);
  ctx.roundRect(0, 0, 20, 10, 3);
  assert.equal(backend.getDirtyVersion(el), v0, 'path construction never paints');
  ctx.fill();
  assert.equal(backend.getDirtyVersion(el), v0 + 1);
  assert.deepEqual(calls.find((c) => c[0] === 'ellipse').slice(1), [10, 10, 5, 3, 0.2, 0, Math.PI * 2]);
});

test('M657 conical gradient forwards like the other gradient kinds (non-painting)', () => {
  const { backend, el, ctx, calls } = setup();
  const v0 = backend.getDirtyVersion(el);
  const cone = ctx.createConicGradient(0.5, 10, 10);
  cone.addColorStop(0, 'red');
  ctx.fillStyle = cone;
  assert.equal(backend.getDirtyVersion(el), v0);
  assert.ok(calls.some((c) => c[0] === 'createConicGradient'));
});

test('M657 host missing roundRect: wrapper surface is undefined and the call throws TypeError (pins G2)', () => {
  const { ctx } = setup({ missingRoundRect: true });
  assert.equal(typeof ctx.roundRect, 'undefined', 'proxy does not synthesize host capabilities');
  assert.throws(() => ctx.roundRect(0, 0, 10, 10, 2), TypeError);
});

test('M657 unbalanced restore through the wrapper is a host no-op (no throw, no bump)', () => {
  const { backend, el, ctx, raw } = setup();
  const v0 = backend.getDirtyVersion(el);
  assert.doesNotThrow(() => ctx.restore());
  assert.equal(backend.getDirtyVersion(el), v0);
  assert.equal(raw.globalAlpha, 1);
});

test('M657 shared helpers fake now exposes the brick surface (roundRect/ellipse/radial/shadow)', () => {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 40, height: 40 });
  const ctx = backend.getContext(el, '2d');
  const raw = factory.created[0].getContext('2d');
  assert.equal(typeof raw.roundRect, 'function');
  assert.equal(typeof raw.ellipse, 'function');
  assert.equal(typeof raw.createRadialGradient, 'function');
  assert.equal(typeof raw.createConicGradient, 'function');
  assert.equal(raw.globalCompositeOperation, 'source-over');
  assert.equal(raw.shadowBlur, 0);
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  ctx.globalAlpha = 0.5;
  ctx.shadowBlur = 6;
  const glow = ctx.createRadialGradient(5, 5, 1, 5, 5, 9);
  glow.addColorStop(0, '#fff');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.roundRect(1, 2, 3, 4, 2);
  ctx.fill();
  ctx.ellipse(9, 9, 4, 2, 0, 0, Math.PI);
  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v0 + 1, 'only fill() paints through the shared fake');
  assert.deepEqual(glow.stops, [[0, '#fff']], 'shared-fake gradients record color stops');
  assert.equal(raw.globalCompositeOperation, 'source-over');
});

test('M657 perf guard: 1000 brick-like frames stay linear through the wrapper', () => {
  const { backend, el, ctx } = setup();
  const started = Date.now();
  for (let frame = 0; frame < 1000; frame += 1) {
    ctx.save();
    ctx.globalAlpha = 0.5;
    const g = frame % 2 === 0
      ? ctx.createLinearGradient(0, 0, 0, 20)
      : ctx.createRadialGradient(5, 5, 1, 5, 5, 20);
    g.addColorStop(0, '#ffffff');
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.roundRect(10, 10, 50, 14, 4);
    ctx.fill();
    ctx.restore();
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `1000 brick-like frames took ${elapsed}ms`);
  assert.ok(backend.getDirtyVersion(el) > 0);
});
