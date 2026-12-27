import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import { RenderBatcher, createInstanceFields } from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { INSTANCE_FLAGS, INSTANCE_FLAGS_KNOWN_MASK, MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';

// --- R1: trailing / pure backdrop runs in foreign-program split batches ---

function texQuad(page, x = 0) {
  return { kind: RENDER_KIND.TEXTURE_QUAD, x, y: 0, w: 10, h: 10, texturePage: page };
}

function backdropSpec(page = 0, x = 0) {
  return { kind: RENDER_KIND.BACKDROP_BLUR, rect: [x, 0, 10, 10], color: [1, 1, 1, 1], texOrAtlasPage: page };
}

function drawForeign(specs, { textures, policy } = {}) {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({
    gl, width: 800, height: 600, dpr: 1,
    ...(policy ? { missingTexturePolicy: policy } : {}),
  });
  const tex0 = gl.createTexture();
  const tex1 = gl.createTexture();
  const pAlt = gl.createProgram();
  const out = new RenderBatcher().batch(specs);
  r.beginFrame();
  gl.clearCallLog();
  const s = r.drawPlan({
    instances: out.instances,
    count: specs.length,
    textures: textures || [tex0, tex1],
    batchesInfo: [{ firstInstance: 0, count: specs.length, program: pAlt }],
  });
  r.endFrame();
  const binds = gl.callsOf('bindTexture')
    .filter(([, h]) => h === tex0 || h === tex1)
    .map(([, h]) => (h === tex0 ? 'tex0' : 'tex1'));
  const draws = gl.callsOf('drawArraysInstanced').map((d) => d[3]);
  r.dispose();
  return { s, binds, draws, tex0, tex1, gl };
}

test('M643 R1: trailing backdrop on an earlier page rebinds its own page', () => {
  const { s, binds, draws } = drawForeign([texQuad(0), texQuad(1, 20), backdropSpec(0, 40)]);
  assert.deepEqual(draws, [1, 1, 1]);
  assert.deepEqual(binds, ['tex0', 'tex1', 'tex0'], 'trailing backdrop must not sample the page-1 run texture');
  assert.equal(s.instanceCount, 3);
  assert.equal(s.splitBatches, 2);
  assert.equal(s.missingTextures, 0);
});

test('M643 R1: trailing backdrop with missing page throws with that page; skip policy counts it', () => {
  // Throw policy: only page 0 available, trailing backdrop is page 1.
  {
    const gl = createMockGL2();
    const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
    const tex0 = gl.createTexture();
    const pAlt = gl.createProgram();
    const specs = [texQuad(0), texQuad(0, 20), backdropSpec(1, 40)];
    const out = new RenderBatcher().batch(specs);
    r.beginFrame();
    assert.throws(
      () => r.drawPlan({
        instances: out.instances, count: 3, textures: [tex0],
        batchesInfo: [{ firstInstance: 0, count: 3, program: pAlt }],
      }),
      (err) => err.code === 'ERR_AIR_RENDER_TEXTURE_MISSING' && err.page === 1,
    );
    r.endFrame();
    r.dispose();
  }
  // Skip policy: textured runs draw, backdrop run is skipped and counted.
  {
    const gl = createMockGL2();
    const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1, missingTexturePolicy: 'skip' });
    const tex0 = gl.createTexture();
    const pAlt = gl.createProgram();
    const specs = [texQuad(0), texQuad(0, 20), backdropSpec(1, 40)];
    const out = new RenderBatcher().batch(specs);
    r.beginFrame();
    gl.clearCallLog();
    const s = r.drawPlan({
      instances: out.instances, count: 3, textures: [tex0],
      batchesInfo: [{ firstInstance: 0, count: 3, program: pAlt }],
    });
    r.endFrame();
    assert.equal(s.instanceCount, 2);
    assert.equal(s.drawCalls, 1);
    assert.equal(s.missingTextures, 1);
    assert.equal(s.skippedBatches, 1);
    r.dispose();
  }
});

test('M643 R1: pure-backdrop foreign batch spanning two pages splits per page', () => {
  const { s, binds, draws } = drawForeign([backdropSpec(0), backdropSpec(1, 20), backdropSpec(1, 40)]);
  assert.deepEqual(draws, [1, 2]);
  assert.deepEqual(binds, ['tex0', 'tex1']);
  assert.equal(s.splitBatches, 1);
  assert.equal(s.skippedInstances, 0);
});

