import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createLayerCompositor } from '../../src/air-composite/group-layer.mjs';
import { createCompositePipeline } from '../../src/air-composite/composite-pipeline.mjs';
import { readTrackedViewport } from '../../src/air-composite/gl-state-tracker.mjs';

// GL-state tracking regression coverage: composite-pipeline and group-layer
// seed their snapshot state once per GL context (getParameter/isEnabled) and
// then keep a per-context cache in sync through wrapped GL setters. Per-frame
// composite / group-boundary calls must issue zero state queries while still
// restoring the exact caller state (including state changed by the host
// between frames).

function makeProgram(env) {
  const gl = env.gl;
  const program = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, '#version 300 es\nvoid main(){}\n');
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, '#version 300 es\nprecision highp float;\nout vec4 o;\nvoid main(){o=vec4(1.0);}\n');
  gl.compileShader(fs);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  assert.equal(gl.getProgramParameter(program, gl.LINK_STATUS), true);
  return program;
}

function makeTarget(env, width, height) {
  const gl = env.gl;
  const tex = env.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, width, height);
  gl.bindTexture(gl.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function instrumentStateQueries(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const originalIsEnabled = gl.isEnabled;
  let getParameterCalls = 0;
  let isEnabledCalls = 0;
  const params = new Map();
  gl.getParameter = function countedGetParameter(pname) {
    getParameterCalls += 1;
    params.set(pname, (params.get(pname) || 0) + 1);
    return originalGetParameter.apply(this, arguments);
  };
  gl.isEnabled = function countedIsEnabled(cap) {
    isEnabledCalls += 1;
    return originalIsEnabled.apply(this, arguments);
  };
  return {
    count: () => getParameterCalls + isEnabledCalls,
    getParameterCalls: () => getParameterCalls,
    isEnabledCalls: () => isEnabledCalls,
    params,
    restore() {
      gl.getParameter = originalGetParameter;
      gl.isEnabled = originalIsEnabled;
    },
  };
}

function createHostState(env, overrides = {}) {
  const width = overrides.width || 320;
  const height = overrides.height || 240;
  const target = makeTarget(env, width, height);
  const program = makeProgram(env);
  const otherProgram = makeProgram(env);
  const vao = env.gl.createVertexArray();
  const otherVao = env.gl.createVertexArray();
  const tex0 = env.createTexture();
  const tex1 = env.createTexture();
  return {
    fb: target.fb,
    readFb: null,
    program,
    otherProgram,
    vao,
    otherVao,
    tex0,
    tex1,
    viewport: [0, 0, width, height],
    scissorBox: [13, 14, 210, 120],
    scissorEnabled: true,
    blendEnabled: true,
    stencilEnabled: true,
    depthEnabled: true,
    cullEnabled: true,
    blendFunc: [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO],
    blendEquation: [GL.FUNC_ADD, GL.FUNC_SUBTRACT],
    clearColor: [0.2, 0.3, 0.4, 1],
    activeTex: GL.TEXTURE1,
    ...overrides,
  };
}

function applyHostState(env, state) {
  const gl = env.gl;
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, state.fb);
  gl.bindFramebuffer(GL.READ_FRAMEBUFFER, state.readFb === undefined ? null : state.readFb);
  gl.viewport(state.viewport[0], state.viewport[1], state.viewport[2], state.viewport[3]);
  gl.scissor(state.scissorBox[0], state.scissorBox[1], state.scissorBox[2], state.scissorBox[3]);
  if (state.scissorEnabled) gl.enable(GL.SCISSOR_TEST); else gl.disable(GL.SCISSOR_TEST);
  if (state.blendEnabled) gl.enable(GL.BLEND); else gl.disable(GL.BLEND);
  if (state.stencilEnabled) gl.enable(GL.STENCIL_TEST); else gl.disable(GL.STENCIL_TEST);
  if (state.depthEnabled) gl.enable(GL.DEPTH_TEST); else gl.disable(GL.DEPTH_TEST);
  if (state.cullEnabled) gl.enable(GL.CULL_FACE); else gl.disable(GL.CULL_FACE);
  gl.blendFuncSeparate(state.blendFunc[0], state.blendFunc[1], state.blendFunc[2], state.blendFunc[3]);
  gl.blendEquationSeparate(state.blendEquation[0], state.blendEquation[1]);
  gl.clearColor(state.clearColor[0], state.clearColor[1], state.clearColor[2], state.clearColor[3]);
  gl.useProgram(state.program);
  gl.bindVertexArray(state.vao);
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, state.tex0);
  gl.activeTexture(GL.TEXTURE1);
  gl.bindTexture(GL.TEXTURE_2D, state.tex1);
  gl.activeTexture(state.activeTex);
}

