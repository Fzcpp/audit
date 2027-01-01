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

// M1048: plain wrapper (enhanceContext off — the boot default today,
// boot.mjs never sets it) is a pure pass-through for alpha state:
// writes reach the host verbatim, readbacks answer the host, and
// restore() is the host's own pop. Therefore alpha composition
// (globalAlpha x colorAlpha, once) happens exactly once at the host
// for stroking/filling — pinned by global-alpha-rgba-once.test.mjs.
// These rows pin the two places where a spec-IGNORING host diverges
// from spec, so the divergence is documented behavior, not a silent
// backend rewrite:
//   1. invalid writes (NaN / > 1 / < 0) are stored raw by such a host
//      (the plain wrapper does not clamp or ignore them);
//   2. a stackless host (save/restore no-ops) keeps the post-save alpha
//      after restore().
// A spec-fidelity host (real stack + spec ignore) shows spec behavior
// through the same plain wrapper — also pinned below.

function specHost({ withStack = true, specIgnore = true } = {}) {
  const stack = [];
  let alpha = 1;
  const ctx = {
    fillStyle: '#000000',
    strokeStyle: '#000000',
    paintLog: [],
    get globalAlpha() { return alpha; },
    set globalAlpha(v) {
      if (specIgnore) {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1) return; // HTML spec: ignore
        alpha = n;
      } else {
        alpha = v; // raw store: host-fidelity divergence, pinned as-is
      }
    },
    save() {
      stack.push({ a: alpha });
      this.paintLog.push(['save']);
    },
    restore() {
      const p = stack.pop();
      if (p) alpha = p.a;
      this.paintLog.push(['restore']);
    },
    fillRect() { this.paintLog.push(['fillRect', alpha]); },
  };
  if (!withStack) {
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

test('M1048 plain + spec-fidelity host: valid alpha forwards verbatim; invalid writes are the host spec-ignore (previous retained)', () => {
  const { ctx, raw } = setup(false, { withStack: true, specIgnore: true });
  ctx.globalAlpha = 0.5;
  assert.equal(ctx.globalAlpha, 0.5, 'plain readback answers the host');
  assert.equal(raw.globalAlpha, 0.5);
  ctx.globalAlpha = 2;
  assert.equal(ctx.globalAlpha, 0.5, 'spec host ignores > 1; plain wrapper adds no clamp of its own');
  ctx.globalAlpha = NaN;
  assert.equal(ctx.globalAlpha, 0.5, 'spec host ignores NaN');
  assert.ok(Number.isFinite(raw.globalAlpha));
  ctx.fillStyle = 'rgba(255,90,110,0.35)';
  ctx.fillRect();
  assert.deepEqual(raw.paintLog, [['fillRect', 0.5]], 'paint composites 0.5 x 0.35 once at the host');
});

test('M1048 plain + spec host: save/restore alpha rollback is the host pop (pass-through, no wrapper state)', () => {
  const { ctx, raw } = setup(false, { withStack: true, specIgnore: true });
  ctx.globalAlpha = 0.7;
  ctx.save();
  ctx.globalAlpha = 0.2;
  assert.equal(raw.globalAlpha, 0.2);
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.7, 'host pop restores the pre-save alpha');
  assert.equal(raw.globalAlpha, 0.7);
});

test('M1048 plain + raw-store host: invalid writes reach the host verbatim (documented host-fidelity divergence)', () => {
  const { ctx, raw } = setup(false, { withStack: true, specIgnore: false });
  ctx.globalAlpha = 0.5;
  assert.equal(raw.globalAlpha, 0.5);
  ctx.globalAlpha = 2;
  assert.equal(ctx.globalAlpha, 2, 'plain wrapper stores raw writes verbatim — the spec-ignore belongs to the host');
  assert.equal(raw.globalAlpha, 2);
  ctx.globalAlpha = NaN;
  assert.ok(Number.isNaN(ctx.globalAlpha), 'NaN stored raw by a non-spec host through the plain wrapper');
});

test('M1048 plain + stackless host: restore() does not roll alpha back (documented divergence; enhanced write-back is the fix)', () => {
  const { ctx, raw } = setup(false, { withStack: false, specIgnore: true });
  ctx.globalAlpha = 0.7;
  ctx.save();
  ctx.globalAlpha = 0.2;
  ctx.restore();
  assert.equal(ctx.globalAlpha, 0.2, 'stackless host keeps the post-save alpha (plain pass-through)');
  assert.equal(raw.globalAlpha, 0.2);
  // Contrast: the same sequence through enhanceContext rolls both back
  // (pinned in global-alpha-restore.test.mjs). The boot path today runs
  // the plain wrapper, so a stackless host there would keep 0.2 — this
  // row is the evidence record for that follow-up, not a silent fix.
});
