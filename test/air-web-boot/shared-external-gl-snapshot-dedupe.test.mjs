// M477: boot must not pay for two full shared-external-GL state snapshots
// (each one a ~30-parameter getParameter sweep) in the same frame.
//
// beginFrameWithBootPipeline used to call snapshotSharedExternalGl() right
// before delegating to renderer.beginFrame(), which immediately took its own
// _startFrame() snapshot of the exact same GL state via
// _snapshotContextState() with no GL writes in between. Boot now reuses that
// renderer snapshot instead of sweeping every parameter twice.
//
// This test drives the real boot + real WebGL2InstancedRenderer on a counting
// mock GL and asserts, per frame:
//   - exactly ONE full GL state capture happens at frame begin (baseline: two);
//   - the post-drain capture still happens (game-owned GL changes are followed);
//   - external state is restored field-for-field after the game drain mutates
//     viewport / program / blend / VAO / depth / caps / framebuffer / textures.
//
// Pure Node (mock GL + fake Three-like JS-cached renderer), no browser.

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';

import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createAirGameBoot, createFakeEnv, createMockGL2, createRecordingEvaluator, readCoreWasm } from './helpers.mjs';

const priorInlineProvider = getInlineCoreAdapterProvider();
const priorValueProvider = getValueCoreAdapterProvider();
const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(readCoreWasm()), {});
const inlineAdapter = createInlineCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });
const valueAdapter = createValueCoreAdapter({ exports: coreInstance.exports, memory: coreInstance.exports.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineAdapter);
  setValueCoreAdapterProvider(valueAdapter);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  setValueCoreAdapterProvider(priorValueProvider);
});

const WIDTH = 1000;
const HEIGHT = 900;
const VP = [0, 0, WIDTH, HEIGHT];
const HTML = '<html><body style="margin:0;background:#111"><canvas id="stage" width="1000" height="900"></canvas><div id="hud">score</div><script>game</script></body></html>';

// Parameters read by WebGL2InstancedRenderer._snapshotContextState().
const SNAPSHOT_PNAMES = new Set([
  0x84e0, // ACTIVE_TEXTURE
  0x8069, // TEXTURE_BINDING_2D
  0x0ba2, // VIEWPORT
  0x0c23, // COLOR_WRITEMASK
  0x0c22, // COLOR_CLEAR_VALUE
  0x0c10, // SCISSOR_BOX
  0x85b5, // VERTEX_ARRAY_BINDING
  0x8894, // ARRAY_BUFFER_BINDING
  0x8895, // ELEMENT_ARRAY_BUFFER_BINDING
  0x8b8d, // CURRENT_PROGRAM
  0x80c9, // BLEND_SRC_RGB
  0x80c8, // BLEND_DST_RGB
  0x80cb, // BLEND_SRC_ALPHA
  0x80ca, // BLEND_DST_ALPHA
  0x8009, // BLEND_EQUATION_RGB
  0x883d, // BLEND_EQUATION_ALPHA
  0x8005, // BLEND_COLOR
  0x0b70, // DEPTH_WRITEMASK
  0x0b74, // DEPTH_FUNC
  0x0b45, // CULL_FACE_MODE
  0x0b46, // FRONT_FACE
  0x8ca6, // FRAMEBUFFER_BINDING
  0x8caa, // READ_FRAMEBUFFER_BINDING
  0x8ca9, // DRAW_FRAMEBUFFER_BINDING
]);

