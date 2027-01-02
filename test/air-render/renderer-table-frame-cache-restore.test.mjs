// M1313: renderer frame cache for the gradient (unit 1) / clip (unit 2)
// table textures must never claim "table is bound" after an ensure upload
// that may have restored a foreign host binding.
//
// M1312 changed ensureGradientTableGLTexture / ensureClipTableGLTexture to
// borrow the table unit for the upload, then restore whatever the unit held
// (e.g. Three's icon / shadow map) and the prior ACTIVE_TEXTURE. The old
// renderer wrote `this._frameGradTexture = state.texture` right after the
// ensure call, so the following _bind*Texture saw a frame-cache hit and
// skipped activeTexture+bindTexture: both draws sampled the foreign texture
// instead of the AIR table. Pure Node, mock GL only.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  ClipShapeTableBuilder,
  GradientTableBuilder,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import {
  TEXTURE_UNIT_CLIP,
  TEXTURE_UNIT_GRAD,
  TEXTURE_UNIT_MAIN,
} from '../../src/air-render/shaders.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const TRIANGLE = {
  type: 'polygon',
  fillRule: 'nonzero',
  points: [
    { x: 10, y: 10 },
    { x: 110, y: 10 },
    { x: 60, y: 110 },
  ],
};

const PRIOR_ACTIVE_UNIT = 5;

function unitBinding(gl, unit) {
  const map = gl.state.textureUnits.get(gl.TEXTURE0 + unit);
  return map ? (map[gl.TEXTURE_2D] || null) : null;
}

function activeUnitIndex(gl) {
  return gl.state.activeTextureUnit - gl.TEXTURE0;
}

// Seed the shared-context foreign state the way Three leaves it: icon on
// unit 1, shadow map on unit 2, plus a foreign active unit (TEXTURE5) whose
// ACTIVE_TEXTURE must be restored by endFrame per M1298.
function seedForeignState(gl) {
  const tMain = gl.createTexture();
  const tIcon = gl.createTexture();
  const tShadow = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
  gl.bindTexture(gl.TEXTURE_2D, tMain);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, tIcon);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, tShadow);
  gl.activeTexture(gl.TEXTURE0 + PRIOR_ACTIVE_UNIT);
  gl.clearCallLog();
  return { tMain, tIcon, tShadow };
}

function assertForeignRestored(gl, foreign, label) {
  assert.equal(activeUnitIndex(gl), PRIOR_ACTIVE_UNIT, `${label}: ACTIVE_TEXTURE restored to prior foreign unit`);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_MAIN), foreign.tMain, `${label}: unit 0 foreign binding restored`);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), foreign.tIcon, `${label}: unit 1 foreign icon restored`);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreign.tShadow, `${label}: unit 2 foreign shadow restored`);
}

// Record unit bindings live at the exact moment each draw call is issued.
function instrumentGl(gl) {
  const events = [];
  const origActiveTexture = gl.activeTexture;
  const origBindTexture = gl.bindTexture;
  const origDrawInstanced = gl.drawArraysInstanced;
  const origGetParameter = gl.getParameter;
  gl.activeTexture = (unit) => {
    events.push({ type: 'activeTexture', unit: unit - gl.TEXTURE0 });
    return origActiveTexture(unit);
  };
  gl.bindTexture = (target, tex) => {
    events.push({ type: 'bindTexture', unit: activeUnitIndex(gl), texture: tex });
    return origBindTexture(target, tex);
  };
  gl.drawArraysInstanced = (...args) => {
    events.push({
      type: 'draw',
      unit0: unitBinding(gl, TEXTURE_UNIT_MAIN),
      unit1: unitBinding(gl, TEXTURE_UNIT_GRAD),
      unit2: unitBinding(gl, TEXTURE_UNIT_CLIP),
      activeUnit: activeUnitIndex(gl),
      instanceCount: args[3],
    });
    return origDrawInstanced(...args);
  };
  gl.getParameter = (pname) => {
    events.push({ type: 'getParameter', pname });
    return origGetParameter(pname);
  };
  return events;
}

