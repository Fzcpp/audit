// M701 air-web-boot followups after M683 (pure Node, stub assembly):
// - M810: webgl2-3d drains at the drawPlan split point
//   (renderFrame -> beginFrame -> game -> drawPlan -> endFrame); the R4
//   fail-open tick still runs its held callback exactly once.
// - R4: media-gate timeout policy. The gate holds queued game rAF frames while
//   document images / inline SVG decodes are pending (M669); a never-settling source
//   must not starve frames forever. A whole-gate time budget (`options.mediaGateTimeoutMs`,
//   default 5000ms on the boot clock) fails open once exceeded and latches until the
//   pending episode settles. Diagnostics expose the gate episode plus per-source ages
//   (`docImages.pendingSources`, `svg.pendingSources`, `gate.oldestPendingAgeMs`).
// - R6: resize-during-frame reentry guard + resize coalescing decision. A host resize
//   observed while a frame (present hook / held rAF drain) or a deferred resize flush is
//   in flight stays queued to the latest viewport and is applied once after the frame
//   completes — no nested assembly layout/render pass inside the active frame.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createDocumentImageLoader } from '../../src/air-web-boot/images.mjs';
import { DEFAULT_MEDIA_GATE_TIMEOUT_MS } from '../../src/air-web-boot/boot.mjs';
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

// ---------------------------------------------------------------------------
// R4: media-gate timeout policy + per-source age diagnostics
// ---------------------------------------------------------------------------

function mediaGatedBoot({ html = GL_HTML, mode, bootOptions = {}, fetch, createImageBitmap, game }) {
  const events = [];
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.fetch = fetch;
  env.decodeImage = () => Promise.resolve({ image: { id: 'img' }, width: 4, height: 4 });
  if (createImageBitmap) env.createImageBitmap = createImageBitmap;
  const evaluator = createRecordingEvaluator({
    run(record) {
      if (typeof game === 'function') game(record.win, events);
    },
  });
  const stub = createStubAssemblyFactory({ events });
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html,
      mode,
      virtualTime: 0,
      evaluator: evaluator.evaluate,
      coreWasm: readCoreWasm(),
      ...bootOptions,
      deps: { createAssembly: stub },
    },
  });
  return { boot, envBundle, events, stub };
}

