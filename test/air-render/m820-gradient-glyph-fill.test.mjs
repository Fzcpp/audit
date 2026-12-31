// M820: gradient-through-glyph fill (background-clip:text) in air-render.
// render-plan (M791) already samples the gradient per glyph center into
// item.color and stamps item.textGradient; this pins the render-layer
// consumer: batch packing (flag/slots/table interning), shader plumbing,
// batch hasGradient, and the renderer repack trigger / grad binding.
// Also pins the M754 stroke AA narrowing (default soft edge 1.5 -> 1.0,
// explicit radii clamped to [0.25, 1.0]).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createMockGL2 } from './mock-gl.mjs';
import {
  RenderBatcher,
  GradientTableBuilder,
  createInstanceFields,
  normalizeGlyphGradientSpec,
  glyphGradientFrameGeometry,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_FLAGS,
  INSTANCE_FLAGS_KNOWN_MASK,
  MAIN_FRAGMENT_SHADER,
  MAIN_VERTEX_SHADER,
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
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
).exports;
setValueCoreAdapterProvider(
  createValueCoreAdapter({ exports: distV5Exports, memory: distV5Exports.memory }),
);
after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const STOPS = [
  { offset: 0, color: [1, 1, 1, 1] },
  { offset: 1, color: [0, 0, 0, 1] },
];
const LINEAR = { kind: 'linear', angle: 90, stops: STOPS };
const FRAME = { x: 10, y: 10, w: 200, h: 50 };

function glyphSpec(extra = {}) {
  return {
    kind: RENDER_KIND.GLYPH,
    rect: [20, 20, 20, 20],
    color: [1, 0, 0, 1],
    uvRect: [0, 0, 0.5, 0.5],
    ...extra,
  };
}

// CPU mirror of glyphGradientPremul (linear/radial t + stop walk), pinned
// against the shipped GLSL fragments by the contract test below.
function sampleGradientCpu(t, stops) {
  const clamp01 = (v) => Math.min(1, Math.max(0, v));
  const premul = (c) => [c[0] * c[3], c[1] * c[3], c[2] * c[3], c[3]];
  const sorted = stops.map((s) => ({ pos: s.pos ?? s.offset, color: s.color }));
  if (t <= sorted[0].pos) return premul(sorted[0].color);
  for (let i = 1; i < sorted.length; i += 1) {
    if (t <= sorted[i].pos) {
      const p0 = sorted[i - 1].pos;
      const p1 = sorted[i].pos;
      const f = p1 > p0 ? clamp01((t - p0) / (p1 - p0)) : 0;
      const a = premul(sorted[i - 1].color);
      const b = premul(sorted[i].color);
      return a.map((v, k) => v + (b[k] - v) * f);
    }
  }
  return premul(sorted[sorted.length - 1].color);
}

test('M820 flag seam: GLYPH_GRADIENT_FILL is bit 8 and covered by the known mask', () => {
  assert.equal(INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 256);
  assert.equal(INSTANCE_FLAGS_KNOWN_MASK, 0x7ff); // M873 bit10 FORM_CONTROL (M852: bit9 OUTLINE added
  for (const bit of Object.values(INSTANCE_FLAGS)) {
    assert.equal(INSTANCE_FLAGS_KNOWN_MASK & bit, bit, `mask must cover flag bit ${bit}`);
  }
});

test('M820 createInstanceFields: linear textGradient packs flag, geometry slots, table intern', () => {
  const builder = new GradientTableBuilder();
  const f = createInstanceFields(glyphSpec({ textGradient: LINEAR, textGradientFrame: FRAME }), builder);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
  // Frame (10,10,200,50): center (110,35); 90deg line length = |200*sin90| = 200.
  assert.deepEqual(f.aColor, [110, 35, 90, 200]);
  assert.deepEqual(f.aRadius, [0, 2, 0, 0]);
  assert.equal(builder.stopCount, 2);
  // Dedup: a second glyph with the same source reuses the table segment.
  const f2 = createInstanceFields(glyphSpec({ textGradient: LINEAR, textGradientFrame: FRAME }), builder);
  assert.deepEqual(f2.aRadius, [0, 2, 0, 0]);
  assert.equal(builder.stopCount, 2);
  // aExtra/aBorderColor stay free for stroke; solid tint is replaced by geometry.
  assert.deepEqual(f.aExtra, [0, 0, 0, 0]);
  assert.deepEqual(f.aBorderColor, [0, 0, 0, 0]);
});