function assertHostState(env, state, label) {
  assert.equal(env.state.framebuffers.draw, state.fb, `${label}: draw framebuffer restored`);
  assert.equal(env.state.framebuffers.read, state.readFb === undefined ? null : state.readFb, `${label}: read framebuffer restored`);
  assert.deepEqual(env.state.viewport, state.viewport.slice(), `${label}: viewport restored`);
  assert.deepEqual(env.state.scissorBox, state.scissorBox.slice(), `${label}: scissor box restored`);
  assert.equal(env.state.enabled.has(GL.SCISSOR_TEST), state.scissorEnabled, `${label}: SCISSOR_TEST restored`);
  assert.equal(env.state.enabled.has(GL.BLEND), state.blendEnabled, `${label}: BLEND restored`);
  assert.equal(env.state.enabled.has(GL.STENCIL_TEST), state.stencilEnabled, `${label}: STENCIL_TEST restored`);
  assert.equal(env.state.enabled.has(GL.DEPTH_TEST), state.depthEnabled, `${label}: DEPTH_TEST restored`);
  assert.equal(env.state.enabled.has(GL.CULL_FACE), state.cullEnabled, `${label}: CULL_FACE restored`);
  assert.deepEqual(env.state.blendFunc, state.blendFunc.slice(), `${label}: blend factors restored`);
  assert.deepEqual(env.state.blendEquation, state.blendEquation.slice(), `${label}: blend equations restored`);
  assert.deepEqual(env.state.clearColor, state.clearColor.slice(), `${label}: clear color restored`);
  assert.equal(env.state.currentProgram, state.program, `${label}: program restored`);
  assert.equal(env.state.boundVao, state.vao, `${label}: VAO restored`);
  assert.equal(env.state.activeTexture, state.activeTex, `${label}: active texture unit restored`);
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE0), state.tex0, `${label}: unit 0 binding restored`);
  assert.equal(env.state.texturesByUnit.get(GL.TEXTURE1), state.tex1, `${label}: unit 1 binding restored`);
}

// Minimal pool for query-count assertions: supplies valid mock framebuffer
// handles without the real fbo-pool's own per-release getParameter probes.
function createQueryFreePool(env, options = {}) {
  const maxWidth = options.maxWidth || 4096;
  const maxHeight = options.maxHeight || 4096;
  let idSeq = 1;
  let inUse = 0;
  let allocated = 0;
  const live = new Set();
  return {
    maxWidth,
    maxHeight,
    acquire(request) {
      const reqW = Math.ceil(request.width);
      const reqH = Math.ceil(request.height);
      const bw = Math.min(maxWidth, Math.ceil(reqW / 32) * 32);
      const bh = Math.min(maxHeight, Math.ceil(reqH / 32) * 32);
      const tex = {
        __mockKind: 'texture',
        id: idSeq++,
        storage: { levels: 1, internalformat: env.gl.RGBA8, width: bw, height: bh },
        params: new Map(),
        copies: [],
      };
      const framebuffer = {
        __mockKind: 'framebuffer',
        id: idSeq++,
        attachments: new Map([[env.gl.COLOR_ATTACHMENT0, tex]]),
        renderbuffers: new Map(),
      };
      const handle = Object.freeze({
        framebuffer,
        texture: tex,
        width: bw,
        height: bh,
        slotId: idSeq++,
        depthStencil: Boolean(request.needDepth),
        requestedWidth: reqW,
        requestedHeight: reqH,
      });
      live.add(handle);
      inUse += 1;
      allocated += 1;
      return handle;
    },
    release(handle) {
      if (!live.has(handle)) throw new Error('query-free pool: unknown handle');
      live.delete(handle);
      inUse -= 1;
    },
    getStats() {
      return { inUse, allocated, disposed: false };
    },
  };
}