function createCountingStatefulGL() {
  const gl = createMockGL2();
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
    COLOR_CLEAR_VALUE: 0x0c22,
    CCW: 0x0901,
    CW: 0x0900,
    LESS: 0x0201,
    LEQUAL: 0x0203,
    GREATER: 0x0204,
    BACK: 0x0405,
    FRONT: 0x0404,
    drawingBufferWidth: WIDTH,
    drawingBufferHeight: HEIGHT,
  });
  const s = gl.state;
  s.viewport = [0, 0, WIDTH, HEIGHT];
  s.scissor = [0, 0, WIDTH, HEIGHT];
  s.blendFunc = [gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE];
  s.depthMask = true;
  s.depthFunc = gl.LEQUAL;
  s.cullFaceMode = gl.BACK;
  s.frontFace = gl.CCW;
  s.framebuffer = null;
  s.blendColor = [0.25, 0.5, 0.75, 1];
  s.clearColor = [0.04, 0.05, 0.15, 1];
  s.colorMask = [true, true, true, true];
  s.enabledCaps.add(gl.DEPTH_TEST);
  s.enabledCaps.add(gl.BLEND);
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === gl.FRAMEBUFFER_BINDING || pname === gl.READ_FRAMEBUFFER_BINDING || pname === gl.DRAW_FRAMEBUFFER_BINDING) {
      return s.framebuffer;
    }
    if (pname === gl.ELEMENT_ARRAY_BUFFER_BINDING) {
      const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
      return rec ? rec.elementBuffer : null;
    }
    if (pname === gl.DEPTH_WRITEMASK) return s.depthMask;
    if (pname === gl.DEPTH_FUNC) return s.depthFunc;
    if (pname === gl.CULL_FACE_MODE) return s.cullFaceMode;
    if (pname === gl.FRONT_FACE) return s.frontFace;
    if (pname === gl.BLEND_COLOR) return s.blendColor.slice();
    if (pname === gl.COLOR_CLEAR_VALUE) return s.clearColor.slice();
    return baseGetParameter(pname);
  };
  gl.bindFramebuffer = (target, fbo) => {
    if (target === gl.FRAMEBUFFER || target === gl.DRAW_FRAMEBUFFER) s.framebuffer = fbo || null;
  };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  gl.depthMask = (v) => { s.depthMask = Boolean(v); };
  gl.depthFunc = (fn) => { s.depthFunc = fn; };
  gl.cullFace = (mode) => { s.cullFaceMode = mode; };
  gl.frontFace = (mode) => { s.frontFace = mode; };
  gl.colorMask = (r, g, b, a) => { s.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]; };
  return gl;
}

// Three.js WebGLState-shaped cache: holds its own JS view of viewport / blend /
// depth / program / VAO and only issues a GL call when its cache changes.
class ThreeLikeCachedRenderer {
  constructor(gl, { vao, program, elemBuffer, arrayBuf }) {
    this.gl = gl;
    this.vao = vao;
    this.program = program;
    this.cache = { viewport: [0, 0, 0, 0], blend: null, blendOn: false, depthTest: false, program: null, vao: null };
    this.draws = [];
    this.setViewport(0, 0, WIDTH, HEIGHT);
    this.setBlend(gl.SRC_ALPHA, gl.ONE);
    this.setDepthTest(true);
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, elemBuffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, arrayBuf);
    gl.useProgram(program);
    this.cache.vao = vao;
    this.cache.program = program;
  }

  setViewport(x, y, w, h) {
    const c = this.cache.viewport;
    if (c[0] === x && c[1] === y && c[2] === w && c[3] === h) return false;
    this.cache.viewport = [x, y, w, h];
    this.gl.viewport(x, y, w, h);
    return true;
  }

  setBlend(src, dst) {
    const c = this.cache.blend;
    if (!c || c[0] !== src || c[1] !== dst || c[2] !== src || c[3] !== dst) {
      this.cache.blend = [src, dst, src, dst];
      this.gl.blendFuncSeparate(src, dst, src, dst);
    }
    if (!this.cache.blendOn) {
      this.gl.enable(this.gl.BLEND);
      this.cache.blendOn = true;
    }
  }

  setDepthTest(on) {
    if (this.cache.depthTest === Boolean(on)) return false;
    this.cache.depthTest = Boolean(on);
    if (on) this.gl.enable(this.gl.DEPTH_TEST);
    else this.gl.disable(this.gl.DEPTH_TEST);
    return true;
  }

  render(materialBlend) {
    const gl = this.gl;
    if (materialBlend) this.setBlend(materialBlend[0], materialBlend[1]);
    if (this.cache.program !== this.program) {
      gl.useProgram(this.program);
      this.cache.program = this.program;
    }
    if (this.cache.vao !== this.vao) {
      gl.bindVertexArray(this.vao);
      this.cache.vao = this.vao;
    }
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    const s = gl.state;
    const observed = {
      viewport: s.viewport.slice(),
      blend: s.blendFunc.slice(),
      blendOn: s.enabledCaps.has(gl.BLEND),
      depthTest: s.enabledCaps.has(gl.DEPTH_TEST),
      scissorTest: s.enabledCaps.has(gl.SCISSOR_TEST),
      colorMask: s.colorMask.slice(),
      clearColor: s.clearColor.slice(),
      blendColor: s.blendColor.slice(),
      depthMask: s.depthMask,
      depthFunc: s.depthFunc,
      cullFaceMode: s.cullFaceMode,
      frontFace: s.frontFace,
      framebuffer: s.framebuffer,
      vao: s.boundVao,
      program: s.currentProgram,
      arrayBuffer: s.arrayBuffer,
      activeTexture: s.activeTextureUnit,
    };
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.draws.push(observed);
    return observed;
  }
}

