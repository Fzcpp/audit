// M717 air-web-boot remaining follow-ups after M683/M701/M711 (pure Node, stub assembly):
// - Media gate: a pending episode that starts BEFORE the first presented tick and only
//   settles afterwards must still fail open on its own budget (no gate row update may lose
//   the episode), and a fail-open episode must reset when a *different* source replaces
//   the stuck one (pending count never reaches zero between episodes).
// - Resize: a resize listener that emits a fresh viewport on every deferred-flush pass
//   exhausts MAX_DEFERRED_RESIZE_PASSES; the cap must be counted in diagnostics
//   (`resize.flushCapped`) instead of silently stranding the queued target.
// - SVG registry: an ensure() rejection with code STALE (entry invalidated while decoding)
//   or CAP_EXCEEDED is not a decode failure of the live entry; it must not pollute
//   `svg.lastError` / `svgFailedTotal` (pre-fix the stale message sat next to `error: 0`).
//   R2: cap-1 scan overflow pins `svgOptions.maxEntries` forwarding; scan-overflow CAP stays
//   in `registry.lastErrors` (boot svgDiagnostics never surfaces it — see report follow-up).
//   R3: a stubbed registry whose ensure() rejects CAP_EXCEEDED pins the boot handler skip.

import test from 'node:test';
import assert from 'node:assert/strict';


import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
  utf8Bytes,
} from './helpers.mjs';
import { createAirGameBoot, readCoreWasm } from './helpers.mjs';

const BASE = 'https://games.test/game/index.html';
const GL_HTML = '<html><body><canvas id="gl" width="300" height="150"></canvas><img id="pic" src="hero.png"><div id="menu" style="position:fixed;inset:0">MENU</div><script>setup</script></body></html>';
const CANVAS_HTML = '<html><body><canvas id="game" width="64" height="32"></canvas><script>watch</script></body></html>';

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function flushAsync(turns = 10) {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

function bytesResponse(bytes) {
  const copy = (bytes instanceof Uint8Array ? bytes : utf8Bytes(String(bytes))).slice();
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

function mediaGatedBoot({ html = GL_HTML, bootOptions = {}, fetch } = {}) {
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.fetch = fetch;
  env.decodeImage = () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 });
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html,
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      ...bootOptions,
      deps: { createAssembly: stub },
    },
  });
  return { boot, stub };
}

// ---------------------------------------------------------------------------
// Media gate: episode bookkeeping across pending-set changes
// ---------------------------------------------------------------------------

test('m717: gate episode survives a source swap with no zero-pending gap (fail-open resets for the new source)', async () => {
  const gates = { 'hero.png': deferred(), 'late.png': deferred() };
  const { boot } = mediaGatedBoot({
    bootOptions: { mediaGateTimeoutMs: 200 },
    fetch(url) {
      const name = String(url).split('/').pop();
      const gate = gates[name];
      return gate ? gate.promise : Promise.resolve(bytesResponse(new Uint8Array([1])));
    },
  });
  try {
    await boot.init();
    assert.equal(boot.render(16).reason, 'images-pending');
    const opened = boot.render(216);
    assert.equal(opened.rendered, true, 'first stuck source fails open at its budget');
    assert.equal(opened.mediaGateTimedOut, true);
    assert.equal(boot.getDiagnostics().imageResources.gate.timeouts, 1);

    // Swap the stuck source for a new never-settling one WITHOUT any tick observing
    // zero pending in between: the old load settles and the new load starts in the
    // same microtask turn. The fail-open latch belongs to the old source's episode;
    // the new source must gate again on a fresh budget instead of inheriting the latch.
    boot.doc.getElementById('pic').setAttribute('src', 'late.png');
    gates['hero.png'].resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();

    const firstNew = boot.render(232);
    assert.equal(firstNew.reason, 'images-pending', 'replacement source gates again (latch does not carry over)');
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.gate.pendingSince, 232, 'budget episode restarts at the first tick observing only the new source');
    assert.equal(diag.docImages.pending, 1);
    assert.equal(diag.docImages.pendingSources[0].src, 'late.png');

    assert.equal(boot.render(431).reason, 'images-pending', 'elapsed 199ms inside the fresh budget');
    const reopened = boot.render(432);
    assert.equal(reopened.rendered, true);
    assert.equal(reopened.mediaGateTimedOut, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timeouts, 2, 'second episode counts its own timeout');
  } finally {
    boot.dispose();
  }
});