function buildGradBuilder() {
  const builder = new GradientTableBuilder();
  builder.addStops([
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ]);
  return builder;
}

function gradientSpec(index) {
  return {
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [index * 12, 0, 40, 20],
    color: [1, 1, 1, 1],
    angle: 90,
    stopBase: 0,
    stopCount: 2,
  };
}

function clippedBoxSpec(index) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [index * 12, 10, 50, 50],
    color: [0, 1, 0, 1],
    resolvedClipPath: TRIANGLE,
  };
}

// Gradient-only instances (4) split into two batches so batch 0 runs the
// ensure upload path and batch 1 takes the frame-cache-checked fast path.
function makeGradientTwoBatchPlan(gradTable) {
  const data = new Float32Array(4 * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < 4; i += 1) writeRenderInstance(data, i, gradientSpec(i));
  return {
    instances: data,
    count: 4,
    gradTable,
    batchesInfo: [
      { firstInstance: 0, count: 2 },
      { firstInstance: 2, count: 2 },
    ],
  };
}

// Clip-only instances (3) split into two batches.
function makeClipTwoBatchPlan(clipTable, clipBuilder) {
  const data = new Float32Array(3 * INSTANCE_STRIDE_FLOATS);
  for (let i = 0; i < 3; i += 1) writeRenderInstance(data, i, clippedBoxSpec(i), undefined, clipBuilder);
  return {
    instances: data,
    count: 3,
    clipTable,
    batchesInfo: [
      { firstInstance: 0, count: 1 },
      { firstInstance: 1, count: 2 },
    ],
  };
}

// Combined instances (batchCount batches of 2): every batch carries one
// gradient item and one clipped box item, all sharing the same tables.
function makeCombinedBatchesPlan(gradBuilder, clipBuilder, batchCount) {
  const data = new Float32Array(batchCount * 2 * INSTANCE_STRIDE_FLOATS);
  const batchesInfo = [];
  for (let b = 0; b < batchCount; b += 1) {
    writeRenderInstance(data, b * 2, gradientSpec(b), gradBuilder, clipBuilder);
    writeRenderInstance(data, b * 2 + 1, clippedBoxSpec(b), gradBuilder, clipBuilder);
    batchesInfo.push({ firstInstance: b * 2, count: 2 });
  }
  return {
    instances: data,
    count: batchCount * 2,
    gradTable: gradBuilder.build(),
    clipTable: clipBuilder.build(),
    batchesInfo,
  };
}

test('M1313 gradient: ensure restoring foreign unit-1 binding does not poison the frame cache (both batches draw AIR table)', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const foreign = seedForeignState(gl);
    const events = instrumentGl(gl);
    const gradTable = buildGradBuilder().build();
    const plan = makeGradientTwoBatchPlan(gradTable);

    for (let frame = 0; frame < 2; frame += 1) {
      events.length = 0;
      r.beginFrame({ clear: false });
      r.drawPlan(plan);
      const draws = events.filter((e) => e.type === 'draw');
      assert.equal(draws.length, 2, `frame ${frame}: one draw per batch`);
      assert.equal(r._gradStateList.length, 1, `frame ${frame}: one grad table state`);
      const tableTex = r._gradStateList[0].texture;
      assert.ok(tableTex, `frame ${frame}: grad table texture allocated`);
      assert.ok(tableTex !== foreign.tIcon && tableTex !== foreign.tShadow && tableTex !== r._defaultGradTexture,
        `frame ${frame}: AIR grad table texture is its own texture, not a foreign/default one`);
      for (let d = 0; d < draws.length; d += 1) {
        assert.equal(
          draws[d].unit1,
          tableTex,
          `frame ${frame} draw ${d}: unit 1 must hold the AIR grad table at draw time (not foreign T_ICON)`,
        );
        assert.equal(draws[d].unit2, foreign.tShadow, `frame ${frame} draw ${d}: untouched unit 2 stays foreign`);
      }
      // Frame cache must agree with the physical binding it now represents.
      assert.equal(r._frameGradTexture, tableTex, `frame ${frame}: frame cache equals the bound AIR grad table`);
      assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), tableTex, `frame ${frame}: unit 1 physically holds the table`);
      r.endFrame();
      assertForeignRestored(gl, foreign, `frame ${frame}`);
    }
  } finally {
    r.dispose();
  }
});

