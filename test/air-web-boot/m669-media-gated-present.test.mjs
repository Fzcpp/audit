// M669: boxhead (webgl2-3d) menu overlay missing from AIR captures.
//
// M654 evidence: the AIR screenshot showed a non-empty real 3D frame (player,
// zombies, floorboards) with no menu overlay (`BOX HEAD`, 开始游戏… absent),
// while the original showed the full menu over a dimmed scene; the AIR scene
// was also brighter/flatter (menu dim layer missing). tol24 0.4565, ink 0.1444.
//
// Root cause pinned here: `render()` drained the queued game rAF callbacks
// before the media-pending gate. boxhead is `webgl2-3d`: game and AIR1 share
// one default framebuffer and the game's Three.js pass clears/repaints it
// (`renderer.render` with autoClear, plus EffectComposer), while the AIR1 DOM
// UI overlay only redraws on presented ticks. While a document image/SVG load
// was pending, gated ticks therefore ran the game pass and skipped the overlay
// redraw, leaving 3D-only frames in the shared buffer; a capture landing on
// such a tick shows the bare scene with no menu.
//
// Fix (localized to `air-web-boot/boot.mjs` `render()`): check the media gate
// before draining the game frame queue. Queued callbacks stay pending across
// gated ticks and run on the first presented frame, immediately before that
// tick's overlay redraw. These pure-Node tests pin: gated webgl2-3d ticks run
// no game callback and report zero drained callbacks; callbacks held across
// multiple gated ticks run exactly once on the first presented frame, in
// order, ahead of the assembly overlay pass; dom-ui gating keeps the same
// hold semantics; and settled frames keep invoking game callbacks normally.
// M810: in webgl2-3d the single per-tick drain now runs at the wrapped
// drawPlan split point (renderFrame -> beginFrame -> game -> drawPlan ->
// endFrame) instead of before renderFrame; every held callback still runs
// exactly once on the gate-opening tick.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  utf8Bytes,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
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

const GL_HTML = '<html><body><canvas id="gl" width="300" height="150"></canvas><img id="pic" src="hero.png"><div id="menu" style="position:fixed;inset:0">MENU</div><script>setup</script></body></html>';
const DOM_HTML = '<html><body><img id="pic" src="hero.png"><div id="menu" style="width:100px;height:30px">MENU</div><script>setup</script></body></html>';

function gatedBoot({ html, mode, events, game }) {
  const gate = deferred();
  const envBundle = createFakeEnv();
  const env = envBundle.env;
  env.fetch = () => gate.promise;
  env.decodeImage = () => Promise.resolve({ image: { id: 'hero' }, width: 20, height: 10 });
  const evaluator = createRecordingEvaluator({
    run(record) {
      if (game === 'gl') {
        record.win.__gl = record.win.document.getElementById('gl').getContext('webgl2');
      }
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
      evaluator: evaluator.evaluate,
      deps: { createAssembly: stub },
    },
  });
  return { boot, gate, stub, envBundle };
}