// Field-for-field external GL state comparison (the contract the restore must
// keep exact).
function gameStateSnapshot(gl, three) {
  const s = gl.state;
  const unitTexture = (u) => {
    const m = s.textureUnits.get(gl.TEXTURE0 + u);
    return m ? (m[gl.TEXTURE_2D] || null) : null;
  };
  return {
    viewport: s.viewport.slice(),
    blendFunc: s.blendFunc.slice(),
    blendOn: s.enabledCaps.has(gl.BLEND),
    depthOn: s.enabledCaps.has(gl.DEPTH_TEST),
    cullOn: s.enabledCaps.has(gl.CULL_FACE),
    scissorOn: s.enabledCaps.has(gl.SCISSOR_TEST),
    colorMask: s.colorMask.slice(),
    clearColor: s.clearColor.slice(),
    blendColor: s.blendColor.slice(),
    depthMask: s.depthMask,
    depthFunc: s.depthFunc,
    cullFaceMode: s.cullFaceMode,
    frontFace: s.frontFace,
    framebuffer: s.framebuffer,
    vao: s.boundVao,
    program: s.currentProgram,
    arrayBuffer: s.arrayBuffer,
    activeTexture: s.activeTextureUnit,
    textures: [unitTexture(0), unitTexture(1), unitTexture(2)],
    threeVao: three ? three.vao : null,
    threeProgram: three ? three.program : null,
  };
}

function planWith(spec) {
  const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
  spec.forEach((item, i) => {
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof item._a === 'number' ? item._a : 1;
  });
  const items = spec.map(({ _a, ...rest }) => rest);
  return { items, instances, count: items.length, itemCount: items.length };
}

function makeOverlayPlan(doc) {
  const bodyId = doc && doc.body ? (doc.body.nodeId ?? doc.body.id ?? 11) : 11;
  const htmlId = doc && doc.documentElement ? (doc.documentElement.nodeId ?? doc.documentElement.id ?? 12) : 12;
  return planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: [0.04, 0.05, 0.15, 1], _a: 1 },
    { nodeId: htmlId, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: [0.04, 0.05, 0.15, 1], _a: 1 },
    { nodeId: 900013, kind: 2, role: 'gradient', label: 'panel-grad', rect: [10, 10, 300, 120], color: [0.2, 0.3, 0.4, 0.4], _a: 0.4 },
  ]);
}

