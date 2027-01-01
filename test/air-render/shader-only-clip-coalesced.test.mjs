// M500 SHADERONLYCLIP: the builtin AIR fragment shader resolves clip-path
// coverage per pixel from uClipTable (clipShapeCoverage with 1px AA), so the
// binary stencil mask the renderer used to build for every clipped run is a
// strict subset of what the shader already computes. When the draw uses the
// builtin program (default vertex + fragment shaders, no custom program
// override) the renderer now draws CLIP_PATH runs directly through
// drawArraysInstanced and coalesces adjacent clipped runs across different
// clip slots into a single instanced draw, without touching the stencil clip
// stack and without invalidating the program/VAO/buffer caches. Custom
// programs keep the full stencil clip fallback path unchanged.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { ClipShapeTableBuilder, writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_FLAGS, MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { INSTANCE_ATTRIBS, INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const CLIP = INSTANCE_FLAGS.CLIP_PATH;
const PARAMS_OFFSET = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;

const CLIP_A = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [{ x: 10, y: 10 }, { x: 110, y: 10 }, { x: 60, y: 110 }],
};

const CLIP_B = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [{ x: 200, y: 20 }, { x: 300, y: 20 }, { x: 250, y: 120 }],
};

const CLIP_C = {
  type: 'circle',
  center: { x: 100, y: 100 },
  radius: 40,
};

function boxSpec(extra = {}) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 100],
    color: [1, 0, 0, 1],
    ...extra,
  };
}

function buildPlan(specs) {
  const clipBuilder = new ClipShapeTableBuilder();
  const data = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((spec, i) => writeRenderInstance(data, i, spec, undefined, clipBuilder));
  return {
    instances: data,
    count: specs.length,
    clipTable: clipBuilder.build(),
    batchesInfo: [{ firstInstance: 0, count: specs.length }],
  };
}

function instrument(gl) {
  const events = [];
  const origArrays = gl.drawArrays;
  const origInstanced = gl.drawArraysInstanced;
  gl.drawArrays = (...args) => {
    events.push({ kind: 'mask', mode: args[0], count: args[2] });
    return origArrays(...args);
  };
  gl.drawArraysInstanced = (...args) => {
    events.push({
      kind: 'content',
      mode: args[0],
      instanceCount: args[3],
      stencilTest: gl.state.enabledCaps.has(gl.STENCIL_TEST),
    });
    return origInstanced(...args);
  };
  return events;
}

function slotOf(data, index) {
  return Math.round(data[index * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 2]);
}

function flagsOf(data, index) {
  return Math.round(data[index * INSTANCE_STRIDE_FLOATS + PARAMS_OFFSET + 3]);
}

test('M500 shader-only clip: builtin program coalesces mixed clip slots and draws no stencil mask', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const plan = buildPlan([
      boxSpec({ resolvedClipPath: CLIP_A }),
      boxSpec({ rect: [200, 20, 100, 100], color: [0, 1, 0, 1], resolvedClipPath: CLIP_B }),
      boxSpec({ rect: [400, 10, 20, 20], color: [0, 0, 1, 1] }),
      boxSpec({ rect: [300, 300, 40, 40], color: [1, 1, 0, 1], resolvedClipPath: CLIP_C }),
    ]);
    const slotA = slotOf(plan.instances, 0);
    const slotB = slotOf(plan.instances, 1);
    const slotC = slotOf(plan.instances, 3);
    assert.equal(flagsOf(plan.instances, 0) & CLIP, CLIP, 'instance 0 carries CLIP_PATH');
    assert.equal(flagsOf(plan.instances, 1) & CLIP, CLIP, 'instance 1 carries CLIP_PATH');
    assert.equal(flagsOf(plan.instances, 2) & CLIP, 0, 'instance 2 is unclipped');
    assert.equal(flagsOf(plan.instances, 3) & CLIP, CLIP, 'instance 3 carries CLIP_PATH');
    assert.notEqual(slotA, slotB, 'adjacent clipped instances use different clip slots');
    assert.notEqual(slotA, slotC);
    assert.notEqual(slotB, slotC);

    const events = instrument(gl);
    renderer.beginFrame({ clear: false });
    const stats = renderer.drawPlan(plan);
    const frameProgram = renderer._frameProgram;
    const vaoBound = renderer._vaoBoundThisFrame;
    renderer.endFrame();

    const content = events.filter((e) => e.kind === 'content');
    const masks = events.filter((e) => e.kind === 'mask');
    assert.deepEqual(content.map((e) => e.instanceCount), [2, 1, 1],
      'clipped runs across slots coalesce (2), then unclipped (1), then clipped (1)');
    assert.equal(stats.drawCalls, 3, 'three instanced draws total');
    assert.equal(stats.clippedInstances, 3, 'all clipped instances still counted');
    assert.equal(stats.instanceCount, 4, 'all instances drawn');
    assert.equal(masks.length, 0, 'no non-instanced stencil mask geometry is drawn');
    assert.equal(gl.callsOf('drawArrays').length, 0, 'gl.drawArrays is never called');
    for (const ev of content) {
      assert.equal(ev.stencilTest, false, 'shader-only clip draws without STENCIL_TEST');
    }
    assert.equal(gl.state.enabledCaps.has(gl.STENCIL_TEST), false, 'stencil test stays off');
    assert.equal(gl.state.stencilMask, 0xff);
    assert.equal(gl.state.stencilFunc.func, gl.ALWAYS);

    // Program cache stays valid: the draw keeps the builtin program bound.
    assert.equal(frameProgram, renderer.program,
      '_frameProgram is not forced to UNKNOWN after shader-only clip runs');
    assert.equal(vaoBound, true, 'VAO binding stays tracked across runs');
    const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
    assert.equal(draws.length, 3);
    for (const d of draws) assert.equal(d.program, renderer.program, 'builtin program bound for every draw');

    // The shader really is the clip source for this path.
    assert.ok(MAIN_FRAGMENT_SHADER.includes('clipShapeCoverage'), 'builtin shader computes clip coverage');
  } finally {
    renderer.dispose();
  }
});

