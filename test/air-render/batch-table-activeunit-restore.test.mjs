import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ensureClipTableGLTexture,
  ensureGradientTableGLTexture,
  RenderBatcher,
} from '../../src/air-render/batch.mjs';
import {
  TEXTURE_UNIT_CLIP,
  TEXTURE_UNIT_GRAD,
  CLIP_TABLE_WIDTH,
} from '../../src/air-render/shaders.mjs';
import { createMockGL2 } from './mock-gl.mjs';

// M1312: batch.mjs table uploads must not leave a foreign ACTIVE_TEXTURE
// (or the borrowed unit's TEXTURE_BINDING_2D) mutated. A host renderer
// such as Three keeps its own active-unit cache: if physical
// ACTIVE_TEXTURE stays on unit 1/2 and unit 1 is left bound to the AIR
// table texture, later foreign binds land on the wrong unit.

const T_ICON = Object.freeze({ __mockGlObject: true, label: 'T_ICON' });
const T_SHADOW = Object.freeze({ __mockGlObject: true, label: 'T_SHADOW' });
const T_MAIN = Object.freeze({ __mockGlObject: true, label: 'T_MAIN' });

function bindingOf(gl, unit) {
  const units = gl.state.textureUnits.get(gl.TEXTURE0 + unit);
  return units ? (units[gl.TEXTURE_2D] || null) : null;
}

function seedForeignState(gl, priorUnit) {
  for (const [unit, texture] of [
    [0, T_MAIN],
    [TEXTURE_UNIT_GRAD, T_ICON],
    [TEXTURE_UNIT_CLIP, T_SHADOW],
  ]) {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
  }
  gl.activeTexture(gl.TEXTURE0 + priorUnit);
  gl.clearCallLog();
}

function assertCleanForeignState(gl, priorUnit, label) {
  assert.equal(
    gl.state.activeTextureUnit,
    gl.TEXTURE0 + priorUnit,
    `${label}: ACTIVE_TEXTURE restored to prior unit ${priorUnit}`,
  );
  assert.equal(bindingOf(gl, 0), T_MAIN, `${label}: unit 0 binding untouched`);
  assert.equal(bindingOf(gl, TEXTURE_UNIT_GRAD), T_ICON, `${label}: unit 1 binding untouched (T_ICON)`);
  assert.equal(bindingOf(gl, TEXTURE_UNIT_CLIP), T_SHADOW, `${label}: unit 2 binding untouched (T_SHADOW)`);
}

function clipTable() {
  return { data: new Float32Array(CLIP_TABLE_WIDTH * 4), width: CLIP_TABLE_WIDTH, height: 1, version: 1 };
}

function gradTable() {
  return { data: new Float32Array([1, 1, 1, 1, 0, 0, 0, 0]), width: 2, height: 1, version: 1 };
}

for (const priorUnit of [0, 2]) {
  test(`M1312 ensureGradientTableGLTexture restores ACTIVE_TEXTURE and unit ${TEXTURE_UNIT_GRAD} binding (prior unit ${priorUnit})`, async () => {
    const gl = createMockGL2();
    seedForeignState(gl, priorUnit);
    const state = {};

    const first = ensureGradientTableGLTexture(gl, gradTable(), state);
    assert.ok(first.texture, 'creates a table texture');
    assert.ok(first.texture !== T_ICON && first.texture !== T_SHADOW && first.texture !== T_MAIN);
    assert.equal(gl.callsOf('texStorage2D').length, 1);
    assert.ok(gl.callsOf('texSubImage2D').length >= 1);
    assertCleanForeignState(gl, priorUnit, 'grad first call');

    const second = ensureGradientTableGLTexture(gl, gradTable(), state);
    assert.equal(second.texture, first.texture, 'reuses allocated texture');
    assertCleanForeignState(gl, priorUnit, 'grad repeated call');

    // Same data identity + version: the reuse path still binds on the
    // borrowed unit; it must restore just the same.
    const same = gradTable();
    const state2 = {};
    const a = ensureGradientTableGLTexture(gl, same, state2);
    assertCleanForeignState(gl, priorUnit, 'grad fresh state');
    const b = ensureGradientTableGLTexture(gl, same, state2);
    assert.equal(b.texture, a.texture);
    assert.equal(b.uploaded, false, 'identical data+version skips re-upload');
    assertCleanForeignState(gl, priorUnit, 'grad reuse-only path');
  });

  test(`M1312 ensureClipTableGLTexture restores ACTIVE_TEXTURE and unit ${TEXTURE_UNIT_CLIP} binding (prior unit ${priorUnit})`, async () => {
    const gl = createMockGL2();
    seedForeignState(gl, priorUnit);
    const state = {};

    const first = ensureClipTableGLTexture(gl, clipTable(), state);
    assert.ok(first.texture, 'creates a table texture');
    assert.ok(first.texture !== T_ICON && first.texture !== T_SHADOW && first.texture !== T_MAIN);
    assert.equal(gl.callsOf('texStorage2D').length, 1);
    assert.ok(gl.callsOf('texSubImage2D').length >= 1);
    assertCleanForeignState(gl, priorUnit, 'clip first call');

    const second = ensureClipTableGLTexture(gl, clipTable(), state);
    assert.equal(second.texture, first.texture, 'reuses allocated texture');
    assertCleanForeignState(gl, priorUnit, 'clip repeated call');

    const same = clipTable();
    const state2 = {};
    const a = ensureClipTableGLTexture(gl, same, state2);
    assertCleanForeignState(gl, priorUnit, 'clip fresh state');
    const b = ensureClipTableGLTexture(gl, same, state2);
    assert.equal(b.texture, a.texture);
    assert.equal(b.uploaded, false, 'identical data+version skips re-upload');
    assertCleanForeignState(gl, priorUnit, 'clip reuse-only path');
  });
}

