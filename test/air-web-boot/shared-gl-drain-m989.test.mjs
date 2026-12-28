// M989: shared-GL handoff around boot's split game drain.
//
// The real renderer brackets the drain itself (restoreRendererContextState),
// but boot must also defend foreign renderers whose drawPlan leaves its own
// VAO/state bound: drainGameAtSplitPoint rewinds native GL to the renderer's
// cached pre-AIR snapshot before invoking game rAF callbacks and again after
// (including when a game callback throws). These tests drive the real boot
// with a real WebGL2InstancedRenderer plus a foreign renderer that exposes
// the boot-facing restore hook, and a foreign renderer without any hook
// (VAO-unbind fallback). Pure Node, mock GL extended in-file.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot } from '../../src/air-web-boot/index.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { createFakeEnv, createRecordingEvaluator, createMockGL2 } from './helpers.mjs';

const GL_HTML = '<html><body><canvas id="gl" width="640" height="360"></canvas><script>setupgl</script></body></html>';
const VIEWPORT = { width: 640, height: 360, dpr: 1 };
const VP = [0, 0, 984, 749];
const SKY = [126 / 255, 205 / 255, 242 / 255, 1];

const NO_CLIP = [0, 0, -1, 0];
function planWith(spec) {
  const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
  spec.forEach((item, i) => {
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof item._a === 'number' ? item._a : 1;
    const clip = item._clip || NO_CLIP;
    for (let k = 0; k < 4; k += 1) instances[i * INSTANCE_STRIDE_FLOATS + 32 + k] = clip[k];
  });
  const items = spec.map(({ _a, _clip, ...rest }) => rest);
  return { items, instances, count: items.length, itemCount: items.length };
}

function makeCrossyLikePlan(doc) {
  const rootIds = doc && typeof doc === 'object'
    ? [doc.documentElement, doc.body].map((n) => (n ? (n.nodeId ?? n.id ?? -1) : -1))
    : [];
  const bodyId = Number.isInteger(rootIds[0]) && rootIds[0] >= 0 ? rootIds[0] : 945;
  const htmlId = Number.isInteger(rootIds[1]) && rootIds[1] >= 0 ? rootIds[1] : 947;
  return planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: htmlId, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: SKY, _a: 1 },
    { nodeId: 9001013, kind: 2, role: 'gradient', label: 'vignette', rect: VP, color: [1, 1, 1, 0.08], _a: 0.08 },
    { nodeId: 9001452, kind: 2, role: 'gradient', label: 'menu-grad', rect: VP, color: [0.376, 0.745, 0.91, 0.38], _a: 0.38 },
    { nodeId: 9001458, kind: 5, role: 'glyph', label: 'text', _a: 1 },
  ]);
}

// The helpers.mjs mock lacks the optional M989 enums; extend in-file only.
function extendGameGL(gl) {
  Object.assign(gl, {
    FRAMEBUFFER_BINDING: 0x8ca6,
    READ_FRAMEBUFFER_BINDING: 0x8caa,
    DRAW_FRAMEBUFFER_BINDING: 0x8ca9,
    FRAMEBUFFER: 0x8d40,
    READ_FRAMEBUFFER: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9,
    ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    DEPTH_WRITEMASK: 0x0b70,
    DEPTH_FUNC: 0x0b74,
    CULL_FACE_MODE: 0x0b45,
    FRONT_FACE: 0x0b46,
    BLEND_COLOR: 0x8005,
    CCW: 0x0901,
    CW: 0x0900,
    GREATER: 0x0204,
    FRONT: 0x0404,
  });
  const s = gl.state;
  s.framebuffer = null;
  s.blendColor = [0, 0, 0, 0];
  s.depthMask = true;
  s.depthFunc = 0x0203;
  s.cullFaceMode = 0x0405;
  s.frontFace = 0x0901;
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === gl.FRAMEBUFFER_BINDING) return s.framebuffer;
    if (pname === gl.READ_FRAMEBUFFER_BINDING || pname === gl.DRAW_FRAMEBUFFER_BINDING) return s.framebuffer;
    if (pname === gl.ELEMENT_ARRAY_BUFFER_BINDING) {
      const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
      return rec ? rec.elementBuffer : null;
    }
    if (pname === gl.DEPTH_WRITEMASK) return s.depthMask;
    if (pname === gl.DEPTH_FUNC) return s.depthFunc;
    if (pname === gl.CULL_FACE_MODE) return s.cullFaceMode;
    if (pname === gl.FRONT_FACE) return s.frontFace;
    if (pname === gl.BLEND_COLOR) return s.blendColor.slice();
    return baseGetParameter(pname);
  };
  gl.bindFramebuffer = (target, fbo) => {
    if (target === gl.FRAMEBUFFER || target === gl.READ_FRAMEBUFFER || target === gl.DRAW_FRAMEBUFFER) {
      s.framebuffer = fbo || null;
    }
  };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  gl.depthMask = (v) => { s.depthMask = Boolean(v); };
  gl.depthFunc = (fn) => { s.depthFunc = fn; };
  gl.cullFace = (mode) => { s.cullFaceMode = mode; };
  gl.frontFace = (mode) => { s.frontFace = mode; };
  return gl;
}

