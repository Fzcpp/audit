// M990: virtual WebGL canvas letterbox geometry vs the shared screen canvas.
//
// M937 §3.2/§4.4 (boxhead): the virtual canvas sits in a letterbox rect
// {x:0,y:75,w:1000,h:750} inside a 1000x900 viewport with backing 1000x750,
// but the native shared canvas stayed 1000x900 pinned at top:0 and AIR's
// overlay forced `viewport(0,0,pixelWidth,pixelHeight)` — so the 3D stage
// drew shifted up (AIR player y≈265 vs Chrome y≈450) and mis-scaled.
//
// Invariant pinned here (see applyScreenCanvasSizing in boot.mjs):
//   - The native canvas keeps its full-viewport CSS box and viewport*dpr
//     backing, so AIR overlay coordinates (1:1 from viewport CSS px) and HUD
//     in the letterbox bars (y < 75) land on the same screen pixels as Chrome.
//   - A viewport proxy on the shared GL context translates the game's
//     default-framebuffer viewport() into the virtual canvas's layout
//     sub-rect at the rect's own scale (native px per CSS px times
//     rect/backing): at dpr=1 the mapping is 1:1, so the virtual canvas
//     center lands at screen (500,450) inside the 1000x900 viewport.
//   - The owning virtual canvas's width/height writes sync the native
//     backing size (Chrome element semantics for Three.js setSize).
//   - Full-viewport (non-letterbox) games are unchanged: identity mapping.
//   - (r2) The viewport/scissor proxy is removed on dispose — originals
//     restored, markers cleared — and `endFrame`'s snapshot restore runs
//     through the bypass so the already-mapped native game viewport
//     (snapshot via getParameter) is re-installed verbatim, never
//     double-mapped. Game `gl.scissor` maps like `viewport`; AIR's own
//     scissor stays verbatim. `screenCanvas` diagnostics keep the
//     pre-M990 shape (no `letterbox` key) when no mapping exists.
//
// Pure Node (stub assembly + mock GL); no Chrome required.

import test from 'node:test';
import assert from 'node:assert/strict';


import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory as createBaseStubAssemblyFactory,
  readCoreWasm,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

// Single-tree stub: the assembly owns the live document the boot created
// (`assemblyOptions.doc`), and layout nodes are keyed by that document's nodes.
function createStubAssemblyFactory(options = {}) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const liveDoc = assemblyOptions && assemblyOptions.doc ? assemblyOptions.doc : null;
    const customBuilder = options && typeof options.buildLayoutNodes === 'function' ? options.buildLayoutNodes : null;
    const patched = {
      ...(options || {}),
      buildLayoutNodes(assemblyDoc, root, ctx) {
        const doc = liveDoc || assemblyDoc;
        if (customBuilder) return customBuilder(doc, root, ctx);
        const nodes = new Map();
        if (doc && doc.body) {
          nodes.set(doc.documentElement, { x: 0, y: 0, w: 800, h: 600 });
          nodes.set(doc.body, { x: 0, y: 0, w: 800, h: 600 });
        }
        return nodes;
      },
    };
    const base = createBaseStubAssemblyFactory(patched);
    const handle = await base(assemblyOptions);
    if (liveDoc) {
      handle.doc = liveDoc;
      handle.root = liveDoc.documentElement;
    }
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

const VP = { width: 1000, height: 900, dpr: 1 };
const LETTERBOX = { x: 0, y: 75, w: 1000, h: 750 };
const FULL = { x: 0, y: 0, w: 1000, h: 900 };

function letterboxHtml() {
  return '<html><body>'
    + '<div id="hud" style="position:absolute;top:20px;left:10px;width:200px;height:30px"></div>'
    + '<canvas id="stage" width="1000" height="750"></canvas>'
    + '<script>setupgl</script></body></html>';
}

function fullHtml() {
  return '<html><body>'
    + '<canvas id="stage" width="1000" height="900"></canvas>'
    + '<script>setupgl</script></body></html>';
}

