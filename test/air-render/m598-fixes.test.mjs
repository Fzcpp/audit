import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import { RenderBatcher } from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

function makeRenderer(opts = {}) {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, ...opts });
  return { gl, r };
}

function packedInstances(specs) {
  const b = new RenderBatcher();
  const out = b.batch(specs);
  return { data: out.instances, count: out.count, batches: out.batches };
}

function texQuad(page, x = 0) {
  return { kind: RENDER_KIND.TEXTURE_QUAD, x, y: 0, w: 10, h: 10, texturePage: page };
}

function backdropSpec(page = 0) {
  return { kind: RENDER_KIND.BACKDROP_BLUR, rect: [30, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: page };
}

function bindsOnUnit0(gl) {
  return gl.callsOf('bindTexture')
    .filter(([target, handle]) => target === gl.TEXTURE_2D && handle && handle.kind === 'Texture')
    .map(([, handle]) => handle);
}

// --- G4: mixed-page caller batch splitting ---

test('M598 G4: mixed-page caller batch splits into per-page draws with correct binds', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const { data } = packedInstances([texQuad(0), texQuad(1)]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({ instances: data, count: 2, textures: [tex0, tex1], batchesInfo: [{ firstInstance: 0, count: 2 }] });
  r.endFrame();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.instanceCount, 2);
  assert.equal(s.splitBatches, 1);
  assert.equal(s.missingTextures, 0);
  const draws = gl.callsOf('drawArraysInstanced');
  assert.equal(draws.length, 2);
  assert.deepEqual(draws.map((d) => d[3]), [1, 1]);
  const binds = bindsOnUnit0(gl).filter((h) => h === tex0 || h === tex1);
  assert.deepEqual(binds, [tex0, tex1]);
});

test('M598 G4: same-page caller batch stays one draw and splitBatches stays 0', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const { data } = packedInstances([texQuad(0), texQuad(0)]);
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 2, textures: [tex0], batchesInfo: [{ firstInstance: 0, count: 2 }] });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(s.splitBatches, 0);
});

test('M598 G4: missing second page fails closed with that page code (skip policy counts it)', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const { data } = packedInstances([texQuad(0), texQuad(1)]);
  r.beginFrame();
  assert.throws(
    () => r.drawPlan({ instances: data, count: 2, textures: [tex0], batchesInfo: [{ firstInstance: 0, count: 2 }] }),
    (err) => err.code === 'ERR_AIR_RENDER_TEXTURE_MISSING' && err.page === 1,
  );
  r.endFrame();

  const skipped = makeRenderer({ missingTexturePolicy: 'skip' });
  const tex0b = skipped.gl.createTexture();
  r.beginFrame();
  const s = skipped.r.drawPlan({ instances: data, count: 2, textures: [tex0b], batchesInfo: [{ firstInstance: 0, count: 2 }] });
  skipped.r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(s.instanceCount, 1);
  assert.equal(s.missingTextures, 1);
  assert.equal(s.skippedBatches, 1);
});

test('M598 G4: explicit batch texture opts out of splitting (unified binding preserved)', () => {
  const { gl, r } = makeRenderer();
  const texCustom = gl.createTexture();
  const { data } = packedInstances([texQuad(0), texQuad(1)]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({
    instances: data,
    count: 2,
    batchesInfo: [{ firstInstance: 0, count: 2, texture: texCustom }],
  });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(s.splitBatches, 0);
  assert.ok(bindsOnUnit0(gl).includes(texCustom));
});

test('M598 G4: non-textured instances inside a mixed batch do not force page splits', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const { data } = packedInstances([
    texQuad(0, 0),
    { kind: RENDER_KIND.BOX, rect: [20, 0, 10, 10], color: [1, 0, 0, 1] },
    texQuad(0, 40),
    texQuad(1, 50),
  ]);
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 4, textures: [tex0, tex1], batchesInfo: [{ firstInstance: 0, count: 4 }] });
  r.endFrame();
  assert.equal(s.instanceCount, 4);
  // the BOX joins the page-0 run; only the page-0->page-1 transition splits
  assert.equal(s.splitBatches, 1);
  assert.equal(s.drawCalls, 2);
});