test('M1312 RenderBatcher uploadGradTable/uploadClipTable restore foreign GL state', async () => {
  const gl = createMockGL2();
  seedForeignState(gl, 0);
  const batcher = new RenderBatcher();

  const gradTex = batcher.uploadGradTable(gl, gradTable());
  assert.ok(gradTex, 'uploadGradTable returns a texture');
  assertCleanForeignState(gl, 0, 'uploadGradTable');

  const clipTex = batcher.uploadClipTable(gl, clipTable());
  assert.ok(clipTex, 'uploadClipTable returns a texture');
  assertCleanForeignState(gl, 0, 'uploadClipTable');

  assert.equal(batcher.uploadGradTable(gl, gradTable()), gradTex, 'grad texture cached per gl');
  assertCleanForeignState(gl, 0, 'uploadGradTable repeated');
  assert.equal(batcher.uploadClipTable(gl, clipTable()), clipTex, 'clip texture cached per gl');
  assertCleanForeignState(gl, 0, 'uploadClipTable repeated');
});

test('M1312 table texture upload error still restores ACTIVE_TEXTURE and borrowed binding', async () => {
  const gl = createMockGL2();
  seedForeignState(gl, 0);

  let thrown = 0;
  const original = gl.texSubImage2D;
  gl.texSubImage2D = (...args) => {
    thrown += 1;
    original(...args);
    throw new Error('simulated upload failure');
  };

  assert.throws(
    () => ensureGradientTableGLTexture(gl, gradTable(), {}),
    /simulated upload failure/,
    'upload failure propagates',
  );
  assert.equal(thrown, 1);
  assertCleanForeignState(gl, 0, 'grad error path');

  assert.throws(
    () => ensureClipTableGLTexture(gl, clipTable(), {}),
    /simulated upload failure/,
    'clip upload failure propagates',
  );
  assertCleanForeignState(gl, 0, 'clip error path');
});

test('M1312 non-data table inputs return without touching GL texture state', async () => {
  const gl = createMockGL2();
  seedForeignState(gl, 2);
  const foreign = Object.freeze({ label: 'foreign-table-texture' });

  const grad = ensureGradientTableGLTexture(gl, foreign, {});
  assert.equal(grad.texture, foreign);
  assert.equal(grad.uploaded, false);
  assertCleanForeignState(gl, 2, 'grad non-data passthrough');

  const clip = ensureClipTableGLTexture(gl, foreign, {});
  assert.equal(clip.texture, foreign);
  assert.equal(clip.uploaded, false);
  assertCleanForeignState(gl, 2, 'clip non-data passthrough');

  assert.equal(ensureGradientTableGLTexture(gl, null, {}).texture, null);
  assert.equal(ensureClipTableGLTexture(gl, null, {}).texture, null);
  assertCleanForeignState(gl, 2, 'null table passthrough');
});
