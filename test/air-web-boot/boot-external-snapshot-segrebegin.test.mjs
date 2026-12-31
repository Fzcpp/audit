// M1298: prevent segRebegin snapshot poisoning and no-callback drain
// re-capture for shared-GL Three.js boots (webgl2-3d).
//
// M1272 live proof (sheep black tile faces): on the shared WebGL2 context
// Three's WebGLState JS cache (currentTextureSlot/currentBoundTextures, see
// sheep dist game.js) thought slot=TEXTURE0 while physical ACTIVE_TEXTURE was
// TEXTURE1 and unit 0 held AIR's R8 glyph atlas. Three's bindTexture(icon)
// skipped activeTexture and bound icons to physical unit 1 (the
// directionalShadowMap slot), leaving map sampler 0 sampling the AIR atlas.
//
// Root causes pinned here with the REAL boot + REAL WebGL2InstancedRenderer
// and a mock GL whose texture-unit state is tracked:
//  1. boot's wrapped beginFrame called snapshotSharedExternalGl on EVERY
//     beginFrame, including runtime.mjs mid-frame segRebegin (renderer._inFrame
//     is already true). That captured AIR's mid-frame ACTIVE_TEXTURE=TEXTURE1
//     + atlas-on-unit-0 as the "external" snapshot, which endFrame then
//     restored and the next frame inherited.
//  2. drainGameAtSplitPoint restored/re-captured the external snapshot even
//     when no callbacks ran (already consumed this tick, or an empty queue),
//     re-applying AIR state or re-stamping snapshots mid-frame.
//
// Pure Node (mock GL + fake Three-like JS-cached renderer), no browser.

import test from 'node:test';
import assert from 'node:assert/strict';


import { collectRootNodeIds } from '../../src/air-web-boot/scene-pass-graph.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createFakeEnv, createRecordingEvaluator, createMockGL2, readCoreWasm } from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const WIDTH = 1000;
const HEIGHT = 900;
const HTML = '<html><body style="margin:0;background:#111"><canvas id="stage" width="1000" height="900"></canvas><div id="hud">score</div><script>game</script></body></html>';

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
  s.viewport = [0, 0, 1, 1];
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

function unitTexture(gl, unitIndex) {
  const map = gl.state.textureUnits.get(gl.TEXTURE0 + unitIndex);
  return map ? (map[gl.TEXTURE_2D] || null) : null;
}

function readPhysicalTextureState(gl) {
  return {
    activeTexture: gl.state.activeTextureUnit,
    unit0: unitTexture(gl, 0),
    unit1: unitTexture(gl, 1),
    unit2: unitTexture(gl, 2),
  };
}

// Three.js WebGLState-shaped texture cache (sheep dist game.js):
//  - currentTextureSlot caches the GL unit enum last set via activeTexture;
//  - currentBoundTextures caches {type, texture} per unit enum slot;
//  - bindTexture skips activeTexture when the cached slot equals the target
//    slot, even when AIR changed physical ACTIVE_TEXTURE behind its back;
//  - unchanged texture bindings skip both activeTexture and bindTexture.
class ThreeTextureCachedRenderer {
  constructor(gl, { mapTexture, shadowTexture }) {
    this.gl = gl;
    this.mapTexture = mapTexture;
    this.shadowTexture = shadowTexture;
    this.textureUnits = 0;
    this.currentTextureSlot = null;
    this.currentBoundTextures = new Map();
    this.activeTextureCalls = 0;
    this.bindTextureCalls = 0;
    this.draws = [];
  }

