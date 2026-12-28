// M1298: physical ACTIVE_TEXTURE and texture-unit binding sync/restore on the
// shared WebGL2 context.
//
// M1272 live proof (sheep black tile faces): AIR left physical
// ACTIVE_TEXTURE=TEXTURE1 (its gradient bind) and its R8 glyph atlas on unit 0
// while Three's WebGLState JS cache believed currentTextureSlot=TEXTURE0, so
// Three's bindTexture(icon) skipped activeTexture and bound icons to physical
// unit 1 (directionalShadowMap slot), leaving map sampler 0 sampling the AIR
// atlas -> black faces + red speckles.
//
// Pure Node (mock GL only): pins renderer-level restore invariants:
//  - `_snapshotContextState` captures the real ACTIVE_TEXTURE enum at capture
//    time and a mid-scan read failure still restores it (finally);
//  - every texture-unit restore loop restores the exact saved ACTIVE_TEXTURE
//    after the unit loop, including a bind failure mid-loop (finally), so
//    physical ACTIVE_TEXTURE is never stranded on loop unit 0/1/2;
//  - endFrame / pre-drain rewind put units 0..2 and ACTIVE_TEXTURE back to the
//    exact external state (incl. a foreign TEXTURE5 active unit).

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { writeRenderInstance } from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

function unitTexture(gl, unitIndex) {
  const map = gl.state.textureUnits.get(gl.TEXTURE0 + unitIndex);
  return map ? (map[gl.TEXTURE_2D] || null) : null;
}

function activeUnitIndex(gl) {
  return gl.state.activeTextureUnit - gl.TEXTURE0;
}

// A plan whose draw binds AIR's main atlas on unit 0 and its gradient table
// on unit 1, leaving physical ACTIVE_TEXTURE on TEXTURE1 (the M1272 shape).
function makeAirTextureGradientPlan(atlasTexture) {
  const specs = [
    { kind: RENDER_KIND.TEXTURE_QUAD, rect: [0, 0, 40, 40], color: [1, 1, 1, 1], texturePage: 0 },
    { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], color: [1, 1, 1, 1] },
  ];
  const instances = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((spec, i) => writeRenderInstance(instances, i, spec));
  return {
    plan: { items: specs, instances, count: specs.length, itemCount: specs.length, textures: [atlasTexture] },
    packed: { buffer: instances, instanceCount: specs.length },
  };
}

// Mirror boot's resetRendererFrameCaches so each drawPlan re-issues the unit
// binds (otherwise the renderer's texture cache skips them on a later draw).
function resetAirTextureBindCaches(r) {
  r._frameTexture = null;
  r._frameGradTexture = null;
  r._frameClipTexture = null;
}