test('M500 shader-only clip: custom program override keeps the stencil clip fallback', () => {
  const gl = createMockGL2();
  const customProgram = gl.createProgram();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, program: customProgram });
  try {
    assert.equal(renderer._builtinShaderClipActive, false, 'custom program disables the shader-only path');
    const plan = buildPlan([
      boxSpec({ resolvedClipPath: CLIP_A }),
      boxSpec({ rect: [200, 20, 100, 100], color: [0, 1, 0, 1], resolvedClipPath: CLIP_B }),
    ]);
    const events = instrument(gl);
    renderer.beginFrame({ clear: false });
    const stats = renderer.drawPlan(plan);
    renderer.endFrame();

    const masks = events.filter((e) => e.kind === 'mask');
    const content = events.filter((e) => e.kind === 'content');
    assert.ok(masks.length > 0, 'custom program still builds the stencil mask via drawArrays');
    assert.ok(masks.some((e) => e.mode === gl.TRIANGLES && e.count > 0), 'mask geometry triangles issued');
    assert.deepEqual(content.map((e) => e.instanceCount), [1, 1],
      'slot changes still split clipped runs under the stencil fallback');
    assert.ok(content.every((e) => e.stencilTest === true), 'stencil content draws enable STENCIL_TEST');
    assert.equal(stats.clippedInstances, 2);
    assert.equal(stats.instanceCount, 2);
  } finally {
    renderer.dispose();
  }
});

test('M500 shader-only clip: custom shader source also falls back to stencil', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({
    gl, width: 800, height: 600, dpr: 1, fragmentShader: MAIN_FRAGMENT_SHADER,
  });
  try {
    assert.equal(renderer._builtinShaderClipActive, false, 'explicit fragmentShader disables shader-only path');
    assert.equal(renderer._ownsProgram, true, 'shader source still compiles an owned program');
    const plan = buildPlan([boxSpec({ resolvedClipPath: CLIP_A })]);
    const events = instrument(gl);
    renderer.beginFrame({ clear: false });
    renderer.drawPlan(plan);
    renderer.endFrame();
    assert.ok(events.some((e) => e.kind === 'mask'), 'stencil mask drawn for explicit shader source');
  } finally {
    renderer.dispose();
  }
});

test('M500 shader-only clip: clip contract still fails closed without a resolvable slot', () => {
  const gl = createMockGL2();
  const renderer = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  try {
    const data = new Float32Array(INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(data, 0, boxSpec({ resolvedClipPath: CLIP_A }));
    data[PARAMS_OFFSET + 3] = Math.round(data[PARAMS_OFFSET + 3]) | CLIP;
    data[PARAMS_OFFSET + 2] = -1;
    const plan = {
      instances: data,
      count: 1,
      batchesInfo: [{ firstInstance: 0, count: 1 }],
    };
    renderer.beginFrame({ clear: false });
    assert.throws(
      () => renderer.drawPlan(plan),
      (err) => err instanceof RenderContractError
        && err.errors.some((e) => e.field === 'clip-path' && /no clip table slot/.test(e.reason)),
      'negative clip slot still throws the clip contract error on the shader-only path',
    );
    try { renderer.endFrame(); } catch { /* frame aborted */ }
  } finally {
    renderer.dispose();
  }
});
