// M562: renderer-state-dedup — redundant per-run GL state calls inside one
// drawPlan are eliminated using the renderer's own tracked state while the
// external-state snapshot/restore contract stays exact:
// - consecutive batches with an identical scissor rect issue a single
//   gl.scissor inside the draw loop (rect changes and re-enables still call);
// - uniform values are cached per location for the duration of one drawPlan so
//   repeated program switches / dirty flags do not re-issue identical
//   gl.uniform* writes, and the cache is dropped at every drawPlan boundary,
//   frame reset and external state restore so foreign GL work can never be
//   bypassed;
// - the stencil-clip mask draw restores the ambient program/VAO/ARRAY_BUFFER
//   exactly, so the renderer's frame caches survive clipped runs and the next
//   batch does not re-issue useProgram/bindVertexArray/bindBuffer.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const STRIDE = INSTANCE_STRIDE_FLOATS;

function tri(ox) {
  return { type: 'polygon', fillRule: 'nonzero', points: [{ x: ox, y: 0 }, { x: ox + 100, y: 0 }, { x: ox + 50, y: 100 }] };
}

function buildMixedPlan(gl) {
  const clipBuilder = new ClipShapeTableBuilder();
  const specs = [];
  const tex = gl.createTexture();
  for (let i = 0; i < 30; i += 1) specs.push({ kind: RENDER_KIND.TEXTURE_QUAD, rect: [i, 0, 10, 10], color: [1, 1, 1, 1], texture: tex });
  for (let i = 0; i < 20; i += 1) specs.push({ kind: RENDER_KIND.GLYPH, rect: [i, 20, 8, 8], color: [1, 1, 1, 1], uvRect: [0, 0, 1, 1] });
  for (let i = 0; i < 6; i += 1) specs.push({ kind: RENDER_KIND.BOX, rect: [i, 40, 10, 10], color: [1, 0, 0, 1], resolvedClipPath: tri(0) });
  for (let i = 0; i < 6; i += 1) specs.push({ kind: RENDER_KIND.BOX, rect: [i, 60, 10, 10], color: [0, 1, 0, 1], resolvedClipPath: tri(200) });
  for (let i = 0; i < 6; i += 1) specs.push({ kind: RENDER_KIND.BOX, rect: [i, 80, 10, 10], color: [0, 0, 1, 1], resolvedClipPath: tri(400) });
  const data = new Float32Array(specs.length * STRIDE);
  specs.forEach((s, i) => writeRenderInstance(data, i, s, undefined, clipBuilder));
  return {
    instances: data,
    count: specs.length,
    textures: { 0: tex },
    clipTable: clipBuilder.build(),
    batchesInfo: [
      { firstInstance: 0, count: 30, texture: tex },
      { firstInstance: 30, count: 20, texture: tex },
      { firstInstance: 50, count: 6, scissor: [0, 0, 400, 300] },
      { firstInstance: 56, count: 6, scissor: [0, 0, 400, 300] },
      { firstInstance: 62, count: 6, scissor: [0, 0, 400, 300] },
    ],
  };
}

test('M562 identical consecutive batch scissor rects issue one gl.scissor and restore still runs', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const plan = buildMixedPlan(gl);
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    r.endFrame();
    gl.clearCallLog();

    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    r.endFrame();

    const scissors = gl.callsOf('scissor');
    // One apply for the three identical batches + one endFrame restore.
    assert.equal(scissors.length, 2, 'identical batch scissor rects dedup to a single apply');
    assert.deepEqual(scissors[0], [0, 300, 400, 300], 'deduped scissor rect matches the CSS->GL conversion');
    assert.deepEqual(scissors[1], [0, 0, 300, 150], 'endFrame still restores the external scissor box');
    assert.equal(gl.state.enabledCaps.has(gl.SCISSOR_TEST), false, 'SCISSOR_TEST restored off');
  } finally {
    r.dispose();
  }
});

test('M562 scissor rect change and disable/re-enable boundaries still issue GL calls', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const data = new Float32Array(3 * STRIDE);
    for (let i = 0; i < 3; i += 1) {
      writeRenderInstance(data, i, { kind: RENDER_KIND.BOX, rect: [i * 10, 0, 8, 8], color: [1, 0, 0, 1] });
    }
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan({
      instances: data,
      count: 3,
      batchesInfo: [
        { firstInstance: 0, count: 1, scissor: [0, 0, 50, 50] },
        { firstInstance: 1, count: 1, scissor: [10, 10, 30, 30] },
        { firstInstance: 2, count: 1, scissor: [0, 0, 50, 50] },
      ],
    });
    r.endFrame();
    const applied = gl.callsOf('scissor').filter((a) => a[0] !== 0 || a[1] !== 0 || a[2] !== 300 || a[3] !== 150);
    assert.equal(applied.length, 3, 'each rect change re-issues gl.scissor');
  } finally {
    r.dispose();
  }
});

test('M562 custom-program stencil clip preserves renderer caches across clipped runs', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, program: gl.createProgram() });
  try {
    const plan = buildMixedPlan(gl);
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
    assert.ok(draws.length >= 5, 'content draws emitted');
    for (const d of draws) {
      assert.equal(d.program, r.program, 'every content draw runs on the renderer program');
      assert.equal(d.vao, r.vao, 'every content draw uses the renderer VAO');
    }
    r.endFrame();
    assert.equal(gl.state.boundVao, null, 'external VAO restored after endFrame');
    assert.equal(gl.state.currentProgram, null, 'external program restored after endFrame');
    assert.equal(gl.state.arrayBuffer, null, 'external ARRAY_BUFFER restored after endFrame');
  } finally {
    r.dispose();
  }
});

test('M562 uniform writes are deduped within one drawPlan and re-issued after an external restore', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const pAlt = gl.createProgram();
    const data = new Float32Array(4 * STRIDE);
    for (let i = 0; i < 4; i += 1) {
      writeRenderInstance(data, i, { kind: RENDER_KIND.BOX, rect: [i * 10, 0, 8, 8], color: [1, 0, 0, 1] });
    }
    const plan = {
      instances: data,
      count: 4,
      batchesInfo: [
        { firstInstance: 0, count: 1, program: r.program },
        { firstInstance: 1, count: 1, program: pAlt },
        { firstInstance: 2, count: 1, program: r.program },
        { firstInstance: 3, count: 1, program: pAlt },
      ],
    };
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const mainViewportWrites = gl.callsOf('uniform2f').filter(([loc]) => loc && loc.name === 'uViewport' && loc.program === r.program.id);
    assert.equal(mainViewportWrites.length, 1, 'repeated switches back to the main program do not re-write identical uViewport');
    const altViewportWrites = gl.callsOf('uniform2f').filter(([loc]) => loc && loc.name === 'uViewport' && loc.program === pAlt.id);
    assert.equal(altViewportWrites.length, 1, 'foreign program uniform writes dedup within the same drawPlan');

    // External code mutates a uniform between drawPlans: the next drawPlan must
    // re-issue its uniform writes (cache is per-drawPlan, never cross-boundary).
    r.endFrame();
    r.restoreExternalGlState();
    gl.clearCallLog();
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const again = gl.callsOf('uniform2f').filter(([loc]) => loc && loc.name === 'uViewport' && loc.program === r.program.id);
    assert.equal(again.length, 1, 'uniforms re-issued in the next drawPlan after external boundary');
    assert.deepEqual(gl.state.uniform_uViewport, [800, 600], 'final uViewport value is still correct');
    assert.deepEqual(gl.state.uniform_uDpr, 1);
    r.endFrame();
  } finally {
    r.dispose();
  }
});