test('M1298 restore helpers put physical ACTIVE_TEXTURE and units 0..2 back to the saved external state (never loop unit 1/2)', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const iconTex = gl.createTexture();
  const shadowTex = gl.createTexture();
  const atlasTex = gl.createTexture();
  try {
    // External (Three) state at frame open: ACTIVE_TEXTURE=TEXTURE0, icon
    // texture on unit 0, directional shadow map on unit 1, unit 2 clear.
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, shadowTex);
    gl.activeTexture(gl.TEXTURE0 + 2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, iconTex);
    assert.equal(activeUnitIndex(gl), 0, 'precondition: external ACTIVE_TEXTURE=TEXTURE0');

    assert.equal(r.captureExternalGlState(), true);
    assert.ok(r._externalGlState && r._externalGlState.valid, 'external snapshot captured');
    assert.equal(r._externalGlState.activeTexture, gl.TEXTURE0, 'snapshot records the real ACTIVE_TEXTURE enum (TEXTURE0)');
    assert.equal(r._externalGlState.textures[0], iconTex, 'snapshot records unit 0 icon binding');
    assert.equal(r._externalGlState.textures[1], shadowTex, 'snapshot records unit 1 shadow binding');
    assert.equal(r._externalGlState.textures[2], null, 'snapshot records unit 2 null binding');

    r.beginFrame({ clear: false });
    const { plan, packed } = makeAirTextureGradientPlan(atlasTex);
    r.drawPlan(plan, packed);
    assert.equal(activeUnitIndex(gl), 1, 'precondition: AIR bind leaves physical ACTIVE_TEXTURE=TEXTURE1');
    assert.equal(unitTexture(gl, 0), atlasTex, 'precondition: AIR glyph atlas occupies unit 0 mid-frame');

    // Pre-drain rewind (boot drainGameAtSplitPoint -> restoreExternalGlState):
    // the saved ACTIVE_TEXTURE and per-unit bindings must come back exactly.
    assert.equal(r.restoreExternalGlState(), true);
    assert.equal(activeUnitIndex(gl), 0, 'restoreExternalGlState ends on saved ACTIVE_TEXTURE=TEXTURE0, not loop unit 1/2');
    assert.equal(unitTexture(gl, 0), iconTex, 'unit 0 restored to Three icon texture, not AIR atlas');
    assert.equal(unitTexture(gl, 1), shadowTex, 'unit 1 restored to Three shadow map, not AIR gradient table');
    assert.equal(unitTexture(gl, 2), null, 'unit 2 restored to saved null');

    // Legacy pre-AIR bracketing (restoreRendererContextState) must end on the
    // saved ACTIVE_TEXTURE too.
    resetAirTextureBindCaches(r);
    r.drawPlan(plan, packed);
    assert.equal(activeUnitIndex(gl), 1, 'precondition: AIR bind again leaves ACTIVE_TEXTURE=TEXTURE1');
    assert.equal(r.restoreRendererContextState(), true);
    assert.equal(activeUnitIndex(gl), 0, 'restoreRendererContextState ends on saved ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(unitTexture(gl, 0), iconTex, 'pre-AIR bracketing restores unit 0 icon');
    assert.equal(unitTexture(gl, 1), shadowTex, 'bracketing restores unit 1 shadow');

    // Suffix draw + endFrame: physical GL returns to external ownership with
    // ACTIVE_TEXTURE=TEXTURE0 and the external bindings intact.
    resetAirTextureBindCaches(r);
    r.drawPlan(plan, packed);
    assert.equal(activeUnitIndex(gl), 1, 'precondition: suffix AIR bind leaves ACTIVE_TEXTURE=TEXTURE1');
    r.endFrame();
    assert.equal(activeUnitIndex(gl), 0, 'endFrame ends on saved ACTIVE_TEXTURE=TEXTURE0');
    assert.equal(unitTexture(gl, 0), iconTex, 'endFrame leaves Three icon on unit 0');
    assert.equal(unitTexture(gl, 1), shadowTex, 'endFrame leaves Three shadow map on unit 1');
    assert.equal(unitTexture(gl, 2), null, 'endFrame leaves unit 2 null');
  } finally {
    r.dispose();
  }
});

