import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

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
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const priorValueCoreProvider = getValueCoreAdapterProvider();
const distV5Exports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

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
  assert.deepEqual(f.aExtra, [2, 1.0, 0, 0]); // M820: default soft edge narrowed 1.5 -> 1.0
  assert.deepEqual(f.aBorderColor, [1, 0, 0, 1]);
  assert.deepEqual(f.aColor, [1, 1, 1, 1]); // fill tint untouched

  const flat = createInstanceFields(glyphSpec({
    strokeWidth: 3, strokeColor: [0, 1, 0, 0.5], sdfRadiusPx: 2.5,
  }));
  assert.equal(flat.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.deepEqual(flat.aExtra, [3, 1.0, 0, 0]); // M820: explicit 2.5 clamps to AA scale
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
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float strokeCov = clamp(0.5 - (abs(dist) - halfW) / soft, 0.0, 1.0);'));
  assert.equal(MAIN_FRAGMENT_SHADER.includes('inflatedCov'), false,
    'M668: additive coverage inflation painted grey boxes and solid silhouettes; contour band required');
});

test('M613/M668 shader math: raw-coverage fill opaque inside ink, contour-band stroke under fill', () => {
  // Post-sampling mirror of the GLSL in the GLYPH_STROKE branch (uDpr=1, covOuter=1):
  // takes texelA (center coverage) and avgRing (mean of the 8 ring samples) directly.
  // Covered by exact-formula assertions against MAIN_FRAGMENT_SHADER below.
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  function strokeComposite(texelA, avgRing, strokeW, sdfRadius, fill, stroke) {
    const strokeWpx = Math.max(strokeW, 0);
    const halfW = strokeWpx * 0.5;
    const soft = Math.min(Math.max(sdfRadius, 0.5), 1.0);
    const r = Math.max(halfW + soft * 0.5, 1.0);
    const dist = r * Math.cos(clamp01(avgRing) * 3.14159265);
    const fillCov = clamp01(texelA);
    const strokeCov = clamp01(0.5 - (Math.abs(dist) - halfW) / soft);
    const strokePremul = [stroke[0] * stroke[3], stroke[1] * stroke[3], stroke[2] * stroke[3], stroke[3]]
      .map((v) => v * strokeCov);
    const fillPremul = [fill[0] * fill[3], fill[1] * fill[3], fill[2] * fill[3], fill[3]]
      .map((v) => v * fillCov);
    return [0, 1, 2, 3].map((i) => fillPremul[i] + strokePremul[i] * (1 - fillPremul[3]));
  }
  const fill = [1, 1, 1, 1];
  const stroke = [1, 0, 0, 1];
  const W = 2;
  const R = 1.5;
  // P1-1: interior of a hard-edged R8 cell with opaque fill stays fully opaque fill,
  // and the ring is all inside ink (avgRing=1 -> dist<0, band coverage 0).
  assert.deepEqual(strokeComposite(1, 1, W, R, fill, stroke), [1, 1, 1, 1]);
  // Far outside ink with opaque fill: ring is all outside ink (avgRing=0), no halo tint.
  assert.deepEqual(strokeComposite(0, 0, W, R, fill, stroke), [0, 0, 0, 0]);
  // On the contour (avgRing=0.5 -> dist=0, bandCov=1) outside ink (texelA=0): stroke color.
  assert.deepEqual(strokeComposite(0, 0.5, W, R, fill, stroke), [1, 0, 0, 1]);
  // M668: transparent fill inside ink interior (texelA=1, avgRing=1) has alpha 0 — hollow.
  const hollowFill = [0, 0, 0, 0];
  assert.deepEqual(strokeComposite(1, 1, W, R, hollowFill, stroke), [0, 0, 0, 0]);
  assert.deepEqual(strokeComposite(0, 0, W, R, hollowFill, stroke), [0, 0, 0, 0]);
  assert.deepEqual(strokeComposite(0.8, 0.5, W, R, hollowFill, stroke), [1, 0, 0, 1]);
  // M712: soft is clamped to [0.5, 1.0], so avgRing=0.6 now saturates the band
  // (dist=-0.46 inside halfW=1). The unsaturated falloff lives further out:
  // avgRing=0.75 -> dist=-1.06 (alpha ~0.44), avgRing=0.85 -> alpha ~0.16.
  const partial = strokeComposite(0.4, 0.75, W, R, hollowFill, stroke);
  assert.ok(partial[3] > 0 && partial[3] < 1, `band alpha in (0,1) expected, got ${partial[3]}`);
  assert.ok(Math.abs(partial[0] - partial[3]) < 1e-9, 'premultiplied red channel equals alpha');
  const nearBandEdge = strokeComposite(0.4, 0.85, W, R, hollowFill, stroke);
  assert.ok(nearBandEdge[3] < partial[3], 'band coverage decreases monotonically as avgRing moves away from 0.5');
  // Alpha-0 stroke draws nothing over opaque fill and nothing over transparent fill.
  assert.deepEqual(strokeComposite(0, 0.5, W, R, fill, [1, 0, 0, 0]), [0, 0, 0, 0]);
  assert.deepEqual(strokeComposite(1, 1, W, R, fill, [1, 0, 0, 0]), [1, 1, 1, 1]);
  assert.deepEqual(strokeComposite(0, 0.5, W, R, hollowFill, [1, 0, 0, 0]), [0, 0, 0, 0]);
  // Shipped GLSL must match this mirror formula exactly.
  assert.ok(MAIN_FRAGMENT_SHADER.includes(
    'float strokeCov = clamp(0.5 - (abs(dist) - halfW) / soft, 0.0, 1.0);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('float dist = tapR * cos(avgCov * 3.14159265);'));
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
  // M923 R2 (rev-m923-rc07 P2-2): the stroked glyph now expands to an
  // explicit [hollow stroke copy, fill] pair, so the frame uploads
  // plain + stroke copy + fill = 3 instances in paint order.
  assert.equal(stats.instanceCount, 3);
  assert.equal(stats.drawCalls, 1); // same page/program: one instanced draw, order preserved
  const uploadedView = gl.callsOf('bufferSubData').map((c) => c[2]).find((v) => v && v.byteLength >= 3 * INSTANCE_STRIDE_FLOATS * 4);
  assert.ok(uploadedView, 'instance buffer uploaded');
  const uploaded = uploadedView instanceof Float32Array
    ? uploadedView
    : new Float32Array(uploadedView.buffer, uploadedView.byteOffset, uploadedView.byteLength >>> 2);
  const flags0 = Math.round(uploaded[OFF_COLOR + 4 + 3]);
  const base1 = INSTANCE_STRIDE_FLOATS;
  const flags1 = Math.round(uploaded[base1 + 23]); // aParams.w at offset 20+3
  const flags2 = Math.round(uploaded[2 * base1 + 23]);
  assert.equal(flags0 & INSTANCE_FLAGS.GLYPH_STROKE, 0, 'instance 0: plain glyph');
  assert.equal(flags1 & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE, 'instance 1: hollow stroke copy');
  assert.equal(flags2 & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE, 'instance 2: fill (combined encoding)');
  assert.deepEqual(
    [uploaded[base1 + OFF_COLOR], uploaded[base1 + OFF_COLOR + 1], uploaded[base1 + OFF_COLOR + 2], uploaded[base1 + OFF_COLOR + 3]],
    [0, 0, 0, 0], 'stroke copy fill is hollow');
  assert.deepEqual([uploaded[base1 + OFF_EXTRA], uploaded[base1 + OFF_EXTRA + 1]], [2, 1.0]); // M820 narrowed default
  assert.deepEqual(
    [uploaded[base1 + OFF_BORDER], uploaded[base1 + OFF_BORDER + 1], uploaded[base1 + OFF_BORDER + 2], uploaded[base1 + OFF_BORDER + 3]],
    [1, 0, 0, 1],
  );
  assert.deepEqual(
    [uploaded[2 * base1 + OFF_COLOR], uploaded[2 * base1 + OFF_COLOR + 1], uploaded[2 * base1 + OFF_COLOR + 2], uploaded[2 * base1 + OFF_COLOR + 3]],
    [1, 1, 1, 1], 'fill instance paints last over the stroke band');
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
  // M923 R2: each stroke-only spec expands to [hollow stroke, fill], so
  // 1000 specs pack 2000 instances, still in one linear pass.
  assert.equal(out.count, 2000);
  assert.ok(elapsed < 2000, `1000-spec batch took ${elapsed}ms (quadratic suspected)`);
  const flagged = out.instances[23];
  assert.equal(Math.round(flagged) & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
});