async function createCountingBoot() {
  const gl = createCountingStatefulGL();
  const envBundle = createFakeEnv({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
  const state = {
    gl,
    boot: null,
    renderer: null,
    three: null,
    threeHandles: null,
    counters: {
      snapshotCalls: 0,
      snapshotParams: 0,
      captureExternalCalls: 0,
      restoreExternalCalls: 0,
      beginFrameCalls: 0,
      endFrameCalls: 0,
    },
    frames: [],
    snapshots: {},
  };

  let gameWin = null;
  const evaluator = createRecordingEvaluator({
    run(record) {
      gameWin = record.win;
      record.win.__gameBooted = true;
    },
  }).evaluate;

  const createAssembly = async (assemblyOptions) => {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = createWebGL2Renderer({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
    state.renderer = renderer;
    const handle = {
      doc,
      renderer,
      layoutEngine: {
        layoutTree() {
          return {
            nodes: new Map([
              [doc.documentElement, { x: 0, y: 0, w: WIDTH, h: HEIGHT }],
              [doc.body, { x: 0, y: 0, w: WIDTH, h: HEIGHT }],
            ]),
            source: 'm477',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        renderer.beginFrame({ timestamp: ts, clear: false });
        const plan = makeOverlayPlan(assemblyOptions.doc || doc);
        const out = renderer.drawPlan(plan, { buffer: plan.instances, instanceCount: plan.items.length }, { timestamp: ts, viewport: { width: WIDTH, height: HEIGHT, dpr: 1 } });
        renderer.endFrame({ timestamp: ts });
        return { rendered: true, instanceCount: out ? out.instanceCount : plan.count, drawCalls: out ? out.drawCalls : 1 };
      },
      getStats() { return {}; },
      diagnostics() { return {}; },
      ready: Promise.resolve({ ok: true }),
      dispose() {},
    };
    return handle;
  };

  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: undefined,
    options: {
      html: HTML,
      mode: 'webgl2',
      viewport: { width: WIDTH, height: HEIGHT, dpr: 1 },
      notifyResizeOnInit: false,
      evaluator,
      deps: { createAssembly },
    },
  });
  state.boot = boot;
  await boot.init();

  const renderer = state.renderer;
  const origSnapshotContextState = renderer._snapshotContextState.bind(renderer);
  renderer._snapshotContextState = () => {
    state.counters.snapshotCalls += 1;
    return origSnapshotContextState();
  };
  const origCaptureExternal = renderer.captureExternalGlState.bind(renderer);
  renderer.captureExternalGlState = (snap) => {
    state.counters.captureExternalCalls += 1;
    return origCaptureExternal(snap);
  };
  const origRestoreExternal = renderer.restoreExternalGlState.bind(renderer);
  renderer.restoreExternalGlState = () => {
    state.counters.restoreExternalCalls += 1;
    return origRestoreExternal();
  };
  const origBeginFrame = renderer.beginFrame;
  renderer.beginFrame = function countedBeginFrame(...args) {
    state.counters.beginFrameCalls += 1;
    return origBeginFrame.apply(this, args);
  };
  const origEndFrame = renderer.endFrame;
  renderer.endFrame = function countedEndFrame(...args) {
    state.counters.endFrameCalls += 1;
    return origEndFrame.apply(this, args);
  };

  const vao = gl.createVertexArray();
  const elemBuffer = gl.createBuffer();
  const arrayBuf = gl.createBuffer();
  const program = gl.createProgram();
  state.threeHandles = { vao, elemBuffer, arrayBuf, program };
  state.three = new ThreeLikeCachedRenderer(gl, { vao, program, elemBuffer, arrayBuf });
  state.threeGl = gl;

  const tick = (ts) => {
    state.three.render();
    gameWin.requestAnimationFrame(tick);
  };
  gameWin.requestAnimationFrame(tick);
  return state;
}

test('M477 beginFrameWithBootPipeline reuses the renderer _startFrame snapshot instead of double-sweeping GL', async () => {
  const state = await createCountingBoot();
  const { boot, gl, renderer } = state;
  try {
    assert.equal(boot.mode, 'webgl2');

    // One settled tick establishes the steady-state game-owned GL state.
    boot.render(16);
    const before = { ...state.counters };
    const preFrameState = gameStateSnapshot(gl, state.three);

    const result = boot.render(32);
    assert.equal(result.rendered, true);
    assert.equal(result.drainedCallbacks, 1);

    const snapshotCallsThisFrame = state.counters.snapshotCalls - before.snapshotCalls;
    // Measured pre-M477 baseline: 3 full sweeps per frame — boot's beginFrame
    // snapshotSharedExternalGl sweep, the renderer's own _startFrame sweep of the
    // identical pre-AIR GL state, and the post-drain capture. The dedupe removes
    // exactly the duplicated beginFrame sweep, leaving 2.
    assert.equal(snapshotCallsThisFrame, 2, `frame tick performs 2 full GL snapshots, not the pre-M477 3 (was ${snapshotCallsThisFrame})`);
    assert.ok(snapshotCallsThisFrame < 3, 'per-frame full GL state sweeps are reduced below the pre-M477 baseline');

    // The retained post-drain capture still runs and keeps external state current.
    assert.ok(state.counters.restoreExternalCalls > before.restoreExternalCalls, 'external restore ran during the tick');

    const postFrameState = gameStateSnapshot(gl, state.three);
    assert.deepEqual(postFrameState, preFrameState, 'external GL state restored field-for-field after the tick');
  } finally {
    boot.dispose();
  }
});

test('M477 game drain mutating viewport/program/blend/VAO still ends the tick with the exact game-owned GL state', async () => {
  const state = await createCountingBoot();
  const { boot, gl, three } = state;
  try {
    boot.render(16);
    // Simulate the game changing its own state mid-stream (new blend + program + VAO).
    three.setBlend(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    const nextProgram = gl.createProgram();
    const nextVao = gl.createVertexArray();
    three.program = nextProgram;
    three.vao = nextVao;
    three.cache.program = null;
    three.cache.vao = null;
    three.render();

    const before = { ...state.counters };
    boot.render(32);
    const snapshotCallsThisFrame = state.counters.snapshotCalls - before.snapshotCalls;
    assert.equal(snapshotCallsThisFrame, 2, 'single deduped beginFrame sweep + post-drain capture');

    // The game's updated state is what the tick must return to external code.
    assert.deepEqual(gl.state.viewport, [0, 0, WIDTH, HEIGHT], 'viewport preserved across AIR overlays');
    assert.deepEqual(gl.state.blendFunc, [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA], 'updated blend preserved');
    assert.equal(gl.state.enabledCaps.has(gl.BLEND), true, 'BLEND enabled at game draw');
    assert.equal(gl.state.enabledCaps.has(gl.DEPTH_TEST), true, 'DEPTH_TEST enabled at game draw');
    assert.equal(gl.state.currentProgram, nextProgram, 'updated game program restored after AIR');
    assert.equal(gl.state.boundVao, nextVao, 'updated game VAO restored after AIR');
    assert.notEqual(gl.state.boundVao, state.renderer.vao, 'AIR instance VAO never left bound');
  } finally {
    boot.dispose();
  }
});

test('M477 non-vacuity: the pre-M477 double-sweep baseline is gone (one full snapshot removed per frame)', async () => {
  // Guard against the dedupe silently regressing to the old double-sweep: the
  // pre-M477 code performed 3 full sweeps per frame (boot beginFrame snapshot +
  // renderer _startFrame snapshot + post-drain capture). The deduped path is 2.
  const state = await createCountingBoot();
  const { boot } = state;
  try {
    boot.render(16);
    const before = state.counters.snapshotCalls;
    boot.render(32);
    const calls = state.counters.snapshotCalls - before;
    assert.equal(calls, 2, 'deduped path is 2 sweeps (pre-M477 baseline was 3)');
    assert.notEqual(calls, 3, 'beginFrame must not perform a redundant full snapshot');
  } finally {
    boot.dispose();
  }
});