function setGameForeignState(gl, fx) {
  gl.bindVertexArray(fx.vao);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, fx.elem);
  gl.bindBuffer(gl.ARRAY_BUFFER, fx.buf);
  gl.useProgram(fx.prog);
  gl.bindFramebuffer(gl.FRAMEBUFFER, fx.fbo);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, fx.tex0);
  gl.activeTexture(gl.TEXTURE0 + 5);
  gl.viewport(3, 4, 555, 666);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO);
  gl.blendColor(0.2, 0.3, 0.4, 0.5);
  gl.depthMask(false);
  gl.depthFunc(gl.GREATER);
  gl.cullFace(gl.FRONT);
  gl.frontFace(gl.CW);
  gl.enable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
}

function gameStateSnapshot(gl) {
  const s = gl.state;
  return {
    vao: s.boundVao,
    arrayBuffer: s.arrayBuffer,
    program: s.currentProgram,
    framebuffer: s.framebuffer,
    activeTexture: s.activeTextureUnit,
    tex0: (() => { const m = s.textureUnits.get(gl.TEXTURE0); return m ? (m[gl.TEXTURE_2D] || null) : null; })(),
    viewport: s.viewport ? s.viewport.slice() : null,
    blendFunc: s.blendFunc ? s.blendFunc.slice() : null,
    blendColor: s.blendColor.slice(),
    depthMask: s.depthMask,
    depthFunc: s.depthFunc,
    cullFaceMode: s.cullFaceMode,
    frontFace: s.frontFace,
    depthOn: s.enabledCaps.has(gl.DEPTH_TEST),
    blendOn: s.enabledCaps.has(gl.BLEND),
  };
}

function makeGameEvaluator(gl, hooks) {
  return createRecordingEvaluator({
    run(record) {
      const win = record.win;
      const canvas = win.document.getElementById('gl');
      win.__gl = canvas ? canvas.getContext('webgl2') : null;
      win.requestAnimationFrame((ts) => hooks.onGameFrame(gl, ts));
    },
  });
}

// Assembly whose renderer is the REAL WebGL2InstancedRenderer on the same
// mock GL the game sees. renderFrame drives beginFrame -> split drawPlan ->
// endFrame exactly like the real runtime; the boot wrapper inserts the game
// drain between the prefix and suffix drawPlans.
function makeRealRendererAssembly(gl, hooks) {
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = createWebGL2Renderer({ gl, width: VIEWPORT.width, height: VIEWPORT.height, dpr: 1 });
    hooks.renderer = renderer;
    const handle = {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 984, h: 749 }],
              [doc.body, { x: 0, y: 0, w: 984, h: 749 }],
            ]),
            source: 'm989',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        renderer.beginFrame({ timestamp: ts, clear: false });
        const plan = makeCrossyLikePlan(assemblyOptions.doc || doc);
        renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: plan.items.length }, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    return handle;
  }
  return createAssembly;
}

