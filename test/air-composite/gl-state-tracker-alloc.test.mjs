import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL } from './helpers.mjs';
import {
  readTrackedBlend,
  readTrackedClearColor,
  readTrackedTextureBinding,
  readTrackedViewport,
  snapshotLayerCompositorGLState,
  snapshotPipelineGLState,
  snapshotTrackedGLState,
} from '../../src/air-composite/gl-state-tracker.mjs';

// M723 allocation-shape coverage. The tracker may drop JS-side garbage on its
// snapshot/refresh paths, but every snapshot must still:
//   - return results equivalent to the previous snapshot with fresh, isolated
//     arrays (mutating a snapshot never leaks into the next one);
//   - stay query-free in steady state once the cache is seeded;
//   - re-read the proxied viewport/scissor fields from GL on EVERY snapshot,
//     so an external pass that wrote to GL is visible to the next snapshot in
//     the same tick (the invariant test/air-composite/gl-state-tracking.test.mjs
//     lines 710-711 pins for the letterbox proxy).

function instrumentQueries(env) {
  const gl = env.gl;
  const originalGetParameter = gl.getParameter;
  const originalIsEnabled = gl.isEnabled;
  const counts = new Map();
  let getParameterCalls = 0;
  let isEnabledCalls = 0;
  gl.getParameter = function countedGetParameter(pname) {
    getParameterCalls += 1;
    counts.set(pname, (counts.get(pname) || 0) + 1);
    return originalGetParameter.apply(this, arguments);
  };
  gl.isEnabled = function countedIsEnabled(cap) {
    isEnabledCalls += 1;
    return originalIsEnabled.apply(this, arguments);
  };
  return {
    total: () => getParameterCalls,
    isEnabledCalls: () => isEnabledCalls,
    countOf: (pname) => counts.get(pname) || 0,
  };
}