// Simulates renderer/child draws between a saved snapshot and its restore:
// every field the compositors snapshot is mutated away from the caller state.
function mutateDuringPass(env, state, { cull = true } = {}) {
  const gl = env.gl;
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  gl.bindFramebuffer(GL.READ_FRAMEBUFFER, state.fb);
  gl.viewport(1, 2, 3, 4);
  gl.scissor(5, 6, 7, 8);
  gl.disable(GL.SCISSOR_TEST);
  gl.disable(GL.BLEND);
  gl.disable(GL.STENCIL_TEST);
  gl.disable(GL.DEPTH_TEST);
  if (cull) gl.disable(GL.CULL_FACE);
  gl.blendFuncSeparate(GL.ONE, GL.ZERO, GL.ONE, GL.ZERO);
  gl.blendEquationSeparate(GL.FUNC_SUBTRACT, GL.FUNC_ADD);
  gl.clearColor(0.9, 0.8, 0.7, 0.6);
  gl.useProgram(state.otherProgram);
  gl.bindVertexArray(state.otherVao);
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, null);
  gl.activeTexture(GL.TEXTURE1);
  gl.bindTexture(GL.TEXTURE_2D, null);
  gl.activeTexture(state.activeTex === GL.TEXTURE0 ? GL.TEXTURE1 : GL.TEXTURE0);
}

function compositeCtx(width = 320, height = 240) {
  return { viewport: { width, height, dpr: 1 }, plan: { items: [] }, packed: { floatCount: 0 }, timestamp: 0 };
}