  // Establish the steady-state external GL + JS cache pair: ACTIVE_TEXTURE=
  // TEXTURE0, icon map on unit 0, directionalShadowMap on unit 1.
  seed(mapTexture, shadowTexture) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, shadowTexture);
    gl.activeTexture(gl.TEXTURE0 + 0);
    gl.bindTexture(gl.TEXTURE_2D, mapTexture);
    this.mapTexture = mapTexture;
    this.shadowTexture = shadowTexture;
    this.currentTextureSlot = gl.TEXTURE0;
    this.currentBoundTextures.set(gl.TEXTURE0 + 0, { type: gl.TEXTURE_2D, texture: mapTexture });
    this.currentBoundTextures.set(gl.TEXTURE0 + 1, { type: gl.TEXTURE_2D, texture: shadowTexture });
  }

  resetTextureUnits() {
    this.textureUnits = 0;
  }

  bindTexture(webglType, webglTexture, webglSlot) {
    const gl = this.gl;
    const slot = webglSlot !== undefined
      ? webglSlot
      : (this.currentTextureSlot === null ? gl.TEXTURE0 + 31 : this.currentTextureSlot);
    let bound = this.currentBoundTextures.get(slot);
    if (!bound) {
      bound = { type: undefined, texture: undefined };
      this.currentBoundTextures.set(slot, bound);
    }
    if (bound.type !== webglType || bound.texture !== webglTexture) {
      if (this.currentTextureSlot !== slot) {
        gl.activeTexture(slot);
        this.currentTextureSlot = slot;
        this.activeTextureCalls += 1;
      }
      gl.bindTexture(webglType, webglTexture || null);
      this.bindTextureCalls += 1;
      bound.type = webglType;
      bound.texture = webglTexture;
    }
  }

  // One 3D draw: material map sampler=0, directionalShadowMap[0] sampler=1.
  render(mapTexture = this.mapTexture) {
    const gl = this.gl;
    this.mapTexture = mapTexture;
    this.resetTextureUnits();
    this.bindTexture(gl.TEXTURE_2D, this.shadowTexture, gl.TEXTURE0 + 1);
    this.bindTexture(gl.TEXTURE_2D, this.mapTexture, gl.TEXTURE0 + 0);
    const observed = {
      ...readPhysicalTextureState(gl),
      cacheSlot: this.currentTextureSlot,
      mapTexture: this.mapTexture,
      shadowTexture: this.shadowTexture,
    };
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    this.draws.push(observed);
    return observed;
  }
}