test('m717: gate budget is measured from the first pending tick even when media settles before any tick', async () => {
  const gate = deferred();
  const { boot } = mediaGatedBoot({
    bootOptions: { mediaGateTimeoutMs: 100 },
    fetch: () => gate.promise,
  });
  try {
    await boot.init();
    // No tick while pending: the episode does not start yet, so the diagnostics gate
    // row must not claim an episode that render() never opened.
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.pendingSince, null);
    assert.equal(diag.gate.elapsedMs, 0);
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.docImages.pendingSources[0].startedAt, 0);
    assert.equal(diag.docImages.pendingSources[0].ageMs, 0);

    assert.equal(boot.render(16).reason, 'images-pending');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.pendingSince, 16);

    gate.resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.state, 'ready');
    assert.equal(diag.gate.pendingSince, null);
    assert.equal(diag.gate.timeouts, 0, 'settling inside the budget never times out');
    assert.equal(diag.gatedFrames, 1);
  } finally {
    boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// Resize flush cap diagnostics (M701 bound, pinned here as M717 G2)
// ---------------------------------------------------------------------------

function resizeBoot({ present, mode = 'webgl2' } = {}) {
  const harness = {
    resized: [],
    nestedRenderFrame: false,
    presentCalls: 0,
    renderFrameTimestamps: [],
  };
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.addEventListener('resize', () => {
        harness.resized.push([record.win.innerWidth, record.win.innerHeight, record.win.devicePixelRatio]);
        if (typeof harness.onResize === 'function') harness.onResize(record.win, harness.resized.length);
      });
    },
  });
  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl, width: 800, height: 600, dpr: 1 });
  let insideRenderFrame = false;
  const stubAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      if (insideRenderFrame) harness.nestedRenderFrame = true;
      insideRenderFrame = true;
      harness.renderFrameTimestamps.push(timestamp);
      try {
        handle.renderer.beginFrame({ timestamp });
        handle.renderer.drawPlan({ items: [], instances: new Float32Array(0), count: 0 }, {}, { timestamp });
        handle.renderer.endFrame({ timestamp });
        return { rendered: true };
      } finally {
        insideRenderFrame = false;
      }
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html: CANVAS_HTML,
      mode,
      notifyResizeOnInit: false,
      evaluator: evaluator.evaluate,
      present(ctx) {
        harness.presentCalls += 1;
        if (typeof present === 'function') present(ctx, harness, hostBundle, boot);
      },
      deps: { createAssembly: stubAssembly, createPresenter: createStubPresenterFactory() },
    },
  });
  return { boot, hostBundle, harness };
}

test('m717: a resize listener emitting a new viewport on every flush pass is capped and counted (flushCapped)', async () => {
  const t = resizeBoot({
    present(ctx, harness, hostBundle) {
      hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
    },
  });
  // Every virtual resize dispatch emits yet another, different host viewport, so the
  // deferred flush would loop forever without its bound.
  t.harness.onResize = (win, count) => {
    t.hostBundle.emitResize({ width: 400 + count * 10, height: 200 + count * 10, dpr: 1 });
  };
  try {
    await t.boot.init();
    const result = t.boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(t.harness.nestedRenderFrame, false, 'cap path never nests a frame');
    // 1 outer frame + MAX_DEFERRED_RESIZE_PASSES (8) flush passes, then the cap stops.
    assert.equal(t.harness.renderFrameTimestamps.length, 9);
    assert.equal(t.harness.resized.length, 8);
    const diag = t.boot.getDiagnostics().resize;
    assert.equal(diag.applied, 8);
    assert.equal(diag.flushCapped, 1, 'the exhausted flush is counted instead of silently stranded');
    assert.ok(diag.pending, 'the unapplied target stays visible in diagnostics after the cap');
    assert.equal(diag.pending.width, 400 + 8 * 10);
  } finally {
    t.boot.dispose();
  }
});

