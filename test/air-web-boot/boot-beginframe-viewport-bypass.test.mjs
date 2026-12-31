// M1338: boot's wrapped beginFrame must run under
// withViewportProxyBypassed like drawPlan/endFrame. renderer.mjs
// beginFrame -> _applyRenderState calls gl.viewport(0,0,pixelWidth,pixelHeight)
// with AIR's full-viewport coordinates; without the bypass the letterbox
// proxy rewrites that into the game sub-rect (y=75), and because
// _applyRenderState sets _stateReadyThisFrame=true the split prefix
// drawPlan skips re-applying it — prefix paints shifted/clipped by 75px.
// The proxy must stay armed for game drain calls afterwards, and the
// bypass must be restored via finally even when beginFrame throws.

import test from 'node:test';
import assert from 'node:assert/strict';


import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  readCoreWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const VP = { width: 1000, height: 900, dpr: 1 };
const LETTERBOX = { x: 0, y: 75, w: 1000, h: 750 };
const AIR_FULL = [0, 0, 950, 900];
const GAME_SUB = [0, 0, 950, 750];

function letterboxHtml() {
  return '<html><body>'
    + '<div id="hud" style="position:absolute;top:20px;left:10px;width:200px;height:30px"></div>'
    + '<canvas id="stage" width="1000" height="750"></canvas>'
    + '<script>setupgl</script></body></html>';
}

function viewportCalls(gl) {
  return gl.callsOf('viewport').map((args) => [...args]);
}

function scissorCalls(gl) {
  return gl.callsOf('scissor').map((args) => [...args]);
}

// Mimics air-render renderer: beginFrame -> _applyRenderState sets the
// full-viewport viewport/scissor (proxy must not rewrite them), drawPlan
// also issues AIR's own full-viewport pass, endFrame restores.
function createBeginFrameAssemblyFactory(gl, control) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const root = doc.documentElement;
    const renderer = {
      beginFrame() {
        gl.viewport(AIR_FULL[0], AIR_FULL[1], AIR_FULL[2], AIR_FULL[3]);
        gl.scissor(AIR_FULL[0], AIR_FULL[1], AIR_FULL[2], AIR_FULL[3]);
        if (control.throwOnBegin === true) {
          control.throwOnBegin = false;
          throw new Error('beginFrame exploded');
        }
        return renderer;
      },
      drawPlan() {
        gl.viewport(AIR_FULL[0], AIR_FULL[1], AIR_FULL[2], AIR_FULL[3]);
        gl.scissor(AIR_FULL[0], AIR_FULL[1], AIR_FULL[2], AIR_FULL[3]);
        return { drawCalls: 1, instanceCount: 1 };
      },
      endFrame() {},
      dispose() {},
    };
    const layoutEngine = {
      layoutTree() {
        const nodes = new Map();
        nodes.set(doc.documentElement, { x: 0, y: 0, w: VP.width, h: VP.height });
        nodes.set(doc.body, { x: 0, y: 0, w: VP.width, h: VP.height });
        const stage = doc.getElementById('stage');
        if (stage) nodes.set(stage, LETTERBOX);
        return { nodes, source: 'stub', stats: {} };
      },
    };
    const handle = {
      version: 'stub-assembly/1',
      doc,
      root,
      renderer,
      layoutEngine,
      renderFrame(ts) {
        layoutEngine.layoutTree(root, { timestamp: ts, viewport: { ...VP } });
        renderer.beginFrame({ timestamp: ts });
        renderer.drawPlan({ instances: new Float32Array(0), count: 0 }, { instanceCount: 0 }, { timestamp: ts });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return { renders: 1, stub: true }; },
      diagnostics() { return { engine: 'stub' }; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function makeBoot() {
  const envBundle = createFakeEnv({ width: VP.width, height: VP.height, dpr: VP.dpr });
  const gl = envBundle.gl;
  const control = { throwOnBegin: false };
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('stage');
      const gameGl = canvas.getContext('webgl2');
      record.win.__gl = gameGl;
      record.win.__gameFrames = 0;
      const tick = () => {
        record.win.__gameFrames += 1;
        // Game viewport/scissor in virtual backing px: proxy must map them
        // to the letterbox sub-rect when the drain runs (proxy armed outside
        // beginFrame).
        gameGl.viewport(GAME_SUB[0], GAME_SUB[1], GAME_SUB[2], GAME_SUB[3]);
        gameGl.scissor(GAME_SUB[0], GAME_SUB[1], GAME_SUB[2], GAME_SUB[3]);
      };
      record.win.requestAnimationFrame(tick);
    },
  });
  const stub = createBeginFrameAssemblyFactory(gl, control);
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    host: undefined,
    viewport: { ...VP },
    options: {
      html: letterboxHtml(),
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: stub },
    },
  });
  return { boot, envBundle, gl, control };
}

