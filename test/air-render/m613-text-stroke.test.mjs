import test from 'node:test';
import assert from 'node:assert/strict';

import { createMockGL2 } from './mock-gl.mjs';
import {
  RenderBatcher,
  createInstanceFields,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  MAIN_FRAGMENT_SHADER,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const OFF_BORDER = INSTANCE_ATTRIBS.find((a) => a.name === 'aBorderColor').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;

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

test('M613 createInstanceFields: GLYPH textStroke sets flag, aExtra and border color', () => {
  const f = createInstanceFields(glyphSpec({
    textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } },
  }));
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.deepEqual(f.aExtra, [2, 1.5, 0, 0]);
  assert.deepEqual(f.aBorderColor, [1, 0, 0, 1]);
  assert.deepEqual(f.aColor, [1, 1, 1, 1]); // fill tint untouched

  const flat = createInstanceFields(glyphSpec({
    strokeWidth: 3, strokeColor: [0, 1, 0, 0.5], sdfRadiusPx: 2.5,
  }));
  assert.equal(flat.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.deepEqual(flat.aExtra, [3, 2.5, 0, 0]);
  assert.deepEqual(flat.aBorderColor, [0, 1, 0, 0.5]);

  const radiusInBox = createInstanceFields(glyphSpec({
    textStroke: { width: 1.5, widthPx: 9, color: [0, 0, 1], sdfRadius: 0.75 },
  }));
  assert.deepEqual(radiusInBox.aExtra, [1.5, 0.75, 0, 0]);
});

test('M613 createInstanceFields: invalid or non-GLYPH stroke specs stay legacy-clean', () => {
  const legacy = [
    {},
    { textStroke: null },
    { textStroke: { width: 0, color: [1, 0, 0, 1] } },
    { textStroke: { width: -2, color: [1, 0, 0, 1] } },
    { textStroke: { width: NaN, color: [1, 0, 0, 1] } },
    { textStroke: { width: 2 } },
    { textStroke: { width: 2, color: 'not-a-color' } },
    { strokeWidth: 2 },
    { strokeWidth: 2, strokeColor: 'not-a-color' },
  ];
  for (const extra of legacy) {
    const f = createInstanceFields(glyphSpec(extra));
    assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, 0, `must stay clean: ${JSON.stringify(extra)}`);
    assert.deepEqual(f.aExtra, [0, 0, 0, 0]);
    assert.deepEqual(f.aBorderColor, [0, 0, 0, 0]);
  }
  const box = createInstanceFields({
    kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1],
    textStroke: { width: 2, color: [0, 1, 0, 1] },
  });
  assert.equal(box.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, 0);
  assert.deepEqual(box.aBorderColor, [0, 0, 0, 0]);
  // Mutation teeth: the known-mask must cover the new bit or sanitize drops it.
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.equal(INSTANCE_FLAGS.GLYPH_STROKE, 64);
});