// ---------------------------------------------------------------------------
// SVG registry: STALE/CAP rejections are not decode failures
// ---------------------------------------------------------------------------

test('m717: STALE svg ensure rejection (entry invalidated mid-decode) does not pollute lastError/failedTotal', async () => {
  const gates = [];
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.createImageBitmap = () => {
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  };
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div id="host"></div></body></html>',
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: stub },
    },
  });
  try {
    await boot.init();
    const svg = boot.doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 10 10');
    const rect = boot.doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('width', '2');
    rect.setAttribute('height', '2');
    svg.appendChild(rect);
    boot.doc.getElementById('host').appendChild(svg);

    assert.equal(boot.render(16).reason, 'images-pending');
    assert.equal(gates.length, 1);

    // Mutate the still-decoding svg: the registry invalidates v1 and registers v2,
    // whose decode starts on the next refresh. The v1 ensure then rejects STALE.
    svg.setAttribute('viewBox', '0 0 20 20');
    assert.equal(boot.render(32).reason, 'images-pending');
    assert.equal(gates.length, 2, 'replacement entry decodes after invalidation');

    gates[0].resolve({ image: { id: 'first' }, width: 10, height: 10 });
    await flushAsync();
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.lastError, null, 'STALE rejection is not recorded as a decode failure');
    assert.equal(diag.svg.failedTotal, 0);
    assert.equal(diag.svg.error, 0);
    assert.equal(diag.svg.decodeInFlight, 1, 'only the live replacement entry is in flight');

    gates[1].resolve({ image: { id: 'second' }, width: 20, height: 20 });
    await flushAsync();
    assert.equal(boot.render(64).rendered, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.ready, 1);
    assert.equal(diag.svg.decodedTotal, 1, 'real decode counted once (stale settle is not a decode)');
    assert.equal(diag.svg.lastError, null);
    assert.equal(diag.svg.failedTotal, 0);
  } finally {
    boot.dispose();
  }
});