function glSetupEvaluator() {
  return createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('stage');
      const gl = canvas.getContext('webgl2');
      record.win.__canvas = canvas;
      record.win.__gl = gl;
      // One game rAF tick: Three.js sets its viewport from its backing size.
      if (typeof record.win.requestAnimationFrame === 'function') {
        record.win.requestAnimationFrame(() => {
          record.win.__gameFrames = (record.win.__gameFrames || 0) + 1;
          gl.viewport(0, 0, canvas.width, canvas.height);
        });
      }
    },
  });
}

function stubWithBoxes(boxes) {
  return createStubAssemblyFactory({
    buildLayoutNodes(assemblyDoc) {
      const nodes = new Map();
      nodes.set(assemblyDoc.documentElement, { x: 0, y: 0, w: VP.width, h: VP.height });
      nodes.set(assemblyDoc.body, { x: 0, y: 0, w: VP.width, h: VP.height });
      for (const [id, box] of Object.entries(boxes)) {
        const el = assemblyDoc.getElementById(id);
        if (el) nodes.set(el, box);
      }
      return nodes;
    },
  });
}

// Minimal assembly factory whose renderer replays AIR's own
// `_applyRenderState` viewport(0,0,pixelWidth,pixelHeight) call inside every
// drawPlan pass — boot wraps renderer.drawPlan, so the call runs inside the
// letterbox bypass window and must arrive verbatim.
function airViewportStubFactory(gl, boxes) {
  const instances = [];
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const root = doc.documentElement;
    const renderer = {
      beginFrame() { return renderer; },
      drawPlan() {
        gl.viewport(0, 0, VP.width, VP.height);
        // M990 r2: replay AIR's own `_applyBatchScissor` verbatim call too.
        gl.scissor(0, 0, VP.width, VP.height);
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
        for (const [id, box] of Object.entries(boxes)) {
          const el = doc.getElementById(id);
          if (el) nodes.set(el, box);
        }
        return { nodes, source: 'stub', stats: {} };
      },
    };
    const handle = {
      version: 'stub-assembly/1',
      doc,
      root,
      renderer,
      layoutEngine,
      renderFrame() {
        layoutEngine.layoutTree(root, {});
        renderer.beginFrame({});
        renderer.drawPlan({ instances: new Float32Array(0), count: 0 }, { instanceCount: 0 }, {});
        renderer.endFrame({});
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return { renders: 0, stub: true }; },
      diagnostics() { return { engine: 'stub' }; },
      ready: Promise.resolve({ ok: true, loaded: false }),
      dispose() { renderer.dispose(); },
    };
    instances.push(handle);
    return handle;
  }
  createAssembly.instances = instances;
  return createAssembly;
}

function letterboxBoot(extra = {}) {
  const vp = extra.viewport || VP;
  const envBundle = createFakeEnv({ width: vp.width, height: vp.height, dpr: vp.dpr });
  const evaluator = glSetupEvaluator();
  const stub = typeof extra.stubFactory === 'function'
    ? extra.stubFactory(envBundle.gl)
    : (extra.stub || (extra.airViewport
      ? airViewportStubFactory(envBundle.gl, { stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } })
      : stubWithBoxes({ stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } })));
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    host: extra.host,
    viewport: { ...vp },
    options: {
      html: extra.html || letterboxHtml(),
      mode: 'webgl2',
      evaluator: evaluator.evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: stub },
    },
  });
  return { boot, envBundle, evaluator };
}

// GL viewport() calls recorded by the mock, as [x,y,w,h] tuples. The mock
// records every call through its wrapper; filter to viewport only.
function viewportCalls(gl) {
  return gl.callsOf('viewport').map((args) => [...args]);
}