test('m701 R4: media gate holds inside its boot-clock budget, then fails open (latched) with gate + age diagnostics', async () => {
  const gate = deferred();
  const { boot, events } = mediaGatedBoot({
    fetch: () => gate.promise,
    game(win, ev) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      win.__ticks = 0;
      const loop = (ts) => {
        win.__ticks += 1;
        ev.push(`tick${win.__ticks}@${ts}`);
        win.__gl.clear(win.__gl.COLOR_BUFFER_BIT);
        win.requestAnimationFrame(loop);
      };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(DEFAULT_MEDIA_GATE_TIMEOUT_MS, 5000);

    let diag = boot.getDiagnostics().imageResources;
    assert.deepEqual(diag.gate, {
      timeoutMs: 5000,
      pendingSince: null,
      elapsedMs: 0,
      timedOut: false,
      oldestPendingAgeMs: 0,
      timeouts: 0,
      failOpenFrames: 0,
      // M737: held-clock bookkeeping fields (zero before any gated tick).
      heldTicks: 0,
      heldMsLast: 0,
      heldMsTotal: 0,
      // M763: held-clock option fields (default-off => false/0).
      holdClock: false,
      clockHeld: false,
      heldElapsedMs: 0,
      heldMs: 0,
    });
    assert.equal(diag.docImages.pending, 1);
    assert.deepEqual(diag.docImages.pendingSources, [{
      id: 0,
      src: 'hero.png',
      url: 'https://games.test/game/hero.png',
      startedAt: 0,
      ageMs: 0,
    }]);

    // First pending tick opens the budget episode at ts=16.
    const gated = boot.render(16);
    assert.equal(gated.rendered, false);
    assert.equal(gated.reason, 'images-pending');
    assert.equal(gated.drainedCallbacks, 0);
    assert.equal(gated.pendingGameCallbacks, 1);
    assert.equal(gated.media.gate.pendingSince, 16);
    assert.equal(gated.media.gate.elapsedMs, 0);
    assert.equal(gated.media.docImages.pendingSources[0].ageMs, 16);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.pendingSince, 16);
    assert.equal(diag.gate.elapsedMs, 0);
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.gate.oldestPendingAgeMs, 16);
    assert.deepEqual(events, [], 'gated tick still holds game rAF inside the budget');

    // One ms short of the 5000ms budget: still gated.
    assert.equal(boot.render(5015).reason, 'images-pending');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.pendingSince, 16);
    assert.equal(diag.gate.elapsedMs, 4999);
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.gatedFrames, 2);
    assert.equal(diag.docImages.pendingSources[0].ageMs, 5015);

    // Budget reached (elapsed 5000): fail open — the queued game callback runs and the
    // overlay frame is produced even though the image never settled.
    events.length = 0;
    const failOpen = boot.render(5016);
    assert.equal(failOpen.rendered, true);
    assert.equal(failOpen.mediaGateTimedOut, true);
    assert.equal(failOpen.drainedCallbacks, 1);
    assert.deepEqual(events, ['assembly:renderFrame', 'assembly:beginFrame', 'tick1@5016', 'assembly:drawPlan', 'assembly:endFrame'], 'fail-open tick drains its held callback exactly once, at the drawPlan split point (M810)');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.state, 'pending');
    assert.equal(diag.gate.timedOut, true);
    assert.equal(diag.gate.timeouts, 1);
    assert.equal(diag.gate.failOpenFrames, 1);
    assert.equal(diag.gatedFrames, 2, 'fail-open frames are not counted as gated frames');
    assert.equal(diag.docImages.pendingSources[0].ageMs, 5016);

    // Timed-out state latches while the episode stays pending: no oscillation back to gated.
    const stillTimedOut = boot.render(5032);
    assert.equal(stillTimedOut.rendered, true);
    assert.equal(stillTimedOut.mediaGateTimedOut, true);
    assert.equal(stillTimedOut.drainedCallbacks, 1);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timeouts, 1, 'one timeout per pending episode');
    assert.equal(diag.gate.failOpenFrames, 2);
    assert.equal(diag.gatedFrames, 2);

    // Once the episode settles the gate state resets and frames carry no timeout marker.
    gate.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    await flushAsync();
    const settled = boot.render(5048);
    assert.equal(settled.rendered, true);
    assert.equal('mediaGateTimedOut' in settled, false);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.state, 'ready');
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.gate.pendingSince, null);
    assert.equal(diag.gate.elapsedMs, 0);
    assert.equal(diag.gate.oldestPendingAgeMs, null);
    assert.deepEqual(diag.docImages.pendingSources, []);
    assert.equal(diag.gate.timeouts, 1);
    assert.equal(diag.gate.failOpenFrames, 2);
  } finally {
    boot.dispose();
  }
});