test('M820 createInstanceFields: radial textGradient packs mode 1 with elliptical radii', () => {
  const builder = new GradientTableBuilder();
  const f = createInstanceFields(glyphSpec({
    textGradient: { kind: 'radial', stops: STOPS },
    textGradientFrame: FRAME,
  }), builder);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
  assert.equal(f.aRadius[2], 1, 'radial mode slot');
  // farthest-corner over 200x50 from center: rx = hypot(100,25) scaled...
  // baseRx=100, baseRy=25, k = hypot(100/100, 25/25) = sqrt(2) -> rx=141.42.., ry=35.35..
  assert.ok(Math.abs(f.aColor[2] - 100 * Math.SQRT2) < 1e-9, `rx ${f.aColor[2]}`);
  assert.ok(Math.abs(f.aColor[3] - 25 * Math.SQRT2) < 1e-9, `ry ${f.aColor[3]}`);
  assert.deepEqual(f.aColor.slice(0, 2), [110, 35]);
});

test('M820 missing frame falls back to the glyph rect (per-glyph ramp phase)', () => {
  const f = createInstanceFields(glyphSpec({ textGradient: LINEAR }), new GradientTableBuilder());
  // Glyph rect (20,20,20,20): center (30,30), 90deg length 20.
  assert.deepEqual(f.aColor, [30, 30, 90, 20]);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
});

test('M820 repeating gradient sets GRADIENT_REPEAT alongside the fill bit', () => {
  const f = createInstanceFields(glyphSpec({
    textGradient: { kind: 'linear', angle: 90, repeating: true, stops: STOPS },
    textGradientFrame: FRAME,
  }), new GradientTableBuilder());
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GRADIENT_REPEAT, INSTANCE_FLAGS.GRADIENT_REPEAT);
});

test('M820 invalid sources stay legacy-clean (no flag, tint untouched)', () => {
  const cases = [
    {},
    { textGradient: null },
    { textGradient: { kind: 'linear', angle: 90, stops: [] } },
    { textGradient: { kind: 'linear', stops: [{ offset: 0, color: 'nope' }] } },
    { textGradient: 'red' },
    { textGradient: {} },
  ];
  for (const extra of cases) {
    const f = createInstanceFields(glyphSpec(extra), new GradientTableBuilder());
    assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0, `must stay clean: ${JSON.stringify(extra)}`);
    assert.deepEqual(f.aColor, [1, 0, 0, 1], 'solid tint preserved');
    assert.deepEqual(f.aRadius, [0, 0, 0, 0]);
  }
  // Non-GLYPH kinds ignore the source entirely.
  const box = createInstanceFields({
    kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1],
    textGradient: LINEAR, textGradientFrame: FRAME,
  });
  assert.equal(box.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0);
  // Bare caller bit with no payload reconciles away (M660-style).
  const bare = createInstanceFields(glyphSpec({ flags: INSTANCE_FLAGS.GLYPH_GRADIENT_FILL }));
  assert.equal(bare.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0);
});

test('M820 gradient fill composes with text-stroke (separate slots)', () => {
  const f = createInstanceFields(glyphSpec({
    textGradient: LINEAR,
    textGradientFrame: FRAME,
    textStroke: { width: 1.6, color: [1, 1, 1, 0.75] },
  }), new GradientTableBuilder());
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_STROKE, INSTANCE_FLAGS.GLYPH_STROKE);
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
  assert.deepEqual(f.aExtra, [1.6, 1.0, 0, 0]);
  assert.deepEqual(f.aBorderColor, [1, 1, 1, 0.75]);
  assert.deepEqual(f.aColor, [110, 35, 90, 200]);
  assert.deepEqual(f.aRadius, [0, 2, 0, 0]);
});

test('M820 shadow bit suppresses the fill (shadow encoding wins)', () => {
  const f = createInstanceFields(glyphSpec({
    shadow: { blur: 4, spread: 1, x: 2, y: 3, color: [0, 0, 0, 0.5] },
    textGradient: LINEAR,
    textGradientFrame: FRAME,
  }), new GradientTableBuilder());
  assert.equal(f.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0);
  assert.notEqual(f.aParams[3] & (INSTANCE_FLAGS.OUTER_SHADOW | INSTANCE_FLAGS.INSET_SHADOW), 0);
  assert.deepEqual(f.aExtra, [4, 1, 2, 3]);
});

