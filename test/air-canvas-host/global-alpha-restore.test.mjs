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

// M1048: globalAlpha save/restore host write-back (enhanced).
// Effective alpha is globalAlpha * colorAlpha applied ONCE by the host:
// fillStyle/strokeStyle forward verbatim and validated globalAlpha writes
// through unchanged. The restore() write-back (same pattern as the M980
// shadow / M1016 smoothing write-backs) keeps host and tracked alpha in
// sync even on hosts without a save stack — the count-door countdown
// ring paints per-frame inside save/restore, so a stale host alpha here
// is the M937 brighter-than-Chrome symptom. A spec-fidelity host (one
// with a real stack) pops the same value, so write-back is idempotent
// there; both rows are pinned below. The plain-wrapper rows live in
// global-alpha-plain-passthrough.test.mjs.

function specHost({ withStack = true } = {}) {
  const stack = [];
  const ctx = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    globalAlpha: 1,
    paintLog: [],
    save() {
      stack.push({ a: this.globalAlpha, f: this.fillStyle, s: this.strokeStyle });
      this.paintLog.push(['save']);
    },
    restore() {
      const p = stack.pop();
      if (p) {
        this.globalAlpha = p.a;
        this.fillStyle = p.f;
        this.strokeStyle = p.s;
      }
      this.paintLog.push(['restore']);
    },
    fillRect() { this.paintLog.push(['fillRect', this.globalAlpha, this.fillStyle]); },
    stroke() { this.paintLog.push(['stroke', this.globalAlpha, this.strokeStyle]); },
  };
  if (!withStack) {
    // A host without a save stack: save/restore are no-ops for state, so
    // only the wrapper's restore() write-back can roll the alpha back.
    ctx.save = function save() { this.paintLog.push(['save']); };
    ctx.restore = function restore() { this.paintLog.push(['restore']); };
  }
  const canvas = {
    width: 200,
    height: 200,
    getContext(kind) { return kind === '2d' ? ctx : null; },
    toDataURL() { return 'data:,'; },
  };
  return { canvas, ctx };
}

function setup(enhance, hostOpts) {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: enhance === true,
    createHostCanvas: () => {
      const made = specHost(hostOpts);
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx = backend.getContext(el, '2d');
  return { backend, el, ctx, raw: hosts[0].ctx };
}

for (const withStack of [false, true]) {
  const label = withStack ? 'spec-stack host' : 'stackless host';
  test(`M1048 enhanced restore() writes saved globalAlpha back to the ${label} (0.7 -> 0.2 -> 0.7)`, () => {
    const { ctx, raw } = setup(true, { withStack });
    ctx.globalAlpha = 0.7;
    assert.equal(raw.globalAlpha, 0.7, 'valid write forwards to the host once');
    ctx.save();
    ctx.globalAlpha = 0.2;
    assert.equal(ctx.globalAlpha, 0.2);
    assert.equal(raw.globalAlpha, 0.2);
    ctx.fillStyle = 'rgba(255,90,110,0.35)';
    ctx.fillRect();
    ctx.restore();
    assert.equal(ctx.globalAlpha, 0.7, 'tracked alpha rolls back');
    assert.equal(raw.globalAlpha, 0.7, 'host alpha rolls back (write-back on stackless hosts, pop on spec hosts)');
    ctx.fillRect();
    // The stackless host has no state stack, so its fillStyle stays the
    // verbatim rgba; the spec host's restore() pops fillStyle along with
    // the alpha (correct spec behavior, the host's own stack). Either
    // way the alpha seen by the paints is exactly 0.2 then 0.7, once.
    const expectedFill = withStack ? '#000000' : 'rgba(255,90,110,0.35)';
    assert.deepEqual(raw.paintLog, [
      ['save'],
      ['fillRect', 0.2, 'rgba(255,90,110,0.35)'],
      ['restore'],
      ['fillRect', 0.7, expectedFill],
    ], 'paints see exactly the validated alpha and verbatim color, once each');
    assert.equal(raw.fillStyle, expectedFill, 'rgba string never rewritten by alpha handling');
  });
}

test('M1048 enhanced restore() after an invalid write inside the frame still writes the pre-save alpha', () => {
  const { ctx, raw } = setup(true, { withStack: false });
  ctx.globalAlpha = 0.6;
  ctx.save();
  ctx.globalAlpha = 0.25;
  ctx.globalAlpha = NaN; // ignored: previous (0.25) retained, never reaches host
  assert.equal(ctx.globalAlpha, 0.25);
  assert.equal(raw.globalAlpha, 0.25);
  ctx.globalAlpha = 2; // ignored
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.6);
  assert.equal(raw.globalAlpha, 0.6, 'write-back is the validated pre-save value, once');
});