test('m990: native screen canvas stays full-viewport and letterbox mapping is exposed', async () => {
  const { boot, envBundle } = letterboxBoot();
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const screen = envBundle.screenCanvas;
    // Native backing + CSS box: full viewport, never offset/shrunk.
    assert.equal(screen.width, 1000);
    assert.equal(screen.height, 900);
    assert.equal(screen.style.width, '1000px');
    assert.equal(screen.style.height, '900px');
    assert.equal(screen.style.left, '0px');
    assert.equal(screen.style.top, '0px');
    assert.equal(screen.style.position, 'fixed');
    const info = boot.getDiagnostics().screenCanvas;
    assert.equal(info.width, 1000);
    assert.equal(info.height, 900);
    assert.ok(info.letterbox, 'shared mode exposes the letterbox mapping');
    assert.deepEqual(info.letterbox.rect, { x: 0, y: 75, width: 1000, height: 750 });
    assert.equal(info.letterbox.offsetYPx, 75);
    assert.equal(info.letterbox.ratioX, 1);
    assert.equal(info.letterbox.ratioY, 1, 'dpr=1 letterbox maps 1:1 onto its own rect rows');
  } finally {
    boot.dispose();
  }
});

test('m990: game viewport at virtual center maps to screen (500,450); AIR overlay viewport stays verbatim', async () => {
  const { boot, envBundle } = letterboxBoot({ airViewport: true });
  try {
    await boot.init();
    const gl = envBundle.gl;
    const canvas = boot.doc.getElementById('stage');
    assert.equal(canvas.width, 1000);
    assert.equal(canvas.height, 750);

    // Game pass: Three.js sets viewport(0,0,1000,750) on its 1000x750
    // backing. At dpr=1 the rect maps 1:1: the rect bottom (CSS 825) sits
    // at GL row 900-825 = 75, so the viewport lands at native y=75 with
    // height 750 — the sub-rectangle covering CSS y 75..825 (HUD bars
    // above/below untouched).
    gl.viewport(0, 0, 1000, 750);
    const gameCalls = viewportCalls(gl);
    assert.deepEqual(gameCalls[gameCalls.length - 1], [0, 75, 1000, 750],
      'game viewport translated into the letterbox sub-rect at 1:1');
    // Center mapping (M937 acceptance): NDC center of the game pass lands
    // at GL row 75+375=450 -> compositor CSS y = 900-450 = 450, x = 500.
    // Screen (500,450) — exactly where Chrome puts the boxhead stage
    // center (AIR previously drew it at y≈265, shifted up by the bar).
    const [, gy, , gh] = gameCalls[gameCalls.length - 1];
    assert.equal(900 - (gy + gh / 2), 450, 'game center maps to screen CSS (500,450)');
    assert.equal(900 - gy, 825, 'letterbox bottom edge at CSS 825');
    assert.equal(900 - (gy + gh), 75, 'letterbox top edge at CSS 75');

    // AIR overlay pass through the wrapped drawPlan + game drain: the
    // game's rAF tick (registered above) runs inside the split drain and
    // its viewport(0,0,1000,750) must be letterbox-mapped; AIR's own
    // overlay passes (stub renderer replays _applyRenderState's
    // viewport(0,0,1000,900) inside drawPlan) must arrive verbatim, so HUD
    // at y=20 renders at screen y=20.
    gl.clearCallLog();
    assert.equal(boot.render(16).rendered, true);
    assert.equal(boot.window.__gameFrames, 1, 'game rAF ran inside the tick drain');
    const calls = viewportCalls(gl);
    assert.ok(calls.some((c) => c[0] === 0 && c[1] === 75 && c[2] === 1000 && c[3] === 750),
      `in-drain game viewport was letterbox-mapped (got ${JSON.stringify(calls)})`);
    assert.ok(calls.some((c) => c[0] === 0 && c[1] === 0 && c[2] === 1000 && c[3] === 900),
      `AIR overlay viewport arrived verbatim through drawPlan (got ${JSON.stringify(calls)})`);
    // And the proxy is still armed for the next game call afterwards.
    gl.viewport(0, 0, 1000, 750);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 75, 1000, 750],
      'proxy re-arms for game calls after the overlay pass');
    const hud = boot.doc.getElementById('hud');
    assert.equal(hud.getBoundingClientRect().top, 20, 'HUD box itself stays at viewport y=20');
  } finally {
    boot.dispose();
  }
});