function makeOverlayPlanBuilder(doc, airAtlas) {
  const rootIds = [...collectRootNodeIds(doc)];
  assert.equal(rootIds.length, 2, 'fixture doc exposes html + body root ids');
  const baseSpecs = [
    { nodeId: rootIds[0], kind: RENDER_KIND.BOX, role: 'background', label: 'body-bg', rect: [0, 0, WIDTH, HEIGHT], color: [0.04, 0.05, 0.15, 1] },
    { nodeId: rootIds[1], kind: RENDER_KIND.BOX, role: 'background', label: 'html-bg', rect: [0, 0, WIDTH, HEIGHT], color: [0.04, 0.05, 0.15, 1] },
    { nodeId: 9101, kind: RENDER_KIND.TEXTURE_QUAD, role: 'glyph', label: 'air-atlas', rect: [10, 10, 80, 40], color: [1, 1, 1, 1], texturePage: 0 },
    { nodeId: 9102, kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', label: 'panel-grad', rect: [10, 60, 80, 40], color: [1, 1, 1, 1] },
  ];
  const build = (specs) => {
    const instances = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
    specs.forEach((spec, i) => writeRenderInstance(instances, i, spec));
    const plan = { items: specs, instances, count: specs.length, itemCount: specs.length, textures: [airAtlas] };
    const packed = { buffer: instances, instanceCount: specs.length };
    return { plan, packed };
  };
  return {
    planA: build(baseSpecs),
    // Cumulative segment 1: full segment-0 item identities plus one new UI item.
    planB: build(baseSpecs.concat([
      { nodeId: 9103, kind: RENDER_KIND.LINEAR_GRAD, role: 'gradient', label: 'seg1-grad', rect: [10, 110, 80, 40], color: [1, 1, 1, 1] },
    ])),
  };
}

function snapshotExternalState(renderer) {
  const snap = renderer && renderer._externalGlState;
  if (!snap) return null;
  return {
    activeTexture: snap.activeTexture,
    textures: snap.textures ? { 0: snap.textures[0] || null, 1: snap.textures[1] || null, 2: snap.textures[2] || null } : null,
    seq: snap._seq,
    ref: snap,
  };
}

async function createBootScenario({ planMode = 'segRebegin' } = {}) {
  const gl = createStatefulGameGL();
  const envBundle = createFakeEnv({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
  const state = {
    gl,
    boot: null,
    renderer: null,
    three: null,
    airAtlas: null,
    counters: { capture: 0, restoreExternal: 0, restoreContext: 0 },
    snapshots: {},
    deltas: {},
    hooks: { onGameFrame: null },
    keepTicking: true,
    pendingMapTexture: null,
  };

  let gameWin = null;
  let frameNo = 0;
  const evaluator = createRecordingEvaluator({
    run(record) {
      gameWin = record.win;
      record.win.__gameBooted = true;
    },
  }).evaluate;

  const createAssembly = async (assemblyOptions) => {
    const doc = (assemblyOptions.doc || buildDocumentFromHtml(typeof assemblyOptions.html === 'string' ? assemblyOptions.html : ''));
    const renderer = createWebGL2Renderer({ gl, width: WIDTH, height: HEIGHT, dpr: 1 });
    const airAtlas = gl.createTexture();
    state.renderer = renderer;
    state.airAtlas = airAtlas;
    const plans = makeOverlayPlanBuilder(doc, airAtlas);
    const ctxBase = { viewport: { width: WIDTH, height: HEIGHT, dpr: 1 } };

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
            source: 'm1298',
            stats: {},
          };
        },
      },
      renderFrame(ts) {
        if (planMode === 'segRebegin') {
          renderer.beginFrame({ timestamp: ts, clear: false, segmentIndex: 0 });
          state.snapshots[`outerBegin@${ts}`] = snapshotExternalState(renderer);
          const capDraw0 = state.counters.capture;
          const restDraw0 = state.counters.restoreExternal;
          renderer.drawPlan(plans.planA.plan, plans.planA.packed, { ...ctxBase, timestamp: ts, segmentIndex: 0 });
          state.deltas[`firstDrawCapture@${ts}`] = state.counters.capture - capDraw0;
          state.deltas[`firstDrawRestoreExternal@${ts}`] = state.counters.restoreExternal - restDraw0;
          state.snapshots[`afterSeg0@${ts}`] = snapshotExternalState(renderer);
          state.physicalAfterSeg0 = readPhysicalTextureState(gl);

          const capRebegin = state.counters.capture;
          const restRebegin = state.counters.restoreExternal;
          const seqBeforeRebegin = renderer._externalGlState ? renderer._externalGlState._seq : -1;
          renderer.beginFrame({ timestamp: ts, clear: false, segmentIndex: 1 });
          state.deltas[`segRebeginCapture@${ts}`] = state.counters.capture - capRebegin;
          state.deltas[`segRebeginRestoreExternal@${ts}`] = state.counters.restoreExternal - restRebegin;
          state.snapshots[`afterSegRebegin@${ts}`] = snapshotExternalState(renderer);
          state.segRebeginSeqUnchanged = Boolean(renderer._externalGlState) && renderer._externalGlState._seq === seqBeforeRebegin;

          renderer.drawPlan(plans.planB.plan, plans.planB.packed, { ...ctxBase, timestamp: ts, segmentIndex: 1 });
          state.snapshots[`afterSeg1@${ts}`] = snapshotExternalState(renderer);
          renderer.endFrame({ timestamp: ts });
          state.snapshots[`afterEnd@${ts}`] = snapshotExternalState(renderer);
          state.physicalAfterEnd = readPhysicalTextureState(gl);
          return { rendered: true, instanceCount: plans.planB.plan.count, drawCalls: 2 };
        }
        // planMode === 'twoDrawsPerTick': two wrapped drawPlan calls in one
        // tick (the second sees the tick's drain already consumed).
        renderer.beginFrame({ timestamp: ts, clear: false });
        state.snapshots[`outerBegin@${ts}`] = snapshotExternalState(renderer);

        const capDraw1 = state.counters.capture;
        const restDraw1 = state.counters.restoreExternal;
        renderer.drawPlan(plans.planA.plan, plans.planA.packed, { ...ctxBase, timestamp: ts });
        state.deltas[`firstDrawCapture@${ts}`] = state.counters.capture - capDraw1;
        state.deltas[`firstDrawRestoreExternal@${ts}`] = state.counters.restoreExternal - restDraw1;
        state.snapshots[`afterFirstDraw@${ts}`] = snapshotExternalState(renderer);

        const capDraw2 = state.counters.capture;
        const restDraw2 = state.counters.restoreExternal;
        const seqBeforeSecond = renderer._externalGlState ? renderer._externalGlState._seq : -1;
        const refBeforeSecond = renderer._externalGlState;
        renderer.drawPlan(plans.planA.plan, plans.planA.packed, { ...ctxBase, timestamp: ts });
        state.deltas[`secondDrawCapture@${ts}`] = state.counters.capture - capDraw2;
        state.deltas[`secondDrawRestoreExternal@${ts}`] = state.counters.restoreExternal - restDraw2;
        state.secondDrawSnapshotUnchanged = renderer._externalGlState === refBeforeSecond
          && renderer._externalGlState !== null
          && renderer._externalGlState._seq === seqBeforeSecond;
        state.snapshots[`afterSecondDraw@${ts}`] = snapshotExternalState(renderer);

        renderer.endFrame({ timestamp: ts });
        state.snapshots[`afterEnd@${ts}`] = snapshotExternalState(renderer);
        state.physicalAfterEnd = readPhysicalTextureState(gl);
        return { rendered: true, instanceCount: plans.planA.plan.count, drawCalls: 2 };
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
      coreWasm: readCoreWasm(),
      deps: { createAssembly },
    },
  });
  state.boot = boot;
  await boot.init();

  // Spy on the boot-facing external-snapshot hooks AFTER init so only test
  // ticks are counted. The mock Three-like JS cache is created here, matching
  // browser startup order (game renderer constructed after AIR boot).
  const renderer = state.renderer;
  const origCapture = renderer.captureExternalGlState.bind(renderer);
  renderer.captureExternalGlState = (snap) => {
    state.counters.capture += 1;
    return origCapture(snap);
  };
  const origRestoreExternal = renderer.restoreExternalGlState.bind(renderer);
  renderer.restoreExternalGlState = () => {
    state.counters.restoreExternal += 1;
    return origRestoreExternal();
  };
  const origRestoreContext = renderer.restoreRendererContextState.bind(renderer);
  renderer.restoreRendererContextState = () => {
    state.counters.restoreContext += 1;
    return origRestoreContext();
  };

  state.icon1 = gl.createTexture();
  state.icon2 = gl.createTexture();
  state.shadow = gl.createTexture();
  state.three = new ThreeTextureCachedRenderer(gl, { mapTexture: state.icon1, shadowTexture: state.shadow });
  state.three.seed(state.icon1, state.shadow);

  state.requestGameFrame = (cb) => gameWin.requestAnimationFrame(cb);
  const gameTick = (ts) => {
    frameNo += 1;
    const mapTexture = state.pendingMapTexture || state.three.mapTexture;
    state.pendingMapTexture = null;
    state.three.render(mapTexture);
    if (state.hooks.onGameFrame) state.hooks.onGameFrame(state, ts, frameNo);
    if (state.keepTicking) state.requestGameFrame(gameTick);
  };
  state.startGameLoop = () => state.requestGameFrame(gameTick);
  return state;
}

