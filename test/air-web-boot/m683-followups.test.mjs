// M683 air-web-boot followups after M669 (pure Node, stub assembly):
// - R1: a single post-gate drain — gated ticks hold game rAF (no shared-GL
//   clear), presented ticks invoke each queued callback exactly once even for
//   self-re-registering loops (regression: duplicate pre-gate drain).
//   M810: in webgl2-3d the drain runs at the drawPlan split point
//   (renderFrame -> beginFrame -> game -> drawPlan -> endFrame); the
//   once-per-tick invariant is unchanged, and R1/R5 pins that a dispose
//   inside the drain still aborts with no suffix draw (P2-1 fix).
// - R2: root ::before joins the present prefix (below <canvas>); ::after stays
//   in the suffix (above the game texture).
// - R3: presentGameCanvas resolves the active render-tick timestamp fallback
//   on both drawFn and renderer branches.
// - R5: gated result exposes pendingGameCallbacks; frames diagnostics expose
//   mediaGatedFrames.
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
  INSTANCE_STRIDE_FLOATS,
  buildScenePassGraph,
  collectRootNodeIds,
} from '../../src/air-web-boot/scene-pass-graph.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createStubPresenterFactory,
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
const GL_HTML = '<html><body><canvas id="gl" width="300" height="150"></canvas><img id="pic" src="hero.png"><div id="menu" style="position:fixed;inset:0">MENU</div><script>setup</script></body></html>';
const CANVAS_HTML = '<html><body><canvas id="game" width="64" height="32"></canvas></body></html>';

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

test('m683 R1: gated ticks hold game rAF on the shared context; settled ticks drain exactly once per callback', async () => {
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
        win.__gl.clear(win.__gl.COLOR_BUFFER_BIT);
        win.requestAnimationFrame(loop);
      };
      win.requestAnimationFrame(loop);
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const gated = boot.render(16);
    assert.equal(gated.rendered, false);
    assert.equal(gated.reason, 'images-pending');
    assert.equal(gated.drainedCallbacks, 0);
    assert.equal(gated.pendingGameCallbacks, 1, 'held callback is visible on the gated result (R5)');
    assert.deepEqual(events, [], 'no game pass (and no shared-buffer clear) while media pending');

    gate.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    await flushAsync();
    events.length = 0;
    const first = boot.render(32);
    assert.equal(first.rendered, true);
    assert.equal(first.drainedCallbacks, 1, 'exactly one callback drains on the gate-opening frame');
    assert.deepEqual(
      events,
      ['assembly:renderFrame', 'assembly:beginFrame', 'tick1@32', 'assembly:drawPlan', 'assembly:endFrame'],
      'game pass runs once, at the drawPlan split point of the gate-opening tick (M810)',
    );

    events.length = 0;
    const second = boot.render(48);
    assert.equal(second.rendered, true);
    assert.equal(second.drainedCallbacks, 1, 'self-re-registering loop is not double-invoked');
    assert.deepEqual(
      events,
      ['assembly:renderFrame', 'assembly:beginFrame', 'tick2@48', 'assembly:drawPlan', 'assembly:endFrame'],
      'one game pass per presented tick, at its drawPlan split point (M810); held callback ran exactly once on the gate-opening frame',
    );
    const diag = boot.getDiagnostics();
    assert.equal(diag.frames.mediaGatedFrames, 1, 'frames diagnostics mirror the gated count (R5)');
    assert.equal(diag.imageResources.gatedFrames, 1);
  } finally {
    boot.dispose();
  }
});

