import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createAirGameBoot } from './helpers.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createWebGL2Renderer, WebGL2InstancedRenderer } from '../../src/air-render/renderer.mjs';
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
import { createFakeEnv, createRecordingEvaluator, createMockGL2, readCoreWasm } from './helpers.mjs';

const HERE = fileURLToPath(import.meta.url);
const WIDTH = 1000;
const HEIGHT = 900;
const VP = [0, 0, WIDTH, HEIGHT];
const GAME_VIEWPORT = [0, 0, WIDTH, HEIGHT];
const ADDITIVE_BLEND = [1, 1]; // filled with gl enums per context
const HTML = '<html><body style="margin:0;background:#111"><canvas id="stage" width="1000" height="900"></canvas><div id="hud">score</div><script>game</script></body></html>';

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

// Opt-in mutation switch used by the child-process non-vacuity test below.
// Simulates restoring the stale _startFrame snapshot ([0,0,1,1] viewport +
// AIR premultiplied blend + DEPTH_TEST disabled) before every game drain.
if (process.env.M1077_MUTATE_LEGACY_SNAPSHOT === '1') {
  WebGL2InstancedRenderer.prototype.restoreExternalGlState = function restoreStaleOnePixelSnapshot() {
    if (!this.__legacyStaleSnap) {
      this.__legacyStaleSnap = {
        ...this._snapshotContextState(),
        viewport: [0, 0, 1, 1],
        blendSrc: this.gl.ONE,
        blendDst: this.gl.ONE_MINUS_SRC_ALPHA,
        blendSrcAlpha: this.gl.ONE,
        blendDstAlpha: this.gl.ONE_MINUS_SRC_ALPHA,
        caps: { BLEND: true, DEPTH_TEST: false, CULL_FACE: false, SCISSOR_TEST: false, STENCIL_TEST: false },
      };
    }
    this._applyContextState(this.__legacyStaleSnap);
    return true;
  };
}

function createStatefulGameGL() {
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
  s.viewport = [0, 0, 1, 1]; // initial 1x1 default-framebuffer viewport before setSize
  s.scissor = [0, 0, 1, 1];
  s.blendFunc = [gl.ONE, gl.ZERO, gl.ONE, gl.ZERO];
  s.depthMask = true;
  s.depthFunc = gl.LEQUAL;
  s.cullFaceMode = gl.BACK;
  s.frontFace = gl.CCW;
  s.framebuffer = null;
  s.blendColor = [0, 0, 0, 0];
  s.clearColor = [0, 0, 0, 1];
  s.enabledCaps.add(gl.DEPTH_TEST);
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
  return gl;
}

// Three.js WebGLState-shaped cache: remembers viewport / blendFunc / depthTest in
// JS and ONLY calls gl.viewport / gl.blendFunc / gl.enable(DEPTH_TEST) when its
// own cache value changes. Its JS cache is never notified about AIR's GL writes.
class ThreeLikeCachedRenderer {
  constructor(gl, { vao, program, elemBuffer, arrayBuf }) {
    this.gl = gl;
    this.vao = vao;
    this.program = program;
    this.cache = {
      viewport: [0, 0, 0, 0],
      blend: null,
      blendOn: false,
      depthTest: false,
      program: null,
      vao: null,
    };
    this.jsCacheCalls = { viewport: 0, blendFunc: 0, depthToggle: 0, clear: 0 };
    this.draws = [];
    this.setViewport(0, 0, WIDTH, HEIGHT);
    this.setBlend(gl.SRC_ALPHA, gl.ONE);
    this.setDepthTest(true);
    // Bind Three's own VAO + element buffer once so Three's WebGLBindingStates
    // considers this VAO current for the rest of the test.
    this.gl.bindVertexArray(this.vao);
    this.gl.bindBuffer(this.gl.ELEMENT_ARRAY_BUFFER, elemBuffer);
    this.gl.bindBuffer(this.gl.ARRAY_BUFFER, arrayBuf);
    this.gl.useProgram(this.program);
    this.cache.vao = this.vao;
    this.cache.program = this.program;
  }