test('M1298 segRebegin mid-frame beginFrame never poisons the external snapshot; Three sees TEXTURE0 + unit 0 icon; tick 2 icon swap binds unit 0', async () => {
  const state = await createBootScenario({ planMode: 'segRebegin' });
  const { boot, gl, renderer } = state;
  try {
    assert.equal(boot.mode, 'webgl2');
    state.startGameLoop();

    const result1 = boot.render(16);
    assert.equal(result1.rendered, true, 'tick 1 rendered');
    assert.equal(result1.drainedCallbacks, 1, 'tick 1 drained the single game callback');

    // AIR mid-frame state after segment 0 genuinely skews the context:
    assert.equal(state.physicalAfterSeg0.activeTexture, gl.TEXTURE1, 'precondition: AIR suffix left ACTIVE_TEXTURE=TEXTURE1');
    assert.equal(state.physicalAfterSeg0.unit0, state.airAtlas, 'precondition: AIR atlas occupied unit 0 mid-frame');

    // (a) segRebegin must NOT overwrite the external snapshot with mid-frame AIR state.
    const afterSeg0 = state.snapshots['afterSeg0@16'];
    const afterRebegin = state.snapshots['afterSegRebegin@16'];
    assert.ok(afterRebegin, 'external snapshot present after segRebegin');
    assert.equal(state.deltas['segRebeginCapture@16'], 0, 'segRebegin beginFrame does not re-capture the external snapshot');
    assert.equal(state.deltas['segRebeginRestoreExternal@16'], 0, 'segRebegin beginFrame does not restore/touch external snapshot');
    assert.equal(state.segRebeginSeqUnchanged, true, 'external snapshot sequence stamp unchanged by segRebegin');
    assert.equal(afterRebegin.activeTexture, gl.TEXTURE0, 'external snapshot keeps saved ACTIVE_TEXTURE=TEXTURE0 across segRebegin');
    assert.equal(afterRebegin.textures[0], state.icon1, 'external snapshot keeps Three icon on unit 0 across segRebegin (never AIR atlas)');
    assert.equal(afterRebegin.textures[1], state.shadow, 'external snapshot keeps Three shadow map on unit 1 across segRebegin');
    assert.notEqual(afterRebegin.textures[0], state.airAtlas, 'segRebegin did not poison external snapshot unit 0 with AIR atlas');
    assert.equal(afterRebegin.seq, afterSeg0.seq, 'segRebegin leaves the post-drain external snapshot stamp intact');

    // Segment 1's draw (no callbacks) leaves the external snapshot clean too.
    const afterSeg1 = state.snapshots['afterSeg1@16'];
    assert.equal(afterSeg1.activeTexture, gl.TEXTURE0, 'snapshot after segment 1 keeps saved ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(afterSeg1.textures[0], state.icon1, 'snapshot after segment 1 keeps Three icon on unit 0');
    assert.equal(afterSeg1.textures[1], state.shadow, 'snapshot after segment 1 keeps Three shadow on unit 1');
    assert.equal(afterSeg1.seq, afterSeg0.seq, 'segment 1 no-callback drain leaves the post-drain snapshot stamp intact');

    // Tick 1 Three render observed correct physical bindings + ACTIVE_TEXTURE matching its JS cache.
    const draw1 = state.three.draws[0];
    assert.equal(draw1.cacheSlot, gl.TEXTURE0, 'precondition: Three JS cache believes currentTextureSlot=TEXTURE0');
    assert.equal(draw1.activeTexture, gl.TEXTURE0, 'tick 1: physical ACTIVE_TEXTURE=TEXTURE0 at Three draw');
    assert.equal(draw1.unit0, state.icon1, 'tick 1: map sampler 0 samples Three icon texture, not AIR atlas');
    assert.equal(draw1.unit1, state.shadow, 'tick 1: directionalShadowMap slot 1 keeps Three shadow texture');
    assert.equal(draw1.unit2, null, 'tick 1: unit 2 restored to saved null');
    assert.notEqual(draw1.unit0, state.airAtlas, 'tick 1: AIR glyph atlas never leaks onto map sampler unit 0');

    // (d) endFrame restores the post-drain/outer external snapshot, not a stale mid-frame AIR capture.
    const end1 = state.physicalAfterEnd;
    assert.equal(end1.activeTexture, gl.TEXTURE0, 'tick 1 endFrame leaves physical ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(end1.unit0, state.icon1, 'tick 1 endFrame leaves Three icon on unit 0');
    assert.equal(end1.unit1, state.shadow, 'tick 1 endFrame leaves Three shadow map on unit 1');
    assert.equal(end1.unit2, null, 'tick 1 endFrame leaves unit 2 null');

    // Tick 2: Three swaps its map icon (fresh texture). Its cache still thinks
    // slot TEXTURE0, so bindTexture(map2, TEXTURE0) skips activeTexture and
    // binds to the physical active unit; that must be unit 0, not unit 1.
    state.pendingMapTexture = state.icon2;
    const activeCallsBefore = state.three.activeTextureCalls;
    const result2 = boot.render(32);
    assert.equal(result2.rendered, true, 'tick 2 rendered');
    assert.equal(result2.drainedCallbacks, 1, 'tick 2 drained the single game callback');
    const draw2 = state.three.draws[1];
    assert.equal(draw2.cacheSlot, gl.TEXTURE0, 'tick 2: Three cache still believes currentTextureSlot=TEXTURE0');
    assert.equal(state.three.activeTextureCalls - activeCallsBefore, 0, 'tick 2: Three issued no corrective activeTexture (cache hit relies on physical ACTIVE_TEXTURE=TEXTURE0)');
    assert.equal(draw2.activeTexture, gl.TEXTURE0, 'tick 2: physical ACTIVE_TEXTURE=TEXTURE0 at Three draw');
    assert.equal(draw2.unit0, state.icon2, 'tick 2: swapped icon binds physical unit 0 (map sampler 0)');
    assert.equal(draw2.unit1, state.shadow, 'tick 2: shadow map remains on unit 1 (icon never overwrites directionalShadowMap slot)');
    assert.notEqual(draw2.unit1, state.icon2, 'tick 2: swapped icon never lands on physical unit 1');
    assert.equal(draw2.unit2, null, 'tick 2: unit 2 remains saved null');

    const end2 = state.physicalAfterEnd;
    assert.equal(end2.activeTexture, gl.TEXTURE0, 'tick 2 endFrame leaves physical ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(end2.unit0, state.icon2, 'tick 2 endFrame leaves swapped Three icon on unit 0');
    assert.equal(end2.unit1, state.shadow, 'tick 2 endFrame leaves Three shadow map on unit 1');
  } finally {
    boot.dispose();
  }
});

test('M1298 drainGameAtSplitPoint does not re-apply/re-capture external snapshot when no drain callbacks ran (already consumed or empty queue)', async () => {
  const state = await createBootScenario({ planMode: 'twoDrawsPerTick' });
  const { boot, gl } = state;
  try {
    state.startGameLoop();
    // One queued game callback for tick 1 only: it will not re-queue, so tick
    // 2 renders with an empty frame queue (zero pending drain callbacks).
    state.keepTicking = false;

    // Tick 1: first wrapped draw drains the one queued game callback; the
    // second wrapped draw in the same tick has no callbacks left to run.
    const r1 = boot.render(16);
    assert.equal(r1.rendered, true);
    assert.equal(r1.drainedCallbacks, 1, 'tick 1 drained exactly one game callback');
    assert.equal(state.deltas['firstDrawCapture@16'], 1, 'first draw (real drain) captures post-drain external state once');
    assert.equal(state.deltas['secondDrawCapture@16'], 0, 'second draw with no callbacks does NOT re-capture external snapshot');
    assert.equal(state.deltas['secondDrawRestoreExternal@16'], 0, 'second draw with no callbacks does NOT re-apply external snapshot');
    assert.equal(state.secondDrawSnapshotUnchanged, true, 'second draw leaves the post-drain external snapshot object/stamp unchanged');
    const afterSecond = state.snapshots['afterSecondDraw@16'];
    assert.equal(afterSecond.activeTexture, gl.TEXTURE0, 'snapshot after no-callback drain keeps saved ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(afterSecond.textures[0], state.icon1, 'snapshot after no-callback drain keeps Three icon on unit 0 (not AIR atlas)');
    assert.equal(afterSecond.textures[1], state.shadow, 'snapshot after no-callback drain keeps Three shadow on unit 1');

    const draw1 = state.three.draws[0];
    assert.equal(draw1.activeTexture, gl.TEXTURE0, 'tick 1 Three draw: physical ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(draw1.unit0, state.icon1, 'tick 1 Three draw: map sampler 0 samples icon');
    assert.equal(draw1.unit1, state.shadow, 'tick 1 Three draw: shadow map intact');
    assert.equal(state.physicalAfterEnd.activeTexture, gl.TEXTURE0, 'tick 1 endFrame physical ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(state.physicalAfterEnd.unit0, state.icon1, 'tick 1 endFrame unit 0 icon');
    assert.equal(state.physicalAfterEnd.unit1, state.shadow, 'tick 1 endFrame unit 1 shadow');

    // Tick 2: the game loop did not re-queue, so the frame queue is empty; the
    // split drain insert runs with zero pending callbacks and must not touch
    // the external snapshot or rewind physical GL around a no-op drain.
    const r2 = boot.render(32);
    assert.equal(r2.rendered, true, 'empty-queue tick still renders the AIR overlay');
    assert.equal(r2.drainedCallbacks, 0, 'empty-queue tick drained zero callbacks');
    assert.equal(state.deltas['firstDrawCapture@32'], 0, 'empty-queue drain insert does NOT re-capture external snapshot');
    assert.equal(state.deltas['firstDrawRestoreExternal@32'], 0, 'empty-queue drain insert does NOT re-apply external snapshot');
    assert.equal(state.deltas['secondDrawCapture@32'], 0, 'empty-queue second draw does NOT re-capture');
    assert.equal(state.deltas['secondDrawRestoreExternal@32'], 0, 'empty-queue second draw does NOT re-apply');
    const end2 = state.physicalAfterEnd;
    assert.equal(end2.activeTexture, gl.TEXTURE0, 'empty-queue tick endFrame physical ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(end2.unit0, state.icon1, 'empty-queue tick endFrame unit 0 keeps Three icon');
    assert.equal(end2.unit1, state.shadow, 'empty-queue tick endFrame unit 1 keeps Three shadow');
  } finally {
    boot.dispose();
  }
});
