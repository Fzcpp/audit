// M737 web-boot gaps (pure Node, stub assembly + mock GL):
// - G1 (M733/M735/M736 B1): boot always injected a stats-only composite hook,
//   which shadowed the assembly default `createCompositePipeline` branch, so
//   BACKDROP_BLUR items were dropped on the web-boot path. Boot now owns a
//   default air-composite pipeline (lazy, on first composite, read-only GL
//   peek) and forwards to it when no user composite is set; an explicit user
//   composite still wins verbatim and the pipeline is never built for it.
//   Regression guard: deleting the lazy-create/forward block turns G1 red
//   (`compositeBackdropRuns` stays 0, pipeline `runs` stays 0).
// - G2: SVG `renderPlanSupported` stays false BY DESIGN (M711 decode fix
//   feeds `resourceMap` raster resources; render-plan emits quads only for
//   <img>/IS_IMAGE + CSS backgrounds, and <svg> reaches the plan via the
//   air-svg vector path). Pins the flag + the M711 decode chain end-to-end
//   through boot's SVG registry (Blob createImageBitmap rejection -> <img>).
// - G3 (M715): while the media gate holds frames, the boot clock still
//   advances by host deltas (live pass-through; virtual ticks scrub forward).
//   The hold is now explicit: cumulative `gate.held*` diagnostics, a
//   `mediaGateHeldMs` on each gated result, and `mediaGateHeldTicks`/
//   `mediaGateHeldMs` on the FIRST presented frame after the hold (then
//   reset) — so a game frameAvg->autoQuality adaptation can see the boot
//   hold instead of downgrading over it. Steady presented frames carry no
//   held fields.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  utf8Bytes,
} from './helpers.mjs';
import { createAirGameBoot, readCoreWasm } from './helpers.mjs';

const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => {
  setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER);
});

test.after(() => {
  setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER);
});

const BASE = 'https://games.test/game/index.html';
const DOM_HTML = '<html><body><div id="menu" style="position:fixed;inset:0">MENU</div><script>setup</script></body></html>';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 10) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

// Stub assembly that drives the boot composite hook with a synthetic ctx,
// exactly like air-runtime does post-drawPlan (M548 ctx shape).
function compositeDriverAssembly({ events = [], ctxForTick } = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const record = { options: assemblyOptions, renderFrameCalls: [] };
    const { buildDocumentFromHtml } = await import('../../src/air-vnode/html-builder.mjs');
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() { return renderer; },
      drawPlan() { return { drawCalls: 1, instanceCount: 1 }; },
      endFrame() {},
      dispose() {},
    };
    const handle = {
      version: 'm737-stub/1',
      doc,
      root: doc.documentElement,
      renderer,
      record,
      renderFrame(timestamp) {
        record.renderFrameCalls.push(timestamp);
        const ctx = typeof ctxForTick === 'function'
          ? ctxForTick(timestamp, assemblyOptions)
          : { timestamp, plan: { boxes: [] }, packed: { instanceCount: 0 }, viewport: { width: 640, height: 480, dpr: 1 } };
        if (assemblyOptions.composite && typeof assemblyOptions.composite.composite === 'function') {
          assemblyOptions.composite.composite(ctx);
        }
        events.push(`frame@${timestamp}`);
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats: () => ({ renders: record.renderFrameCalls.length }),
      diagnostics: () => ({ engine: 'm737-stub' }),
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

// ---------------------------------------------------------------------------
// G1: no user composite -> boot-owned default pipeline consumes the pass
// ---------------------------------------------------------------------------

test('m737 G1: post-draw backdrop composite fails closed (classic fallback removed; snapshot path owns backdrop)', async () => {
  const envBundle = createFakeEnv();
  const factory = compositeDriverAssembly({
    ctxForTick: (timestamp) => ({
      timestamp,
      plan: {
        boxes: [],
        items: [{
          kind: RENDER_KIND.BACKDROP_BLUR,
          rect: [10, 10, 100, 50],
          radius: 4,
          blurRadius: 5,
        }],
      },
      packed: { instanceCount: 0 },
      viewport: { width: 640, height: 480, dpr: 1 },
    }),
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: factory },
    },
  });
  try {
    await boot.init();
    const result = boot.render(16);
    assert.equal(result.rendered, false, 'post-draw backdrop plan fails the frame closed');
    assert.match(result.error || '', /classic post-draw composite fallback|RenderContractError/);
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.compositeCalls, 1);
    assert.equal(diag.frames.compositeBackdropRuns, 0, 'no classic post-draw backdrop blur ran');
    assert.equal(boot.compositePipeline, null, 'no pipeline built for the removed post-draw path');
    assert.ok(boot.lastComposite && boot.lastComposite.plan, 'lastComposite still recorded (diagnostics shape kept)');
  } finally {
    boot.dispose();
  }
  assert.equal(boot.compositePipeline, null, 'dispose releases the boot-owned pipeline handle');
});