test('m701 R4: options.mediaGateTimeoutMs overrides the budget (finite, 0, Infinity) and rejects invalid values', async () => {
  // Custom budget: 100ms.
  const gateA = deferred();
  const a = mediaGatedBoot({ fetch: () => gateA.promise, bootOptions: { mediaGateTimeoutMs: 100 } });
  try {
    await a.boot.init();
    assert.equal(a.boot.render(16).reason, 'images-pending');
    assert.equal(a.boot.render(115).reason, 'images-pending', 'elapsed 99ms is inside the 100ms budget');
    const opened = a.boot.render(116);
    assert.equal(opened.rendered, true, 'elapsed 100ms fails open');
    assert.equal(opened.mediaGateTimedOut, true);
    const diag = a.boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timeoutMs, 100);
    assert.equal(diag.gate.timeouts, 1);
    assert.equal(diag.gate.failOpenFrames, 1);
  } finally {
    a.boot.dispose();
  }

  // Zero budget: immediate fail-open on the first pending tick (gate never holds).
  const gateB = deferred();
  const b = mediaGatedBoot({ fetch: () => gateB.promise, bootOptions: { mediaGateTimeoutMs: 0 } });
  try {
    await b.boot.init();
    const first = b.boot.render(16);
    assert.equal(first.rendered, true);
    assert.equal(first.mediaGateTimedOut, true);
    const diag = b.boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timeoutMs, 0);
    assert.equal(diag.gate.timedOut, true);
    assert.equal(diag.gate.elapsedMs, 0);
    assert.equal(diag.gatedFrames, 0, 'no frame was ever held with a zero budget');
    assert.equal(diag.gate.failOpenFrames, 1);
    assert.equal(diag.gate.timeouts, 1);
  } finally {
    b.boot.dispose();
  }

  // Infinity disables the timeout: the gate holds for an arbitrarily large elapsed time.
  const gateC = deferred();
  const c = mediaGatedBoot({ fetch: () => gateC.promise, bootOptions: { mediaGateTimeoutMs: Infinity } });
  try {
    await c.boot.init();
    assert.equal(c.boot.render(16).reason, 'images-pending');
    assert.equal(c.boot.render(100000).reason, 'images-pending');
    const diag = c.boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timeoutMs, null, 'disabled timeout is reported as null (JSON-safe)');
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.gate.timeouts, 0);
    assert.equal(diag.gatedFrames, 2);
    assert.doesNotThrow(() => JSON.parse(JSON.stringify(c.boot.getDiagnostics())));
  } finally {
    c.boot.dispose();
  }

  for (const bad of [-1, -Infinity, NaN, '100', true, {}]) {
    assert.throws(
      () => createAirGameBoot({
        env: createFakeEnv().env,
        baseUrl: BASE,
        options: { html: GL_HTML, mediaGateTimeoutMs: bad },
      }),
      (err) => err && err.code === 'AIR_WEB_BOOT_INVALID_OPTIONS',
      `mediaGateTimeoutMs=${String(bad)} must be rejected`,
    );
  }
});

test('m701 R4: gate timeout re-arms with a fresh budget when a later pending episode starts', async () => {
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
    assert.equal(opened.rendered, true);
    assert.equal(opened.mediaGateTimedOut, true);
    assert.equal(boot.getDiagnostics().imageResources.gate.timeouts, 1);

    gates['hero.png'].resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    const settled = boot.render(232);
    assert.equal(settled.rendered, true);
    assert.equal('mediaGateTimedOut' in settled, false);
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.gate.pendingSince, null);
    assert.deepEqual(diag.docImages.pendingSources, []);

    // New pending episode: change the img src to a source that never settles at init.
    boot.doc.getElementById('pic').setAttribute('src', 'late.png');
    await flushAsync();
    const firstNew = boot.render(300);
    assert.equal(firstNew.reason, 'images-pending', 'new episode gates again from scratch (not latched open)');
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.pendingSince, 300);
    assert.equal(diag.gate.elapsedMs, 0);
    assert.equal(diag.gate.timedOut, false);
    assert.equal(diag.docImages.pendingSources.length, 1);
    assert.equal(diag.docImages.pendingSources[0].src, 'late.png');
    assert.equal(diag.docImages.pendingSources[0].url, 'https://games.test/game/late.png');
    assert.equal(diag.docImages.pendingSources[0].startedAt, 232);
    assert.equal(diag.docImages.pendingSources[0].ageMs, 68);

    assert.equal(boot.render(499).reason, 'images-pending', 'elapsed 199ms inside the fresh budget');
    const reopened = boot.render(500);
    assert.equal(reopened.rendered, true);
    assert.equal(reopened.mediaGateTimedOut, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.gate.timeouts, 2);
    assert.equal(diag.gate.failOpenFrames, 2);
    assert.equal(diag.docImages.pendingSources[0].ageMs, 268);
  } finally {
    boot.dispose();
  }
});