test('m990: Three-style canvas.width/height writes sync the native backing size, then restore full-viewport', async () => {
  const { boot, envBundle } = letterboxBoot();
  try {
    await boot.init();
    const screen = envBundle.screenCanvas;
    const canvas = boot.doc.getElementById('stage');
    assert.equal(screen.width, 1000);
    assert.equal(screen.height, 900);

    // renderer.setSize(800, 600) + setPixelRatio(1)-style attribute writes.
    canvas.width = 800;
    // The hook syncs the written dimension and restores the full-viewport
    // backing for the shared surface (native stays viewport-sized).
    assert.equal(screen.width, 1000, 'shared surface restored to viewport backing after the sync');
    assert.equal(screen.height, 900);
    canvas.height = 600;
    assert.equal(screen.width, 1000);
    assert.equal(screen.height, 900);

    // The proxy ratio follows the new backing size immediately (no layout
    // pass needed): the rect is still 1000x750 CSS but the backing is now
    // 800x600, so one game px covers 1000/800 CSS px horizontally and
    // 750/600 vertically (ratio 1.25 both). viewport(0,0,800,600):
    // nx = 0, nw = 800*1.25 = 1000; the backing bottom edge is 0 px below
    // the rect top, so GL y = 900 - 75 - 0 = 825?? No: GL y of the rect
    // *bottom* (CSS 825) is 900-825 = 75. The flip term (bh-y-h)=0 is the
    // distance from the game viewport's bottom edge to the backing's
    // bottom edge — both edges coincide at the rect bottom, so
    // ny = 900 - 75(offsetY) - 0*1.25... offsetY here is the rect-top
    // offset in native px (75); ny = nativeH - offsetYPx - 0 = 825 would
    // place the viewport bottom at GL 825 = CSS 75 (the rect TOP). The
    // correct bottom is GL 75. So the formula needs the distance from
    // the viewport bottom to the *rect bottom in CSS px*
    // ((bh-(y+h)) * rect.h/bh), subtracted from the rect-bottom GL row
    // (nativeH - rectBottomCSS = 75) — which is exactly
    // nativeH - offsetYPx - rect.h - (bh-y-h)*ratioY = 75 - 0 = 75.
    // (Fixed in boot.mjs; asserted here.)
    const gl = envBundle.gl;
    gl.clearCallLog();
    gl.viewport(0, 0, 800, 600);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 75, 1000, 750]);
  } finally {
    boot.dispose();
  }
});

// --- M375: full-viewport rect with a scaled game backing (Three auto-quality
// pixelRatio < 1) is NOT identity: the game's viewport(0,0,bw,bh) is
// denominated in its own backing px, so it must be rescaled into the native
// buffer instead of being forwarded verbatim into the bottom-left sub-rect.

test('m375: full-viewport rect with 0.6 game backing rescales viewport to the native buffer', async () => {
  // boxhead auto-quality tier 3: pixelRatio 0.6 -> Three sets the virtual
  // canvas backing to 600x540 and calls gl.viewport(0,0,600,540). Layout rect
  // is the whole 1000x900 viewport, native buffer is 1000x900.
  const { boot, envBundle } = letterboxBoot({
    html: fullHtml(),
    stub: stubWithBoxes({ stage: FULL }),
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const gl = envBundle.gl;
    const canvas = boot.doc.getElementById('stage');
    canvas.width = 600;
    canvas.height = 540;
    assert.equal(canvas.width, 600);
    assert.equal(canvas.height, 540);
    // Native backing stays full-viewport.
    assert.equal(envBundle.screenCanvas.width, 1000);
    assert.equal(envBundle.screenCanvas.height, 900);
    const info = boot.getDiagnostics().screenCanvas;
    assert.ok(info.letterbox, 'scaled full-viewport backing exposes a letterbox mapping');
    assert.deepEqual(info.letterbox.rect, { x: 0, y: 0, width: 1000, height: 900 });
    assert.equal(info.letterbox.offsetXPx, 0);
    assert.equal(info.letterbox.offsetYPx, 0);
    assert.equal(info.letterbox.ratioX, 1000 / 600);
    assert.equal(info.letterbox.ratioY, 900 / 540);

    gl.clearCallLog();
    gl.viewport(0, 0, 600, 540);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 0, 1000, 900],
      'game viewport in 0.6-scaled backing px maps to the full native buffer');
  } finally {
    boot.dispose();
  }
});