test('gl-state-tracker alloc: repeated snapshots are equivalent, isolated and query-free in steady state', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  const queries = instrumentQueries(env);
  gl.viewport(4, 5, 320, 240);
  gl.scissor(1, 2, 100, 50);
  gl.enable(GL.BLEND);
  gl.disable(GL.DEPTH_TEST);
  gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);
  gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_SUBTRACT);
  gl.clearColor(0.25, 0.5, 0.75, 1);

  const seeded = snapshotTrackedGLState(gl);
  assert.ok(queries.total() > 0, 'seed queries GL');
  assert.ok(queries.isEnabledCalls() > 0, 'seed reads cap state via isEnabled');
  assert.equal(seeded.hasStateQuery, true);
  assert.deepEqual(seeded.viewport, [4, 5, 320, 240]);
  assert.deepEqual(seeded.scissorBox, [1, 2, 100, 50]);
  assert.deepEqual(seeded.clearColor, [0.25, 0.5, 0.75, 1]);
  assert.deepEqual(seeded.blend, [
    GL.SRC_ALPHA,
    GL.ONE_MINUS_SRC_ALPHA,
    GL.ONE,
    GL.ZERO,
    GL.FUNC_ADD,
    GL.FUNC_SUBTRACT,
  ]);
  assert.deepEqual(seeded.caps, { BLEND: true, SCISSOR_TEST: false, STENCIL_TEST: false, DEPTH_TEST: false });

  const beforeQueries = queries.total();
  const beforeIsEnabled = queries.isEnabledCalls();
  const snapshots = [];
  for (let i = 0; i < 8; i += 1) snapshots.push(snapshotTrackedGLState(gl));
  assert.equal(queries.total() - beforeQueries, 0, 'steady snapshots issue no getParameter queries');
  assert.equal(queries.isEnabledCalls() - beforeIsEnabled, 0, 'steady snapshots issue no isEnabled queries');
  for (const snap of snapshots) assert.deepEqual(snap, seeded, 'repeated snapshot equals the seed snapshot');

  // Each snapshot owns fresh array/caps containers; mutating one is invisible
  // to later snapshots and to the tracker cache.
  assert.notEqual(snapshots[0].viewport, snapshots[1].viewport);
  assert.notEqual(snapshots[0].scissorBox, snapshots[1].scissorBox);
  assert.notEqual(snapshots[0].clearColor, snapshots[2].clearColor);
  assert.notEqual(snapshots[0].blend, snapshots[1].blend);
  assert.notEqual(snapshots[0].caps, snapshots[1].caps);
  snapshots[0].viewport[0] = 999;
  snapshots[0].scissorBox[1] = 999;
  snapshots[0].clearColor[2] = 999;
  snapshots[0].blend[0] = 999;
  snapshots[0].caps.BLEND = false;
  assert.deepEqual(snapshotTrackedGLState(gl), seeded, 'snapshot mutation cannot corrupt the tracker cache');

  // All three snapshot entry points share the same isolated, query-free
  // steady state.
  for (const fn of [snapshotPipelineGLState, snapshotLayerCompositorGLState, snapshotTrackedGLState]) {
    const snap = fn(gl);
    assert.deepEqual(snap.viewport, [4, 5, 320, 240], `${fn.name} viewport`);
    assert.deepEqual(snap.scissorBox, [1, 2, 100, 50], `${fn.name} scissorBox`);
    assert.deepEqual(snap.clearColor, [0.25, 0.5, 0.75, 1], `${fn.name} clearColor`);
    assert.deepEqual(snap.blend, seeded.blend, `${fn.name} blend`);
    assert.equal(snap.caps.BLEND, true, `${fn.name} BLEND cap`);
  }
  assert.equal(queries.total() - beforeQueries, 0, 'all snapshot entry points stay query-free');
  assert.equal(queries.isEnabledCalls() - beforeIsEnabled, 0, 'all snapshot entry points skip isEnabled');

  const vp = readTrackedViewport(gl);
  const cc = readTrackedClearColor(gl);
  const bl = readTrackedBlend(gl);
  assert.deepEqual(vp, [4, 5, 320, 240]);
  assert.deepEqual(cc, [0.25, 0.5, 0.75, 1]);
  assert.deepEqual(bl, seeded.blend);
  vp[0] = 7;
  cc[1] = 7;
  bl[2] = 7;
  assert.deepEqual(readTrackedViewport(gl), [4, 5, 320, 240], 'readTrackedViewport returns an isolated copy');
  assert.deepEqual(readTrackedClearColor(gl), [0.25, 0.5, 0.75, 1], 'readTrackedClearColor returns an isolated copy');
  assert.deepEqual(readTrackedBlend(gl), seeded.blend, 'readTrackedBlend returns an isolated copy');
  assert.notEqual(readTrackedBlend(gl), readTrackedBlend(gl), 'readTrackedBlend allocates a fresh array per read');
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker alloc: tracked mutators update the cached state in place without aliasing snapshots', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const gl = env.gl;
  snapshotTrackedGLState(gl);

  gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO);
  gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_SUBTRACT);
  const first = snapshotTrackedGLState(gl);
  assert.deepEqual(first.blend, [
    GL.SRC_ALPHA,
    GL.ONE_MINUS_SRC_ALPHA,
    GL.ONE,
    GL.ZERO,
    GL.FUNC_ADD,
    GL.FUNC_SUBTRACT,
  ]);

  gl.blendFunc(GL.ONE, GL.ZERO);
  const second = snapshotTrackedGLState(gl);
  assert.deepEqual(
    second.blend,
    [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO, GL.FUNC_ADD, GL.FUNC_SUBTRACT],
    'blendFunc replaces the factor half and keeps the equations',
  );
  assert.deepEqual(
    first.blend,
    [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE, GL.ZERO, GL.FUNC_ADD, GL.FUNC_SUBTRACT],
    'earlier snapshot keeps its own copy',
  );

  gl.blendEquation(GL.ONE);
  const third = snapshotTrackedGLState(gl);
  assert.deepEqual(
    third.blend,
    [GL.ONE, GL.ZERO, GL.ONE, GL.ZERO, GL.ONE, GL.ONE],
    'blendEquation replaces the equation half and keeps the factors',
  );

  gl.viewport(1, 2, 300, 200);
  gl.scissor(3, 4, 50, 60);
  gl.clearColor(0.1, 0.2, 0.3, 0.4);
  const fourth = snapshotTrackedGLState(gl);
  assert.deepEqual(fourth.viewport, [1, 2, 300, 200]);
  assert.deepEqual(fourth.scissorBox, [3, 4, 50, 60]);
  assert.deepEqual(fourth.clearColor, [0.1, 0.2, 0.3, 0.4]);
  assert.deepEqual(fourth.blend, third.blend);

  // deleteTexture walks the tracked binding map without re-aliasing entries.
  const tex0 = env.createTexture();
  const tex1 = env.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, tex0);
  gl.activeTexture(GL.TEXTURE1);
  gl.bindTexture(GL.TEXTURE_2D, tex1);
  const bound = snapshotTrackedGLState(gl);
  assert.equal(bound.activeTex, GL.TEXTURE1);
  assert.equal(bound.unit0Binding, tex0);
  assert.equal(bound.activeBinding, tex1);
  gl.deleteTexture(tex0);
  const afterDelete = snapshotTrackedGLState(gl);
  assert.equal(afterDelete.unit0Binding, null, 'deleting a texture clears its tracked unit binding');
  assert.equal(afterDelete.activeBinding, tex1, 'other unit bindings survive the delete');
  assert.equal(readTrackedTextureBinding(gl, GL.TEXTURE0), null);
  assert.equal(readTrackedTextureBinding(gl, GL.TEXTURE1), tex1);
  assert.deepEqual(env.errors, []);
});