test('m717 r2: CAP_EXCEEDED scan overflow stays out of boot svg diagnostics (registry.lastErrors carries it)', async () => {
  // Review R1 P2-1 (scan-overflow half): at the registry default cap (256) an overflowing
  // node is never registered, so boot's ensure() is never called for it. Forwarding a small
  // cap via options.svgOptions.maxEntries=1 pins the reachable symptom end-to-end (the next
  // test pins the ensure()-rejection handler branch): registration is refused at scan
  // (registry.lastErrors carries CAP_EXCEEDED), no decode starts for svg2, no ensure rejection.
  const gates = [];
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.createImageBitmap = () => {
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  };
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div id="host"></div><div id="host2"></div></body></html>',
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      svgOptions: { maxEntries: 1 },
      coreWasm: readCoreWasm(),
      deps: { createAssembly: stub },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.svgRegistry.maxEntries, 1, 'svgOptions.maxEntries reaches the registry');
    const makeSvg = (w, h) => {
      const svg = boot.doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', `0 0 ${w} ${h}`);
      const rect = boot.doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('width', '2');
      rect.setAttribute('height', '2');
      svg.appendChild(rect);
      return svg;
    };
    const svg1 = makeSvg(10, 10);
    boot.doc.getElementById('host').appendChild(svg1);
    assert.equal(boot.render(16).reason, 'images-pending');
    assert.equal(gates.length, 1, 'first svg decode in flight (pending at cap)');

    // Second svg overflows the cap while the first is still pending: registration is
    // refused at scan (registry.lastErrors carries CAP); no decode starts and no
    // ensure() rejection occurs — reconcile refuses registration before any ensure.
    const svg2 = makeSvg(6, 6);
    boot.doc.getElementById('host2').appendChild(svg2);
    assert.equal(boot.render(32).reason, 'images-pending');
    await flushAsync();
    assert.equal(gates.length, 1, 'scan overflow starts no decode for svg2');
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.lastError, null, 'scan-overflow CAP is not a decode failure');
    assert.equal(diag.svg.failedTotal, 0);
    assert.equal(diag.svg.error, 0);
    assert.equal(diag.svg.entries, 1, 'only the first svg is registered at cap 1');
    assert.equal(boot.svgRegistry.lastErrors.length > 0, true);
    assert.equal(boot.svgRegistry.lastErrors.some((item) => item.error && item.error.code === 'CAP_EXCEEDED'), true,
      'scan-overflow CAP is surfaced by the registry, not in boot svg diagnostics');

    gates[0].resolve({ image: { id: 'first' }, width: 10, height: 10 });
    await flushAsync();
    assert.equal(boot.render(64).rendered, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.ready, 1);
    assert.equal(diag.svg.decodedTotal, 1);
    assert.equal(diag.svg.lastError, null);
    assert.equal(diag.svg.failedTotal, 0);
  } finally {
    boot.dispose();
  }
});

test('m717 r3: boot handler skip keeps CAP_EXCEEDED ensure rejection out of lastError/failedTotal', async () => {
  // P2-1 (handler half): the scan-overflow test above never calls ensure() for the
  // capped svg, so this test pins the boot.mjs handler branch itself. After boot.init()
  // the live registry's ensure is stubbed to reject with a CAP_EXCEEDED-coded error —
  // the same shape registry.ensure() throws at the cap when all entries are pending
  // (registry.mjs capError); the rejection is delivered to the version-2 pending entry
  // created by the mutation below, so removing CAP_EXCEEDED from the handler skip must
  // redden lastError/failedTotal below.
  const gates = [];
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.createImageBitmap = () => {
    const gate = deferred();
    gates.push(gate);
    return gate.promise;
  };
  const stub = createStubAssemblyFactory({});
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><div id="host"></div></body></html>',
      mode: 'webgl2',
      virtualTime: 0,
      evaluator: createRecordingEvaluator().evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: stub },
    },
  });
  try {
    await boot.init();
    const svg = boot.doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 10 10');
    const rect = boot.doc.createElementNS('http://www.w3.org/2000/svg', 'rect');
    rect.setAttribute('width', '2');
    rect.setAttribute('height', '2');
    svg.appendChild(rect);
    boot.doc.getElementById('host').appendChild(svg);
    assert.equal(boot.render(16).reason, 'images-pending');
    assert.equal(boot.svgRegistry.entries.size, 1);
    assert.equal(gates.length, 1, 'first decode in flight and pending');

    // Resolve the real decode so the lone entry is settled (ready, not pending), then
    // wrap ensure() so the *next* boot ensure rejects CAP_EXCEEDED. The CAP stub fires
    // once; the handler's ensureSvgResources() retry then runs the real ensure, which
    // starts the replacement decode asserted below.
    gates[0].resolve({ image: { id: 'first' }, width: 10, height: 10 });
    await flushAsync();
    assert.equal(boot.render(32).rendered, true);
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.ready, 1);
    assert.equal(diag.svg.entries, 1);

    const registry = boot.svgRegistry;
    const originalEnsure = registry.ensure;
    let capCalls = 0;
    registry.ensure = (node, variantOptions) => {
      if (capCalls > 0) return originalEnsure.call(registry, node, variantOptions);
      capCalls += 1;
      const err = new Error('createSvgResourceRegistry: maxEntries (256) reached');
      err.code = 'CAP_EXCEEDED';
      return Promise.reject(err);
    };

    // ensureSvgResources only ensures pending entries and the ready entry is settled,
    // so drive a *pending* variant: mutate the svg so refresh registers a new pending
    // version-2 entry, whose boot ensure() then hits the CAP stub. The replacement
    // entry decodes via the handler retry.
    svg.setAttribute('viewBox', '0 0 20 20');
    assert.equal(boot.render(48).reason, 'images-pending');
    await flushAsync();
    assert.equal(capCalls, 1, 'boot ensured the replacement entry exactly once into the CAP stub');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.lastError, null, 'CAP_EXCEEDED rejection is not recorded as a decode failure');
    assert.equal(diag.svg.failedTotal, 0);
    assert.equal(diag.svg.error, 0);
    assert.equal(gates.length, 2, 'handler retry decodes the replacement entry');

    gates[1].resolve({ image: { id: 'second' }, width: 20, height: 20 });
    await flushAsync();
    assert.equal(boot.render(64).rendered, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.svg.ready, 1);
    assert.equal(diag.svg.entries, 1);
    assert.equal(diag.svg.lastError, null);
    assert.equal(diag.svg.failedTotal, 0);
    assert.equal(diag.svg.error, 0);
  } finally {
    boot.dispose();
  }
});