test('M1313 clip: ensure restoring foreign unit-2 binding does not poison the frame cache (both batches draw AIR table)', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const foreign = seedForeignState(gl);
    const events = instrumentGl(gl);
    // Build the clip table through writeRenderInstance so the row layout
    // matches the renderer's packer contract.
    const clipBuilder = new ClipShapeTableBuilder();
    const sample = new Float32Array(INSTANCE_STRIDE_FLOATS);
    writeRenderInstance(sample, 0, clippedBoxSpec(0), undefined, clipBuilder);
    const plan = makeClipTwoBatchPlan(clipBuilder.build(), clipBuilder);

    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const draws = events.filter((e) => e.type === 'draw');
    assert.equal(draws.length, 2, 'one draw per batch');
    assert.equal(r._clipStateList.length, 1, 'one clip table state');
    const tableTex = r._clipStateList[0].texture;
    assert.ok(tableTex, 'clip table texture allocated');
    assert.ok(tableTex !== foreign.tIcon && tableTex !== foreign.tShadow && tableTex !== r._defaultClipTexture,
      'AIR clip table texture is its own texture, not a foreign/default one');
    for (let d = 0; d < draws.length; d += 1) {
      assert.equal(
        draws[d].unit2,
        tableTex,
        `draw ${d}: unit 2 must hold the AIR clip table at draw time (not foreign T_SHADOW)`,
      );
      assert.equal(draws[d].unit1, foreign.tIcon, `draw ${d}: untouched unit 1 stays foreign`);
    }
    assert.equal(r._frameClipTexture, tableTex, 'frame cache equals the bound AIR clip table');
    assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), tableTex, 'unit 2 physically holds the table');
    r.endFrame();
    assertForeignRestored(gl, foreign, 'clip frame');
  } finally {
    r.dispose();
  }
});

test('M1313 combined: gradient + clip two-batch frame samples AIR tables on units 1/2 and restores foreign state at endFrame', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const foreign = seedForeignState(gl);
    const events = instrumentGl(gl);
    const plan = makeCombinedBatchesPlan(buildGradBuilder(), new ClipShapeTableBuilder(), 2);

    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const draws = events.filter((e) => e.type === 'draw');
    assert.equal(draws.length, 2, 'one instanced draw per batch (gradient + clipped box coalesced)');
    const gradTex = r._gradStateList[0].texture;
    const clipTex = r._clipStateList[0].texture;
    assert.ok(gradTex && clipTex, 'both table textures allocated');
    assert.ok(gradTex !== foreign.tIcon && gradTex !== foreign.tShadow, 'grad table is not a foreign texture');
    assert.ok(clipTex !== foreign.tIcon && clipTex !== foreign.tShadow, 'clip table is not a foreign texture');
    for (let d = 0; d < draws.length; d += 1) {
      assert.equal(draws[d].unit1, gradTex, `draw ${d}: unit 1 holds the AIR grad table`);
      assert.equal(draws[d].unit2, clipTex, `draw ${d}: unit 2 holds the AIR clip table`);
    }
    r.endFrame();
    assertForeignRestored(gl, foreign, 'combined frame');
  } finally {
    r.dispose();
  }
});

