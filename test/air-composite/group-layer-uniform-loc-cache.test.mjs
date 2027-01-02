import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { createCompositePrograms } from '../../src/air-composite/blur.mjs';

const { createLayerCompositor } = await import(srcModuleUrl('group-layer.mjs'));

// M463: group-layer resolves uniform locations through a per-program WeakMap
// cache (null results included) and skips bindFramebuffer/useProgram calls that
// target the already-bound target, using the shared GL-state tracker as the
// source of truth when the context is trackable.

const LAYER_VERTEX = `#version 300 es
precision highp float;
uniform mat3 u_matrix;
uniform vec2 u_layerSize;
uniform vec4 u_viewport;
out vec2 v_uv;
void main() {
  vec2 q = vec2(float(gl_VertexID & 1), float((gl_VertexID >> 1) & 1));
  v_uv = q;
  vec2 localPx = vec2(q.x, 1.0 - q.y) * u_layerSize;
  vec2 page = (u_matrix * vec3(localPx, 1.0)).xy;
  vec2 win = vec2(u_viewport.x + page.x, u_viewport.y + u_viewport.w - page.y);
  gl_Position = vec4(((win - u_viewport.xy) / u_viewport.zw) * 2.0 - 1.0, 0.0, 1.0);
}
`;

const LAYER_FRAGMENT = `#version 300 es
precision highp float;
in vec2 v_uv;
uniform sampler2D u_texture;
uniform float u_opacity;
uniform vec4 u_uvRect;
uniform vec2 u_layerSizePx;
out vec4 o;
void main() {
  o = texture(u_texture, u_uvRect.xy + v_uv * (u_uvRect.zw - u_uvRect.xy)) * u_opacity;
}
`;

function makeProgram(env) {
  const gl = env.gl;
  const program = gl.createProgram();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  gl.shaderSource(vs, LAYER_VERTEX);
  gl.compileShader(vs);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  gl.shaderSource(fs, LAYER_FRAGMENT);
  gl.compileShader(fs);
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  assert.equal(gl.getProgramParameter(program, gl.LINK_STATUS), true, 'custom layer program links');
  return program;
}