test('m683 R1/R5: dispose during a presented-tick rAF still aborts cleanly (D3 retained, no double drain)', async () => {
  const events = [];
  let bootRef = null;
  const { boot, gate } = gatedBoot({
    html: GL_HTML,
    events,
    game(win, ev) {
      win.__gl = win.document.getElementById('gl').getContext('webgl2');
      win.requestAnimationFrame(() => {
        ev.push('game-rAF');
        bootRef.dispose();
      });
    },
  });
  bootRef = boot;
  try {
    await boot.init();
    gate.resolve(bytesResponse(new Uint8Array([1])));
    await flushAsync();
    events.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, false);
    assert.equal(result.reason, 'disposed', 'dispose inside the drain aborts the frame instead of rendering over torn-down handles');
    assert.equal(result.drainedCallbacks, 1, 'the disposing callback ran exactly once');
    assert.deepEqual(
      events,
      ['assembly:renderFrame', 'assembly:beginFrame', 'game-rAF', 'assembly:dispose', 'assembly:rendererDispose', 'assembly:endFrame'],
      'M810: prefix/beginFrame already emitted; dispose ran synchronously '
      + 'inside the split-drain callback, the suffix drawPlan is skipped, and '
      + 'the stub assembly endFrame after teardown is a no-op (P2-1)',
    );
    const frames = boot.getDiagnostics().frames;
    assert.equal(frames.sharedGlFrames, 0, 'no shared-GL flush/count on the disposed tick (D3)');
    assert.equal(frames.renderedFrames, 0, 'the aborted tick is not counted as rendered (D3)');
  } finally {
    try { boot.dispose(); } catch { /* already disposed */ }
  }
});

test('m683 R2: scene pass graph admits ::before, stops at ::after and other pseudos', () => {
  const htmlNode = { nodeId: 10, tagName: 'HTML', childNodes: [], parentNode: null };
  const bodyNode = { nodeId: 11, tagName: 'BODY', childNodes: [], parentNode: htmlNode };
  const canvasNode = { nodeId: 12, tagName: 'CANVAS', childNodes: [], parentNode: bodyNode };
  htmlNode.childNodes.push(bodyNode);
  bodyNode.childNodes.push(canvasNode);
  const doc = { documentElement: htmlNode, body: bodyNode };
  const bg = (nodeId, pseudo) => (pseudo ? { nodeId, pseudo } : { nodeId });
  const insertOf = (items) => buildScenePassGraph({ doc, plan: { items }, mainCanvas: canvasNode, gameKind: '2d' }).insertionIndex;
  assert.equal(insertOf([bg(10), bg(11, '::before'), bg(12)]), 2, 'before-only joins the below-canvas prefix');
  assert.equal(insertOf([bg(10), bg(11, '::after'), bg(12)]), 1, 'after-only stops the prefix at the root backgrounds');
  assert.equal(insertOf([bg(10), bg(11, '::before'), bg(11, '::after'), bg(12)]), 2, 'before + after: prefix ends at ::after');
  assert.equal(insertOf([bg(11, '::placeholder'), bg(11)]), 0, 'other pseudos end the prefix too');
  assert.equal(insertOf([bg(11, '::before'), bg(11)]), 2, 'pseudo-first ::before still counts');
});