test('m701 R4: per-source ages cover staggered document images and inline SVG decodes', async () => {
  const docGates = { 'a.png': deferred(), 'b.png': deferred() };
  const svgGate = deferred();
  const html = [
    '<html><body>',
    '<img id="a" src="a.png">',
    '<svg id="icon" viewBox="0 0 12 12" style="width:12px;height:12px"><path d="M0 0h12v12z"/></svg>',
    '</body></html>',
  ].join('');
  const { boot } = mediaGatedBoot({
    html,
    mode: 'webgl2',
    fetch(url) {
      const name = String(url).split('/').pop();
      const gate = docGates[name];
      return gate ? gate.promise : Promise.resolve(bytesResponse(new Uint8Array([1])));
    },
    createImageBitmap: () => svgGate.promise,
  });
  try {
    await boot.init();
    let diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.docImages.pending, 1);
    assert.equal(diag.svg.decodeInFlight, 1);
    assert.equal(diag.docImages.pendingSources[0].startedAt, 0);
    assert.equal(diag.svg.pendingSources.length, 1);
    assert.match(diag.svg.pendingSources[0].key, /^svg:n\d+:/);
    assert.equal(diag.svg.pendingSources[0].startedAt, 0);

    const gated = boot.render(100);
    assert.equal(gated.reason, 'images-pending');
    assert.equal(gated.media.gate.pendingSince, 100);
    assert.equal(gated.media.gate.oldestPendingAgeMs, 100);
    assert.equal(gated.media.docImages.pendingSources[0].ageMs, 100);
    assert.equal(gated.media.svg.pendingSources[0].ageMs, 100);

    // Re-point the first image at b.png at tick 100: a.png stays in flight (aged 100 at
    // start), b.png joins later (aged 0 at start).
    boot.doc.getElementById('a').setAttribute('src', 'b.png');
    await flushAsync();
    const second = boot.render(200);
    assert.equal(second.reason, 'images-pending');
    diag = second.media;
    assert.equal(diag.docImages.pending, 2);
    assert.deepEqual(
      diag.docImages.pendingSources.map((source) => ({ id: source.id, src: source.src, startedAt: source.startedAt, ageMs: source.ageMs })),
      [
        { id: 0, src: 'a.png', startedAt: 0, ageMs: 200 },
        { id: 1, src: 'b.png', startedAt: 100, ageMs: 100 },
      ],
      'each pending document image carries its own start time and age',
    );
    assert.equal(diag.svg.pendingSources.length, 1);
    assert.equal(diag.svg.pendingSources[0].startedAt, 0);
    assert.equal(diag.svg.pendingSources[0].ageMs, 200);
    assert.equal(diag.gate.elapsedMs, 100, 'gate episode elapsed is separate from per-source age');
    assert.equal(diag.gate.oldestPendingAgeMs, 200);

    // Settling the SVG drops only the SVG source; the two document images keep aging.
    svgGate.resolve({ image: { id: 'svg' }, width: 12, height: 12 });
    await flushAsync();
    const third = boot.render(300);
    assert.equal(third.reason, 'images-pending');
    diag = third.media;
    assert.equal(diag.svg.decodeInFlight, 0);
    assert.deepEqual(diag.svg.pendingSources, []);
    assert.deepEqual(diag.docImages.pendingSources.map((source) => source.ageMs), [300, 200]);
    assert.equal(diag.gate.oldestPendingAgeMs, 300);

    docGates['a.png'].resolve(bytesResponse(new Uint8Array([1])));
    docGates['b.png'].resolve(bytesResponse(new Uint8Array([2])));
    await flushAsync();
    const ready = boot.render(316);
    assert.equal(ready.rendered, true);
    diag = boot.getDiagnostics().imageResources;
    assert.equal(diag.state, 'ready');
    assert.deepEqual(diag.docImages.pendingSources, []);
    assert.deepEqual(diag.svg.pendingSources, []);
    assert.equal(diag.gate.oldestPendingAgeMs, null);
  } finally {
    boot.dispose();
  }
});