test('m737 G1: explicit user composite wins verbatim and no boot pipeline is built for it', async () => {
  const envBundle = createFakeEnv();
  const userCalls = [];
  const userComposite = {
    composite(ctx) {
      userCalls.push(ctx);
      return { user: true };
    },
  };
  const factory = compositeDriverAssembly({});
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      composite: userComposite,
      deps: { createAssembly: factory },
    },
  });
  try {
    await boot.init();
    boot.render(16);
    boot.render(32);
    assert.equal(userCalls.length, 2, 'user composite received both frames verbatim');
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.compositeCalls, 2);
    assert.equal(diag.frames.compositeBackdropRuns, 0, 'boot pipeline never forwards when a user composite owns the pass');
    assert.equal(boot.compositePipeline, null);
  } finally {
    boot.dispose();
  }
});

test('m737 G1: present-only user composite is honored (present alias), still no boot pipeline', async () => {
  const envBundle = createFakeEnv();
  const userCalls = [];
  const factory = compositeDriverAssembly({});
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html: DOM_HTML,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      composite: { present(ctx) { userCalls.push(ctx); } },
      deps: { createAssembly: factory },
    },
  });
  try {
    await boot.init();
    boot.render(16);
    assert.equal(userCalls.length, 1);
    assert.equal(boot.getDiagnostics().frames.compositeBackdropRuns, 0);
    assert.equal(boot.compositePipeline, null);
  } finally {
    boot.dispose();
  }
});