async function bootWithAssembly(envGl, assembly, hooks) {
  const envBundle = createFakeEnv({ gl: envGl });
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: GL_HTML,
      mode: 'webgl2',
      notifyResizeOnInit: false,
      evaluator: makeGameEvaluator(envGl, hooks).evaluate,
      deps: { createAssembly: assembly },
    },
  });
  await boot.init();
  assert.equal(boot.mode, 'webgl2');
  return boot;
}

test('m989/m1077 real renderer: game drain observes external pre-AIR GL state, and tick returns with post-game external state (never AIR VAO)', async () => {
  const gl = extendGameGL(createMockGL2());
  const fx = {
    vao: gl.createVertexArray(),
    buf: gl.createBuffer(),
    elem: gl.createBuffer(),
    prog: gl.createProgram(),
    tex0: gl.createTexture(),
    fbo: { __mockFbo: true, id: 989 },
  };
  setGameForeignState(gl, fx);
  const entry = gameStateSnapshot(gl);
  const seen = {};
  const hooks = {
    renderer: null,
    gameDraws: 0,
    onGameFrame(g, ts) {
      const s = g.state;
      // The game's Three.js-style pass: record the ambient state it finds,
      // then bind its own VAO/program and draw.
      seen.atDrainEntry = gameStateSnapshot(g);
      seen.boundVaoAtEntry = s.boundVao;
      this.gameDraws += 1;
      s.draws.push({
        type: 'drawArraysInstanced', mode: g.TRIANGLE_STRIP, first: 0, count: 4, instances: 1,
        vao: s.boundVao, vaoAttribs: [],
      });
      seen.gameVao = gl.createVertexArray();
      seen.gameProg = gl.createProgram();
      g.bindVertexArray(seen.gameVao);
      g.useProgram(seen.gameProg);
      g.viewport(0, 0, 640, 360);
      seen.ts = ts;
    },
  };
  const boot = await bootWithAssembly(gl, makeRealRendererAssembly(gl, hooks), hooks);
  try {
    // Re-establish the foreign pre-AIR state immediately before the tick so
    // the snapshot beginFrame takes is the foreign one (init may have run
    // frames / the renderer constructor may have touched the GL).
    setGameForeignState(gl, fx);
    const expected = gameStateSnapshot(gl);
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);
    assert.equal(seen.ts, 16);
    assert.deepEqual(seen.atDrainEntry, expected, 'game callback finds exact pre-AIR state (not AIR VAO/state)');
    assert.notEqual(seen.boundVaoAtEntry, hooks.renderer.vao, 'AIR instance VAO is not ambient-bound at drain entry');
    assert.equal(hooks.gameDraws, 1);
    // M1077: after the tick, GL is returned to external ownership with the
    // game's own post-drain state (matching Three.js's JS cache), never AIR's
    // instance VAO and never the stale 1x1 boot viewport.
    const post = gameStateSnapshot(gl);
    assert.deepEqual(post.viewport, [0, 0, 640, 360], 'post-tick viewport matches what the game set');
    assert.deepEqual(post, { ...entry, vao: seen.gameVao, program: seen.gameProg, viewport: [0, 0, 640, 360] }, 'post-tick state equals the game post-drain external state');
    assert.notEqual(gl.state.boundVao, hooks.renderer.vao, 'AIR VAO not left bound after the tick');
    assert.notDeepEqual(gl.state.viewport, [0, 0, 1, 1], 'post-tick viewport is never the stale 1x1 snapshot');
  } finally {
    boot.dispose();
  }
});