test('m701 R4: document image loader getPendingEntries tracks per-load start times and clears on resolve/reject', async () => {
  let now = 100;
  const gate = deferred();
  const loader = createDocumentImageLoader({
    env: { fetch: () => gate.promise, decodeImage: () => Promise.resolve({ image: { id: 'img' }, width: 2, height: 2 }) },
    baseUrl: BASE,
    now: () => now,
  });
  const first = loader.load('hero.png');
  now = 150;
  const second = loader.load('data:image/png;base64,AAAA');
  assert.equal(loader.getPending(), 2);
  assert.deepEqual(loader.getPendingEntries(), [
    { id: 0, src: 'hero.png', url: 'https://games.test/game/hero.png', startedAt: 100 },
    { id: 1, src: 'data:image/png;base64,AAAA', url: 'data:image/png;base64,AAAA', startedAt: 150 },
  ]);
  await second;
  assert.deepEqual(loader.getPendingEntries().map((entry) => entry.src), ['hero.png']);
  let rejected = null;
  const failLoader = createDocumentImageLoader({
    env: { fetch: () => Promise.reject(new Error('boom')) },
    baseUrl: BASE,
    now: () => 7,
  });
  await failLoader.load('bad.png').catch((err) => { rejected = err; });
  assert.match(String(rejected && rejected.message), /image fetch failed/);
  assert.deepEqual(failLoader.getPendingEntries(), [], 'rejected loads leave no pending entry');
  gate.resolve(bytesResponse(new Uint8Array([1, 2])));
  await first;
  assert.deepEqual(loader.getPendingEntries(), []);
  assert.equal(loader.getPending(), 0);
});

// ---------------------------------------------------------------------------
// R6: resize-during-frame reentry guard + coalescing
// ---------------------------------------------------------------------------

function resizeBoot({ present, run, mode = 'webgl2' } = {}) {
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
      if (typeof run === 'function') run(record, harness);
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
  const presenterFactory = createStubPresenterFactory();
  const boot = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    baseUrl: undefined,
    viewport: { width: 800, height: 600, dpr: 1 },
    options: {
      html: CANVAS_HTML,
      mode,
      // Keep init quiet so the only virtual resize dispatches are the ones under test.
      notifyResizeOnInit: false,
      evaluator: evaluator.evaluate,
      present(ctx) {
        harness.presentCalls += 1;
        if (typeof present === 'function') present(ctx, harness, hostBundle, stubAssembly, boot);
      },
      deps: { createAssembly: stubAssembly, createPresenter: presenterFactory },
    },
  });
  return { boot, hostBundle, harness, stubAssembly, envBundle, evaluator };
}