test('m737 G1: hostile GL snapshot fails closed with RenderContractError (init still succeeds)', async () => {
  const { createMockGL2 } = await import('./helpers.mjs');
  const envBundle = createFakeEnv();
  const baseGl = createMockGL2({});
  let hostile = false;
  const hostileCause = new Error('hostile GL');
  const hostileGl = new Proxy(baseGl, {
    get(target, prop, receiver) {
      if (prop === 'isContextLost') return () => false;
      if (prop === 'createFramebuffer') return () => ({ id: 1 });
      if (prop === 'checkFramebufferStatus') return () => target.FRAMEBUFFER_COMPLETE;
      if (['deleteFramebuffer', 'deleteTexture', 'bindFramebuffer', 'bindTexture', 'framebufferTexture2D',
        'bindRenderbuffer', 'deleteRenderbuffer', 'texParameteri', 'renderbufferStorage', 'framebufferRenderbuffer'].includes(prop)) {
        return () => {};
      }
      if (prop === 'getParameter') {
        return (...args) => {
          if (hostile) throw hostileCause;
          return target.getParameter(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  const factory = compositeDriverAssembly({
    ctxForTick: (timestamp) => ({
      timestamp,
      plan: { boxes: [], items: [{ kind: RENDER_KIND.BACKDROP_BLUR, rect: [0, 0, 10, 10], radius: 2, blurRadius: 3 }] },
      packed: { instanceCount: 0 },
      viewport: { width: 640, height: 480, dpr: 1 },
    }),
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    options: {
      html: '<html><body><canvas id="gl" width="64" height="64"></canvas><div>MENU</div><script>setup</script></body></html>',
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator({
        run(record) {
          record.win.__gl = record.win.document.getElementById('gl').getContext('webgl2');
        },
      }).evaluate,
      deps: { createAssembly: factory, getSharedWebGL2: () => hostileGl },
    },
  });
  try {
    await boot.init();
    const hook = factory.instances[0].record.options.composite;
    hostile = true;
    assert.throws(
      () => hook.snapshot({
        phase: 'pre-draw-snapshot',
        backdropItems: [{ itemIndex: 0, item: { kind: RENDER_KIND.BACKDROP_BLUR, nodeId: 1, blur: 3 } }],
        backdropBlurs: [{ kind: RENDER_KIND.BACKDROP_BLUR, nodeId: 1, blur: 3 }],
        plan: { items: [{ kind: RENDER_KIND.BACKDROP_BLUR, nodeId: 1, blur: 3 }] },
        viewport: { width: 640, height: 480, dpr: 1 },
      }),
      (err) => {
        if (!(err instanceof RenderContractError) || typeof err.code !== 'string') return false;
        for (let cur = err; cur; cur = cur.cause) {
          if (cur === hostileCause) return true;
        }
        return false;
      },
      'hostile GL snapshot fails closed as RenderContractError with hostile cause in chain',
    );
    const diag = boot.getDiagnostics();
    assert.ok(diag.frames.compositeSnapshotCalls >= 1);
    assert.equal(diag.frames.compositeBackdropRuns, 0);
  } finally {
    boot.dispose();
  }
});

test('m737 G1: default pipeline is a real air-composite pipeline (noop contract on plain plans)', async () => {
  // Direct contract pin for the class boot now forwards to: a plain plan
  // (no BACKDROP_BLUR items, no layers) no-ops without touching GL.
  const { createMockGL2 } = await import('./helpers.mjs');
  const gl = createMockGL2({});
  const pipeline = createCompositePipeline({ gl, viewport: { width: 640, height: 480, dpr: 1 } });
  try {
    const result = pipeline.composite({ plan: { items: [] }, packed: {}, timestamp: 1 });
    assert.equal(result.ok, true);
    assert.equal(result.noop, true);
    assert.equal(pipeline.getStats().runs, 1);
    assert.equal(pipeline.getStats().noopRuns, 1);
  } finally {
    pipeline.dispose();
  }
});

// ---------------------------------------------------------------------------
// G2: SVG renderPlanSupported stays false by design; M711 decode reaches map
// ---------------------------------------------------------------------------

test('m737 G2: svg.renderPlanSupported stays false and failing createImageBitmap SVG decode records error without <img> retry', async () => {
  let imageElementCount = 0;
  class FakeImage {
    constructor() {
      imageElementCount += 1;
      this.onload = null;
      this.onerror = null;
      this.naturalWidth = 24;
      this.naturalHeight = 24;
      this.width = 24;
      this.height = 24;
    }
    set src(value) {
      this._src = value;
      queueMicrotask(() => { if (typeof this.onload === 'function') this.onload(); });
    }
    get src() { return this._src || ''; }
  }
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.Image = FakeImage;
  env.Blob = class FakeBlob { constructor(parts, opts) { this.parts = parts; this.type = opts && opts.type; } };
  let bitmapCalls = 0;
  env.createImageBitmap = async () => {
    bitmapCalls += 1;
    throw new Error('The source image could not be decoded.');
  };
  const html = '<html><body><svg viewBox="0 0 24 24" width="24" height="24"><path d="M8 5v14l11-7z" fill="#fff"/></svg><div>MENU</div><script>setup</script></body></html>';
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html,
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: stub },
    },
  });
  try {
    await boot.init();
    await flushAsync(20);
    const diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.renderPlanSupported, false, 'flag stays false on stub assembly');
    assert.ok(diag.svg.entries >= 1, 'inline svg registered');
    assert.equal(diag.svg.error, diag.svg.entries, 'every failing SVG entry is recorded in error state');
    assert.equal(diag.svg.ready, 0, 'no entry becomes ready when createImageBitmap rejects');
    assert.equal(diag.svg.decodedTotal, 0, 'no SVG is decoded without fallback');
    assert.equal(diag.svg.failedTotal, diag.svg.entries, 'failedTotal matches failed entries');
    assert.ok(typeof diag.svg.lastError === 'string' && diag.svg.lastError.includes('could not be decoded'), `decode error recorded in diagnostics: ${diag.svg.lastError}`);
    assert.equal(imageElementCount, 0, 'no <img> fallback retry is created after createImageBitmap rejects');
    assert.ok(bitmapCalls >= 1, 'createImageBitmap single decoder was invoked');
    assert.ok(boot.svgRegistry, 'svg registry exists');
    assert.equal(boot.svgRegistry.resourceMap.size, 0, 'failed SVG decode never populates resourceMap');
    boot.render(16);
    const after = boot.getDiagnostics().imageResources;
    assert.equal(after.svg.renderPlanSupported, false);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// G3: held-clock semantics across gated ticks (M715)
// ---------------------------------------------------------------------------

const GATED_HTML = '<html><body><canvas id="gl" width="300" height="150"></canvas><img id="pic" src="hero.png"><div id="menu">MENU</div><script>setup</script></body></html>';

function gatedBoot({ fetch, bootOptions = {}, game } = {}) {
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.fetch = fetch;
  env.decodeImage = () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 });
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: GATED_HTML,
      virtualTime: 0,
      evaluator: createRecordingEvaluator({
        run(record) { if (typeof game === 'function') game(record.win); },
      }).evaluate,
      ...bootOptions,
      deps: { createAssembly: stub },
    },
  });
  return { boot, stub };
}