  setViewport(x, y, w, h) {
    const c = this.cache.viewport;
    if (c[0] === x && c[1] === y && c[2] === w && c[3] === h) return false;
    this.cache.viewport = [x, y, w, h];
    this.gl.viewport(x, y, w, h);
    this.jsCacheCalls.viewport += 1;
    return true;
  }

  setBlend(src, dst) {
    const c = this.cache.blend;
    if (!c || c[0] !== src || c[1] !== dst || c[2] !== src || c[3] !== dst) {
      this.cache.blend = [src, dst, src, dst];
      this.gl.blendFunc(src, dst);
      this.jsCacheCalls.blendFunc += 1;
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
    this.jsCacheCalls.depthToggle += 1;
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
    // Plain Color background: clear ignores viewport when SCISSOR_TEST is off.
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.jsCacheCalls.clear += 1;
    const s = gl.state;
    const observed = {
      viewport: s.viewport.slice(),
      blend: s.blendFunc.slice(),
      blendOn: s.enabledCaps.has(gl.BLEND),
      depthTest: s.enabledCaps.has(gl.DEPTH_TEST),
      scissorTest: s.enabledCaps.has(gl.SCISSOR_TEST),
      vao: s.boundVao,
      program: s.currentProgram,
    };
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.draws.push(observed);
    return observed;
  }
}

function planWith(spec) {
  const instances = new Float32Array(spec.length * INSTANCE_STRIDE_FLOATS);
  spec.forEach((item, i) => {
    instances[i * INSTANCE_STRIDE_FLOATS + 19] = typeof item._a === 'number' ? item._a : 1;
    const clip = item._clip || [0, 0, -1, 0];
    for (let k = 0; k < 4; k += 1) instances[i * INSTANCE_STRIDE_FLOATS + 32 + k] = clip[k];
  });
  const items = spec.map(({ _a, _clip, ...rest }) => rest);
  return { items, instances, count: items.length, itemCount: items.length };
}

function makeOverlayPlan(doc) {
  const rootIds = doc && typeof doc === 'object'
    ? [doc.documentElement, doc.body].map((n) => (n ? (n.nodeId ?? n.id ?? -1) : -1))
    : [11, 12];
  const bodyId = Number.isInteger(rootIds[0]) && rootIds[0] >= 0 ? rootIds[0] : 11;
  const htmlId = Number.isInteger(rootIds[1]) && rootIds[1] >= 0 ? rootIds[1] : 12;
  return planWith([
    { nodeId: bodyId, kind: 1, role: 'background', label: 'body-bg', rect: VP, color: [0.04, 0.05, 0.15, 1], _a: 1 },
    { nodeId: htmlId, kind: 1, role: 'background', label: 'html-bg', rect: VP, color: [0.04, 0.05, 0.15, 1], _a: 1 },
    { nodeId: 900013, kind: 2, role: 'gradient', label: 'panel-grad', rect: [10, 10, 300, 120], color: [0.2, 0.3, 0.4, 0.4], _a: 0.4 },
    { nodeId: 900014, kind: 1, role: 'box', label: 'hud-pill', rect: [20, 20, 120, 36], color: [0.1, 0.2, 0.3, 0.8], _a: 0.8 },
  ]);
}

async function createRoundTripBoot({ mode = 'webgl2', onGameFrame, onBeforeThreeSetup, clearOnWebGL2 } = {}) {
  const gl = createStatefulGameGL();
  const envBundle = createFakeEnv({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
  const state = {
    gl,
    three: null,
    airDrawCalls: [],
    airDrawVaoSamples: [],
    inAirSuffix: false,
    airSuffixVaoChecks: [],
    boot: null,
    renderer: null,
    hooks: { onGameFrame },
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
    const origApplyRenderState = renderer._applyRenderState.bind(renderer);
    renderer._applyRenderState = function trackedApplyRenderState() {
      origApplyRenderState();
      state.airRenderStateApplied = true;
    };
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
            source: 'm1077',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        state.airDrawVaoSamples.length = 0;
        state.inAirSuffix = false;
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
      mode,
      viewport: { width: WIDTH, height: HEIGHT, dpr: 1 },
      notifyResizeOnInit: false,
      evaluator,
      deps: { createAssembly },
      ...(clearOnWebGL2 !== undefined ? { clearOnWebGL2 } : {}),
    },
  });
  state.boot = boot;
  await boot.init();
  // Browser startup order: AIR boots its GL/assembly first; then external
  // engine code constructs its renderer state (viewport, blend, VAO) and
  // schedules its first rAF. Three's JS caches now hold this exact state.
  const vao = gl.createVertexArray();
  const elemBuffer = gl.createBuffer();
  const arrayBuf = gl.createBuffer();
  const program = gl.createProgram();
  state.threeHandles = { vao, elemBuffer, arrayBuf, program };
  state.three = new ThreeLikeCachedRenderer(gl, { vao, program, elemBuffer, arrayBuf });
  if (onBeforeThreeSetup) onBeforeThreeSetup(gl, state.three);
  let frameNo = 0;
  const tick = (ts) => {
    frameNo += 1;
    state.inAirSuffix = false;
    state.three.render();
    if (state.hooks.onGameFrame) state.hooks.onGameFrame(state.three, gl, ts, frameNo);
    gameWin.requestAnimationFrame(tick);
  };
  gameWin.requestAnimationFrame(tick);
  return state;
}

test('ThreeLike multi-frame round-trip: viewport 1000x900, SRC_ALPHA/ONE additive blend, DEPTH_TEST and game VAO survive AIR overlays on frames 1..3+', async () => {
  const seenAtGameDraw = [];
  const state = await createRoundTripBoot({
    onGameFrame(three, gl) {
      // No viewport()/blendFunc() call here: Three's JS cache already holds
      // [0,0,1000,900] and SRC_ALPHA/ONE, so a diverged native GL stays diverged.
      const last = three.draws[three.draws.length - 1];
      seenAtGameDraw.push({ ...last, airVao: state.renderer.vao });
    },
  });
  const { boot, gl, three, renderer } = state;
  try {
    assert.equal(boot.mode, 'webgl2');
    const threeVao = state.threeHandles.vao;
    const threeProg = state.threeHandles.program;

    for (let frame = 1; frame <= 4; frame += 1) {
      gl.clearCallLog();
      const result = boot.render(frame * 16);
      assert.equal(result.rendered, true, `frame ${frame} rendered`);
      assert.equal(result.drainedCallbacks, 1, `frame ${frame} drained exactly one game rAF`);

      // Three never had to re-issue gl.viewport / gl.blendFunc: its cache stayed valid.
      assert.equal(three.jsCacheCalls.viewport, 1, `frame ${frame}: Three set viewport only once at init`);
      assert.equal(three.jsCacheCalls.blendFunc, 1, `frame ${frame}: Three set additive blendFunc only once at init`);

      const draw = seenAtGameDraw[frame - 1];
      assert.deepEqual(draw.viewport, GAME_VIEWPORT, `frame ${frame}: live GL viewport at game draw is [0,0,1000,900]`);
      assert.deepEqual(draw.blend, [gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE], `frame ${frame}: live GL blend at game draw is additive SRC_ALPHA/ONE`);
      assert.equal(draw.blendOn, true, `frame ${frame}: BLEND enabled at game draw`);
      assert.equal(draw.depthTest, true, `frame ${frame}: DEPTH_TEST enabled at game draw (AIR disabled it)`);
      assert.equal(draw.scissorTest, false, `frame ${frame}: SCISSOR_TEST not left enabled by AIR`);
      assert.notEqual(draw.vao, renderer.vao, `frame ${frame}: game never draws with AIR instance VAO bound`);

      // Returning to external code after AIR suffix + endFrame: external GL state preserved.
      const post = {
        viewport: gl.state.viewport.slice(),
        blend: gl.state.blendFunc.slice(),
        depthTest: gl.state.enabledCaps.has(gl.DEPTH_TEST),
        blendOn: gl.state.enabledCaps.has(gl.BLEND),
        vao: gl.state.boundVao,
      };
      assert.deepEqual(post.viewport, GAME_VIEWPORT, `frame ${frame}: post-tick external viewport preserved`);
      assert.deepEqual(post.blend, [gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE], `frame ${frame}: post-tick external additive blend preserved`);
      assert.equal(post.depthTest, true, `frame ${frame}: post-tick external DEPTH_TEST preserved`);
      assert.equal(post.blendOn, true, `frame ${frame}: post-tick external BLEND preserved`);
      assert.notEqual(post.vao, renderer.vao, `frame ${frame}: post-tick AIR instance VAO never left bound`);
    }

    // M989 VAO isolation: AIR drew into its own VAO, never polluting Three's VAO
    // element buffer or instance divisors.
    const threeVaoRec = gl.state.vaos.get(threeVao);
    assert.ok(threeVaoRec, 'Three VAO still tracked');
    assert.equal(threeVaoRec.elementBuffer, state.threeHandles.elemBuffer, 'Three VAO element buffer untouched by AIR');
    const airVaoRec = gl.state.vaos.get(renderer.vao);
    assert.ok(airVaoRec, 'AIR VAO has instance attributes bound');
    for (let loc = 1; loc <= 10; loc += 1) {
      const attrib = airVaoRec.attribs.get(loc);
      assert.ok(attrib && attrib.buffer === renderer.instanceBuffer, `AIR loc ${loc} points at AIR instanceBuffer`);
      assert.equal(attrib.divisor, 1, `AIR loc ${loc} divisor 1`);
    }

    // Game updates its own state mid-stream (switching material to NormalBlending):
    // post-drain capture must follow game-owned GL, not a frozen frame-1 snapshot.
    three.setBlend(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
    boot.render(5 * 16);
    const draw5 = seenAtGameDraw[4];
    assert.deepEqual(draw5.viewport, GAME_VIEWPORT, 'frame 5 viewport still 1000x900');
    assert.deepEqual(draw5.blend, [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA], 'frame 5 additive->normal blend change preserved across AIR overlay');
    assert.deepEqual(gl.state.blendFunc, [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA], 'post-tick GL matches updated game blend cache');
    assert.equal(gl.state.boundVao, threeVao, 'Three VAO restored after suffix draw');
    assert.equal(gl.state.currentProgram, threeProg, 'Three program restored after suffix draw');
  } finally {
    boot.dispose();
  }
});

test('M989 VAO isolation after game drain: AIR suffix rebinds AIR VAO and instance offsets even when game binds its own VAO last', async () => {
  const airDrawnVaoStates = [];
  const state = await createRoundTripBoot({
    onGameFrame(three, gl, ts, frameNo) {
      if (frameNo === 2) {
        // Simulate game switching to a different mesh VAO + program late in drain.
        three.vao = gl.createVertexArray();
        three.program = gl.createProgram();
        three.cache.vao = null;
        three.cache.program = null;
        three.render(); // game draws with the new VAO + program and leaves them bound
      }
      // Mark entry into suffix region: the next draw after game rAF is AIR's.
      state.inAirSuffix = true;
    },
  });
  const { boot, gl, renderer } = state;
  try {
    const origInstanced = gl.drawArraysInstanced;
    gl.drawArraysInstanced = (...args) => {
      if (state.inAirSuffix) {
        const vao = gl.state.boundVao;
        const rec = gl.state.vaos.get(vao);
        const loc1 = rec && rec.attribs.get(1);
        state.airDrawVaoSamples.push({ vao, loc1Buffer: loc1 ? loc1.buffer : null, loc1Divisor: loc1 ? loc1.divisor : null });
      }
      return origInstanced(...args);
    };
    boot.render(16);
    state.airDrawVaoSamples.length = 0;
    boot.render(32);
    assert.ok(state.airDrawVaoSamples.length > 0, 'AIR suffix issued instanced draws after game drain');
    for (const sample of state.airDrawVaoSamples) {
      assert.equal(sample.vao, renderer.vao, 'AIR suffix draw runs with AIR instance VAO bound (never game VAO)');
      assert.equal(sample.loc1Buffer, renderer.instanceBuffer, 'AIR loc 1 bound to AIR instanceBuffer');
      assert.equal(sample.loc1Divisor, 1, 'AIR loc 1 divisor 1 (not game mesh divisor 0)');
    }
    // After frame completion external state wins again.
    assert.deepEqual(gl.state.viewport, GAME_VIEWPORT);
    assert.equal(gl.state.boundVao, state.three.vao, 'post-tick GL rebound game current VAO');
    assert.notEqual(gl.state.boundVao, renderer.vao, 'AIR instance VAO never left bound after tick');
  } finally {
    boot.dispose();
  }
});

test('initial defaulting: 1x1 default viewport defaults to drawingBuffer size once, explicit non-1x1 viewports are never shrunk', async () => {
  // Case A: initial GL viewport [0,0,1,1] with 1000x900 drawing buffer.
  const stateA = await createRoundTripBoot({
    onBeforeThreeSetup(gl, three) {
      // Simulate the exact M1058 ordering: Three's JS cache already recorded
      // (0,0,1000,900) once, but native GL is still at default 1x1 when AIR
      // captures for the very first time.
      three.cache.viewport = [0, 0, WIDTH, HEIGHT];
      gl.viewport(0, 0, 1, 1);
    },
  });
  try {
    stateA.boot.render(16);
    assert.equal(stateA.renderer._externalGlState.viewport[2] >= 1, true);
    assert.deepEqual(stateA.three.draws[stateA.three.draws.length - 1].viewport, GAME_VIEWPORT, '1x1 initial native viewport defaulting gives game full drawingBuffer viewport');
  } finally {
    stateA.boot.dispose();
  }

  // Case B: explicit non-1x1 external viewport [0,0,800,600] is never replaced by 1000x900 drawingBuffer size.
  const stateB = await createRoundTripBoot({
    onBeforeThreeSetup(gl, three) {
      gl.viewport(0, 0, 800, 600);
      three.cache.viewport = [0, 0, 800, 600];
    },
  });
  try {
    stateB.boot.render(16);
    assert.deepEqual(stateB.three.draws[stateB.three.draws.length - 1].viewport, [0, 0, 800, 600], 'explicit non-1x1 viewport preserved verbatim');
    assert.deepEqual(stateB.gl.state.viewport, [0, 0, 800, 600]);
  } finally {
    stateB.boot.dispose();
  }

  // Case C: explicit 1x1 viewport set by external code AFTER initial capture is never expanded to 1000x900.
  const stateC = await createRoundTripBoot();
  try {
    stateC.boot.render(16); // first capture defaulted initial 1x1 to 1000x900
    stateC.three.setViewport(0, 0, 1, 1);
    stateC.boot.render(32);
    const lastDraw = stateC.three.draws[stateC.three.draws.length - 1];
    assert.deepEqual(lastDraw.viewport, [0, 0, 1, 1], 'explicit later 1x1 external viewport is respected, never expanded');
  } finally {
    stateC.boot.dispose();
  }
});

test('minimal mock GL (no getParameter / throwing optional params) and non-shared mode never throw or leak AIR VAO', async () => {
  const gl = createStatefulGameGL();
  const state = await createRoundTripBoot({ mode: 'webgl2' });
  try {
    state.boot.render(16);
    assert.equal(state.three.jsCacheCalls.viewport >= 1, true);
  } finally {
    state.boot.dispose();
  }

  // Direct renderer-level minimal GL guard.
  const minimal = createMockGL2();
  minimal.getParameter = undefined;
  const r = createWebGL2Renderer({ gl: minimal, width: 200, height: 100, dpr: 1 });
  assert.equal(r.captureExternalGlState(), true);
  assert.equal(r.restoreExternalGlState(), true);
  r.beginFrame({ clear: false });
  r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  r.endFrame();
  assert.notEqual(minimal.state.boundVao, r.vao);
});

test('P1-1 stale external mirror never resurrects after boot stops refreshing it (standalone + auto-flip shape)', () => {
  const gl = createStatefulGameGL();
  const r = createWebGL2Renderer({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
  try {
    // Boot webgl2-3d era: external code owns [0,0,640,360]; mirror captured once.
    gl.viewport(0, 0, 640, 360);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    const gameVao = gl.createVertexArray();
    gl.bindVertexArray(gameVao);
    assert.equal(r.captureExternalGlState(), true);
    assert.equal(r._externalGlState.valid, true);
    assert.deepEqual(r._externalGlState.viewport, [0, 0, 640, 360], 'precondition: mirror holds the webgl2-3d era [0,0,640,360] external state');
    assert.ok(typeof r._externalGlState._seq === 'number' && r._externalGlState._seq > 0, 'mirror carries a monotonic snapshot stamp');

    // External code (or a new canvas2d auto-flip frame) moves on WITHOUT any
    // further captureExternalGlState: the live GL and the next frame entry
    // snapshot now hold [0,0,800,600] / no DEPTH_TEST / AIR premultiplied blend.
    const gameVao2 = gl.createVertexArray();
    gl.viewport(0, 0, 800, 600);
    gl.disable(gl.DEPTH_TEST);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.bindVertexArray(gameVao2);

    // Stand-alone explicit beginFrame frame (no boot wrapper refreshing the mirror).
    r.beginFrame({ timestamp: 16, clear: false });
    assert.ok(r._savedState && r._savedState.valid, 'frame entry snapshot captured');
    assert.ok(r._savedState._seq > r._externalGlState._seq, 'frame entry snapshot is NEWER than the stale external mirror');
    r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
    r.endFrame();
    assert.deepEqual(gl.state.viewport, [0, 0, 800, 600], 'endFrame restores the fresher frame-entry viewport, never the stale [0,0,640,360] mirror');
    assert.deepEqual(gl.state.blendFunc, [gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA], 'endFrame restores the fresher frame-entry blend');
    assert.equal(gl.state.enabledCaps.has(gl.DEPTH_TEST), false, 'endFrame restores the fresher frame-entry DEPTH_TEST=false');
    assert.equal(gl.state.boundVao, gameVao2, 'endFrame restores the fresher frame-entry VAO, never the stale mirrored VAO');

    // Stand-alone drawPlan (implicit frame; per-call entry restore path).
    gl.viewport(0, 0, 400, 300);
    gl.bindVertexArray(gameVao);
    r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
    r.endFrame();
    assert.deepEqual(gl.state.viewport, [0, 0, 400, 300], 'stand-alone drawPlan+endFrame also restores the fresher entry viewport');
    assert.equal(gl.state.boundVao, gameVao, 'stand-alone drawPlan+endFrame restores the fresher entry VAO');

    // Inverse order (boot webgl2-3d shape): a post-frame external capture
    // newer than the frame snapshot must still win at frame completion.
    gl.viewport(0, 0, 1000, 900);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.bindVertexArray(gameVao);
    assert.equal(r.captureExternalGlState(), true);
    r.beginFrame({ timestamp: 32, clear: false });
    r.drawPlan({ instances: new Float32Array(INSTANCE_STRIDE_FLOATS), count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
    gl.viewport(0, 0, 1000, 900);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE);
    gl.bindVertexArray(gameVao);
    assert.equal(r.captureExternalGlState(), true);
    r.endFrame();
    assert.deepEqual(gl.state.viewport, [0, 0, 1000, 900], 'newer post-drain external capture still wins at endFrame (boot webgl2-3d contract intact)');
    assert.deepEqual(gl.state.blendFunc, [gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE], 'newer post-drain external blend wins at endFrame');
  } finally {
    r.dispose();
  }
});

test('P1-1 invalid external captures always re-read the current VAO (no frozen first VAO)', () => {
  const gl = createStatefulGameGL();
  const r = createWebGL2Renderer({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
  try {
    const vaoA = gl.createVertexArray();
    const vaoB = gl.createVertexArray();
    // Selective failure: every getParameter throws EXCEPT the VAO binding
    // read, so the full _snapshotContextState() still fails (invalid marker)
    // while the fallback's live VAO re-read returns the currently bound VAO.
    // An all-param throwing mock would record null on both captures and pass
    // identically under the frozen-first-VAO gate — this variant does not.
    const delegateGetParameter = gl.getParameter;
    gl.getParameter = (pname) => {
      if (pname === gl.VERTEX_ARRAY_BINDING) return delegateGetParameter(pname);
      throw new Error('mock getParameter unavailable');
    };
    gl.bindVertexArray(vaoA);
    // Not inside a frame: each invalid capture re-reads live GL.
    assert.equal(r.captureExternalGlState(), true);
    assert.equal(r._externalGlState.valid, false, 'precondition: snapshot failed, invalid marker recorded');
    assert.equal(gl.state.boundVao, vaoA, 'precondition: vaoA is live at first capture');
    assert.equal(r._externalGlState.vao, vaoA, 'first invalid capture records the live VAO vaoA');
    gl.bindVertexArray(vaoB);
    assert.equal(gl.state.boundVao, vaoB, 'precondition: vaoB is live at second capture');
    assert.equal(r.captureExternalGlState(), true);
    assert.equal(r._externalGlState.valid, false, 'precondition: snapshot still fails on second capture');
    assert.equal(r._externalGlState.vao, vaoB, 'repeated invalid capture re-reads live GL (vaoB) instead of replaying the first recorded VAO (vaoA)');
    // Restore from the invalid mirror binds its current VAO (never the AIR VAO).
    gl.bindVertexArray(r.vao);
    assert.equal(r.restoreExternalGlState(), true);
    assert.equal(gl.state.boundVao, vaoB, 'restoreExternalGlState from invalid mirror binds the re-read VAO (vaoB)');
    assert.notEqual(gl.state.boundVao, r.vao, 'never leaves AIR VAO bound');
  } finally {
    r.dispose();
  }
});

test('non-vacuity (in-process legacy rewind): applying _startFrame [0,0,1,1] snapshot before game drain breaks the exact assertions above', async () => {
  const state = await createRoundTripBoot();
  const { boot, renderer, three, gl } = state;
  try {
    boot.render(16);
    const staleStartSnapshot = {
      ...renderer._snapshotContextState(),
      viewport: [0, 0, 1, 1],
      blendSrc: gl.ONE,
      blendDst: gl.ONE_MINUS_SRC_ALPHA,
      blendSrcAlpha: gl.ONE,
      blendDstAlpha: gl.ONE_MINUS_SRC_ALPHA,
      caps: { BLEND: true, DEPTH_TEST: false, CULL_FACE: false, SCISSOR_TEST: false, STENCIL_TEST: false },
    };
    assert.deepEqual(staleStartSnapshot.viewport, [0, 0, 1, 1], 'precondition: stale _startFrame snapshot holds 1x1 viewport');
    const origRestoreExternal = renderer.restoreExternalGlState.bind(renderer);
    renderer.restoreExternalGlState = () => {
      renderer._applyContextState(staleStartSnapshot);
      return true;
    };
    boot.render(32);
    renderer.restoreExternalGlState = origRestoreExternal;

    const mutatedDraw = three.draws[three.draws.length - 1];
    assert.throws(() => {
      assert.deepEqual(mutatedDraw.viewport, GAME_VIEWPORT, 'viewport survived');
      assert.deepEqual(mutatedDraw.blend, [gl.SRC_ALPHA, gl.ONE, gl.SRC_ALPHA, gl.ONE], 'blend survived');
    }, /AssertionError/, 'restoring stale _startFrame snapshot must turn viewport/blend assertions RED');
    assert.deepEqual(mutatedDraw.viewport, [0, 0, 1, 1], 'mutation reproduced the 1x1 squeeze at game draw');
  } finally {
    boot.dispose();
  }
});

test('non-vacuity (child-process source mutation): disabling external restore turns the multi-frame test RED', () => {
  if (process.env.M1077_MUTATE_LEGACY_SNAPSHOT === '1' || process.env.M1077_CHILD_PROBE === '1') return;
  const cleanBaseEnv = { ...process.env };
  delete cleanBaseEnv.NODE_TEST_CONTEXT;
  delete cleanBaseEnv.NODE_TEST_WORKER_ID;
  delete cleanBaseEnv.NODE_OPTIONS;
  const childEnv = { ...cleanBaseEnv, M1077_MUTATE_LEGACY_SNAPSHOT: '1', M1077_CHILD_PROBE: '1' };
  const childArgs = ['--test', '--test-reporter=tap', '--test-name-pattern=ThreeLike multi-frame round-trip', HERE];
  const run = spawnSync(process.execPath, childArgs, { env: childEnv, encoding: 'utf8', timeout: 60000 });
  assert.notEqual(run.status, 0, `child with legacy snapshot restore must fail (exit=${run.status})\n${run.stdout}\n${run.stderr}`);
  // Version-proof semantic check (Node 20 TAP/YAML differs from Node 24): the
  // mutated child must fail on the multi-frame viewport assertion itself, not
  // on a loader/syntax error. Match the stable assertion message text and the
  // expected/actual viewport values, never TAP indentation or YAML quoting.
  const childOutput = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  assert.doesNotMatch(childOutput, /ERR_MODULE_NOT_FOUND|SyntaxError|Cannot find module/, `mutated child must fail on the viewport assertion, not a loader/syntax error\n${childOutput}`);
  assert.match(childOutput, /live GL viewport at game draw is \[0,0,1000,900\]/, 'mutated child must fail specifically on the 1000x900 viewport assertion');
  assert.match(childOutput, /1000/, 'mutated child output must show the expected 1000-wide viewport');
  assert.match(childOutput, /900/, 'mutated child output must show the expected 900-high viewport');
  // Actual values appear as JSON ('[0,0,1,1]'), a multi-line "+1,+1" diff, or
  // a YAML actual block depending on Node version; strip whitespace and diff
  // markers so none of those layouts can hide the 1x1 actual.
  const compactOutput = childOutput.replace(/[\s+\-]/g, '');
  assert.match(compactOutput, /(\[0,0,1,1|0:01:02:13:1|actual:0011)/, 'mutated child output must show the actual 1x1 squeezed viewport');

  // Positive control: same child invocation WITHOUT the mutation passes.
  const cleanEnv = { ...cleanBaseEnv, M1077_CHILD_PROBE: '1' };
  const cleanRun = spawnSync(process.execPath, childArgs, { env: cleanEnv, encoding: 'utf8', timeout: 60000 });
  assert.equal(cleanRun.status, 0, `clean child must pass\n${cleanRun.stdout}\n${cleanRun.stderr}`);
});