function makeHostTarget(env, width, height) {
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

function countUniformQueries(gl) {
  const original = gl.getUniformLocation;
  const queries = [];
  gl.getUniformLocation = function countedGetUniformLocation(program, name) {
    const loc = original.apply(this, arguments);
    queries.push({ program, name, loc });
    return loc;
  };
  return {
    queries,
    namesFor(program) {
      const counts = new Map();
      for (const q of queries) {
        if (q.program !== program) continue;
        counts.set(q.name, (counts.get(q.name) || 0) + 1);
      }
      return counts;
    },
    totalFor(program) {
      return queries.filter((q) => q.program === program).length;
    },
    restore() { gl.getUniformLocation = original; },
  };
}

// Shadow mirror of the mock's real binding state; flags any bindFramebuffer /
// useProgram call whose target already equals the current binding.
function instrumentRedundantBinds(env) {
  const gl = env.gl;
  const shadow = {
    draw: env.state.framebuffers.draw,
    read: env.state.framebuffers.read,
    program: env.state.currentProgram,
  };
  const redundant = [];
  const originalBindFramebuffer = gl.bindFramebuffer;
  const originalUseProgram = gl.useProgram;
  gl.bindFramebuffer = function countedBindFramebuffer(target, fb) {
    const normalized = fb === undefined ? null : fb;
    if (target === gl.FRAMEBUFFER) {
      if (shadow.draw === normalized && shadow.read === normalized) {
        redundant.push({ method: 'bindFramebuffer', target: 'FRAMEBUFFER', fb: normalized });
      }
    } else if (target === gl.DRAW_FRAMEBUFFER) {
      if (shadow.draw === normalized) redundant.push({ method: 'bindFramebuffer', target: 'DRAW_FRAMEBUFFER', fb: normalized });
    } else if (target === gl.READ_FRAMEBUFFER) {
      if (shadow.read === normalized) redundant.push({ method: 'bindFramebuffer', target: 'READ_FRAMEBUFFER', fb: normalized });
    }
    const result = originalBindFramebuffer.apply(this, arguments);
    if (target === gl.FRAMEBUFFER) {
      shadow.draw = normalized;
      shadow.read = normalized;
    } else if (target === gl.DRAW_FRAMEBUFFER) {
      shadow.draw = normalized;
    } else if (target === gl.READ_FRAMEBUFFER) {
      shadow.read = normalized;
    }
    return result;
  };
  gl.useProgram = function countedUseProgram(program) {
    const normalized = program === undefined ? null : program;
    if (shadow.program === normalized) redundant.push({ method: 'useProgram', program: normalized });
    const result = originalUseProgram.apply(this, arguments);
    shadow.program = normalized;
    return result;
  };
  return {
    redundant,
    restore() {
      gl.bindFramebuffer = originalBindFramebuffer;
      gl.useProgram = originalUseProgram;
    },
  };
}

test('M463 uniform cache: repeated composites query each uniform name once per program, including cached nulls', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const programs = createCompositePrograms(gl);
  const program = programs.groupLayer;
  const counter = countUniformQueries(gl);
  const comp = createLayerCompositor({ gl, fboPool: pool, programs });

  const run = (options) => {
    const h = comp.beginGroup(options);
    return comp.endGroup(h);
  };
  run({ opacity: 0.9, bounds: [10, 10, 100, 60] });
  run({ opacity: 0.5, bounds: [20, 30, 80, 40], radii: [4, 4, 4, 4] });
  run({ opacity: 0.75, bounds: [5, 5, 60, 60], blendMode: 'multiply' });
  run({ opacity: 0, bounds: [0, 0, 40, 40] });

  const names = counter.namesFor(program);
  assert.ok(names.size >= 15, `expected the full group uniform set to be queried, got ${names.size}`);
  for (const [name, count] of names) {
    assert.equal(count, 1, `${name} queried exactly once for the cached program`);
  }
  // The CSS blend path also queries u_backdropPageShift, which the default
  // group program does not declare: its null result is cached too.
  const nullQuery = counter.queries.find((q) => q.program === program && q.name === 'u_backdropPageShift');
  assert.ok(nullQuery, 'u_backdropPageShift was queried by the blend path');
  assert.equal(nullQuery.loc, null, 'program without the uniform yields null');
  assert.equal(names.get('u_backdropPageShift'), 1, 'cached null is not re-queried');
  const matrixQuery = counter.queries.find((q) => q.program === program && q.name === 'u_matrix');
  assert.notEqual(matrixQuery.loc, null, 'declared u_matrix resolves a location');
  assert.equal(counter.totalFor(program), names.size, 'one query per distinct name, no repeats');

  // Changing inputs (opacity/bounds/radii/blend) must not grow the cache or
  // re-query: the key space is the fixed uniform-name set.
  const queriesBefore = counter.totalFor(program);
  const namesBefore = names.size;
  run({ opacity: 0.25, bounds: [0, 0, 200, 100], radii: [1, 2, 3, 4] });
  run({ opacity: 0.6, bounds: [40, 40, 30, 30], blendMode: 'screen' });
  run({ opacity: 1, bounds: [2, 2, 20, 20] });
  assert.equal(counter.totalFor(program), queriesBefore, 'steady-state composites issue zero new getUniformLocation calls');
  assert.equal(counter.namesFor(program).size, namesBefore, 'cache key space stays bounded to the fixed uniform names');

  // The cached location object is reused by identity and never mutated.
  const opacityLoc = counter.queries.find((q) => q.program === program && q.name === 'u_opacity').loc;
  const uploads = env.callsTo('uniform1f').filter((c) => c.args[0] === opacityLoc);
  assert.ok(uploads.length >= 3, 'u_opacity uploads reuse the cached location object');
  assert.equal(opacityLoc.name, 'u_opacity');
  assert.equal(opacityLoc.program, program);
  assert.deepEqual(env.errors, []);
  counter.restore();
});