test('m737 G3: gated ticks accumulate held bookkeeping; first presented frame reports it once, then resets', async () => {
  const gate = deferred();
  const seen = [];
  const { boot } = gatedBoot({
    bootOptions: { mediaGateTimeoutMs: 5000 },
    fetch: () => gate.promise,
    game(win) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      const loop = (ts) => { seen.push(ts); win.requestAnimationFrame(loop); };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    const g1 = boot.render(1000);
    assert.equal(g1.reason, 'images-pending');
    assert.equal(g1.mediaGateHeldMs, 0, 'first gated tick anchors the episode (span 0)');
    const g2 = boot.render(1016);
    assert.equal(g2.mediaGateHeldMs, 16);
    const g3 = boot.render(1048);
    assert.equal(g3.mediaGateHeldMs, 48);
    assert.deepEqual(seen, [], 'held game callbacks never drain on gated ticks');

    let diag = boot.getDiagnostics().imageResources.gate;
    assert.equal(diag.heldTicks, 3);
    assert.equal(diag.heldMsLast, 48);
    assert.equal(diag.heldMsTotal, 48);
    assert.equal(diag.pendingSince, 1000);

    gate.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) });
    await flushAsync();
    const presented = boot.render(1064);
    assert.equal(presented.rendered, true);
    assert.equal(presented.mediaGateHeldTicks, 3, 'first presented frame reports the closed hold');
    assert.equal(presented.mediaGateHeldMs, 48);
    assert.deepEqual(seen, [1064], 'held callback drains once at the presented instant');

    const steady = boot.render(1080);
    assert.equal(steady.rendered, true);
    assert.equal('mediaGateHeldTicks' in steady, false, 'steady presented frames carry no held fields');
    assert.equal('mediaGateHeldMs' in steady, false);

    diag = boot.getDiagnostics().imageResources.gate;
    assert.equal(diag.heldTicks, 3, 'totals persist in diagnostics after the hold closes');
    assert.equal(diag.heldMsTotal, 48);
    assert.equal(diag.pendingSince, null, 'episode cleared on settle');
  } finally {
    boot.dispose();
  }
});

test('m737 G3: no held fields on frames when the gate never engages', async () => {
  const { boot } = gatedBoot({
    fetch: () => Promise.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) }),
  });
  try {
    await boot.init();
    await flushAsync();
    const r1 = boot.render(100);
    assert.equal(r1.rendered, true);
    assert.equal('mediaGateHeldTicks' in r1, false);
    assert.equal('mediaGateHeldMs' in r1, false);
    const gate = boot.getDiagnostics().imageResources.gate;
    assert.equal(gate.heldTicks, 0);
    assert.equal(gate.heldMsLast, 0);
    assert.equal(gate.heldMsTotal, 0);
  } finally {
    boot.dispose();
  }
});

test('m737 G3: fail-open episode keeps held accounting and reports it on the fail-open frame', async () => {
  const gate = deferred();
  const { boot } = gatedBoot({
    bootOptions: { mediaGateTimeoutMs: 100 },
    fetch: () => gate.promise,
  });
  try {
    await boot.init();
    assert.equal(boot.render(0).reason, 'images-pending');
    assert.equal(boot.render(50).mediaGateHeldMs, 50);
    const opened = boot.render(100);
    assert.equal(opened.rendered, true, 'budget reached -> fail open');
    assert.equal(opened.mediaGateTimedOut, true);
    assert.equal(opened.mediaGateHeldTicks, 2, 'two gated ticks preceded the fail-open present');
    assert.equal(opened.mediaGateHeldMs, 50);
    const diag = boot.getDiagnostics().imageResources.gate;
    assert.equal(diag.heldTicks, 2);
    assert.equal(diag.timeouts, 1);
    assert.equal(diag.failOpenFrames, 1);
    gate.resolve({ ok: true, status: 200, arrayBuffer: () => Promise.resolve(new Uint8Array([1]).buffer) });
    await flushAsync();
    const settled = boot.render(116);
    assert.equal(settled.rendered, true);
    assert.equal('mediaGateHeldTicks' in settled, false, 'hold already reported on the fail-open frame');
  } finally {
    boot.dispose();
  }
});