function installLetterboxProxy(env) {
  const gl = env.gl;
  const originalViewport = gl.viewport;
  const originalScissor = gl.scissor;
  const proxyState = {
    original: originalViewport,
    originalScissor,
    wrappedViewport: null,
    wrappedScissor: null,
    bypass: false,
    mapping: null,
    nativeW: 320,
    nativeH: 240,
  };
  const wrappedViewport = function proxiedViewport(x, y, w, h) {
    if (proxyState.bypass) return originalViewport.call(this, x, y, w, h);
    proxyState.mapping = { rect: [x, y, w, h] };
    return originalViewport.call(this, x, y + 60, w, h);
  };
  const wrappedScissor = function proxiedScissor(x, y, w, h) {
    if (proxyState.bypass) return originalScissor.call(this, x, y, w, h);
    proxyState.mapping = { rect: [x, y, w, h] };
    return originalScissor.call(this, x, y + 60, w, h);
  };
  Object.defineProperty(wrappedViewport, '__airViewportProxyState', {
    value: proxyState,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(wrappedScissor, '__airScissorProxyState', {
    value: proxyState,
    configurable: true,
    enumerable: false,
  });
  proxyState.wrappedViewport = wrappedViewport;
  proxyState.wrappedScissor = wrappedScissor;
  gl.viewport = wrappedViewport;
  gl.scissor = wrappedScissor;
  Object.defineProperty(gl, '__airViewportProxyState', {
    value: proxyState,
    configurable: true,
    enumerable: false,
  });
  Object.defineProperty(gl, '__airScissorProxyState', {
    value: proxyState,
    configurable: true,
    enumerable: false,
  });
  return proxyState;
}

test('gl-state-tracker alloc: proxied snapshots re-read VIEWPORT/SCISSOR_BOX every time and see external GL writes', () => {
  const env = createMockGL({ defaultViewportWidth: 320, defaultViewportHeight: 240 });
  const proxy = installLetterboxProxy(env);
  env.gl.viewport(0, 0, 320, 240);
  env.gl.scissor(0, 0, 100, 50);
  const queries = instrumentQueries(env);
  const snapshotFns = [snapshotTrackedGLState, snapshotPipelineGLState, snapshotLayerCompositorGLState];

  const seeded = snapshotTrackedGLState(env.gl);
  assert.deepEqual(seeded.viewport, [0, 60, 320, 240], 'seed reads the applied native viewport under the proxy');
  assert.deepEqual(seeded.scissorBox, [0, 60, 100, 50], 'seed reads the applied native scissor under the proxy');
  assert.equal(env.gl.viewport, proxy.wrappedViewport, 'tracker keeps the viewport proxy function installed');
  assert.equal(env.gl.scissor, proxy.wrappedScissor, 'tracker keeps the scissor proxy function installed');

  const beforeTotal = queries.total();
  const beforeViewport = queries.countOf(GL.VIEWPORT);
  const beforeScissor = queries.countOf(GL.SCISSOR_BOX);
  const beforeIsEnabled = queries.isEnabledCalls();
  let expectedViewportQueries = 0;
  let expectedScissorQueries = 0;
  for (let i = 0; i < 4; i += 1) {
    for (const fn of snapshotFns) {
      const snap = fn(env.gl);
      expectedViewportQueries += 1;
      expectedScissorQueries += 1;
      assert.deepEqual(snap.viewport, [0, 60, 320, 240], `${fn.name} snapshot ${i} viewport`);
      assert.deepEqual(snap.scissorBox, [0, 60, 100, 50], `${fn.name} snapshot ${i} scissorBox`);
    }
  }
  assert.equal(
    queries.countOf(GL.VIEWPORT) - beforeViewport,
    expectedViewportQueries,
    'every proxied snapshot re-reads VIEWPORT',
  );
  assert.equal(
    queries.countOf(GL.SCISSOR_BOX) - beforeScissor,
    expectedScissorQueries,
    'every proxied snapshot re-reads SCISSOR_BOX',
  );
  assert.equal(
    queries.total() - beforeTotal,
    expectedViewportQueries + expectedScissorQueries,
    'proxied snapshots poll only the two mapped fields',
  );
  assert.equal(queries.isEnabledCalls() - beforeIsEnabled, 0, 'proxied snapshots never poll isEnabled');

  // External pass writes straight into GL state (the tracker and proxy JS
  // wrappers never see the write): the next snapshot in the same tick must
  // re-read the mapped fields instead of returning a stale memo.
  env.state.viewport = [42, 43, 444, 333];
  env.state.scissorBox = [7, 8, 90, 40];
  for (const fn of snapshotFns) {
    const snap = fn(env.gl);
    assert.deepEqual(snap.viewport, [42, 43, 444, 333], `${fn.name} re-reads VIEWPORT after an external GL write`);
    assert.deepEqual(snap.scissorBox, [7, 8, 90, 40], `${fn.name} re-reads SCISSOR_BOX after an external GL write`);
  }
  const externalViewportQueries = queries.countOf(GL.VIEWPORT) - beforeViewport - expectedViewportQueries;
  assert.equal(
    externalViewportQueries,
    snapshotFns.length,
    'external writes are followed by one fresh VIEWPORT read per snapshot',
  );

  // A same-tick proxy write after an external write is visible as well.
  env.gl.viewport(0, 0, 160, 120);
  const afterProxyWrite = snapshotTrackedGLState(env.gl);
  assert.deepEqual(
    afterProxyWrite.viewport,
    [0, 60, 160, 120],
    'proxy write after external write is visible to the next snapshot',
  );
  assert.equal(env.gl.viewport.__airViewportProxyState, proxy, 'viewport proxy dispose marker stays intact');
  assert.equal(env.gl.scissor.__airScissorProxyState, proxy, 'scissor proxy dispose marker stays intact');
  assert.deepEqual(env.errors, []);
});

test('gl-state-tracker alloc: 1000 tracked mutator calls forward exactly once with zero getParameter/isEnabled and zero immutable enum reads', () => {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const rawGl = env.gl;
  for (const key of ['FRAMEBUFFER', 'DRAW_FRAMEBUFFER', 'READ_FRAMEBUFFER', 'TEXTURE_2D', 'TEXTURE0']) {
    Object.defineProperty(rawGl, key, {
      value: GL[key], writable: false, configurable: false, enumerable: true,
    });
  }

  const N = 1000;
  rawGl.pixelStorei = function mockPixelStorei() {};
  const mutatorCalls = Object.create(null);
  const rawImpls = Object.create(null);
  const mutatorNames = [
    'bindFramebuffer', 'viewport', 'scissor', 'useProgram', 'bindVertexArray',
    'bindRenderbuffer', 'activeTexture', 'bindTexture', 'clearColor', 'enable',
    'disable', 'blendFunc', 'blendFuncSeparate', 'blendEquation', 'blendEquationSeparate',
    'deleteFramebuffer', 'pixelStorei', 'depthMask', 'depthFunc', 'cullFace', 'frontFace',
    'colorMask', 'blendColor',
  ];
  for (const name of mutatorNames) {
    if (typeof rawGl[name] !== 'function') rawGl[name] = function mockRawMutator() {};
    const raw = rawGl[name];
    assert.equal(typeof raw, 'function', `${name} exists on mock GL`);
    rawImpls[name] = raw;
    mutatorCalls[name] = 0;
    rawGl[name] = function countedRawMutator() {
      mutatorCalls[name] += 1;
      return Reflect.apply(raw, this, arguments);
    };
  }

  const queries = instrumentQueries(env);
  const enumReads = Object.create(null);
  const enumKeys = new Set(['FRAMEBUFFER', 'DRAW_FRAMEBUFFER', 'READ_FRAMEBUFFER', 'TEXTURE_2D', 'TEXTURE0']);
  const gl = new Proxy(rawGl, {
    get(target, key, receiver) {
      if (enumKeys.has(key)) enumReads[key] = (enumReads[key] || 0) + 1;
      return Reflect.get(target, key, receiver);
    },
  });

  snapshotTrackedGLState(gl);
  for (const key of Object.keys(enumReads)) delete enumReads[key];
  const beforeGetParameter = queries.total();
  const beforeIsEnabled = queries.isEnabledCalls();
  const beforeMutators = Object.assign(Object.create(null), mutatorCalls);

  const prog = null;
  const vao = env.gl.createVertexArray();
  const rb = env.gl.createRenderbuffer();
  const fbObj = env.gl.createFramebuffer();
  const tex = env.createTexture();
  for (let i = 0; i < N; i += 1) {
    gl.bindFramebuffer(GL.FRAMEBUFFER, i % 2 === 0 ? null : fbObj);
    gl.viewport(0, 0, 320 + (i % 16), 240);
    gl.scissor(1, 2, 100, 50);
    gl.useProgram(i % 2 === 0 ? null : prog);
    gl.bindVertexArray(vao);
    gl.bindRenderbuffer(GL.RENDERBUFFER, rb);
    gl.activeTexture(GL.TEXTURE0);
    gl.bindTexture(GL.TEXTURE_2D, tex);
    gl.clearColor(0.1, 0.2, 0.3, 1);
    gl.enable(GL.BLEND);
    gl.disable(GL.DEPTH_TEST);
    gl.blendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
    gl.blendFuncSeparate(GL.SRC_ALPHA, GL.ONE, GL.ONE_MINUS_SRC_ALPHA, GL.ZERO);
    gl.blendEquation(GL.FUNC_ADD);
    gl.blendEquationSeparate(GL.FUNC_ADD, GL.FUNC_SUBTRACT);
    gl.deleteFramebuffer(null);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
    gl.depthMask(true);
    gl.depthFunc(0x0203);
    gl.cullFace(0x0405);
    gl.frontFace(0x0901);
    gl.colorMask(true, true, true, true);
    gl.blendColor(0, 0, 0, 1);
  }

  assert.equal(queries.total() - beforeGetParameter, 0, '1000x23 tracked mutators issue ZERO getParameter calls');
  assert.equal(queries.isEnabledCalls() - beforeIsEnabled, 0, '1000x23 tracked mutators issue ZERO isEnabled calls');
  for (const name of mutatorNames) {
    assert.equal(
      mutatorCalls[name] - beforeMutators[name],
      N,
      `${name} reached underlying GL exactly N=${N} times`,
    );
  }
  assert.equal(Object.keys(enumReads).length, 0, 'immutable enum constants are pre-resolved: zero Proxy get-trap enum reads');

  for (let i = 0; i < 100; i += 1) {
    snapshotTrackedGLState(gl);
    snapshotPipelineGLState(gl);
    snapshotLayerCompositorGLState(gl);
  }
  assert.equal(queries.total() - beforeGetParameter, 0, '300 post-mutation snapshots stay query-free');
  assert.equal(queries.isEnabledCalls() - beforeIsEnabled, 0, '300 post-mutation snapshots skip isEnabled');
  assert.equal(Object.keys(enumReads).length, 0, 'snapshots on immutable enum constants do zero Proxy get-trap enum reads');
  assert.deepEqual(env.errors, []);
});