test('M463 uniform cache: names cache independently and a replaced program object re-queries from scratch', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const programA = makeProgram(env);
  const programB = makeProgram(env);
  const counter = countUniformQueries(gl);

  const runWith = (program, options) => {
    const comp = createLayerCompositor({ gl, fboPool: pool, program });
    const h = comp.beginGroup(options);
    return { comp, params: comp.endGroup(h) };
  };

  runWith(programA, { opacity: 0.8, bounds: [0, 0, 50, 50] });
  runWith(programA, { opacity: 0.4, bounds: [10, 10, 50, 50] });
  const namesA = counter.namesFor(programA);
  assert.ok(namesA.has('u_matrix') && namesA.has('u_opacity') && namesA.has('u_texture'));
  for (const [name, count] of namesA) {
    assert.equal(count, 1, `${name} queried once for program A`);
  }

  // Same uniform names on a different program object are queried anew: the
  // cache is keyed by program identity, never by name alone.
  runWith(programB, { opacity: 0.9, bounds: [0, 0, 50, 50] });
  const namesB = counter.namesFor(programB);
  assert.equal(namesB.size, namesA.size, 'program B queries the same name set');
  for (const [name, count] of namesB) {
    assert.equal(count, 1, `${name} queried once for program B`);
  }
  const bMatrix = counter.queries.find((q) => q.program === programB && q.name === 'u_matrix').loc;
  assert.equal(bMatrix.program, programB, 'program B receives its own location object');

  // Negative case: replacing the program object (new WebGLProgram from a fresh
  // link) must re-query and return locations bound to the new object, never a
  // stale location cached for the previous program.
  const programC = makeProgram(env);
  const drawC = runWith(programC, { opacity: 0.7, bounds: [0, 0, 50, 50] });
  const namesC = counter.namesFor(programC);
  assert.equal(namesC.size, namesA.size, 'fresh program object re-queries every uniform name');
  const cOpacity = counter.queries.find((q) => q.program === programC && q.name === 'u_opacity').loc;
  assert.equal(cOpacity.program, programC, 'location belongs to the replacement program');
  assert.equal(drawC.comp.getStackDepth(), 0);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.program, programC);
  assert.equal(draw.uniforms.u_opacity, 0.7, 'uploads use the freshly queried program C location');

  // Reusing program A after C still hits A's cache with no new queries.
  const totalABefore = counter.totalFor(programA);
  runWith(programA, { opacity: 0.3, bounds: [0, 0, 50, 50] });
  assert.equal(counter.totalFor(programA), totalABefore, 'program A cache survives interleaved programs');
  assert.deepEqual(env.errors, []);
  counter.restore();
});

test('M463 uniform cache: missing gl.getUniformLocation keeps the null contract and skips uniform uploads', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const program = makeProgram(env);
  delete gl.getUniformLocation;
  const comp = createLayerCompositor({ gl, fboPool: pool, program });
  const h = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40] });
  assert.doesNotThrow(() => comp.endGroup(h));
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(draw.program, program, 'composite still draws with the guard in place');
  assert.deepEqual(draw.uniforms, {}, 'no uniform uploads without a location query channel');
  assert.equal(env.callsTo('uniform1f').length, 0);
  assert.equal(env.state.currentProgram, null, 'caller program restored');
  assert.equal(env.state.framebuffers.draw, null);
  assert.deepEqual(env.errors, []);
});

test('M463 bind dedupe: group pass skips binds/useProgram targeting the already-bound target and still restores host state', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const program = makeProgram(env);
  const other = makeProgram(env);
  const host = makeHostTarget(env, 1280, 800);
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  gl.useProgram(program);
  const tracker = instrumentRedundantBinds(env);
  const comp = createLayerCompositor({ gl, fboPool: pool, program });

  // (a) Caller already has the group program bound: the whole group cycle
  // issues zero useProgram calls and zero READ_FRAMEBUFFER binds (restore no
  // longer re-binds the unchanged read target).
  env.clearCalls();
  const h1 = comp.beginGroup({ opacity: 0.6, bounds: [10, 20, 100, 60] });
  env.clearCalls();
  tracker.redundant.length = 0;
  comp.endGroup(h1);
  assert.equal(env.callsTo('useProgram').length, 0, 'already-bound group program is not re-bound');
  assert.equal(
    env.callsTo('bindFramebuffer').filter((c) => c.args[0] === GL.READ_FRAMEBUFFER).length,
    0,
    'unchanged READ_FRAMEBUFFER is not re-bound on restore',
  );
  assert.equal(env.state.currentProgram, program, 'caller program remains bound');
  assert.equal(env.state.framebuffers.draw, host.fb, 'host draw framebuffer restored');
  assert.equal(env.state.framebuffers.read, null, 'read framebuffer untouched');
  assert.deepEqual(tracker.redundant, [], 'endGroup issues no redundant bind/useProgram');

  // (b) Host state changes between groups: dedupe follows the tracked binding,
  // not a stale local mirror, and restores the new host program/framebuffer.
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  gl.useProgram(other);
  env.clearCalls();
  const h2 = comp.beginGroup({ opacity: 0.4, bounds: [10, 20, 100, 60] });
  env.clearCalls();
  tracker.redundant.length = 0;
  comp.endGroup(h2);
  assert.equal(env.callsTo('useProgram').length, 2, 'binds group program then restores the new host program');
  assert.equal(env.state.currentProgram, other, 'restored to the host program bound before the group');
  assert.equal(env.state.framebuffers.draw, null, 'restored to the host framebuffer bound before the group');
  assert.deepEqual(tracker.redundant, [], 'no redundant bind after host rewrite');

  // (c) Opacity-0 skipped group: drawCompositeQuad returns before binding, so
  // restore skips the unchanged program/framebuffer binds entirely.
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  gl.useProgram(program);
  const h3 = comp.beginGroup({ opacity: 0, bounds: [0, 0, 40, 40] });
  env.clearCalls();
  tracker.redundant.length = 0;
  comp.endGroup(h3);
  assert.equal(env.callsTo('useProgram').length, 0, 'skipped group restores nothing because nothing changed');
  assert.deepEqual(tracker.redundant, [], 'no redundant bind in skipped group');
  assert.equal(env.state.currentProgram, program);
  assert.equal(env.state.framebuffers.draw, null);

  // (d) Nested groups and unwind keep zero redundant binds and restore state.
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  gl.useProgram(program);
  const outer = comp.beginGroup({ opacity: 0.8, bounds: [0, 0, 200, 150] });
  const inner = comp.beginGroup({ opacity: 0.5, bounds: [20, 20, 80, 60] });
  tracker.redundant.length = 0;
  comp.endGroup(inner);
  comp.endGroup(outer);
  assert.deepEqual(tracker.redundant, [], 'nested group endGroup issues no redundant binds');
  const u1 = comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 50, 50] });
  const u2 = comp.beginGroup({ opacity: 0.5, bounds: [10, 10, 20, 20] });
  tracker.redundant.length = 0;
  assert.equal(comp.unwind('m463-test').length, 2);
  assert.deepEqual(tracker.redundant, [], 'unwind issues no redundant binds');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(env.state.currentProgram, program, 'unwind restores caller program');
  assert.equal(env.state.framebuffers.draw, host.fb, 'unwind restores caller framebuffer');
  assert.equal(env.state.framebuffers.read, null);
  assert.ok(u1 && u2);
  assert.deepEqual(env.errors, []);
  tracker.restore();
});

