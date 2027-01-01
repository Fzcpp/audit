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

// M1048: globalAlpha * colorAlpha applied exactly ONCE (both modes).
// The host receives the verbatim rgba() color AND the validated
// globalAlpha, and composites the product a single time:
// rgba(...,0.35) at globalAlpha=0.5 reaches the host as 0.35 x 0.5 =
// 0.175. The backend must never also multiply the color string, square
// the alpha, force it to 1, or paint twice. The recording host below
// snapshots (globalAlpha, fillStyle, strokeStyle) at every paint, which
// is exactly what a spec host composites from.

function recordingHost() {
  const ctx = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    paints: [],
    fillRect() { this.paints.push({ op: 'fillRect', alpha: this.globalAlpha, fill: this.fillStyle }); },
    stroke() { this.paints.push({ op: 'stroke', alpha: this.globalAlpha, stroke: this.strokeStyle }); },
    fill() { this.paints.push({ op: 'fill', alpha: this.globalAlpha, fill: this.fillStyle }); },
    strokeRect() { this.paints.push({ op: 'strokeRect', alpha: this.globalAlpha, stroke: this.strokeStyle }); },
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

function colorAlphaOf(color) {
  const m = /^rgba\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\)$/.exec(color);
  return m ? Number(m[1]) : 1;
}

for (const enhance of [true, false]) {
  const mode = enhance ? 'enhanced' : 'plain';
  test(`M1048 ${mode}: rgba(...,0.35) at globalAlpha=0.5 reaches the host once (effective 0.175)`, () => {
    const { ctx, raw } = setup(enhance);
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = 'rgba(255,90,110,0.35)';
    ctx.strokeStyle = 'rgba(255,90,110,0.35)';
    ctx.fillRect(0, 0, 10, 10);
    ctx.stroke();
    assert.equal(raw.paints.length, 2, 'each paint reaches the host exactly once (no double-draw)');
    const [fill, stroke] = raw.paints;
    assert.equal(fill.fill, 'rgba(255,90,110,0.35)', 'fill color string verbatim — never pre-multiplied');
    assert.equal(stroke.stroke, 'rgba(255,90,110,0.35)', 'stroke color string verbatim — never pre-multiplied');
    assert.equal(fill.alpha, 0.5, 'host globalAlpha is the single validated value');
    assert.equal(stroke.alpha, 0.5);
    assert.ok(Math.abs(fill.alpha * colorAlphaOf(fill.fill) - 0.175) < 1e-12,
      'effective fill alpha = 0.5 x 0.35 = 0.175, applied once');
    assert.ok(Math.abs(stroke.alpha * colorAlphaOf(stroke.stroke) - 0.175) < 1e-12,
      'effective stroke alpha = 0.5 x 0.35 = 0.175, applied once');
  });

  test(`M1048 ${mode}: opaque color at globalAlpha=0.5 keeps color alpha 1 (effective 0.5, never forced to 1)`, () => {
    const { ctx, raw } = setup(enhance);
    ctx.globalAlpha = 0.5;
    ctx.fillStyle = '#ff5a6e';
    ctx.fillRect(0, 0, 10, 10);
    assert.equal(raw.paints.length, 1);
    assert.equal(raw.paints[0].fill, '#ff5a6e', 'hex color verbatim');
    assert.equal(raw.paints[0].alpha, 0.5, 'host alpha preserved, not forced to 1');
    assert.ok(Math.abs(raw.paints[0].alpha * 1 - 0.5) < 1e-12, 'effective alpha is 0.5 exactly once');
  });

  test(`M1048 ${mode}: globalAlpha=1 with rgba(...,0.35) stays 0.35 (no squaring, no forcing)`, () => {
    const { ctx, raw } = setup(enhance);
    ctx.globalAlpha = 1;
    ctx.fillStyle = 'rgba(255,90,110,0.35)';
    ctx.strokeStyle = 'rgba(255,90,110,0.35)';
    ctx.fillRect(0, 0, 10, 10);
    ctx.stroke();
    assert.equal(raw.paints.length, 2);
    for (const p of raw.paints) {
      const color = p.op === 'fillRect' ? p.fill : p.stroke;
      assert.equal(p.alpha, 1, 'host alpha is 1 exactly as written');
      assert.equal(color, 'rgba(255,90,110,0.35)', 'color string untouched');
      assert.ok(Math.abs(p.alpha * colorAlphaOf(color) - 0.35) < 1e-12, 'effective alpha 0.35, applied once');
    }
  });

  test(`M1048 ${mode}: globalAlpha=0 paints fully transparent without throwing (default-alpha path)`, () => {
    const { ctx, raw } = setup(enhance);
    ctx.globalAlpha = 0;
    ctx.fillStyle = 'rgba(255,90,110,0.35)';
    ctx.strokeStyle = 'rgba(255,90,110,0.35)';
    assert.doesNotThrow(() => {
      ctx.fillRect(0, 0, 10, 10);
      ctx.stroke();
    });
    assert.equal(raw.paints.length, 2, 'paints still reach the host (transparent result, no throw)');
    for (const p of raw.paints) {
      assert.equal(p.alpha, 0, 'host sees globalAlpha=0 verbatim');
      const color = p.op === 'fillRect' ? p.fill : p.stroke;
      assert.ok(p.alpha * colorAlphaOf(color) === 0, 'effective alpha is exactly 0');
    }
  });
}