test('m375: renderScale 0.5 and 0.75 full-viewport backings map to the native buffer', async () => {
  for (const [scale, bw, bh] of [[0.5, 500, 450], [0.75, 750, 675]]) {
    const { boot, envBundle } = letterboxBoot({
      html: fullHtml(),
      stub: stubWithBoxes({ stage: FULL }),
    });
    try {
      await boot.init();
      const gl = envBundle.gl;
      const canvas = boot.doc.getElementById('stage');
      canvas.width = bw;
      canvas.height = bh;
      const info = boot.getDiagnostics().screenCanvas;
      assert.ok(info.letterbox, `scale ${scale}: mapping exposed`);
      assert.equal(info.letterbox.ratioX, 1000 / bw, `scale ${scale}: ratioX`);
      assert.equal(info.letterbox.ratioY, 900 / bh, `scale ${scale}: ratioY`);
      gl.clearCallLog();
      gl.viewport(0, 0, bw, bh);
      assert.deepEqual(viewportCalls(gl).at(-1), [0, 0, 1000, 900],
        `scale ${scale}: game viewport ${bw}x${bh} maps to 1000x900 native`);
    } finally {
      boot.dispose();
    }
  }
});

test('m375: dpr=2 with scale 0.6 game backing maps into the 2000x1800 native buffer', async () => {
  const vp2 = { width: 1000, height: 900, dpr: 2 };
  const full2 = { x: 0, y: 0, w: 1000, h: 900 };
  const { boot, envBundle } = letterboxBoot({
    viewport: vp2,
    html: fullHtml(),
    stub: stubWithBoxes({ stage: full2 }),
  });
  try {
    await boot.init();
    const gl = envBundle.gl;
    const screen = envBundle.screenCanvas;
    assert.equal(screen.width, 2000);
    assert.equal(screen.height, 1800);
    const canvas = boot.doc.getElementById('stage');
    // Three setPixelRatio(0.6) on a 1000x900 CSS canvas at dpr=2 -> backing
    // 1200x1080 (CSS size * pixelRatio, where pixelRatio includes the dpr).
    canvas.width = 1200;
    canvas.height = 1080;
    const info = boot.getDiagnostics().screenCanvas;
    assert.equal(info.width, 2000);
    assert.equal(info.height, 1800);
    assert.ok(info.letterbox, 'dpr=2 scaled backing exposes a letterbox mapping');
    assert.equal(info.letterbox.ratioX, 2000 / 1200);
    assert.equal(info.letterbox.ratioY, 1800 / 1080);
    gl.clearCallLog();
    gl.viewport(0, 0, 1200, 1080);
    assert.deepEqual(viewportCalls(gl).at(-1), [0, 0, 2000, 1800],
      'game viewport in dpr2/0.6 backing px maps to the full 2000x1800 native buffer');
  } finally {
    boot.dispose();
  }
});