test('M643 R1: same-page trailing backdrop stays joined (no extra split)', () => {
  const { s, draws } = drawForeign([texQuad(0), texQuad(1, 20), backdropSpec(1, 40)]);
  assert.deepEqual(draws, [1, 2]);
  assert.equal(s.splitBatches, 1);
});

// --- R2: glyph shadow+stroke pack-time guard (shadow wins) ---

function glyphSpec(extra) {
  return {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 20, 24],
    color: [1, 1, 1, 1],
    texturePage: 0,
    uvRect: [0, 0, 0.5, 0.5],
    ...extra,
  };
}

test('M643 R2: glyph with shadow object + textStroke keeps shadow encoding intact', () => {
  const f = createInstanceFields(glyphSpec({
    shadow: { blur: 5, spread: 2, offsetX: 3, offsetY: 4, color: [0, 0, 0, 0.5] },
    textStroke: { width: 2, color: [1, 0, 0, 1] },
  }));
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, 0, 'stroke flag must not be set over shadow slots');
  assert.deepEqual(f.aExtra, [5, 2, 3, 4], 'shadow slots [blur, spread, offsetX, offsetY] unchanged');
  assert.deepEqual(f.aBorderColor, [0, 0, 0, 0], 'no stroke color leaks into the shadow instance');
});

test('M643 R2: glyph with raw shadow flags + stroke keeps shadow slots (incl. flat form)', () => {
  const f = createInstanceFields(glyphSpec({
    flags: INSTANCE_FLAGS.INSET_SHADOW,
    blur: 4, spread: 1, offsetX: 2, offsetY: 3,
    strokeWidth: 3, strokeColor: [0, 1, 0, 1],
  }));
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.INSET_SHADOW, INSTANCE_FLAGS.INSET_SHADOW);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, 0);
  assert.deepEqual(f.aExtra, [4, 1, 2, 3]);
});

test('M643 R2 teeth: stroke-only glyph still strokes after the guard', () => {
  const f = createInstanceFields(glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 1] } }));
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.deepEqual(f.aExtra, [2, 1.0, 0, 0]); // M820 narrowed default
  assert.deepEqual(f.aBorderColor, [1, 0, 0, 1]);
});

// --- R3/R4 + mask pins (documented no-code decisions) ---

test('M643 R3 pin: gradient.repeat alias stays ignored (repeating is the contract)', () => {
  for (const spec of [
    { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], gradient: { repeat: true, stops: ['#f00', '#00f'] } },
    { kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 100, 100], gradient: { repeat: true, stops: ['#f00', '#00f'] } },
    { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], repeat: true, stops: ['#f00', '#00f'] },
  ]) {
    const f = createInstanceFields(spec);
    assert.equal(f.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, 0);
  }
  // The supported spelling still works on every gradient path.
  for (const spec of [
    { kind: RENDER_KIND.LINEAR_GRAD, rect: [0, 0, 100, 100], gradient: { repeating: true, stops: ['#f00', '#00f'] } },
    { kind: RENDER_KIND.RADIAL_GRAD, rect: [0, 0, 100, 100], gradient: { repeating: true, stops: ['#f00', '#00f'] } },
  ]) {
    const f = createInstanceFields(spec);
    assert.equal(f.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.GRADIENT_REPEAT);
  }
});

test('M643 mask pin: known mask covers bits 0..6 and shader consumes GRADIENT_REPEAT in both branches', () => {
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff); // M873 bit10 FORM_CONTROL (M852: bit9 OUTLINE added (M820 bit8, M788 bit7)
  for (const bit of [INSTANCE_FLAGS.OUTER_SHADOW, INSTANCE_FLAGS.INSET_SHADOW, INSTANCE_FLAGS.ALPHA_FROM_R, INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.UV_FLIP_Y, INSTANCE_FLAGS.GLYPH_RGBA, INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.CLIP_PATH, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL]) {
    assert.equal(INSTANCE_FLAGS_KNOWN_MASK & bit, bit, `mask must cover flag bit ${bit}`);
  }
  assert.equal((MAIN_FRAGMENT_SHADER.match(/t = fract\(t\);/g) || []).length, 2);
});