test('gl-state-tracker: composite pipeline seeds once then restores caller state with zero state queries per frame', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const host = createHostState(env);
  applyHostState(env, host);
  const queries = instrumentStateQueries(env);

  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      name: 'mutator',
      run: () => { mutateDuringPass(env, host, { cull: false }); },
    }],
  });

  const first = pipeline.composite(compositeCtx());
  assert.equal(first.ok, true);
  assertHostState(env, host, 'first frame');
  const seeded = queries.count();
  assert.ok(seeded > 0, 'first frame seeds tracked state from getParameter/isEnabled');
  assert.ok(seeded <= 30, `seed query count stays bounded (${seeded})`);
  assert.ok((queries.params.get(GL.MAX_TEXTURE_SIZE) || 0) === 0, 'pipeline does not query MAX_TEXTURE_SIZE');

  for (let frame = 0; frame < 4; frame += 1) {
    const before = queries.count();
    const res = pipeline.composite(compositeCtx());
    assert.equal(res.ok, true);
    assertHostState(env, host, `frame ${frame + 2}`);
    assert.equal(queries.count() - before, 0, `frame ${frame + 2}: zero getParameter/isEnabled state queries`);
  }
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: layer compositor seeds once, restores nested group state, and issues zero state queries per group', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createQueryFreePool(env);
  const host = createHostState(env);
  applyHostState(env, host);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const queries = instrumentStateQueries(env);

  const first = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  mutateDuringPass(env, host);
  comp.endGroup(first);
  assertHostState(env, host, 'first group');
  const seeded = queries.count();
  assert.ok(seeded > 0, 'first group seeds tracked state');
  assert.ok(seeded <= 35, `seed query count stays bounded (${seeded})`);

  for (let cycle = 0; cycle < 3; cycle += 1) {
    const before = queries.count();
    const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
    mutateDuringPass(env, host);
    comp.endGroup(h);
    assertHostState(env, host, `group cycle ${cycle}`);
    assert.equal(queries.count() - before, 0, `group cycle ${cycle}: zero getParameter/isEnabled state queries`);
  }

  // Nested groups: the inner snapshot/restore reads the tracked outer state
  // without polling either.
  const beforeNested = queries.count();
  const outer = comp.beginGroup({ opacity: 0.75, bounds: [0, 0, 200, 150] });
  mutateDuringPass(env, host);
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [20, 20, 80, 60] });
  mutateDuringPass(env, host);
  comp.endGroup(inner);
  comp.endGroup(outer);
  assertHostState(env, host, 'nested groups');
  assert.equal(queries.count() - beforeNested, 0, 'nested groups issue zero getParameter/isEnabled state queries');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: host state changes between frames are tracked (restore follows the new entry state)', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createQueryFreePool(env);
  const hostA = createHostState(env);
  applyHostState(env, hostA);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const queries = instrumentStateQueries(env);

  const hA = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  mutateDuringPass(env, hostA);
  comp.endGroup(hA);
  assertHostState(env, hostA, 'state A');
  const afterSeed = queries.count();

  // Host rewrites every tracked field through public GL setters between groups.
  const hostB = createHostState(env, {
    fb: makeTarget(env, 320, 240).fb,
    viewport: [4, 5, 300, 200],
    scissorBox: [1, 2, 100, 80],
    scissorEnabled: false,
    blendEnabled: false,
    stencilEnabled: false,
    depthEnabled: false,
    cullEnabled: false,
    blendFunc: [GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA],
    blendEquation: [GL.FUNC_ADD, GL.FUNC_ADD],
    clearColor: [0.5, 0.25, 0.125, 0.75],
    activeTex: GL.TEXTURE1,
  });
  applyHostState(env, hostB);
  const queriesBeforeB = queries.count();

  const hB = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  mutateDuringPass(env, hostB);
  comp.endGroup(hB);
  assertHostState(env, hostB, 'state B after host rewrite');
  assert.equal(queries.count() - queriesBeforeB, 0, 'tracked host rewrite needs no snapshot polling');

  // Pipeline path shares the same per-context tracker: no re-seed on A -> B -> A.
  const pipeline = createCompositePipeline({ gl: env.gl, layers: [{ run: () => { mutateDuringPass(env, hostB, { cull: false }); } }] });
  const beforePipeline = queries.count();
  assert.equal(pipeline.composite(compositeCtx()).ok, true);
  assertHostState(env, hostB, 'pipeline over tracked host state B');
  assert.equal(queries.count() - beforePipeline, 0, 'pipeline snapshot reuses the seeded cache');
  applyHostState(env, hostA);
  assert.equal(pipeline.composite(compositeCtx()).ok, true);
  assertHostState(env, hostA, 'pipeline over host state A restored via setters');
  assert.equal(queries.count() - beforePipeline, 0, 'pipeline still issues zero state queries after host rewrite');
  assert.ok(afterSeed > 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: failure paths restore tracked state without state queries', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createQueryFreePool(env);
  const host = createHostState(env);
  applyHostState(env, host);
  const queries = instrumentStateQueries(env);

  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      name: 'thrower',
      run: () => {
        mutateDuringPass(env, host, { cull: false });
        throw new Error('layer boom');
      },
    }],
  });
  assert.throws(() => pipeline.composite(compositeCtx()), /layer boom/);
  assertHostState(env, host, 'composite layer throw');
  const seeded = queries.count();
  assert.ok(seeded > 0);

  const beforeFail = queries.count();
  assert.throws(() => pipeline.composite(compositeCtx()), /layer boom/);
  assertHostState(env, host, 'second composite layer throw');
  assert.equal(queries.count() - beforeFail, 0, 'repeated failure path issues zero state queries');

  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  // Warm-up group lazily queries MAX_TEXTURE_SIZE once (its limit cache is
  // independent of the snapshot tracker) and compiles the default program.
  const warm = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  comp.endGroup(warm);
  assertHostState(env, host, 'warm-up group');
  const beforeGroup = queries.count();
  comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  mutateDuringPass(env, host);
  comp.beginGroup({ opacity: 0.5, bounds: [20, 30, 40, 40] });
  comp.unwind('test-failure');
  assertHostState(env, host, 'unwind restores root host state');
  assert.equal(queries.count() - beforeGroup, 0, 'unwind path issues zero state queries');

  const failing = createLayerCompositor({
    gl: env.gl,
    fboPool: pool,
    renderer: { onBeginGroup() { throw new Error('begin hook boom'); } },
  });
  const beforeBeginFail = queries.count();
  assert.throws(() => failing.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] }), /begin hook boom/);
  assertHostState(env, host, 'onBeginGroup throw rollback');
  assert.equal(queries.count() - beforeBeginFail, 0, 'onBeginGroup rollback issues zero state queries');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: shared mutable getParameter viewport/scissor arrays are copied once at seed', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const pool = createQueryFreePool(env);
  const host = createHostState(env);
  applyHostState(env, host);

  const liveViewport = [host.viewport[0], host.viewport[1], host.viewport[2], host.viewport[3]];
  const liveScissor = [host.scissorBox[0], host.scissorBox[1], host.scissorBox[2], host.scissorBox[3]];
  const originalGetParameter = env.gl.getParameter;
  const originalViewport = env.gl.viewport;
  const originalScissor = env.gl.scissor;
  env.gl.viewport = function sharedViewport(x, y, w, h) {
    liveViewport[0] = x; liveViewport[1] = y; liveViewport[2] = w; liveViewport[3] = h;
    return originalViewport.call(this, x, y, w, h);
  };
  env.gl.scissor = function sharedScissor(x, y, w, h) {
    liveScissor[0] = x; liveScissor[1] = y; liveScissor[2] = w; liveScissor[3] = h;
    return originalScissor.call(this, x, y, w, h);
  };
  env.gl.getParameter = function sharedArrayGetParameter(pname) {
    if (pname === GL.VIEWPORT) return liveViewport;
    if (pname === GL.SCISSOR_BOX) return liveScissor;
    return originalGetParameter.call(this, pname);
  };
  const queries = instrumentStateQueries(env);

  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  for (let cycle = 0; cycle < 2; cycle += 1) {
    const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
    mutateDuringPass(env, host);
    comp.endGroup(h);
    assert.deepEqual(env.state.viewport, host.viewport, `cycle ${cycle}: viewport restored from copied values`);
    assert.deepEqual(env.state.scissorBox, host.scissorBox, `cycle ${cycle}: scissor restored from copied values`);
    assert.deepEqual(liveViewport, host.viewport, `cycle ${cycle}: live viewport array matches entry`);
    assert.deepEqual(liveScissor, host.scissorBox, `cycle ${cycle}: live scissor array matches entry`);
  }
  assert.equal(queries.params.get(GL.VIEWPORT), 1, 'VIEWPORT queried once for the seed and never per group');
  assert.equal(queries.params.get(GL.SCISSOR_BOX), 1, 'SCISSOR_BOX queried once for the seed and never per group');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: un-wrappable GL context falls back to per-snapshot reads and still restores state', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const host = createHostState(env);
  applyHostState(env, host);
  // Non-writable method makes installing the mutator wrappers fail closed to
  // the previous per-snapshot getParameter fallback.
  Object.defineProperty(env.gl, 'viewport', {
    value: env.gl.viewport,
    writable: false,
    configurable: false,
  });
  const queries = instrumentStateQueries(env);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: createFboPool({ gl: env.gl }) });

  const h1 = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  // The group's own viewport write goes through the non-writable method in
  // the mock (it still works because it was the same value); mutate the rest
  // of the state directly to prove restore works in fallback mode.
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  env.gl.useProgram(host.otherProgram);
  env.gl.blendFuncSeparate(GL.ONE, GL.ZERO, GL.ONE, GL.ZERO);
  comp.endGroup(h1);
  assert.equal(env.state.framebuffers.draw, host.fb, 'fallback restores framebuffer');
  assert.equal(env.state.currentProgram, host.program, 'fallback restores program');
  assert.deepEqual(env.state.blendFunc, host.blendFunc, 'fallback restores blend factors');
  const firstCount = queries.count();
  assert.ok(firstCount > 0);

  const h2 = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  comp.endGroup(h2);
  assert.equal(env.state.framebuffers.draw, host.fb, 'fallback restores on later group');
  assert.ok(queries.count() > firstCount, 'fallback re-reads via getParameter per snapshot');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(comp.getStats().leaked, 0);
});

