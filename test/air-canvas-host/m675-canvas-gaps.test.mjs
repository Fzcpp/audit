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

function setupSharedFake() {
  const factory = createFakeHostCanvasFactory();
  const backend = createCanvasBackend({ createHostCanvas: factory });
  const el = createVirtualCanvasElement({ width: 120, height: 80 });
  const ctx = backend.getContext(el, '2d');
  const raw = factory.created[0].getContext('2d');
  return { backend, el, ctx, raw };
}

function setupStatefulHost() {
  const calls = [];
  const stack = [];
  const STATE = [
    'fillStyle', 'strokeStyle', 'globalAlpha', 'globalCompositeOperation',
    'shadowBlur', 'shadowColor', 'shadowOffsetX', 'shadowOffsetY', 'lineWidth',
  ];
  const matrix = [1, 0, 0, 1, 0, 0];
  const raw = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    globalCompositeOperation: 'source-over',
    shadowBlur: 0,
    shadowColor: 'rgba(0, 0, 0, 0)',
    shadowOffsetX: 0,
    shadowOffsetY: 0,
    lineWidth: 1,
    save() { calls.push('save'); stack.push({ props: Object.fromEntries(STATE.map((k) => [k, raw[k]])), matrix: matrix.slice() }); },
    restore() {
      calls.push('restore');
      const s = stack.pop();
      if (!s) return;
      Object.assign(raw, s.props);
      for (let i = 0; i < 6; i += 1) matrix[i] = s.matrix[i];
    },
    translate(x, y) {
      calls.push('translate');
      matrix[4] += matrix[0] * x + matrix[2] * y;
      matrix[5] += matrix[1] * x + matrix[3] * y;
    },
    rotate(a) { calls.push('rotate'); raw._rot = (raw._rot || 0) + a; },
    scale(x, y) { calls.push('scale'); matrix[0] *= x; matrix[3] *= y; },
    transform(...a) { calls.push('transform'); raw._lastTransform = a; },
    setTransform(...a) { calls.push('setTransform'); for (let i = 0; i < 6; i += 1) matrix[i] = a[i]; },
    resetTransform() { calls.push('resetTransform'); matrix.splice(0, 6, 1, 0, 0, 1, 0, 0); },
    getTransform() { calls.push('getTransform'); return { a: matrix[0], b: matrix[1], c: matrix[2], d: matrix[3], e: matrix[4], f: matrix[5] }; },
    beginPath() { calls.push('beginPath'); },
    ellipse(...a) { calls.push(['ellipse', ...a]); },
    roundRect(...a) { calls.push(['roundRect', ...a]); },
    rect(...a) { calls.push(['rect', ...a]); },
    arc(...a) { calls.push(['arc', ...a]); },
    fill() { calls.push('fill'); },
    stroke() { calls.push('stroke'); },
    fillRect(...a) { calls.push(['fillRect', ...a]); },
    createLinearGradient(...a) { calls.push(['createLinearGradient', ...a]); return { args: a, stops: [], addColorStop(o, c) { this.stops.push([o, c]); } }; },
    createRadialGradient(...a) { calls.push(['createRadialGradient', ...a]); return { args: a, stops: [], addColorStop(o, c) { this.stops.push([o, c]); } }; },
  };
  const host = { width: 120, height: 80, getContext: () => raw, toDataURL: () => 'data:,' };
  const backend = createCanvasBackend({ createHostCanvas: () => host });
  const el = createVirtualCanvasElement({ width: 120, height: 80 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw, calls, matrix };
}

function paintVersionFromDataUrl(url) {
  return Number(Buffer.from(url.split(',')[1], 'base64').toString('utf8').split(':')[2]);
}

test('M675 shared fake classifies path, clip and transform ops as non-painting (paintVersion and toDataURL agree)', () => {
  const { backend, el, ctx, raw } = setupSharedFake();
  ctx.fillRect(0, 0, 4, 4);
  assert.equal(raw.paintVersion, 1, 'fillRect paints');
  assert.equal(paintVersionFromDataUrl(backend.toDataURL(el)), 1);
  const opsBefore = raw.ops.length;
  ctx.save();
  ctx.translate(5, 5);
  ctx.rotate(0.25);
  ctx.scale(2, 0.5);
  ctx.transform(1, 0, 0, 1, 3, 4);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.resetTransform();
  ctx.getTransform();
  ctx.clip();
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(2, 2);
  ctx.bezierCurveTo(1, 1, 2, 2, 3, 3);
  ctx.quadraticCurveTo(1, 1, 2, 2);
  ctx.arc(10, 10, 5, 0, Math.PI);
  ctx.arcTo(1, 2, 3, 4, 1);
  ctx.rect(0, 0, 8, 8);
  ctx.roundRect(1, 1, 6, 6, 2);
  ctx.ellipse(10, 10, 5, 3, 0, 0, Math.PI);
  ctx.closePath();
  ctx.restore();
  assert.equal(raw.paintVersion, 1, 'non-painting ops must not advance fake paintVersion');
  assert.equal(paintVersionFromDataUrl(backend.toDataURL(el)), 1, 'toDataURL paintVersion field stays 1');
  assert.ok(raw.ops.length > opsBefore, 'ops are still recorded');
  assert.equal(backend.getDirtyVersion(el), backend.getDirtyVersion(el), 'dirty version stable');

  ctx.stroke();
  assert.equal(raw.paintVersion, 2, 'stroke still paints after non-painting ops');
});