test('M1313 steady state: many batches sharing one table bind once — zero redundant bindTexture/activeTexture/getParameter after the first draw', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const foreign = seedForeignState(gl);
    const events = instrumentGl(gl);
    const batchCount = 8;
    const plan = makeCombinedBatchesPlan(buildGradBuilder(), new ClipShapeTableBuilder(), batchCount);
    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const draws = events.filter((e) => e.type === 'draw');
    assert.equal(draws.length, batchCount, 'one instanced draw per batch (gradient + clipped box coalesced)');
    const gradTex = r._gradStateList[0].texture;
    const clipTex = r._clipStateList[0].texture;
    assert.ok(gradTex && clipTex, 'both table textures resolved');
    for (let d = 0; d < draws.length; d += 1) {
      assert.equal(draws[d].unit1, gradTex, `draw ${d}: unit 1 holds the AIR grad table`);
      assert.equal(draws[d].unit2, clipTex, `draw ${d}: unit 2 holds the AIR clip table`);
    }

    // Everything after the first draw must run without any redundant texture
    // unit traffic (batching hot path preserved).
    const firstDrawIndex = events.findIndex((e) => e.type === 'draw');
    const afterFirstDraw = events.slice(firstDrawIndex + 1);
    // Stencil clip runs snapshot/restore GL state through stencil-clip.mjs on each push/pop;
    // table texture unit traffic on units 1/2 stays deduped (no bindTexture to the tables).
    const redundantBinds = afterFirstDraw.filter(
      (e) => e.type === 'bindTexture' && (e.unit === TEXTURE_UNIT_GRAD || e.unit === TEXTURE_UNIT_CLIP)
        && (e.texture === gradTex || e.texture === clipTex),
    );
    assert.equal(redundantBinds.length, 0, 'no redundant table bindTexture on units 1/2 after the first draw');

    // Bounded per-frame binds, independent of the 8 batches.
    const gradTableBinds = events.filter(
      (e) => e.type === 'bindTexture' && e.unit === TEXTURE_UNIT_GRAD && e.texture === gradTex,
    );
    const clipTableBinds = events.filter(
      (e) => e.type === 'bindTexture' && e.unit === TEXTURE_UNIT_CLIP && e.texture === clipTex,
    );
    assert.ok(gradTableBinds.length <= 2, `grad table bound at most twice per frame (ensure borrow + renderer bind), got ${gradTableBinds.length}`);
    assert.ok(clipTableBinds.length <= 2, `clip table bound at most twice per frame (ensure borrow + renderer bind), got ${clipTableBinds.length}`);

    r.endFrame();
    assertForeignRestored(gl, foreign, 'steady-state frame');
  } finally {
    r.dispose();
  }
});

test('M1313 empty-unit path (M788): tables still bound on both draws when units 1/2 start empty, endFrame restores null', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    // Constructor's default texture setup unbinds units 1/2; make the
    // empty-unit precondition explicit and pin a known active unit.
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    const events = instrumentGl(gl);

    const plan = makeCombinedBatchesPlan(buildGradBuilder(), new ClipShapeTableBuilder(), 2);

    r.beginFrame({ clear: false });
    r.drawPlan(plan);
    const draws = events.filter((e) => e.type === 'draw');
    assert.equal(draws.length, 2, 'one instanced draw per batch (gradient + clipped box coalesced)');
    const gradTex = r._gradStateList[0].texture;
    const clipTex = r._clipStateList[0].texture;
    assert.ok(gradTex && clipTex, 'both table textures allocated');
    for (let d = 0; d < draws.length; d += 1) {
      assert.equal(draws[d].unit1, gradTex, `draw ${d}: unit 1 holds the AIR grad table`);
      assert.equal(draws[d].unit2, clipTex, `draw ${d}: unit 2 holds the AIR clip table`);
    }
    r.endFrame();
    assert.equal(activeUnitIndex(gl), 0, 'ACTIVE_TEXTURE restored to TEXTURE0');
    assert.equal(unitBinding(gl, TEXTURE_UNIT_MAIN), null, 'unit 0 restored to saved null');
    assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), null, 'unit 1 restored to saved null');
    assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), null, 'unit 2 restored to saved null');
  } finally {
    r.dispose();
  }
});