test('gl-state-tracker: GL context without getParameter keeps the legacy no-state-query behavior', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const host = createHostState(env);
  applyHostState(env, host);
  delete env.gl.getParameter;
  let layerRuns = 0;
  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{ run: () => { layerRuns += 1; env.gl.viewport(1, 2, 3, 4); } }],
  });
  const res = pipeline.composite(compositeCtx());
  assert.equal(res.ok, true);
  assert.equal(layerRuns, 1, 'layers still run on a partial GL without getParameter');
  assert.deepEqual(env.state.viewport, [1, 2, 3, 4], 'restore is skipped when no state query channel exists');
  pipeline.dispose();

  const comp = createLayerCompositor({ gl: env.gl, fboPool: createFboPool({ gl: env.gl }) });
  const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  comp.endGroup(h);
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(comp.getStats().leaked, 0);
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: applyGroups reuses the tracked snapshot across frames, including group error unwind', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const host = createHostState(env);
  applyHostState(env, host);
  const pool = createQueryFreePool(env);
  const pipeline = createCompositePipeline({
    gl: env.gl,
    fboPool: pool,
    viewport: { width: 320, height: 240, dpr: 1 },
  });
  const queries = instrumentStateQueries(env);
  const makeCtx = (drawGroupContent) => ({
    viewport: { width: 320, height: 240, dpr: 1 },
    plan: { items: [{ role: 'background', nodeId: 1, rect: [0, 0, 10, 10] }] },
    groups: [{
      groupId: 7,
      nodeId: 1,
      bounds: [10, 20, 100, 60],
      opacity: 0.5,
      blendMode: 'normal',
      isolated: true,
      itemStart: 0,
      itemEnd: 1,
    }],
    drawGroupContent: () => { mutateDuringPass(env, host); },
    timestamp: 1,
  });

  const first = pipeline.applyGroups(makeCtx());
  assert.equal(first.ok, true);
  assert.equal(first.appliedCount, 1);
  assertHostState(env, host, 'applyGroups first frame');
  const seeded = queries.count();
  assert.ok(seeded > 0, 'first applyGroups seeds tracked state and compiles the default program');
  assert.ok(seeded <= 45, `seed query count stays bounded (${seeded})`);

  for (let frame = 0; frame < 3; frame += 1) {
    const before = queries.count();
    const res = pipeline.applyGroups(makeCtx());
    assert.equal(res.ok, true);
    assertHostState(env, host, `applyGroups frame ${frame + 2}`);
    assert.equal(queries.count() - before, 0, `applyGroups frame ${frame + 2}: zero state queries`);
  }

  const failingCtx = makeCtx();
  failingCtx.drawGroupContent = () => {
    mutateDuringPass(env, host);
    throw new Error('group content boom');
  };
  const beforeFailure = queries.count();
  assert.throws(() => pipeline.applyGroups(failingCtx), (err) => err && err.code === 'ERR_AIR_COMPOSITE_PIPELINE_GROUP_FAILED');
  assertHostState(env, host, 'applyGroups failure rollback');
  assert.equal(queries.count() - beforeFailure, 0, 'applyGroups failure rollback issues zero state queries');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