test('m375: fractional-DPR full-viewport identity keeps near-unity ratio (no letterbox key)', async () => {
  // P2: vpW=325 at dpr=1.25 -> native 406; an unscaled game backing is also
  // 406x375, so ratioX = (406/325)*(325/406) round-trips to 0.9999999999999999.
  // The near-unity shortcut must still treat this as identity: no `letterbox`
  // diagnostics key and verbatim passthrough of the game viewport.
  const vpFrac = { width: 325, height: 300, dpr: 1.25 };
  const fullFrac = { x: 0, y: 0, w: 325, h: 300 };
  const { boot, envBundle } = letterboxBoot({
    viewport: vpFrac,
    html: fullHtml(),
    stub: stubWithBoxes({ stage: fullFrac }),
  });
  try {
    await boot.init();
    const screen = envBundle.screenCanvas;
    assert.equal(screen.width, 406);
    assert.equal(screen.height, 375);
    const canvas = boot.doc.getElementById('stage');
    canvas.width = 406;
    canvas.height = 375;
    const info = boot.getDiagnostics().screenCanvas;
    assert.equal(info.width, 406);
    assert.equal(info.height, 375);
    assert.equal('letterbox' in info, false,
      'fractional-DPR full-viewport identity keeps the pre-M990 diagnostics shape (no letterbox key)');
    const gl = envBundle.gl;
    gl.clearCallLog();
    gl.viewport(0, 0, 406, 375);
    assert.deepEqual(viewportCalls(gl), [[0, 0, 406, 375]],
      'game viewport passes through verbatim at fractional DPR');
  } finally {
    boot.dispose();
  }
});

test('m990: non-letterbox full-viewport game is unchanged (identity mapping, verbatim viewport)', async () => {
  const { boot, envBundle } = letterboxBoot({
    html: fullHtml(),
    stub: stubWithBoxes({ stage: FULL }),
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const screen = envBundle.screenCanvas;
    assert.equal(screen.width, 1000);
    assert.equal(screen.height, 900);
    const info = boot.getDiagnostics().screenCanvas;
    assert.equal('letterbox' in info, false, 'full-viewport game keeps the pre-M990 diagnostics shape (no letterbox key)');
    const gl = envBundle.gl;
    gl.clearCallLog();
    gl.viewport(0, 0, 1000, 900);
    assert.deepEqual(viewportCalls(gl), [[0, 0, 1000, 900]], 'game viewport passes through verbatim');
    assert.equal(boot.render(16).rendered, true);
    const canvas = boot.doc.getElementById('stage');
    canvas.width = 640;
    canvas.height = 480;
    assert.equal(screen.width, 1000, 'native backing stays viewport-sized');
    assert.equal(screen.height, 900);
  } finally {
    boot.dispose();
  }
});

test('m990: sub-viewport viewport calls map with GL bottom-left conversion (partial rect)', async () => {
  const { boot, envBundle } = letterboxBoot();
  try {
    await boot.init();
    const gl = envBundle.gl;
    gl.clearCallLog();
    // Sub-rect viewport: x=100,w=400, y=150,h=300 (virtual backing px,
    // GL bottom-up in the game's buffer). nx = 100, nw = 400.
    // ny = rectBottomGL(75) + y*ratioY(150) = 225; nh = 300.
    // Screen CSS of its bottom edge: 900-(225) = 675 = rect.y + (750-150) ✓.
    gl.viewport(100, 150, 400, 300);
    assert.deepEqual(viewportCalls(gl), [[100, 225, 400, 300]]);
  } finally {
    boot.dispose();
  }
});

test('m990: canvas2d mode is untouched (no letterbox mapping, no proxy)', async () => {
  const envBundle = createFakeEnv({ width: 320, height: 240, dpr: 1 });
  const evaluator = createRecordingEvaluator({
    run(record) {
      const canvas = record.win.document.getElementById('game');
      record.win.__ctx = canvas.getContext('2d');
    },
  });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: '<html><body><canvas id="game" width="320" height="180"></canvas><script>setup2d</script></body></html>',
      evaluator: evaluator.evaluate,
      coreWasm: readCoreWasm(),
      deps: { createAssembly: createStubAssemblyFactory({}) },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.mode, 'webgl2');
    const info = boot.getDiagnostics().screenCanvas;
    assert.equal('letterbox' in info, false, 'canvas2d keeps the pre-M990 diagnostics shape (no letterbox key)');
    assert.equal(envBundle.gl.viewport.__airViewportProxyState, undefined, 'no viewport proxy installed');
    const canvas = boot.doc.getElementById('game');
    canvas.width = 111;
    canvas.height = 77;
    // 2d backings are host-canvas sized on next getContext, not the screen canvas.
    assert.equal(envBundle.screenCanvas.width, 320);
    assert.equal(envBundle.screenCanvas.height, 240);
  } finally {
    boot.dispose();
  }
});

