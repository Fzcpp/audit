import test from 'node:test';
import assert from 'node:assert/strict';
import { createCanvasBackend } from '../../src/air-canvas-host/canvas-backend.mjs';
import { createVirtualCanvasElement } from './helpers.mjs';

// M1016: imageSmoothingEnabled passthrough. The plain wrapper forwards it
// natively; the enhanced wrapper tracks the boolean (spec default true),
// save/restores it, and lets a boolean host value win on readback while
// non-boolean host values fall back to the tracked value. Writes are
// Boolean()-coerced per WebIDL and forwarded to the host verbatim-coerced.
function smoothingHost(width = 100, height = 100, smoothingValue) {
  const calls = [];
  const ctx = {
    canvas: null,
    calls,
    font: '10px sans-serif',
    globalAlpha: 1,
    fillRect(...a) { calls.push(['fillRect', ...a]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
  };
  if (smoothingValue !== undefined) ctx.imageSmoothingEnabled = smoothingValue;
  Object.defineProperty(ctx, 'imageSmoothingEnabled', {
    configurable: true,
    enumerable: true,
    get() { return this.__sm; },
    set(v) { this.__sm = v; },
  });
  ctx.__sm = smoothingValue;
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
      const made = smoothingHost(w, h, smoothingValue);
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 100, height: 100 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].ctx };
}

for (const enhance of [false, true]) {
  const tag = enhance ? 'enhanced' : 'plain';

  test(`M1016 ${tag}: imageSmoothingEnabled write/readback round-trip`, () => {
    const { ctx, raw } = setup(enhance, true);
    assert.equal(ctx.imageSmoothingEnabled, true);
    ctx.imageSmoothingEnabled = false;
    assert.equal(ctx.imageSmoothingEnabled, false, 'wrapper reads back the written value');
    assert.equal(raw.imageSmoothingEnabled, false, 'host received the write');
    ctx.imageSmoothingEnabled = true;
    assert.equal(ctx.imageSmoothingEnabled, true);
    assert.equal(raw.imageSmoothingEnabled, true);
  });
}

test('M1016 enhanced: imageSmoothingEnabled defaults true when the host omits it', () => {
  const { ctx, raw } = setup(true, undefined);
  assert.equal(raw.imageSmoothingEnabled, undefined, 'host genuinely lacks the property');
  assert.equal(ctx.imageSmoothingEnabled, true, 'spec default true is tracked');
  ctx.imageSmoothingEnabled = false;
  assert.equal(ctx.imageSmoothingEnabled, false);
  assert.equal(raw.imageSmoothingEnabled, false, 'write still forwards to the host');
});

test('M1016 enhanced: non-boolean host values fall back to the tracked value', () => {
  const { ctx, raw } = setup(true, 'yes');
  assert.equal(ctx.imageSmoothingEnabled, true, 'string host value ignored, tracked default wins');
  ctx.imageSmoothingEnabled = false;
  assert.equal(ctx.imageSmoothingEnabled, false, 'boolean write tracked');
  assert.equal(raw.imageSmoothingEnabled, false, 'boolean write forwarded');
});

test('M1016 enhanced: imageSmoothingEnabled is save/restore tracked', () => {
  const { ctx, raw } = setup(true, true);
  ctx.imageSmoothingEnabled = false;
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  assert.equal(ctx.imageSmoothingEnabled, true);
  ctx.restore();
  assert.equal(ctx.imageSmoothingEnabled, false, 'restore rolls back the tracked value');
  assert.equal(raw.imageSmoothingEnabled, false, 'restore writes the value back to the host');
});

test('M1016 enhanced: imageSmoothingEnabled writes Boolean-coerce (WebIDL boolean)', () => {
  const { ctx, raw } = setup(true, true);
  ctx.imageSmoothingEnabled = 0;
  assert.equal(ctx.imageSmoothingEnabled, false);
  assert.equal(raw.imageSmoothingEnabled, false);
  ctx.imageSmoothingEnabled = 1;
  assert.equal(ctx.imageSmoothingEnabled, true);
  ctx.imageSmoothingEnabled = undefined;
  assert.equal(ctx.imageSmoothingEnabled, false, 'undefined coerces to false per WebIDL');
  assert.equal(raw.imageSmoothingEnabled, false);
});