// Mirrors air-web-boot's M990 letterbox proxy (boot.mjs installGlViewportProxy):
// un-bypassed default-framebuffer viewport()/scissor() calls are mapped into
// the letterbox native rect; bypassed calls and non-default framebuffers pass
// through verbatim. Keeps the same marker properties on the wrappers and on the
// context, and the same identity-guarded dispose check.
function installLetterboxProxy(env, mapping) {
  const gl = env.gl;
  const originalViewport = gl.viewport;
  const originalScissor = gl.scissor;
  const state = {
    original: originalViewport,
    originalScissor,
    gl,
    bypass: false,
    wrappedViewport: null,
    wrappedScissor: null,
  };
  const shouldMap = () => {
    if (state.bypass) return false;
    let boundFbo;
    try {
      boundFbo = gl.getParameter(gl.FRAMEBUFFER_BINDING);
    } catch {
      boundFbo = null;
    }
    return boundFbo === null || boundFbo === undefined;
  };
  const wrappedViewport = function airViewportProxy(x, y, w, h) {
    if (!shouldMap()) return originalViewport.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return originalViewport.call(this, nx, ny, nw, nh);
  };
  const wrappedScissor = function airScissorProxy(x, y, w, h) {
    if (!shouldMap()) return originalScissor.call(this, x, y, w, h);
    const [nx, ny, nw, nh] = mapping(Number(x), Number(y), Number(w), Number(h));
    return originalScissor.call(this, nx, ny, nw, nh);
  };
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  state.wrappedViewport = wrappedViewport;
  state.wrappedScissor = wrappedScissor;
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', { value: state, configurable: true, enumerable: false });
  Object.defineProperty(gl, '__airScissorProxyState', { value: state, configurable: true, enumerable: false });
  return {
    state,
    withBypass(fn) {
      const prev = state.bypass;
      state.bypass = true;
      try {
        return fn();
      } finally {
        state.bypass = prev;
      }
    },
    restore() {
      let restored = false;
      if (typeof gl.viewport === 'function'
        && gl.viewport.__airViewportProxyState === state
        && typeof state.original === 'function') {
        gl.viewport = state.original;
        restored = true;
      }
      if (typeof gl.scissor === 'function'
        && gl.scissor.__airScissorProxyState === state
        && typeof state.originalScissor === 'function') {
        gl.scissor = state.originalScissor;
        restored = true;
      }
      if (gl.__airViewportProxyState === state) delete gl.__airViewportProxyState;
      if (gl.__airScissorProxyState === state) delete gl.__airScissorProxyState;
      return restored;
    },
  };
}