// --- r2 review fixes (rev-m990-x775 P1-1/P1-2, P2-1/P2-2) ---

// Renderer stub mirroring the real renderer's M989/M990 contract:
// beginFrame snapshots the live GL viewport/scissor via getParameter;
// drawPlan replays AIR's own viewport+scissor calls; endFrame restores
// the snapshot values (the boot must run that restore through the
// letterbox bypass, or the native rect double-maps).
function snapshotRendererStubFactory(gl, boxes) {
  const stateless = airViewportStubFactory(gl, boxes);
  return async function createAssembly(assemblyOptions) {
    const handle = await stateless(assemblyOptions);
    const renderer = handle.renderer;
    let saved = null;
    renderer.beginFrame = () => {
      saved = {
        viewport: gl.getParameter(gl.VIEWPORT),
        scissor: gl.getParameter(gl.SCISSOR_BOX),
      };
      return renderer;
    };
    renderer.drawPlan = () => {
      gl.viewport(0, 0, VP.width, VP.height);
      gl.scissor(0, 0, VP.width, VP.height);
      // Game rAF queued during evaluator setup runs inside the split
      // drain; replay its pre-frame setSize viewport+scissor there so the
      // tick exercises drain mapping + overlay bypass + endFrame restore.
      gl.viewport(0, 0, 1000, 750);
      gl.scissor(0, 0, 1000, 750);
      return { drawCalls: 1, instanceCount: 1 };
    };
    renderer.endFrame = () => {
      if (!saved) return;
      const [vx, vy, vw, vh] = saved.viewport;
      gl.viewport(vx, vy, vw, vh);
      const [sx, sy, sw, sh] = saved.scissor;
      gl.scissor(sx, sy, sw, sh);
    };
    return handle;
  };
}

test('m990 r2 P1-1: dispose restores original viewport/scissor and clears proxy markers', async () => {
  const { boot, envBundle } = letterboxBoot();
  const gl = envBundle.gl;
  const originalViewport = gl.viewport;
  const originalScissor = gl.scissor;
  try {
    await boot.init();
    assert.notEqual(gl.viewport, originalViewport, 'proxy installed during boot');
    assert.ok(gl.viewport.__airViewportProxyState, 'viewport proxy marker present');
    assert.ok(gl.scissor.__airScissorProxyState, 'scissor proxy marker present');
    assert.equal(boot.doc._canvasSizeHook.__airLetterboxHook, true, 'doc size hook installed');
  } finally {
    boot.dispose();
  }
  assert.equal(gl.viewport, originalViewport, 'dispose restores the original viewport');
  assert.equal(gl.scissor, originalScissor, 'dispose restores the original scissor');
  assert.equal(gl.__airViewportProxyState, undefined, 'viewport proxy marker cleared');
  assert.equal(gl.__airScissorProxyState, undefined, 'scissor proxy marker cleared');
  assert.equal(boot.doc._canvasSizeHook, undefined, 'doc canvas-size hook detached on dispose');
  // Post-dispose calls are verbatim again (no stale letterbox mapping).
  gl.clearCallLog();
  gl.viewport(0, 0, 1000, 750);
  assert.deepEqual(viewportCalls(gl), [[0, 0, 1000, 750]]);
});