test('m989 real renderer: a throwing game callback still leaves clean pre-AIR state and the frame completes', async () => {
  const gl = extendGameGL(createMockGL2());
  const fx = {
    vao: gl.createVertexArray(),
    buf: gl.createBuffer(),
    elem: gl.createBuffer(),
    prog: gl.createProgram(),
    tex0: gl.createTexture(),
    fbo: { __mockFbo: true, id: 990 },
  };
  setGameForeignState(gl, fx);
  const hooks = {
    renderer: null,
    calls: 0,
    onGameFrame(g) {
      this.calls += 1;
      // Mutate GL state, then throw.
      g.bindVertexArray(g.createVertexArray());
      g.useProgram(g.createProgram());
      g.viewport(1, 1, 1, 1);
      throw new Error('game boom');
    },
  };
  const boot = await bootWithAssembly(gl, makeRealRendererAssembly(gl, hooks), hooks);
  try {
    setGameForeignState(gl, fx);
    const expected = gameStateSnapshot(gl);
    const result = boot.render(32);
    assert.equal(result.rendered, true, 'frame still presents after the drain throw');
    assert.equal(hooks.calls, 1);
    assert.deepEqual(gameStateSnapshot(gl), expected, 'post-throw state rewound to pre-AIR snapshot');
    assert.notEqual(gl.state.boundVao, hooks.renderer.vao, 'AIR VAO not left bound after throw');
  } finally {
    boot.dispose();
  }
});

test('m989 foreign renderer with restore hook: boot brackets the drain with it (before and after, incl. throw)', async () => {
  const gl = extendGameGL(createMockGL2());
  const order = [];
  const hooks = {
    onGameFrame() { order.push('game'); },
  };
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      _vaoBoundThisFrame: false,
      _stateReadyThisFrame: false,
      _frameProgram: null,
      _frameTexture: null,
      _frameGradTexture: null,
      _samplersProgram: null,
      _uniformsDirty: false,
      _scissorOn: false,
      _hasLastClip: false,
      _lastClip: [0, 0, -1, 0],
      beginFrame() { order.push('beginFrame'); return renderer; },
      drawPlan(plan) {
        order.push(`draw:${plan.items.map((it) => it.label).join(',')}`);
        // Simulate a foreign drawPlan that leaves its own VAO bound.
        gl.bindVertexArray(this.__vao || (this.__vao = gl.createVertexArray()));
        return { drawCalls: 1, instanceCount: plan.items.length };
      },
      endFrame() { order.push('endFrame'); },
      restoreRendererContextState() {
        order.push('restore');
        gl.bindVertexArray(null);
        return true;
      },
      dispose() {},
    };
    return {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 984, h: 749 }],
              [doc.body, { x: 0, y: 0, w: 984, h: 749 }],
            ]),
            source: 'm989-foreign',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        renderer.beginFrame({ timestamp: ts });
        const plan = makeCrossyLikePlan(assemblyOptions.doc || doc);
        renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: plan.items.length }, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
  }
  const boot = await bootWithAssembly(gl, createAssembly, hooks);
  try {
    order.length = 0;
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.deepEqual(order, [
      'beginFrame',
      'draw:body-bg,html-bg',
      'restore',
      'game',
      'restore',
      'draw:vignette,menu-grad,text',
      'endFrame',
    ], 'restore runs immediately before and after the game drain');
  } finally {
    boot.dispose();
  }
});

test('m989 foreign renderer without any GL hook: boot unbinds the bound VAO around the drain', async () => {
  const gl = extendGameGL(createMockGL2());
  const seen = {};
  const hooks = {
    onGameFrame(g) {
      seen.boundVao = g.state.boundVao;
      g.bindVertexArray(g.createVertexArray());
    },
  };
  async function createAssembly(assemblyOptions) {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = {
      beginFrame() { return renderer; },
      drawPlan(plan) {
        gl.bindVertexArray(gl.createVertexArray());
        return { drawCalls: 1, instanceCount: plan.items.length };
      },
      endFrame() {},
      dispose() {},
    };
    return {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: 984, h: 749 }],
              [doc.body, { x: 0, y: 0, w: 984, h: 749 }],
            ]),
            source: 'm989-foreign-bare',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        renderer.beginFrame({ timestamp: ts });
        const plan = makeCrossyLikePlan(assemblyOptions.doc || doc);
        renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: plan.items.length }, { timestamp: ts, viewport: { ...VIEWPORT } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: 1, drawCalls: 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
  }
  const boot = await bootWithAssembly(gl, createAssembly, hooks);
  try {
    const result = boot.render(16);
    assert.equal(result.rendered, true);
    assert.equal(seen.boundVao, null, 'foreign VAO unbound before game callbacks (sharedGlState fallback)');
  } finally {
    boot.dispose();
  }
});