test('M1338: wrapped beginFrame viewport/scissor calls bypass the letterbox proxy while game draws stay mapped', async () => {
  const { boot, gl } = makeBoot();
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    assert.ok(gl.viewport.__airViewportProxyState, 'letterbox viewport proxy installed');
    assert.ok(gl.scissor.__airScissorProxyState, 'letterbox scissor proxy installed');

    // Full tick: beginFrame (bypassed) -> game rAF drain (proxied) -> AIR drawPlan (bypassed).
    gl.clearCallLog();
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(boot.window.__gameFrames, 1, 'game rAF drained');
    const views = viewportCalls(gl);
    assert.deepEqual(
      views[0],
      AIR_FULL,
      `beginFrame _applyRenderState viewport forwarded verbatim (got ${JSON.stringify(views)})`,
    );
    assert.ok(
      views.some((c) => c[0] === 0 && c[1] === 75 && c[2] === 950 && c[3] === 750),
      `game drain viewport was letterbox-mapped (got ${JSON.stringify(views)})`,
    );
    assert.ok(
      views.some((c) => c[0] === 0 && c[1] === 0 && c[2] === 950 && c[3] === 900),
      `AIR drawPlan viewport arrived verbatim (got ${JSON.stringify(views)})`,
    );
    assert.equal(
      views.some((c) => c[0] === 0 && c[1] === 75 && c[2] === 950 && c[3] === 900),
      false,
      `beginFrame full-viewport call was never letterbox-shifted (got ${JSON.stringify(views)})`,
    );
    const scissors = scissorCalls(gl);
    assert.deepEqual(scissors[0], AIR_FULL, 'beginFrame scissor forwarded verbatim');
    assert.ok(
      scissors.some((c) => c[0] === 0 && c[1] === 75 && c[2] === 950 && c[3] === 750),
      `game drain scissor was letterbox-mapped (got ${JSON.stringify(scissors)})`,
    );

    // After the tick the proxy is armed again for ordinary game calls.
    gl.clearCallLog();
    gl.viewport(0, 0, 1000, 750);
    gl.scissor(0, 0, 1000, 750);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 75, 1000, 750]);
    assert.deepEqual(scissorCalls(gl).at(-1), [0, 75, 1000, 750]);

    // Direct wrapped beginFrame: bypass applies, then restores.
    gl.clearCallLog();
    boot.runtimeHandle.renderer.beginFrame({ timestamp: 24 });
    assert.deepEqual(viewportCalls(gl)[0], AIR_FULL, 'direct wrapped beginFrame viewport verbatim');
    gl.clearCallLog();
    gl.viewport(GAME_SUB[0], GAME_SUB[1], GAME_SUB[2], GAME_SUB[3]);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 75, 950, 750], 'proxy re-armed right after beginFrame returns');
  } finally {
    boot.dispose();
  }
});

test('M1338: beginFrame bypass is restored via finally even when beginFrame throws', async () => {
  const { boot, gl, control } = makeBoot();
  try {
    await boot.init();
    gl.clearCallLog();
    control.throwOnBegin = true;
    assert.throws(
      () => boot.runtimeHandle.renderer.beginFrame({ timestamp: 16 }),
      /beginFrame exploded/,
    );
    assert.deepEqual(
      viewportCalls(gl)[0],
      AIR_FULL,
      `throwing beginFrame still forwarded its viewport verbatim (got ${JSON.stringify(viewportCalls(gl))})`,
    );
    assert.deepEqual(scissorCalls(gl)[0], AIR_FULL, 'throwing beginFrame forwarded scissor verbatim');
    // Proxy must be armed again after the thrown call unwound the bypass.
    gl.clearCallLog();
    gl.viewport(GAME_SUB[0], GAME_SUB[1], GAME_SUB[2], GAME_SUB[3]);
    gl.scissor(GAME_SUB[0], GAME_SUB[1], GAME_SUB[2], GAME_SUB[3]);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 75, 950, 750], 'viewport proxy active after throw');
    assert.deepEqual(scissorCalls(gl).at(-1), [0, 75, 950, 750], 'scissor proxy active after throw');
    // And a full render with the throw disabled still works normally.
    gl.clearCallLog();
    const result = boot.render(32);
    assert.equal(result.rendered, true);
    assert.deepEqual(viewportCalls(gl)[0], AIR_FULL, 'next tick beginFrame still bypassed');
    assert.ok(
      viewportCalls(gl).some((c) => c[0] === 0 && c[1] === 75 && c[2] === 950 && c[3] === 750),
      'next tick game drain viewport still mapped',
    );
  } finally {
    boot.dispose();
  }
});