test('M613 shader: GLYPH_STROKE branch wired with SDF coverage and flag constant', () => {
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_GLYPH_STROKE = ${INSTANCE_FLAGS.GLYPH_STROKE};`));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('kind == KIND_GLYPH && (flags & FLAG_GLYPH_STROKE) != 0'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vBorderColor'), 'stroke color rides aBorderColor');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vExtra.x * uDpr'), 'strokeWidth in aExtra.x (CSS px * dpr)');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vExtra.y * uDpr'), 'sdfRadius in aExtra.y');
  // P1-1 regression teeth: the old SDF-only fill term must not return.
  assert.equal(MAIN_FRAGMENT_SHADER.includes('(texel.a - 0.5) / sdfRadius + 0.5, 0.0, 1.0);'), false,
    'fill coverage must come from raw texel coverage, not the SDF-remapped term');
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float fillCov = clamp(texel.a, 0.0, 1.0);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float strokeCov = max(fillCov, inflatedCov);'));
});

test('M613 shader math (P1-1): raw-coverage fill stays opaque inside ink, stroke inflates the ring only', () => {
  // Mirror of the GLSL in the GLYPH_STROKE branch (uDpr=1, covOuter=1):
  // covered by an exact-formula assertion against MAIN_FRAGMENT_SHADER so the
  // mirror cannot drift from the shipped source unnoticed.
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  function strokeComposite(texelA, strokeW, sdfRadius, fill, stroke) {
    const fillCov = clamp01(texelA);
    const inflatedCov = clamp01(texelA + strokeW / sdfRadius * 0.5);
    const strokeCov = Math.max(fillCov, inflatedCov);
    const strokePremul = [stroke[0] * stroke[3], stroke[1] * stroke[3], stroke[2] * stroke[3], stroke[3]]
      .map((v) => v * strokeCov);
    const fillPremul = [fill[0] * fill[3], fill[1] * fill[3], fill[2] * fill[3], fill[3]]
      .map((v) => v * fillCov);
    return [0, 1, 2, 3].map((i) => fillPremul[i] + strokePremul[i] * (1 - fillPremul[3]));
  }
  const fill = [1, 1, 1, 1];
  const stroke = [1, 0, 0, 1];
  // batch.mjs defaults: strokeWidth 2, sdfRadius 1.5 -> inflation 2/1.5*0.5 = 2/3.
  const W = 2;
  const R = 1.5;
  // Interior of a hard-edged R8 cell: fully opaque white fill, NOT the old
  // translucent (1,0.833,0.833,0.833) SDF-remapped result.
  assert.deepEqual(strokeComposite(1, W, R, fill, stroke), [1, 1, 1, 1]);
  // Far transparent ring texel stays transparent (no 0.167 tint halo).
  assert.deepEqual(strokeComposite(0, W, R, fill, stroke), [2 / 3, 0, 0, 2 / 3]);
  // Anti-aliased edge texel: partial fill over partial stroke.
  const edge = strokeComposite(0.5, W, R, fill, stroke);
  assert.equal(edge[3], 1);
  assert.deepEqual([edge[0], edge[1], edge[2]], [1, 0.5, 0.5]);
  // Alpha-0 stroke still draws nothing over the fill.
  assert.deepEqual(strokeComposite(1, W, R, fill, [1, 0, 0, 0]), [1, 1, 1, 1]);
  assert.deepEqual(strokeComposite(0, W, R, fill, [1, 0, 0, 0]), [0, 0, 0, 0]);
  // Wider stroke inflates more of the ring.
  assert.equal(strokeComposite(0, 4.5, R, fill, stroke)[3], 1);
  // Zero-width stroke in raw shader math composites stroke under fill at the
  // same coverage (edge texel: 0.25 + 0.25*0.75 = 0.4375); unreachable through
  // batch/font, which only set the flag when width > 0.
  assert.deepEqual(strokeComposite(0.25, 0, R, fill, stroke), [0.4375, 0.25, 0.25, 0.4375]);
  // The shipped GLSL must match this mirror formula exactly.
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'float inflatedCov = clamp(texel.a + strokeW / sdfRadius * 0.5, 0.0, 1.0);'));
});

test('M613 renderer: stroked glyph instances upload with flag/extra/border intact', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex = gl.createTexture();
  const batcher = new RenderBatcher();
  const plain = glyphSpec({});
  const stroked = glyphSpec({ textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } } });
  const out = batcher.batch([plain, stroked]);
  r.beginFrame();
  gl.clearCallLog();
  const stats = r.drawPlan({ ...out, textures: [tex] });
  r.endFrame();
  assert.equal(stats.instanceCount, 2);
  assert.equal(stats.drawCalls, 1); // same page/program: one instanced draw, order preserved
  const uploaded = gl.callsOf('bufferSubData').map((c) => c[2]).find((v) => v && v.length >= 2 * INSTANCE_STRIDE_FLOATS);
  assert.ok(uploaded, 'instance buffer uploaded');
  const flags0 = Math.round(uploaded[OFF_COLOR + 4 + 3]);
  const base1 = INSTANCE_STRIDE_FLOATS;
  const flags1 = Math.round(uploaded[base1 + 23]); // aParams.w at offset 20+3
  assert.equal(flags0 & INSTANCE_FLAGS.GLYPH_STROKE, 0);
  assert.equal(flags1 & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.deepEqual([uploaded[base1 + OFF_EXTRA], uploaded[base1 + OFF_EXTRA + 1]], [2, 1.5]);
  assert.deepEqual(
    [uploaded[base1 + OFF_BORDER], uploaded[base1 + OFF_BORDER + 1], uploaded[base1 + OFF_BORDER + 2], uploaded[base1 + OFF_BORDER + 3]],
    [1, 0, 0, 1],
  );
  r.dispose();
});

test('M613 perf: 1000 stroked glyphs batch in linear time', () => {
  const specs = [];
  for (let i = 0; i < 1000; i += 1) {
    specs.push(glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 1] } }));
  }
  const t0 = Date.now();
  const batcher = new RenderBatcher();
  const out = batcher.batch(specs);
  const elapsed = Date.now() - t0;
  assert.equal(out.count, 1000);
  assert.ok(elapsed < 2000, `1000-instance batch took ${elapsed}ms (quadratic suspected)`);
  const flagged = out.instances[23];
  assert.equal(Math.round(flagged) & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
});