test('M463 bind dedupe: CSS blend composite path stays bind-redundancy-free and steady frames resolve zero locations', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 4096, maxHeight: 4096, bucketSize: 32 });
  const host = makeHostTarget(env, 1280, 800);
  gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  gl.viewport(0, 0, 1280, 800);
  const comp = createLayerCompositor({ gl, fboPool: pool });
  const tracker = instrumentRedundantBinds(env);
  const counter = countUniformQueries(gl);

  const run = () => {
    const h = comp.beginGroup({ opacity: 0.75, bounds: [20, 30, 120, 80], blendMode: 'multiply' });
    return comp.endGroup(h);
  };
  run();
  const warmQueries = counter.queries.length;
  assert.ok(warmQueries > 0, 'first CSS blend composite resolves uniform locations');

  tracker.redundant.length = 0;
  env.clearCalls();
  const params = run();
  assert.ok(params.backdropTexture, 'backdrop snapshot produced');
  assert.equal(counter.queries.length, warmQueries, 'steady CSS blend frame resolves zero uniform locations');
  assert.equal(
    env.callsTo('bindFramebuffer').filter((c) => c.args[0] === GL.READ_FRAMEBUFFER && c.args[1] === null).length,
    1,
    'READ_FRAMEBUFFER is restored exactly once (it was changed by the snapshot)',
  );
  assert.equal(env.state.framebuffers.draw, host.fb, 'host framebuffer restored');
  assert.equal(env.state.framebuffers.read, null, 'read framebuffer restored');
  assert.equal(env.state.currentProgram, null, 'caller program (none) restored');
  assert.deepEqual(tracker.redundant, [], 'CSS blend pass issues no redundant bind/useProgram');
  assert.deepEqual(env.errors, []);
  tracker.restore();
  counter.restore();
});

test('M463 bind dedupe: context without getParameter fails closed with typed GLTRACKER_GET_PARAMETER_MISSING', () => {
  const env = createMockGL();
  const gl = env.gl;
  const pool = createFboPool({ gl, maxWidth: 2048, maxHeight: 2048, bucketSize: 32 });
  const program = makeProgram(env);
  delete gl.getParameter;
  gl.useProgram(program);
  const comp = createLayerCompositor({ gl, fboPool: pool, program });
  env.clearCalls();
  assert.throws(
    () => comp.beginGroup({ opacity: 0.5, bounds: [0, 0, 40, 40] }),
    (err) => err && err.code === 'GLTRACKER_GET_PARAMETER_MISSING',
  );
  assert.equal(env.callsTo('useProgram').length, 0, 'no group draw or restore binds run without getParameter');
  assert.equal(env.state.drawHistory.length, 0, 'no draw issued on untrackable context');
  assert.equal(comp.getStackDepth(), 0);
  assert.equal(comp.getStats().leaked, 0);
  assert.deepEqual(env.errors, []);
});