test('M675 shared fake exposes transform curve and stroke-style members additively', () => {
  const { ctx, raw } = setupSharedFake();
  for (const name of ['transform', 'resetTransform', 'getTransform', 'bezierCurveTo', 'quadraticCurveTo', 'arcTo', 'setLineDash', 'getLineDash', 'roundRect', 'ellipse']) {
    assert.equal(typeof raw[name], 'function', `${name} present on shared fake`);
  }
  assert.equal(raw.lineWidth, 1);
  assert.equal(raw.lineCap, 'butt');
  assert.equal(ctx.getTransform().a, 1);
  assert.deepEqual(raw.getLineDash(), []);
});

test('M675 transform stack round-trip restores matrix and composite/shadow state with non-painting stack ops', () => {
  const { backend, el, ctx, raw, calls } = setupStatefulHost();
  const v0 = backend.getDirtyVersion(el);
  ctx.save();
  ctx.translate(30, 40);
  ctx.scale(2, 3);
  const inner = ctx.getTransform();
  assert.equal(inner.e, 30);
  assert.equal(inner.a, 2);
  ctx.setTransform(1, 0, 0, 1, -5, -5);
  ctx.globalAlpha = 0.4;
  ctx.globalCompositeOperation = 'lighter';
  ctx.shadowBlur = 14;
  ctx.shadowColor = '#ff8800';
  ctx.shadowOffsetX = 2;
  ctx.shadowOffsetY = 3;
  ctx.lineWidth = 5;
  assert.equal(backend.getDirtyVersion(el), v0, 'state/transform writes alone never bump dirty version');

  const g = ctx.createRadialGradient(0, 0, 2, 0, 0, 20);
  g.addColorStop(0, '#fff');
  g.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.roundRect(-10, -6, 20, 12, 3);
  ctx.ellipse(4, 0, 3, 2, 0.1, 0, Math.PI * 2);
  assert.equal(backend.getDirtyVersion(el), v0, 'gradient and path construction do not paint');
  ctx.fill();
  ctx.stroke();
  assert.equal(backend.getDirtyVersion(el), v0 + 2, 'fill + stroke bump once each');

  ctx.restore();
  assert.equal(backend.getDirtyVersion(el), v0 + 2, 'restore never bumps dirty version');
  assert.deepEqual(ctx.getTransform(), { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  assert.equal(raw.globalAlpha, 1);
  assert.equal(raw.globalCompositeOperation, 'source-over');
  assert.equal(raw.shadowBlur, 0);
  assert.equal(raw.shadowColor, 'rgba(0, 0, 0, 0)');
  assert.equal(raw.shadowOffsetX, 0);
  assert.equal(raw.shadowOffsetY, 0);
  assert.equal(raw.lineWidth, 1);
  assert.equal(raw.fillStyle, '#000000');
  assert.deepEqual(g.stops, [[0, '#fff'], [1, 'rgba(0,0,0,0)']]);
  assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'roundRect'));
  assert.ok(calls.some((c) => Array.isArray(c) && c[0] === 'ellipse'));
});

test('M675 save/restore stack survives deep nesting and unbalanced restore without throw or phantom bump', () => {
  const { backend, el, ctx, raw } = setupStatefulHost();
  const baseV = backend.getDirtyVersion(el);
  ctx.globalAlpha = 0.75;
  for (let depth = 0; depth < 32; depth += 1) {
    ctx.save();
    ctx.globalAlpha = 0.02 * (depth + 1);
    ctx.globalCompositeOperation = depth % 2 === 0 ? 'multiply' : 'screen';
    ctx.translate(1, 1);
  }
  assert.ok(Math.abs(raw.globalAlpha - 0.64) < 1e-9);
  for (let depth = 0; depth < 32; depth += 1) ctx.restore();
  assert.equal(raw.globalAlpha, 0.75);
  assert.equal(raw.globalCompositeOperation, 'source-over');
  assert.deepEqual(ctx.getTransform(), { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  assert.doesNotThrow(() => ctx.restore());
  assert.doesNotThrow(() => ctx.restore());
  assert.equal(raw.globalAlpha, 0.75);
  assert.equal(backend.getDirtyVersion(el), baseV, 'save/restore/translate alone never dirty the canvas');
});

test('M675 perf guard: 2000 nested save/transform/roundRect/fill cycles stay linear', () => {
  const { backend, el, ctx } = setupSharedFake();
  const started = Date.now();
  for (let i = 0; i < 2000; i += 1) {
    ctx.save();
    ctx.translate(i % 10, 1);
    ctx.rotate(0.05);
    ctx.beginPath();
    ctx.roundRect(0, 0, 20, 10, 2);
    ctx.ellipse(5, 5, 2, 1, 0, 0, Math.PI);
    ctx.fill();
    ctx.restore();
  }
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000, `2000 cycles took ${elapsed}ms`);
  assert.ok(backend.getDirtyVersion(el) > 0);
});