test('M598 P2-1: mixed-page batch with a backdrop instance splits per page under the default program', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const { data } = packedInstances([texQuad(0), backdropSpec(0), texQuad(1)]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({ instances: data, count: 3, textures: [tex0, tex1], batchesInfo: [{ firstInstance: 0, count: 3 }] });
  r.endFrame();
  assert.equal(s.drawCalls, 2);
  assert.equal(s.instanceCount, 2);
  assert.equal(s.skippedInstances, 1);
  assert.equal(s.splitBatches, 1);
  const draws = gl.callsOf('drawArraysInstanced');
  assert.deepEqual(draws.map((d) => d[3]), [1, 1]);
  const binds = bindsOnUnit0(gl).filter((h) => h === tex0 || h === tex1);
  assert.deepEqual(binds, [tex0, tex1]);
});

test('M598 P2-1: mixed+backdrop under skip policy draws the resolvable page runs only', () => {
  const { gl, r } = makeRenderer({ missingTexturePolicy: 'skip' });
  const tex0 = gl.createTexture();
  const { data } = packedInstances([texQuad(0), backdropSpec(0), texQuad(1)]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({ instances: data, count: 3, textures: [tex0], batchesInfo: [{ firstInstance: 0, count: 3 }] });
  r.endFrame();
  assert.equal(s.instanceCount, 1);
  assert.equal(s.drawCalls, 1);
  assert.equal(s.skippedInstances, 1);
  assert.equal(s.missingTextures, 1);
  assert.equal(s.skippedBatches, 1);
  const binds = bindsOnUnit0(gl).filter((h) => h === tex0);
  assert.deepEqual(binds, [tex0]);
});

test('M598 P2-1 edge: leading backdrop does not leak the first page bind into later runs', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const { data } = packedInstances([backdropSpec(0), texQuad(0), texQuad(1)]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({ instances: data, count: 3, textures: [tex0, tex1], batchesInfo: [{ firstInstance: 0, count: 3 }] });
  r.endFrame();
  assert.equal(s.instanceCount, 2);
  assert.equal(s.skippedInstances, 1);
  assert.equal(s.drawCalls, 2);
  const binds = bindsOnUnit0(gl).filter((h) => h === tex0 || h === tex1);
  assert.deepEqual(binds, [tex0, tex1]);
});

// --- G5: foreign program uniform setup ---

test('M598 G5: foreign program receives standard uniforms on switch', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const pAlt = gl.createProgram();
  const { data } = packedInstances([texQuad(0)]);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({
    instances: data,
    count: 1,
    textures: [tex0],
    batchesInfo: [{ firstInstance: 0, count: 1, program: pAlt }],
  });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  const u2 = gl.callsOf('uniform2f').filter(([loc]) => loc && loc.program === pAlt.id && loc.name === 'uViewport');
  assert.equal(u2.length, 1);
  assert.deepEqual(u2[0].slice(1), [800, 600]);
  const uDpr = gl.callsOf('uniform1f').filter(([loc]) => loc && loc.program === pAlt.id && loc.name === 'uDpr');
  assert.deepEqual(uDpr.map((c) => c[1]), [1]);
  const uTex = gl.callsOf('uniform1i').filter(([loc]) => loc && loc.program === pAlt.id && loc.name === 'uTexture');
  assert.deepEqual(uTex.map((c) => c[1]), [0]);
  const uGrad = gl.callsOf('uniform1i').filter(([loc]) => loc && loc.program === pAlt.id && loc.name === 'uGradTable');
  assert.deepEqual(uGrad.map((c) => c[1]), [1]);
});

test('M598 G5: returning to the same foreign program in one frame does not re-apply uniforms', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const pAlt = gl.createProgram();
  const { data } = packedInstances([texQuad(0), texQuad(0)]);
  r.beginFrame();
  gl.clearCallLog();
  r.drawPlan({
    instances: data,
    count: 2,
    textures: [tex0],
    batchesInfo: [
      { firstInstance: 0, count: 1, program: pAlt },
      { firstInstance: 1, count: 1, program: pAlt },
    ],
  });
  r.endFrame();
  const u2 = gl.callsOf('uniform2f').filter(([loc]) => loc && loc.program === pAlt.id && loc.name === 'uViewport');
  assert.equal(u2.length, 1);
});

test('M598 G5: resize while a foreign program is active marks uniforms dirty', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const pAlt = gl.createProgram();
  const { data } = packedInstances([texQuad(0), texQuad(0)]);
  r.beginFrame();
  r.drawPlan({ instances: data, count: 1, textures: [tex0], batchesInfo: [{ firstInstance: 0, count: 1, program: pAlt }] });
  gl.clearCallLog();
  r.resize(400, 300, 2);
  r.drawPlan({ instances: data, count: 2, textures: [tex0], batchesInfo: [{ firstInstance: 1, count: 1, program: pAlt }] });
  r.endFrame();
  const u2 = gl.callsOf('uniform2f').filter(([loc]) => loc && loc.program === pAlt.id && loc.name === 'uViewport');
  assert.deepEqual(u2.map((c) => c.slice(1)), [[400, 300]]);
});