test('webgl2-3d: media-gated ticks hold game rAF callbacks instead of clearing the shared buffer', async () => {
  const events = [];
  const { boot, gate } = gatedBoot({
    html: GL_HTML,
    events,
    game(win, ev) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      win.requestAnimationFrame((ts) => {
        ev.push(`game-rAF@${ts}`);
        win.__gl.clear(win.__gl.COLOR_BUFFER_BIT);
        ev.push('game-clear');
      });
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.equal(boot.getDiagnostics().imageResources.docImages.pending, 1);

    const gated = boot.render(16);
    assert.equal(gated.rendered, false);
    assert.equal(gated.reason, 'images-pending');
    assert.equal(gated.drainedCallbacks, 0, 'gated tick reports no drained game callbacks');
    assert.deepEqual(events, [], 'game rAF did not run while media was pending (no clear over the overlay)');
    assert.equal(boot.frameQueue.getStats().pending, 1, 'game callback stays queued for the first presented frame');

    gate.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    await flushAsync();
    events.length = 0;
    const presented = boot.render(32);
    assert.equal(presented.rendered, true);
    assert.equal(presented.drainedCallbacks, 1);
    assert.deepEqual(
      events,
      ['assembly:renderFrame', 'assembly:beginFrame', 'game-rAF@32', 'game-clear', 'assembly:drawPlan', 'assembly:endFrame'],
      'held game pass runs once, at the drawPlan split point of the gate-opening tick (M810)',
    );
    assert.equal(boot.frameQueue.getStats().pending, 0);
  } finally {
    boot.dispose();
  }
});

test('webgl2-3d: callbacks held across multiple gated ticks run exactly once on the gate-opening frame', async () => {
  const events = [];
  const { boot, gate } = gatedBoot({
    html: GL_HTML,
    events,
    game(win, ev) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      win.requestAnimationFrame((ts) => {
        ev.push(`first@${ts}`);
        win.requestAnimationFrame((ts2) => ev.push(`second@${ts2}`));
      });
    },
  });
  try {
    await boot.init();
    assert.equal(boot.render(16).reason, 'images-pending');
    assert.equal(boot.render(24).reason, 'images-pending');
    assert.deepEqual(events, [], 'no game callback ran across gated ticks');
    assert.equal(boot.frameQueue.getStats().pending, 1, 'still exactly one held callback (chain not advanced)');

    gate.resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    const opened = boot.render(32);
    assert.equal(opened.rendered, true);
    assert.equal(opened.drainedCallbacks, 1, 'only the originally queued callback drains this tick');
    assert.deepEqual(events, ['assembly:renderFrame', 'assembly:beginFrame', 'first@32', 'assembly:drawPlan', 'assembly:endFrame'], 're-registered callback waits for the next tick (M810 split-point drain)');
    assert.equal(boot.frameQueue.getStats().pending, 1, 'chained callback remains queued');

    const next = boot.render(48);
    assert.equal(next.rendered, true);
    assert.deepEqual(
      events,
      ['assembly:renderFrame', 'assembly:beginFrame', 'first@32', 'assembly:drawPlan', 'assembly:endFrame', 'assembly:renderFrame', 'assembly:beginFrame', 'second@48', 'assembly:drawPlan', 'assembly:endFrame'],
      'chained callback runs at the split point of the following presented tick (M810)',
    );
  } finally {
    boot.dispose();
  }
});

test('dom-ui: media-gated ticks also hold game callbacks until the first presented frame', async () => {
  const events = [];
  const { boot, gate } = gatedBoot({
    html: DOM_HTML,
    mode: 'webgl2',
    events,
    game(win, ev) {
      win.requestAnimationFrame((ts) => ev.push(`game@${ts}`));
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const gated = boot.render(16);
    assert.equal(gated.reason, 'images-pending');
    assert.equal(gated.drainedCallbacks, 0);
    assert.deepEqual(events, [], 'dom-ui game callback held while media pending');

    gate.resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    const presented = boot.render(32);
    assert.equal(presented.rendered, true);
    assert.deepEqual(events, ['game@32', 'assembly:renderFrame', 'assembly:beginFrame', 'assembly:drawPlan', 'assembly:endFrame'], 'held callback runs before the first presented overlay frame');
  } finally {
    boot.dispose();
  }
});

test('settled media keeps invoking game callbacks on every presented tick (no gate regression)', async () => {
  const events = [];
  const { boot, gate } = gatedBoot({
    html: GL_HTML,
    events,
    game(win, ev) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      win.__ticks = 0;
      const loop = (ts) => {
        win.__ticks += 1;
        ev.push(`tick${win.__ticks}@${ts}`);
        win.requestAnimationFrame(loop);
      };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    gate.resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.render(32).rendered, true);
    assert.deepEqual(
      events,
      ['assembly:renderFrame', 'assembly:beginFrame', 'tick1@16', 'assembly:drawPlan', 'assembly:endFrame', 'assembly:renderFrame', 'assembly:beginFrame', 'tick2@32', 'assembly:drawPlan', 'assembly:endFrame'],
      'self-re-registering game loop keeps its per-tick cadence once media settles (M810 split-point drain, once per tick)',
    );
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.renderedFrames, 2);
    assert.equal(diag.imageResources.gatedFrames, 0, 'no gated frames counted after settle-before-first-tick');
  } finally {
    boot.dispose();
  }
});