test('m683 R2: boot-level canvas2d present sits between body::before and body::after', async () => {
  const trace = [];
  const createAssembly = createStubAssemblyFactory({
    onRenderFrame(timestamp, handle) {
      const htmlId = handle.doc.documentElement.nodeId ?? handle.doc.documentElement.id;
      const bodyId = handle.doc.body.nodeId ?? handle.doc.body.id;
      const stride = INSTANCE_STRIDE_FLOATS;
      const planItems = [
        { nodeId: htmlId, role: 'background' },
        { nodeId: bodyId, role: 'background', pseudo: '::before' },
        { nodeId: bodyId, role: 'background', pseudo: '::after' },
        { nodeId: 999999, role: 'box' },
      ];
      const plan = {
        items: planItems,
        instances: new Float32Array(planItems.length * stride),
        count: planItems.length,
        instanceCount: planItems.length,
      };
      handle.renderer.beginFrame({ timestamp });
      handle.renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: 4 }, { timestamp });
      handle.renderer.endFrame({ timestamp });
      return { rendered: true };
    },
  });
  const wrappedCreateAssembly = async (opts) => {
    const handle = await createAssembly(opts);
    const originalDraw = handle.renderer.drawPlan;
    handle.renderer.drawPlan = (p, pk, ctx) => {
      trace.push({ kind: 'draw', pseudo: p.items.map((i) => i.pseudo || null) });
      return originalDraw.call(handle.renderer, p, pk, ctx);
    };
    return handle;
  };
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      present() { trace.push({ kind: 'present' }); },
      deps: { createAssembly: wrappedCreateAssembly, createPresenter: createStubPresenterFactory() },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(trace.length, 3, 'prefix draw, present, suffix draw');
    assert.deepEqual(trace[0].pseudo, [null, '::before'], 'root background + body::before draw before present');
    assert.equal(trace[1].kind, 'present', 'game canvas presents after body::before');
    assert.deepEqual(trace[2].pseudo, ['::after', null], 'body::after paints over the presented canvas');
  } finally {
    boot.dispose();
  }
});

test('m683 R3: presentGameCanvas falls back to the active render tick on drawFn and renderer branches', async () => {
  const banner = [];
  // drawFn branch: options.drawGameTexture set; presenter stub invokes it and
  // records the options object so the resolved timestamp is observable.
  const bootA = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      drawGameTexture() { banner.push('drawFn-called'); },
      deps: {
        createAssembly: createStubAssemblyFactory({}),
        createPresenter: createStubPresenterFactory({ events: banner }),
      },
    },
  });
  try {
    await bootA.init();
    assert.equal(bootA.render(1234).rendered, true);
    const presenterInstA = bootA.presenter;
    assert.ok(presenterInstA && presenterInstA.record, 'stub presenter instance recorded');
    const beforeA = presenterInstA.record.drawCalls.length;
    const out = bootA.presentGameCanvas({});
    assert.equal(out.presented, true);
    assert.equal(out.via, 'drawFn');
    assert.equal(
      presenterInstA.record.drawCalls[beforeA] && presenterInstA.record.drawCalls[beforeA].timestamp,
      1234,
      'absent timestamp falls back to the last render tick',
    );
    const beforeExplicit = presenterInstA.record.drawCalls.length;
    const explicit = bootA.presentGameCanvas({ timestamp: 77 });
    assert.equal(explicit.presented, true);
    assert.equal(
      presenterInstA.record.drawCalls[beforeExplicit] && presenterInstA.record.drawCalls[beforeExplicit].timestamp,
      77,
      'explicit timestamp wins verbatim',
    );
  } finally {
    bootA.dispose();
  }

  // renderer branch: stub renderer gains drawTextureQuad so the renderer path
  // is taken; presenter.draw options must now carry the timestamp too.
  const stubForB = createStubAssemblyFactory({});
  const presenterFactoryB = createStubPresenterFactory({ events: banner });
  const wrappedB = async (opts) => {
    const handle = await stubForB(opts);
    handle.renderer.drawTextureQuad = () => ({ quad: true });
    return handle;
  };
  const bootB = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    options: {
      html: CANVAS_HTML,
      mode: 'webgl2',
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly: wrappedB, createPresenter: presenterFactoryB },
    },
  });
  try {
    await bootB.init();
    assert.equal(bootB.render(4321).rendered, true);
    const presenterInst = presenterFactoryB.instances[presenterFactoryB.instances.length - 1];
    const before = presenterInst.record.drawCalls.length;
    const out = bootB.presentGameCanvas({});
    assert.equal(out.presented, true);
    assert.equal(out.via, 'renderer');
    const call = presenterInst.record.drawCalls[before];
    assert.equal(call && call.timestamp, 4321, 'renderer branch receives the render-tick timestamp (was omitted)');
  } finally {
    bootB.dispose();
  }
});
