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

// M1048: globalAlpha validation per HTML Canvas spec — NaN, Infinity,
// < 0 and > 1 assignments are IGNORED (previous value retained, never
// clamped into a valid state, NaN never reaches a draw). Enhanced mode
// enforces it in the wrapper (tracked + forwarded only when valid);
// the plain pass-through is pinned separately in
// global-alpha-plain-passthrough.test.mjs.

function recordingHost() {
  const ctx = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    paints: [],
    fillRect() { this.paints.push({ alpha: this.globalAlpha, fill: this.fillStyle }); },
    stroke() { this.paints.push({ alpha: this.globalAlpha, stroke: this.strokeStyle }); },
  };
  const canvas = {
    width: 200,
    height: 200,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:,'; },
  };
  return { canvas, ctx };
}

function setup(enhance) {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: enhance === true,
    createHostCanvas: () => {
      const made = recordingHost();
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].ctx };
}

test('M1048 enhanced: invalid globalAlpha writes are ignored (previous retained, never clamped, NaN never forwarded)', () => {
  const { ctx, raw } = setup(true);
  const invalid = [NaN, Infinity, -Infinity, -0.1, -1, 1.5, 2, 100];
  for (const bad of invalid) {
    ctx.globalAlpha = 0.5;
    assert.equal(ctx.globalAlpha, 0.5);
    assert.doesNotThrow(() => { ctx.globalAlpha = bad; });
    assert.equal(ctx.globalAlpha, 0.5, `write ${String(bad)} ignored, previous 0.5 retained (not clamped)`);
    assert.equal(raw.globalAlpha, 0.5, `host never sees ${String(bad)}`);
    assert.ok(Number.isFinite(raw.globalAlpha), 'host alpha stays finite after invalid writes');
  }
  // Throwing coercions fail closed with typed errors; tracked and host alpha stay unchanged.
  const evil = { get valueOf() { throw new Error('boom'); } };
  assert.throws(
    () => { ctx.globalAlpha = evil; },
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.cause instanceof Error
      && err.cause.message === 'boom',
  );
  assert.equal(ctx.globalAlpha, 0.5);
  assert.equal(raw.globalAlpha, 0.5);
  assert.throws(
    () => { ctx.globalAlpha = Symbol('x'); },
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.cause instanceof TypeError,
  );
  assert.equal(ctx.globalAlpha, 0.5, 'Symbol coercion throws typed error, tracked alpha retained');
  assert.equal(raw.globalAlpha, 0.5);
  // A paint after the invalid storm still composites at exactly 0.5.
  ctx.fillStyle = 'rgba(255,90,110,0.35)';
  ctx.fillRect();
  assert.equal(raw.paints.length, 1);
  assert.equal(raw.paints[0].alpha, 0.5, 'draw sees the last VALID alpha, applied once');
  assert.ok(Math.abs(raw.paints[0].alpha * 0.35 - 0.175) < 1e-12);
});

test('M1048 enhanced: boundary values 0 and 1 are valid and forward verbatim', () => {
  const { ctx, raw } = setup(true);
  ctx.globalAlpha = 0;
  assert.equal(ctx.globalAlpha, 0);
  assert.equal(raw.globalAlpha, 0, '0 is a valid transparent paint, forwarded not dropped');
  ctx.globalAlpha = 1;
  assert.equal(ctx.globalAlpha, 1);
  assert.equal(raw.globalAlpha, 1);
  ctx.globalAlpha = 0.999999;
  assert.equal(raw.globalAlpha, 0.999999);
  ctx.globalAlpha = 1.000001; // just above 1: ignored, previous retained
  assert.equal(ctx.globalAlpha, 0.999999, '1.000001 ignored, not clamped to 1');
  assert.equal(raw.globalAlpha, 0.999999);
});

test('M1048 enhanced: string writes coerce per WebIDL double (Number), then the range rule applies', () => {
  const { ctx, raw } = setup(true);
  ctx.globalAlpha = '0.25';
  assert.equal(ctx.globalAlpha, 0.25, '"0.25" coerces to a valid 0.25');
  assert.equal(raw.globalAlpha, 0.25);
  ctx.globalAlpha = '2';
  assert.equal(ctx.globalAlpha, 0.25, '"2" coerces to 2, out of range, ignored');
  assert.equal(raw.globalAlpha, 0.25);
  ctx.globalAlpha = 'not-a-number';
  assert.equal(ctx.globalAlpha, 0.25, 'NaN coercion ignored');
  assert.equal(raw.globalAlpha, 0.25);
});

test('M1048 enhanced: invalid writes inside save/restore never pollute the snapshot', () => {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: () => {
      const made = recordingHost();
      // Stackless host: save/restore are state no-ops, so any host leak
      // of an invalid value would be visible after restore().
      made.ctx.save = function save() { this.paints.push({ op: 'save' }); };
      made.ctx.restore = function restore() { this.paints.push({ op: 'restore' }); };
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx = backend.getContext(el, '2d');
  const raw = hosts[0].ctx;
  ctx.globalAlpha = 0.7;
  ctx.save();
  ctx.globalAlpha = NaN;
  ctx.globalAlpha = 5;
  ctx.globalAlpha = -3;
  assert.equal(ctx.globalAlpha, 0.7, 'invalid writes inside the frame ignored');
  assert.equal(raw.globalAlpha, 0.7, 'host untouched by invalid writes');
  ctx.globalAlpha = 0.2;
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.7);
  assert.equal(raw.globalAlpha, 0.7, 'restore writes the validated pre-save alpha back, once');
  assert.ok(Number.isFinite(raw.globalAlpha), 'NaN never reaches the host through restore either');
});