test('m717 r2: svgOptions.maxEntries validation rejects non-positive-integer caps', async () => {
  const envBundle = createFakeEnv();
  const stub = createStubAssemblyFactory({});
  for (const bad of [0, -1, 1.5, '2', Number.NaN]) {
    assert.throws(() => createAirGameBoot({
      env: envBundle.env,
      baseUrl: BASE,
      options: {
        html: '<html><body></body></html>',
        virtualTime: 0,
        evaluator: createRecordingEvaluator().evaluate,
        svgOptions: { maxEntries: bad },
        deps: { createAssembly: stub },
      },
    }), /svgOptions\.maxEntries/, `maxEntries=${String(bad)}`);
  }
});

test('m717 r3: svgOptions validation pins Infinity/array rejection and null/undefined default', async () => {
  const envBundle = createFakeEnv();
  const stub = createStubAssemblyFactory({});
  const baseOptions = {
    html: '<html><body><div id="host"></div></body></html>',
    mode: 'webgl2',
    virtualTime: 0,
    evaluator: createRecordingEvaluator().evaluate,
    deps: { createAssembly: stub },
  };
  // (a) Infinity is not an integer -> INVALID_OPTIONS.
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE,
    options: { ...baseOptions, svgOptions: { maxEntries: Infinity } },
  }), /svgOptions\.maxEntries/, 'maxEntries=Infinity');
  // (c) an array svgOptions is not a plain options object -> INVALID_OPTIONS.
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE,
    options: { ...baseOptions, svgOptions: [] },
  }), /svgOptions must be an object/, 'svgOptions=[]');
  // A non-object svgOptions is rejected by the same guard.
  assert.throws(() => createAirGameBoot({
    env: envBundle.env, baseUrl: BASE,
    options: { ...baseOptions, svgOptions: 'cap' },
  }), /svgOptions must be an object/, 'svgOptions="cap"');
  // (b) null/undefined maxEntries deliberately means "use the registry default" (256) —
  // a specified semantic, pinned so a refactor treating null as invalid fails here.
  for (const opt of [{ maxEntries: null }, { maxEntries: undefined }, {}]) {
    const boot = createAirGameBoot({
      env: envBundle.env, baseUrl: BASE,
      options: { ...baseOptions, svgOptions: opt },
    });
    try {
      await boot.init();
      assert.equal(boot.svgRegistry.maxEntries, 256, `maxEntries default for ${JSON.stringify(opt)}`);
      assert.equal(boot.svgRegistry.entries.size, 0);
    } finally {
      boot.dispose();
    }
  }
});