test('M1298 snapshot/restore preserve a foreign ACTIVE_TEXTURE unit (TEXTURE5) verbatim while restoring units 0..2', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const iconTex = gl.createTexture();
  const shadowTex = gl.createTexture();
  const clipTex = gl.createTexture();
  const atlasTex = gl.createTexture();
  try {
    gl.activeTexture(gl.TEXTURE0 + 0);
    gl.bindTexture(gl.TEXTURE_2D, iconTex);
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, shadowTex);
    gl.activeTexture(gl.TEXTURE0 + 2);
    gl.bindTexture(gl.TEXTURE_2D, clipTex);
    const foreignActive = gl.TEXTURE0 + 5;
    gl.activeTexture(foreignActive);

    assert.equal(r.captureExternalGlState(), true);
    assert.equal(r._externalGlState.activeTexture, foreignActive, 'snapshot captures foreign ACTIVE_TEXTURE=TEXTURE5');
    r.beginFrame({ clear: false });
    const { plan, packed } = makeAirTextureGradientPlan(atlasTex);
    r.drawPlan(plan, packed);
    assert.equal(activeUnitIndex(gl), 1, 'precondition: AIR leaves ACTIVE_TEXTURE=TEXTURE1');

    assert.equal(r.restoreExternalGlState(), true);
    assert.equal(gl.state.activeTextureUnit, foreignActive, 'foreign ACTIVE_TEXTURE=TEXTURE5 restored exactly, not loop unit 0/1/2');
    assert.equal(unitTexture(gl, 0), iconTex);
    assert.equal(unitTexture(gl, 1), shadowTex);
    assert.equal(unitTexture(gl, 2), clipTex);

    r.endFrame();
    assert.equal(gl.state.activeTextureUnit, foreignActive, 'endFrame restores foreign ACTIVE_TEXTURE=TEXTURE5');
    assert.equal(unitTexture(gl, 0), iconTex);
    assert.equal(unitTexture(gl, 1), shadowTex);
    assert.equal(unitTexture(gl, 2), clipTex);
  } finally {
    r.dispose();
  }
});

test('M1298 _snapshotContextState read failure mid-unit-scan still restores the saved ACTIVE_TEXTURE', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const savedActive = gl.TEXTURE0 + 2;
    gl.activeTexture(savedActive);
    const baseGetParameter = gl.getParameter;
    gl.getParameter = (pname) => {
      if (pname === gl.TEXTURE_BINDING_2D) throw new Error('mock TEXTURE_BINDING_2D unavailable');
      return baseGetParameter(pname);
    };
    const snap = r._snapshotContextState();
    gl.getParameter = baseGetParameter;
    assert.equal(snap, null, 'snapshot fails (returns null) when a unit binding read throws');
    assert.equal(gl.state.activeTextureUnit, savedActive, 'ACTIVE_TEXTURE restored to saved TEXTURE2 after mid-scan throw (not loop unit 0)');
  } finally {
    r.dispose();
  }
});

test('M1298 _applyContextState bindTexture failure mid-restore still restores the saved ACTIVE_TEXTURE', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const iconTex = gl.createTexture();
  const shadowTex = gl.createTexture();
  const atlasTex = gl.createTexture();
  try {
    gl.activeTexture(gl.TEXTURE0 + 0);
    gl.bindTexture(gl.TEXTURE_2D, iconTex);
    gl.activeTexture(gl.TEXTURE0 + 1);
    gl.bindTexture(gl.TEXTURE_2D, shadowTex);
    gl.activeTexture(gl.TEXTURE0 + 2);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const savedActive = gl.TEXTURE0 + 2;
    gl.activeTexture(savedActive);

    assert.equal(r.captureExternalGlState(), true);
    r.beginFrame({ clear: false });
    const { plan, packed } = makeAirTextureGradientPlan(atlasTex);
    r.drawPlan(plan, packed);
    assert.equal(activeUnitIndex(gl), 1, 'precondition: AIR leaves ACTIVE_TEXTURE=TEXTURE1');

    const realBindTexture = gl.bindTexture;
    gl.bindTexture = () => { throw new Error('mock bindTexture failure'); };
    const ok = r.restoreExternalGlState();
    gl.bindTexture = realBindTexture;
    assert.equal(ok, false, 'restore reports failure for the throwing setter (existing wrapper contract)');
    assert.equal(gl.state.activeTextureUnit, savedActive, 'saved ACTIVE_TEXTURE=TEXTURE2 restored in finally despite bindTexture failure mid-loop');

    // Frame cleanup once GL behaves again.
    assert.equal(r.restoreExternalGlState(), true);
    r.endFrame();
    assert.equal(gl.state.activeTextureUnit, savedActive, 'endFrame leaves saved ACTIVE_TEXTURE=TEXTURE2');
  } finally {
    r.dispose();
  }
});