test('m990 r2 P1-2: endFrame snapshot restore is bypassed (no double-map); next game draw without viewport() lands 1:1', async () => {
  const { boot, envBundle } = letterboxBoot({
    stubFactory: (gl) => snapshotRendererStubFactory(gl, { stage: LETTERBOX, hud: { x: 10, y: 20, w: 200, h: 30 } }),
  });
  try {
    await boot.init();
    const gl = envBundle.gl;
    // Game sets its viewport once (virtual backing px) BEFORE the frame,
    // as Three.js does on setSize: proxy-mapped to the native rect.
    gl.viewport(0, 0, 1000, 750);
    assert.deepEqual(gl.state.viewport, [0, 75, 1000, 750]);
    gl.scissor(0, 0, 1000, 750);
    assert.deepEqual(gl.state.scissor, [0, 75, 1000, 750]);

    // One boot tick: beginFrame snapshots [0,75,1000,750]; the drain runs
    // the game rAF (viewport set again, mapped); AIR overlay passes stay
    // verbatim; endFrame must restore the SNAPSHOT verbatim through the
    // bypass — a proxied restore would re-map the native rect to y=150
    // (double-mapped by the letterbox offset).
    gl.clearCallLog();
    assert.equal(boot.render(16).rendered, true);
    assert.deepEqual(gl.state.viewport, [0, 75, 1000, 750],
      'endFrame restored the snapshot viewport verbatim');
    assert.deepEqual(gl.state.scissor, [0, 75, 1000, 750],
      'endFrame restored the snapshot scissor verbatim');
    const calls = viewportCalls(gl);
    assert.ok(calls.some((c) => c[0] === 0 && c[1] === 0 && c[2] === 1000 && c[3] === 900),
      `AIR overlay viewport stayed verbatim (got ${JSON.stringify(calls)})`);
    assert.equal(calls.some((c) => c[1] === 150), false,
      `no double-mapped restore (got ${JSON.stringify(calls)})`);

    // Second game draw WITHOUT re-calling viewport() (Three only calls it
    // on resize): the restored native viewport must still be the
    // letterbox rect, so the pass lands 1:1 at screen center (500,450).
    const [rx, ry, rw, rh] = gl.state.viewport;
    assert.equal(900 - (ry + rh / 2), 450, 'game center still maps to screen CSS y=450');
    assert.equal(rx + rw / 2, 500, 'game center still maps to screen CSS x=500');
  } finally {
    boot.dispose();
  }
});

test('m990 r2 P2-1/P2-2: game scissor maps into the letterbox rect; AIR scissor stays verbatim', async () => {
  const { boot, envBundle } = letterboxBoot({ airViewport: true });
  try {
    await boot.init();
    const gl = envBundle.gl;
    const scissorCalls = () => gl.callsOf('scissor').map((args) => [...args]);

    // Game scissor in virtual backing px (GL bottom-up): full backing,
    // sub-rect, and x-offset cases all land in the letterbox sub-rect.
    gl.clearCallLog();
    gl.scissor(0, 0, 1000, 750);
    assert.deepEqual(scissorCalls(), [[0, 75, 1000, 750]], 'full-backing game scissor maps 1:1');
    gl.clearCallLog();
    gl.scissor(100, 150, 400, 300);
    assert.deepEqual(scissorCalls(), [[100, 225, 400, 300]], 'sub-rect game scissor maps with GL flip');
    gl.clearCallLog();
    gl.viewport(0, 0, 1000, 750);
    gl.scissor(0, 0, 1000, 750);
    assert.deepEqual(gl.state.scissor, [0, 75, 1000, 750]);
    assert.deepEqual(gl.state.viewport, [0, 75, 1000, 750]);
    assert.equal(900 - gl.state.scissor[1], 825, 'scissor bottom edge at canvas bottom CSS 825');
    assert.equal(900 - (gl.state.scissor[1] + gl.state.scissor[3]), 75, 'scissor top edge at canvas top CSS 75');

    // AIR's own pass (inside the wrapped drawPlan) scissoring the full
    // viewport must arrive verbatim so HUD bars are never clipped by a
    // game scissor left mapped — and vice versa, the game scissor after
    // the tick is still letterbox-mapped.
    gl.clearCallLog();
    assert.equal(boot.render(16).rendered, true);
    assert.ok(scissorCalls().some((c) => c[0] === 0 && c[1] === 0 && c[2] === 1000 && c[3] === 900),
      `AIR scissor arrived verbatim through drawPlan (got ${JSON.stringify(scissorCalls())})`);
    gl.scissor(0, 0, 1000, 750);
    assert.deepEqual(scissorCalls().at(-1), [0, 75, 1000, 750], 'game scissor still mapped after the tick');
  } finally {
    boot.dispose();
  }
});