test('M598 G5: program switching to and from the default keeps main-program semantics', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const pAlt = gl.createProgram();
  const data = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
  const packed = packedInstances([
    { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1] },
    { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [0, 1, 0, 1] },
    { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [0, 0, 1, 1] },
  ]);
  r.beginFrame();
  const s = r.drawPlan({
    instances: packed.data,
    count: 3,
    textures: [tex0],
    batchesInfo: [
      { firstInstance: 0, count: 1, program: r.program },
      { firstInstance: 1, count: 1, program: pAlt },
      { firstInstance: 2, count: 1, program: r.program },
    ],
  });
  r.endFrame();
  assert.equal(s.programSwitches, 3);
  assert.ok(gl.callsOf('useProgram').some(([p]) => p === pAlt));
  assert.ok(gl.callsOf('uniform2f').some(([loc]) => loc && loc.program === r.program.id && loc.name === 'uViewport'));
});

// --- edge matrix / perf guard / lifecycle ---

test('M598 edge: null/empty batches and missing program fields fail closed without hangs', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const { data } = packedInstances([texQuad(0)]);
  r.beginFrame();
  const s = r.drawPlan({
    instances: data,
    count: 1,
    textures: [tex0],
    batchesInfo: [null, undefined, { firstInstance: 0, count: 0 }, { firstInstance: 0, count: 1 }],
  });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(s.instanceCount, 1);
});

test('M598 edge: foreign program without uniform locations degrades silently', () => {
  const gl = createMockGL2();
  const base = gl.getUniformLocation;
  gl.getUniformLocation = (program, name) => (program.__noUniforms ? null : base(program, name));
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex0 = gl.createTexture();
  const pAlt = gl.createProgram();
  pAlt.__noUniforms = true;
  const { data } = packedInstances([texQuad(0)]);
  r.beginFrame();
  const s = r.drawPlan({
    instances: data,
    count: 1,
    textures: [tex0],
    batchesInfo: [{ firstInstance: 0, count: 1, program: pAlt }],
  });
  r.endFrame();
  assert.equal(s.drawCalls, 1);
  assert.equal(gl.callsOf('uniform2f').filter(([loc]) => loc && loc.program === pAlt.id).length, 0);
});

test('M598 perf: 3000-instance alternating-page caller batch splits in linear time', () => {
  const specs = [];
  for (let i = 0; i < 3000; i += 1) specs.push(texQuad(i % 2, i));
  const { data } = packedInstances(specs);
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const t0 = Date.now();
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 3000, textures: [tex0, tex1], batchesInfo: [{ firstInstance: 0, count: 3000 }] });
  r.endFrame();
  const elapsed = Date.now() - t0;
  assert.equal(s.instanceCount, 3000);
  assert.equal(s.drawCalls, 3000);
  assert.equal(s.splitBatches, 2999);
  assert.ok(elapsed < 4000, `linear pass took ${elapsed}ms (quadratic suspected)`);
});

test('M598 lifecycle: dispose stays idempotent after split and foreign-program frames', () => {
  const { gl, r } = makeRenderer();
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const pAlt = gl.createProgram();
  const { data } = packedInstances([texQuad(0), texQuad(1)]);
  r.beginFrame();
  r.drawPlan({
    instances: data,
    count: 2,
    textures: [tex0, tex1],
    batchesInfo: [{ firstInstance: 0, count: 2, program: pAlt }],
  });
  r.endFrame();
  r.dispose();
  r.dispose();
  assert.equal(r._disposed, true);
  assert.throws(() => r.beginFrame(), /disposed/);
  assert.throws(() => r.drawPlan({ instances: data, count: 2 }), /disposed/);
});

test('M598 byte-compat: splitBatches present and 0 on plain frames; stats shape stable', () => {
  const { r } = makeRenderer();
  const data = new Float32Array(INSTANCE_STRIDE_FLOATS);
  r.beginFrame();
  const s = r.drawPlan({ instances: data, count: 1, batchesInfo: [{ firstInstance: 0, count: 1 }] });
  const end = r.endFrame();
  assert.equal(s.splitBatches, 0);
  assert.equal(end.splitBatches, 0);
  assert.deepEqual(Object.keys(end).sort(), Object.keys(s).sort());
  assert.equal(INSTANCE_STRIDE_FLOATS, 40);
});