test('M1048 enhanced nested save/restore unwinds globalAlpha level by level on a stackless host', () => {
  const { ctx, raw } = setup(true, { withStack: false });
  ctx.globalAlpha = 0.1;
  ctx.save();
  ctx.globalAlpha = 0.4;
  ctx.save();
  ctx.globalAlpha = 0.9;
  assert.equal(raw.globalAlpha, 0.9);
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.4);
  assert.equal(raw.globalAlpha, 0.4, 'inner restore writes the middle alpha back');
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.1);
  assert.equal(raw.globalAlpha, 0.1, 'outer restore writes the base alpha back');
});

test('M1048 enhanced unbalanced restore() leaves alpha untouched (host counts it a no-op)', () => {
  const { ctx, raw } = setup(true, { withStack: false });
  ctx.globalAlpha = 0.33;
  ctx.restore(); // no matching save: tracked stack is empty, host is a no-op
  assert.equal(ctx.globalAlpha, 0.33);
  assert.equal(raw.globalAlpha, 0.33, 'no snapshot means no write-back');
});

test('M1048 enhanced globalAlpha write-back fails closed when the host alpha setter throws', () => {
  const hosts = [];
  const backend = createCanvasBackend({
    enhanceContext: true,
    createHostCanvas: () => {
      const made = specHost({ withStack: false });
      hosts.push(made);
      return made.canvas;
    },
  });
  const el = createVirtualCanvasElement({ width: 200, height: 200 });
  const ctx = backend.getContext(el, '2d');
  const raw = hosts[0].ctx;
  let refuseWrites = false;
  let hostAlpha = 1;
  Object.defineProperty(raw, 'globalAlpha', {
    configurable: true,
    get() { return hostAlpha; },
    set(v) {
      if (refuseWrites) throw new Error('host alpha setter refuses writes');
      hostAlpha = v;
    },
  });
  ctx.globalAlpha = 0.4;
  assert.equal(ctx.globalAlpha, 0.4);
  assert.equal(hostAlpha, 0.4);
  ctx.save();

  refuseWrites = true;
  assert.throws(
    () => { ctx.globalAlpha = 0.8; },
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.prop === 'globalAlpha'
      && err.cause instanceof Error
      && err.cause.message === 'host alpha setter refuses writes',
  );
  assert.equal(ctx.globalAlpha, 0.4, 'failed host write leaves tracked alpha unchanged');
  assert.equal(hostAlpha, 0.4, 'failed host write leaves host alpha unchanged');
  refuseWrites = false;
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.4);

  ctx.save();
  refuseWrites = false;
  ctx.globalAlpha = 0.8;
  refuseWrites = true;
  assert.throws(
    () => ctx.restore(),
    (err) => err.name === 'AirCanvasHostError'
      && err.code === CODES.DRAW_FAILED
      && err.message.includes('restore write-back failed')
      && (() => {
        for (let c = err.cause; c; c = c.cause) {
          if (c.message === 'host alpha setter refuses writes') return true;
        }
        return false;
      })(),
  );
  assert.equal(ctx.globalAlpha, 0.8, 'failed restore write-back commits no partial tracked alpha');
});