test('M820 shader contract: flag constant, varying, helper and both glyph branches', () => {
  assert.ok(MAIN_FRAGMENT_SHADER.includes(`const int FLAG_GLYPH_GRADIENT_FILL = ${INSTANCE_FLAGS.GLYPH_GRADIENT_FILL};`));
  assert.ok(MAIN_VERTEX_SHADER.includes('out vec2 vLayoutPx;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('in vec2 vLayoutPx;'));
  assert.ok(MAIN_VERTEX_SHADER.includes('vLayoutPx = screenPos + uClipScroll;'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('vec4 glyphGradientPremul(vec2 p, int flags) {'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('t = ((flags & FLAG_GRADIENT_REPEAT) != 0) ? fract(t) : clamp(t, 0.0, 1.0);'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('(flags & FLAG_GLYPH_GRADIENT_FILL) != 0 && (flags & FLAG_GLYPH_STROKE) == 0'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('glyphGradientPremul(vLayoutPx, flags) * clamp(texel.a, 0.0, 1.0)'));
  assert.ok(MAIN_FRAGMENT_SHADER.includes('bool gradFill = (flags & FLAG_GLYPH_GRADIENT_FILL) != 0;'));
  // Solid stroke fill path preserved inside the ternary.
  assert.ok(MAIN_FRAGMENT_SHADER.includes(': toPremul(vColor) * fillCov;'));
});

test('M820 CPU gradient math: per-pixel t matches the element-frame ramp', () => {
  // Linear 90deg over FRAME: t(x) = (x-110)/200 + 0.5.
  const norm = normalizeGlyphGradientSpec(LINEAR);
  const geom = glyphGradientFrameGeometry(norm, [FRAME.x, FRAME.y, FRAME.w, FRAME.h]);
  assert.deepEqual(geom, { mode: 0, color: [110, 35, 90, 200] });
  const tAt = (x) => (x - 110) / 200 + 0.5;
  assert.deepEqual(sampleGradientCpu(tAt(110), STOPS), [0.5, 0.5, 0.5, 1]);
  assert.ok(Math.abs(sampleGradientCpu(tAt(10), STOPS)[0] - 1) < 1e-9);
  assert.ok(Math.abs(sampleGradientCpu(tAt(210), STOPS)[0] - 0) < 1e-9);
  // Radial: center pixel t=0 (first stop), ellipse edge t=1.
  const rNorm = normalizeGlyphGradientSpec({ kind: 'radial', rx: 100, ry: 50, stops: STOPS });
  const rGeom = glyphGradientFrameGeometry(rNorm, [FRAME.x, FRAME.y, FRAME.w, FRAME.h]);
  assert.deepEqual(rGeom, { mode: 1, color: [110, 35, 100, 50] });
});

test('M820 RenderBatcher: gradient glyphs intern stops and flag hasGradient', () => {
  const batcher = new RenderBatcher();
  const out = batcher.batch([
    glyphSpec({ textGradient: LINEAR, textGradientFrame: FRAME }),
    glyphSpec({ textGradient: LINEAR, textGradientFrame: FRAME }),
    glyphSpec({}),
  ]);
  assert.equal(out.count, 3);
  assert.equal(out.gradTable.stopCount, 2, 'one interned segment for both glyphs');
  assert.equal(out.batches.length, 1, 'same page/program merges into one batch');
  assert.equal(out.batches[0].hasGradient, true, 'renderer must bind the grad table');
  const offFlags = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats + 3;
  assert.equal(Math.round(out.instances[offFlags]) & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
  assert.equal(Math.round(out.instances[INSTANCE_STRIDE_FLOATS + offFlags]) & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL);
  assert.equal(Math.round(out.instances[2 * INSTANCE_STRIDE_FLOATS + offFlags]) & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0);
});

test('M820 renderer (mock-GL): gradient glyph uploads bind the grad table', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex = gl.createTexture();
  const batcher = new RenderBatcher();
  const out = batcher.batch([glyphSpec({ textGradient: LINEAR, textGradientFrame: FRAME })]);
  r.beginFrame();
  gl.clearCallLog();
  const stats = r.drawPlan({ ...out, textures: [tex] });
  r.endFrame();
  assert.equal(stats.instanceCount, 1);
  assert.ok(gl.callsOf('texSubImage2D').length >= 1, 'grad table uploaded for the glyph batch');
  r.dispose();
});

test('M820 renderer repack: plan item with textGradient canonicalizes through drawPlan', () => {
  const gl = createMockGL2();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });
  const tex = gl.createTexture();
  const items = [{
    kind: RENDER_KIND.GLYPH,
    role: 'glyph',
    rect: [20, 20, 20, 20],
    radius: [0, 0, 0, 0],
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    glyphUvs: [0, 0, 0.5, 0.5],
    texOrAtlasPage: 0,
    flags: 0,
    opacity: 1,
    extra: [0, 0, 0, 0],
    textGradient: LINEAR,
    textGradientFrame: FRAME,
  }];
  // Pre-packed buffer carries NO gradient flag; the repack trigger must fix it.
  const packed = new Float32Array(INSTANCE_STRIDE_FLOATS);
  r.beginFrame();
  gl.clearCallLog();
  const stats = r.drawPlan({ items, instances: packed, count: 1, textures: [tex] });
  r.endFrame();
  assert.equal(stats.instanceCount, 1);
  const uploadedView = gl.callsOf('bufferSubData').map((c) => c[2]).find((v) => v && v.byteLength >= INSTANCE_STRIDE_FLOATS * 4);
  assert.ok(uploadedView, 'instance buffer uploaded');
  const uploaded = uploadedView instanceof Float32Array
    ? uploadedView
    : new Float32Array(uploadedView.buffer, uploadedView.byteOffset, uploadedView.byteLength >>> 2);
  const offFlags = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats + 3;
  assert.equal(Math.round(uploaded[offFlags]) & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL,
    'repack stamped the gradient fill bit');
  assert.ok(gl.callsOf('texSubImage2D').length >= 1, 'repacked grad table uploaded');
  r.dispose();
});

test('M820 stroke AA narrowing: default 1.0, explicit radii clamp to [0.25, 1.0]', () => {
  const base = { width: 2, color: [1, 0, 0, 1] };
  const noRadius = createInstanceFields(glyphSpec({ textStroke: base }));
  assert.equal(noRadius.aExtra[1], 1.0, 'missing radius narrows to 1.0 (was 1.5)');
  const legacy = createInstanceFields(glyphSpec({ textStroke: { ...base, sdfRadiusPx: 1.5 } }));
  assert.equal(legacy.aExtra[1], 1.0, 'explicit 1.5 clamps to 1.0');
  const huge = createInstanceFields(glyphSpec({ textStroke: { ...base, sdfRadius: 1e9 } }));
  assert.equal(huge.aExtra[1], 1.0);
  const tiny = createInstanceFields(glyphSpec({ textStroke: { ...base, sdfRadiusPx: 0.01 } }));
  assert.equal(tiny.aExtra[1], 0.25);
  const mid = createInstanceFields(glyphSpec({ textStroke: { ...base, sdfRadiusPx: 0.75 } }));
  assert.equal(mid.aExtra[1], 0.75, 'in-range explicit radius preserved');
  const zero = createInstanceFields(glyphSpec({ textStroke: { ...base, sdfRadiusPx: 0 } }));
  assert.equal(zero.aExtra[1], 1.0, 'zero radius treated as unspecified');
  // Width clamping is unchanged.
  const hugeWidth = createInstanceFields(glyphSpec({ textStroke: { width: 1e9, color: [1, 0, 0, 1] } }));
  assert.equal(hugeWidth.aExtra[0], 1024);
});

test('M820 hygiene: LF endings, no node: imports in touched render sources', () => {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const rel of ['../../src/air-render/shaders.mjs', '../../src/air-render/batch.mjs', '../../src/air-render/renderer.mjs']) {
    const src = fs.readFileSync(path.join(here, rel), 'utf8');
    assert.ok(!src.includes('\r'), `${rel} stays LF`);
    assert.ok(!/^import[^;]*node:/m.test(src), `${rel} has no node: imports`);
  }
});