test('gl-state-tracker: pre-installed letterbox viewport/scissor proxy keeps applied native state and dispose identity', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  // Default framebuffer bound: the un-bypassed letterbox mapping applies.
  const host = createHostState(env, {
    fb: null,
    viewport: [0, 60, 320, 240],
    scissorBox: [13, 74, 210, 120],
  });
  applyHostState(env, host);
  const proxy = installLetterboxProxy(env, (x, y, w, h) => [x, y + 60, w, h]);
  const queries = instrumentStateQueries(env);
  const pool = createQueryFreePool(env);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });

  proxy.withBypass(() => {
    const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
    mutateDuringPass(env, host);
    comp.endGroup(h);
  });
  assertHostState(env, host, 'first group under proxy');
  assert.equal(env.gl.viewport, proxy.state.wrappedViewport, 'tracker leaves the letterbox proxy wrapper installed');
  assert.equal(env.gl.scissor, proxy.state.wrappedScissor, 'tracker leaves the scissor proxy wrapper installed');
  assert.equal(env.gl.viewport.__airViewportProxyState, proxy.state, 'viewport dispose marker intact');
  assert.equal(env.gl.scissor.__airScissorProxyState, proxy.state, 'scissor dispose marker intact');
  assert.ok(queries.count() > 0, 'first snapshot seeds tracked state with the proxy installed');

  // Un-bypassed game writes go through the proxy: virtual coords land at the
  // native rect. The tracker must record the applied native rect, not the args.
  env.gl.viewport(0, 0, 320, 240);
  env.gl.scissor(0, 0, 100, 50);
  assert.deepEqual(env.state.viewport, [0, 60, 320, 240]);
  assert.deepEqual(env.state.scissorBox, [0, 60, 100, 50]);
  assert.deepEqual(readTrackedViewport(env.gl), [0, 60, 320, 240], 'tracked viewport reports the applied native rect');
  const entry = { ...host, scissorBox: [0, 60, 100, 50] };

  const before = queries.count();
  const isEnabledBefore = queries.isEnabledCalls();
  const paramsBeforeCycle = new Map(queries.params);
  proxy.withBypass(() => {
    const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
    mutateDuringPass(env, host);
    comp.endGroup(h);
  });
  assertHostState(env, entry, 'second group after un-bypassed game write');
  // Proxy-mode snapshots fall back to getParameter only for the two mapped
  // fields; every other tracked field stays query-free.
  const deltas = new Map();
  for (const [pname, count] of queries.params.entries()) {
    const delta = count - (paramsBeforeCycle.get(pname) || 0);
    if (delta > 0) deltas.set(pname, delta);
  }
  for (const pname of deltas.keys()) {
    assert.ok(
      pname === GL.VIEWPORT || pname === GL.SCISSOR_BOX,
      `proxy-mode snapshot must not poll parameter 0x${Number(pname).toString(16)}`,
    );
  }
  const delta = queries.count() - before;
  assert.ok(delta > 0 && delta <= 4, `proxy-mode snapshot queries only the mapped fields (${delta})`);
  assert.equal(queries.isEnabledCalls() - isEnabledBefore, 0, 'proxy mode never polls isEnabled');
  assert.ok((deltas.get(GL.VIEWPORT) || 0) > 0, 'VIEWPORT re-read for the snapshot');
  assert.ok((deltas.get(GL.SCISSOR_BOX) || 0) > 0, 'SCISSOR_BOX re-read for the snapshot');

  // Boot dispose: identity-guarded proxy restore must still succeed.
  assert.equal(proxy.restore(), true, 'identity-guarded proxy dispose restores the original methods');
  assert.equal(env.gl.viewport, proxy.state.original, 'original viewport method restored');
  assert.equal(env.gl.scissor, proxy.state.originalScissor, 'original scissor method restored');
  assert.equal(env.gl.__airViewportProxyState, undefined, 'viewport context marker cleared');
  assert.equal(env.gl.__airScissorProxyState, undefined, 'scissor context marker cleared');

  // Once the proxy is gone the tracker wraps the raw methods on the next
  // snapshot (one-time re-query) and returns to zero state queries.
  env.gl.viewport(7, 8, 300, 200);
  env.gl.scissor(9, 10, 90, 40);
  const beforeAdopt = queries.count();
  const adopted = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  mutateDuringPass(env, entry);
  comp.endGroup(adopted);
  const postDisposeEntry = { ...host, viewport: [7, 8, 300, 200], scissorBox: [9, 10, 90, 40] };
  assertHostState(env, postDisposeEntry, 'group after proxy restore');
  assert.equal(queries.count() - beforeAdopt, 2, 'proxy restore triggers one-time VIEWPORT/SCISSOR_BOX re-query');

  const beforeSteady = queries.count();
  const steady = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 100, 60] });
  mutateDuringPass(env, postDisposeEntry);
  comp.endGroup(steady);
  assertHostState(env, postDisposeEntry, 'steady group after re-adoption');
  assert.equal(queries.count() - beforeSteady, 0, 'tracking is query-free again after re-adopting the raw methods');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker: letterbox proxy installed on top of tracker wrappers still tracks mapped state and dispose identity', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const host = createHostState(env, {
    fb: null,
    viewport: [0, 60, 320, 240],
    scissorBox: [13, 74, 210, 120],
  });
  applyHostState(env, host);
  const queries = instrumentStateQueries(env);
  const pipeline = createCompositePipeline({
    gl: env.gl,
    layers: [{
      name: 'mutator',
      run: () => { mutateDuringPass(env, host, { cull: false }); },
    }],
  });

  // Seed the tracker before the proxy exists: it wraps the raw viewport/scissor.
  assert.equal(pipeline.composite(compositeCtx()).ok, true);
  assertHostState(env, host, 'seed before proxy install');
  const seeded = queries.count();
  assert.ok(seeded > 0);

  // Boot installs the letterbox proxy on top of the tracker wrappers: the
  // proxy forwards mapped args into the tracker wrapper underneath.
  const proxy = installLetterboxProxy(env, (x, y, w, h) => [x, y + 60, w, h]);
  env.gl.viewport(0, 0, 320, 240);
  env.gl.scissor(0, 0, 100, 50);
  assert.deepEqual(env.state.viewport, [0, 60, 320, 240]);
  assert.deepEqual(env.state.scissorBox, [0, 60, 100, 50]);
  const entry = { ...host, scissorBox: [0, 60, 100, 50] };

  const before = queries.count();
  proxy.withBypass(() => {
    assert.equal(pipeline.composite(compositeCtx()).ok, true);
  });
  assertHostState(env, entry, 'composite under proxy-over-tracker');
  assert.equal(queries.count() - before, 0, 'mapped state tracked through the wrapped chain with zero queries');
  assert.equal(env.gl.viewport.__airViewportProxyState, proxy.state, 'viewport proxy marker intact');
  assert.equal(env.gl.scissor.__airScissorProxyState, proxy.state, 'scissor proxy marker intact');

  // Dispose restores the tracker wrappers underneath, which keep tracking.
  assert.equal(proxy.restore(), true, 'identity-guarded proxy dispose restores the underlying wrappers');
  assert.equal(env.gl.viewport, proxy.state.original, 'tracker viewport wrapper restored');
  assert.equal(env.gl.scissor, proxy.state.originalScissor, 'tracker scissor wrapper restored');
  env.gl.viewport(5, 6, 300, 200);
  env.gl.scissor(7, 8, 90, 40);
  const postDisposeEntry = { ...host, viewport: [5, 6, 300, 200], scissorBox: [7, 8, 90, 40] };
  const beforeDisposeFrame = queries.count();
  assert.equal(pipeline.composite(compositeCtx()).ok, true);
  assertHostState(env, postDisposeEntry, 'composite after proxy dispose');
  assert.equal(queries.count() - beforeDisposeFrame, 0, 'zero queries after proxy dispose');
  assert.deepEqual(env.errors, []);
});