test('m701 R6: resize fired from a present hook does not nest a frame; applied once after the frame with fresh layout and one resize dispatch', async () => {
  let snapshotInside = null;
  const t = resizeBoot({
    present(ctx, harness, hostBundle, stubAssembly, boot) {
      hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
      snapshotInside = {
        layoutCalls: harness.renderFrameTimestamps.length,
        resized: harness.resized.slice(),
        viewport: { ...boot.viewport },
        innerWidth: boot.window.innerWidth,
        canvasStyleWidth: boot.screenCanvas.style.width,
      };
    },
  });
  try {
    await t.boot.init();
    assert.equal(t.harness.resized.length, 0);
    const result = t.boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.timestamp, 16);
    assert.equal(result.drainedCallbacks, 0);
    assert.deepEqual(snapshotInside, {
      layoutCalls: 1,
      resized: [],
      viewport: { width: 800, height: 600, dpr: 1 },
      innerWidth: 800,
      canvasStyleWidth: '800px',
    }, 'resize observed inside the frame is queued: no nested layout/render, no viewport commit, no virtual resize dispatch yet');

    assert.equal(t.harness.nestedRenderFrame, false, 'no handle.renderFrame nested inside the active frame');
    assert.deepEqual(t.harness.resized, [[500, 300, 1]], 'one coalesced virtual resize dispatched after the frame');
    assert.deepEqual(t.boot.viewport, { width: 500, height: 300, dpr: 1 });
    assert.equal(t.boot.window.innerWidth, 500);
    assert.equal(t.boot.screenCanvas.style.width, '500px');
    assert.equal(t.boot.screenCanvas.style.height, '300px');
    assert.equal(t.boot.screenCanvas.width, 500);
    assert.equal(t.harness.renderFrameTimestamps.length, 2, 'outer frame + one deferred resize layout pass');
    assert.equal(t.harness.renderFrameTimestamps[0], 16);
    assert.equal(t.harness.presentCalls, 1, 'deferred layout pass suspends the canvas2d present hook');
    let resizeDiag = t.boot.getDiagnostics().resize;
    assert.deepEqual(resizeDiag, { pending: null, deferred: 1, coalesced: 0, applied: 1, flushCapped: 0 });

    // Resizes outside a frame keep the M561 synchronous behavior.
    t.hostBundle.emitResize({ width: 640, height: 360, dpr: 1 });
    assert.deepEqual(t.harness.resized, [[500, 300, 1], [640, 360, 1]]);
    assert.deepEqual(t.boot.viewport, { width: 640, height: 360, dpr: 1 });
    assert.equal(t.harness.renderFrameTimestamps.length, 3);
    assert.equal(t.harness.presentCalls, 1);
    resizeDiag = t.boot.getDiagnostics().resize;
    assert.deepEqual(resizeDiag, { pending: null, deferred: 1, coalesced: 0, applied: 2, flushCapped: 0 });
  } finally {
    t.boot.dispose();
  }
});

test('m701 R6: resizes fired from a game rAF callback during the drain coalesce to the latest viewport (one layout, one dispatch)', async () => {
  let insideDrain = null;
  const t = resizeBoot({
    run(record, harness) {
      record.win.requestAnimationFrame(() => {
        t.hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
        t.hostBundle.emitResize({ width: 640, height: 480, dpr: 1 });
        t.hostBundle.emitResize({ width: 700, height: 400, dpr: 1 });
        insideDrain = {
          layoutCalls: harness.renderFrameTimestamps.length,
          resized: harness.resized.slice(),
          viewport: { ...t.boot.viewport },
        };
      });
    },
  });
  try {
    await t.boot.init();
    const result = t.boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.deepEqual(insideDrain, {
      layoutCalls: 1,
      resized: [],
      viewport: { width: 800, height: 600, dpr: 1 },
    }, 'three resizes during the drain queue without touching layout or viewport mid-frame (drain runs in the scene-pass insert inside the outer frame)');
    assert.equal(t.harness.nestedRenderFrame, false);
    assert.deepEqual(t.harness.resized, [[700, 400, 1]], 'intermediate viewports are dropped; only the latest is dispatched');
    assert.deepEqual(t.boot.viewport, { width: 700, height: 400, dpr: 1 });
    assert.equal(t.boot.window.innerWidth, 700);
    assert.equal(t.harness.renderFrameTimestamps.length, 2, 'outer frame + single coalesced deferred layout pass');
    assert.equal(t.harness.presentCalls, 1);
    assert.deepEqual(t.boot.getDiagnostics().resize, { pending: null, deferred: 3, coalesced: 2, applied: 1, flushCapped: 0 });
  } finally {
    t.boot.dispose();
  }
});

test('m701 R6: a deferred resize that returns to the applied viewport cancels the pending target (no layout, no dispatch)', async () => {
  let insideFrame = null;
  const t = resizeBoot({
    present(ctx, harness, hostBundle, stubAssembly, boot) {
      hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
      hostBundle.emitResize({ width: 800, height: 600, dpr: 1 });
      insideFrame = {
        layoutCalls: harness.renderFrameTimestamps.length,
        resized: harness.resized.slice(),
        viewport: { ...boot.viewport },
      };
    },
  });
  try {
    await t.boot.init();
    const result = t.boot.render(16);
    assert.equal(result.rendered, true);
    assert.deepEqual(insideFrame, {
      layoutCalls: 1,
      resized: [],
      viewport: { width: 800, height: 600, dpr: 1 },
    });
    assert.equal(t.harness.nestedRenderFrame, false);
    assert.deepEqual(t.harness.resized, [], 'coalesced back to the applied viewport: nothing to dispatch');
    assert.deepEqual(t.boot.viewport, { width: 800, height: 600, dpr: 1 });
    assert.equal(t.harness.renderFrameTimestamps.length, 1, 'no deferred layout pass for a cancelled resize');
    assert.equal(t.harness.presentCalls, 1);
    assert.deepEqual(t.boot.getDiagnostics().resize, { pending: null, deferred: 1, coalesced: 1, applied: 0, flushCapped: 0 });
  } finally {
    t.boot.dispose();
  }
});

test('m701 R6: a resize emitted from inside the deferred flush is coalesced into one more bounded pass; reentrant render stays fail-closed', async () => {
  let reentrant = null;
  const t = resizeBoot({
    present(ctx, harness, hostBundle) {
      hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
    },
  });
  t.harness.onResize = (win, count) => {
    if (count === 1) {
      reentrant = t.boot.render(999);
      t.hostBundle.emitResize({ width: 600, height: 500, dpr: 1 });
    }
  };
  try {
    await t.boot.init();
    const result = t.boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.timestamp, 16);
    assert.equal(t.harness.nestedRenderFrame, false);
    assert.deepEqual(t.harness.resized, [[500, 300, 1], [600, 500, 1]], 'flush-time resize applied in a second pass');
    assert.deepEqual(t.boot.viewport, { width: 600, height: 500, dpr: 1 });
    assert.equal(t.boot.window.innerWidth, 600);
    assert.equal(t.boot.screenCanvas.style.width, '600px');
    assert.equal(t.harness.renderFrameTimestamps.length, 3, 'outer frame + two bounded flush passes');
    assert.equal(t.harness.presentCalls, 1);
    assert.ok(reentrant, 'render() called from the resize listener ran');
    assert.equal(reentrant.rendered, false);
    assert.equal(reentrant.reason, 'render-in-progress', 'flush keeps the reentrancy guard armed');
    assert.deepEqual(t.boot.getDiagnostics().resize, { pending: null, deferred: 2, coalesced: 0, applied: 2, flushCapped: 0 });
  } finally {
    t.boot.dispose();
  }
});

test('m701 R6: disposed boot clears a queued resize and never flushes it', async () => {
  let t = null;
  t = resizeBoot({
    present(ctx, harness, hostBundle, stubAssembly, boot) {
      hostBundle.emitResize({ width: 500, height: 300, dpr: 1 });
      boot.dispose();
    },
  });
  try {
    await t.boot.init();
    const result = t.boot.render(16);
    assert.equal(result.rendered, false);
    assert.equal(result.reason, 'disposed');
    assert.equal(t.harness.nestedRenderFrame, false);
    assert.deepEqual(t.harness.resized, []);
    assert.equal(t.harness.renderFrameTimestamps.length, 1, 'no deferred layout after dispose');
    assert.equal(t.boot.getDiagnostics().resize.pending, null);
  } finally {
    try { t.boot.dispose(); } catch { /* already disposed */ }
  }
});
