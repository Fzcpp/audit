import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RenderBatcher,
  createInstanceFields,
  expandGlyphStrokeSpecs,
  expandGlyphTextShadowSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizeTextShadowLayers,
  normalizeTextStrokeSpec,
  parseTextShadowString,
  textShadowBlurSteps,
  GradientTableBuilder,
  MAX_TEXT_SHADOW_BLUR_PX,
  MAX_TEXT_SHADOW_HALO_STEPS,
  writeInstanceWithTextShadow,
  writeInstanceWithTextStroke,
} from '../../src/air-render/batch.mjs';
import { normalizeStyle } from '../../src/air-runtime/render-plan.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';

const OFF_POS = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const STROKE_BIT = INSTANCE_FLAGS.GLYPH_STROKE;

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

function glyphSpec(extra = {}) {
  return {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 20, 24],
    color: [1, 1, 1, 1],
    texturePage: 0,
    uvRect: [0, 0, 0.5, 0.5],
    ...extra,
  };
}

// --- (1) stroke width in CSS px, exact at 0/1/2, no double scaling -------

test('M923 stroke width: CSS px verbatim in aExtra.x for 1px/2px/1.6px/0px', () => {
  const cases = [
    [1, 1, true],
    [2, 2, true],
    [1.6, 1.6, true],
    ['1px', 1, true],
    ['2px', 2, true],
    ['1.6px', 1.6, true],
    [0, 0, false],
    ['0px', 0, false],
    [-1, 0, false],
    [NaN, 0, false],
    [Infinity, 0, false],
    ['abc', 0, false],
    [undefined, 0, false],
  ];
  for (const [w, expected, paints] of cases) {
    const fields = createInstanceFields(glyphSpec({
      textStroke: { width: w, color: [1, 0, 0, 1] },
    }));
    assert.equal(fields.aParams[3] & STROKE_BIT, paints ? STROKE_BIT : 0,
      `width ${String(w)}: flag`);
    assert.equal(fields.aExtra[0], expected, `width ${String(w)}: aExtra.x is CSS px verbatim (no DPR scaling at pack time)`);
    // The normalizer agrees with the packer on every shape.
    const norm = normalizeTextStrokeSpec(glyphSpec({
      textStroke: { width: w, color: [1, 0, 0, 1] },
    }));
    assert.equal(norm !== null, paints, `width ${String(w)}: normalizer paints=${paints}`);
    if (paints) assert.equal(norm.width, expected, `width ${String(w)}: normalizer width`);
  }
});

test('M923 stroke width: flat strokeWidth wins only when finite positive; px strings accepted', () => {
  const flat = createInstanceFields(glyphSpec({
    strokeWidth: '2px', strokeColor: [0, 1, 0, 1],
    textStroke: { width: 9, color: [1, 0, 0, 1] },
  }));
  assert.equal(flat.aExtra[0], 2, 'flat px width wins over boxed width');
  closeArray(flat.aBorderColor, [0, 1, 0, 1], 0, 'flat strokeColor wins');
  const fallback = createInstanceFields(glyphSpec({
    strokeWidth: 0, textStroke: { width: 3, color: [1, 0, 0, 1] },
  }));
  assert.equal(fallback.aExtra[0], 3, 'flat 0 falls back to boxed width (M629 rule)');
  const alpha0 = createInstanceFields(glyphSpec({
    textStroke: { width: 2, color: [1, 0, 0, 0] },
  }));
  assert.equal(alpha0.aParams[3] & STROKE_BIT, 0, 'alpha-0 stroke color paints nothing');
  const nonGlyph = createInstanceFields({
    kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 1, 1, 1],
    textStroke: { width: 2, color: [1, 0, 0, 1] },
  });
  assert.equal(nonGlyph.aParams[3] & STROKE_BIT, 0, 'non-GLYPH never strokes');
  assert.equal(normalizeTextStrokeSpec({
    kind: RENDER_KIND.BOX, textStroke: { width: 2, color: [1, 0, 0, 1] },
  }), null, 'normalizer agrees: BOX -> null');
});

// --- (2) stroke painted UNDER fill: batch order ---------------------------

test('M923 stroke-before-fill: expansion emits [shadow..., hollow stroke copy, fill]', () => {
  const spec = glyphSpec({
    textStroke: { width: 2, color: [0, 1, 0, 1] },
    textShadow: [{ x: 3, y: 1, blur: 0, color: [1, 0, 0, 0.5] }],
  });
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, 3, 'shadow copy + stroke copy + fill');
  assert.equal(out[2], spec, 'fill identity last');
  const shadow = createInstanceFields(out[0]);
  assert.deepEqual(shadow.aPosSize, [13, 21, 20, 24], 'shadow shifted copy first');
  assert.equal(shadow.aParams[3] & STROKE_BIT, 0, 'shadow copy has no stroke bit');
  const strokeCopy = createInstanceFields(out[1]);
  assert.deepEqual(strokeCopy.aPosSize, [10, 20, 20, 24], 'stroke copy at fill rect');
  closeArray(strokeCopy.aColor, [0, 0, 0, 0], 0, 'stroke copy fill transparent (hollow band only)');
  assert.equal(strokeCopy.aParams[3] & STROKE_BIT, STROKE_BIT, 'stroke copy carries the stroke');
  assert.equal(strokeCopy.aExtra[0], 2, 'stroke copy width');
  closeArray(strokeCopy.aBorderColor, [0, 1, 0, 1], 0, 'stroke copy color');
  const fill = createInstanceFields(out[2]);
  closeArray(fill.aColor, [1, 1, 1, 1], 0, 'real fill paints last (over the stroke band)');
  assert.equal(fill.aParams[3] & STROKE_BIT, STROKE_BIT, 'fill keeps its own stroke encoding');

  // The combined writer (RenderBatcher.push) preserves the same order in
  // the instance buffer, stroke instance strictly before the fill index.
  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 3);
  assert.equal(fillIndex, 2);
  const data = batcher.instances;
  assert.equal(Math.round(data[OFF_PARAMS + 3]) & STROKE_BIT, 0, 'instance 0: shadow, no stroke');
  assert.equal(Math.round(data[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]) & STROKE_BIT, STROKE_BIT, 'instance 1: stroke copy');
  assert.equal(data[INSTANCE_STRIDE_FLOATS + OFF_EXTRA], 2, 'instance 1: stroke width slot');
  assert.equal(Math.round(data[2 * INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]) & STROKE_BIT, STROKE_BIT, 'instance 2: fill');
  assert.equal(batcher.build().count, 3);
  assert.equal(batcher.build().drawCalls, 1, 'all three merge into one draw in order');
});

test('M923 R2 stroke-before-fill: stroke-only spec splits into explicit [hollow stroke, fill] (P2-2)', () => {
  const spec = glyphSpec({ textStroke: { width: 2, color: [0, 1, 0, 1] } });
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, 2, 'no shadow layers: hollow stroke copy + fill, explicit batch order');
  assert.equal(out[1], spec, 'fill identity last');
  assert.notEqual(out[0], spec);
  const stroke = createInstanceFields(out[0]);
  assert.deepEqual(stroke.aPosSize, [10, 20, 20, 24], 'stroke copy at fill rect (same UV sampling)');
  closeArray(stroke.aColor, [0, 0, 0, 0], 0, 'stroke copy fill transparent (hollow band only)');
  assert.equal(stroke.aParams[3] & STROKE_BIT, STROKE_BIT, 'stroke copy carries the stroke');
  assert.equal(stroke.aExtra[0], 2, 'stroke copy width verbatim');
  closeArray(stroke.aBorderColor, [0, 1, 0, 1], 0, 'stroke copy color');
  const fill = createInstanceFields(out[1]);
  assert.equal(fill.aParams[3] & STROKE_BIT, STROKE_BIT, 'fill keeps its combined stroke encoding');
  closeArray(fill.aColor, [1, 1, 1, 1], 0, 'fill intact on the tail instance');

  // The dedicated helper agrees, and every emission path carries the pair.
  assert.equal(expandGlyphStrokeSpecs(spec).length, 2, 'expandGlyphStrokeSpecs splits');
  assert.equal(expandShadowSpecs(spec).length, 2, 'expandShadowSpecs splits');
  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, 2, 'RenderBatcher.push emits stroke copy + fill');
  assert.equal(fillIndex, 1, 'push returns the fill index after the stroke copy');
  const data = batcher.instances;
  assert.equal(Math.round(data[OFF_PARAMS + 3]) & STROKE_BIT, STROKE_BIT, 'instance 0: stroke copy');
  assert.equal(data[OFF_EXTRA], 2, 'instance 0: stroke width slot');
  closeArray(Array.from(data.subarray(OFF_COLOR, OFF_COLOR + 4)), [0, 0, 0, 0], 0, 'instance 0: hollow fill');
  assert.equal(Math.round(data[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]) & STROKE_BIT, STROKE_BIT, 'instance 1: fill');
  assert.equal(batcher.build().count, 2);
  assert.equal(batcher.build().drawCalls, 1, 'pair merges into one draw in order (same page/program)');

  const grouped = groupInstances([spec]);
  assert.equal(grouped.instanceCount, 2, 'groupInstances splits');
  assert.equal(grouped.batches.length, 1, 'pair merges into one draw');
  assert.equal(grouped.batches[0].count, 2);

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 3);
  assert.equal(writeInstanceWithTextStroke(target, 0, spec), 2, 'writeInstanceWithTextStroke splits');
  assert.equal(Math.round(target[OFF_PARAMS + 3]) & STROKE_BIT, STROKE_BIT, 'buffer instance 0: stroke copy');
  assert.equal(writeInstanceWithTextShadow(target, 0, spec), 2, 'combined writer splits identically');
});

test('M923 R2 stroke-only pass-throughs stay single identity (hollow/partial/no-stroke/shadow-coded/hostile)', () => {
  const hollow = glyphSpec({ color: [0, 0, 0, 0], textStroke: { width: 1.6, color: [1, 0, 0, 1] } });
  const hollowOut = expandGlyphTextShadowSpecs(hollow);
  assert.equal(hollowOut.length, 1, 'already-hollow fill: single instance paints only the band');
  assert.equal(hollowOut[0], hollow);
  const hollowFields = createInstanceFields(hollow);
  assert.equal(hollowFields.aParams[3] & STROKE_BIT, STROKE_BIT);
  closeArray(hollowFields.aColor, [0, 0, 0, 0], 0, 'hollow band-only paint preserved (M668)');

  const plain = glyphSpec();
  assert.equal(expandGlyphTextShadowSpecs(plain).length, 1, 'no stroke payload: pass-through');
  assert.equal(expandGlyphTextShadowSpecs(plain)[0], plain);

  for (const [name, extra] of [
    ['zero width', { textStroke: { width: 0, color: [1, 0, 0, 1] } }],
    ['alpha-0 stroke', { textStroke: { width: 2, color: [1, 0, 0, 0] } }],
    ['non-px width', { textStroke: { width: '2em', color: [1, 0, 0, 1] } }],
    ['shadow-coded spec', { textStroke: { width: 2, color: [1, 0, 0, 1] }, shadow: { blur: 2, spread: 0, offsetX: 1, offsetY: 1 } }],
    ['shadow-bit spec', { textStroke: { width: 2, color: [1, 0, 0, 1] }, flags: 1 }],
  ]) {
    const s = glyphSpec(extra);
    const o = expandGlyphTextShadowSpecs(s);
    assert.equal(o.length, 1, `${name}: pass-through`);
    assert.equal(o[0], s, `${name}: identity`);
  }

  // Partial fill (0 < alpha < 1) DOES split: full band beneath, translucent fill over.
  const partial = glyphSpec({ color: [1, 1, 1, 0.5], textStroke: { width: 2, color: [0, 1, 0, 1] } });
  const partialOut = expandGlyphTextShadowSpecs(partial);
  assert.equal(partialOut.length, 2, 'partial fill splits');
  closeArray(createInstanceFields(partialOut[0]).aColor, [0, 0, 0, 0], 0, 'partial: hollow stroke copy');
  closeArray(createInstanceFields(partialOut[1]).aColor, [1, 1, 1, 0.5], 0, 'partial: fill alpha preserved');

  // Hostile specs never throw and degrade to identity.
  const hostile = glyphSpec({ textStroke: { width: 2, color: [1, 0, 0, 1] } });
  Object.defineProperty(hostile, 'color', { get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => expandGlyphStrokeSpecs(hostile));
  assert.equal(expandGlyphStrokeSpecs(hostile).length, 1, 'throwing fill getter: identity');
  assert.doesNotThrow(() => expandGlyphTextShadowSpecs(null));
  assert.deepEqual(expandGlyphTextShadowSpecs(null), [null]);
  assert.deepEqual(expandGlyphStrokeSpecs(42), [42]);
});

test('M923 R2 gradient-through-glyph + stroke: stroke copy is hollow solid, fill keeps gradient (no double grad)', () => {
  const spec = glyphSpec({
    textStroke: { width: 2, color: [0, 1, 0, 1] },
    textGradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }] },
  });
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, 2, 'stroke-only gradient spec splits');
  assert.equal(out[1], spec, 'fill identity last');
  assert.equal(out[0].textGradient, undefined, 'stroke copy carries no textGradient payload');
  assert.equal(out[0].textGradientFrame, undefined, 'stroke copy carries no gradient frame');
  closeArray(out[0].color, [0, 0, 0, 0], 0, 'stroke copy hollow');

  const builder = new GradientTableBuilder();
  const strokeFields = createInstanceFields(out[0], builder);
  assert.equal(strokeFields.aParams[3] & STROKE_BIT, STROKE_BIT, 'stroke copy strokes');
  assert.equal(strokeFields.aParams[3] & 256, 0, 'stroke copy has NO gradient-fill bit (solid hollow band only)');
  closeArray(strokeFields.aColor, [0, 0, 0, 0], 0, 'stroke copy packed hollow');
  const gradBuilder = new GradientTableBuilder();
  const fillFields = createInstanceFields(out[1], gradBuilder);
  assert.equal(fillFields.aParams[3] & 256, 256, 'fill keeps GLYPH_GRADIENT_FILL (M820)');
  assert.equal(fillFields.aParams[3] & STROKE_BIT, STROKE_BIT, 'fill keeps combined stroke encoding');
  assert.equal(fillFields.aExtra[0], 2, 'fill stroke width intact');
});

test('M923 stroke-before-fill: hollow title spec (transparent fill) + shadow expands, stroke copy before fill', () => {
  // fruit-ninja .title-outline shape: color transparent, 2px stroke,
  // 38px blur shadow. This is the M918 fruit glow-loss shape.
  const spec = glyphSpec({
    color: [0, 0, 0, 0],
    textStroke: { width: 2, color: [243 / 255, 234 / 255, 216 / 255, 0.74] },
    textShadow: [{ x: 0, y: 0, blur: 38, color: [243 / 255, 234 / 255, 216 / 255, 0.1] }],
  });
  const out = expandGlyphTextShadowSpecs(spec);
  // 8 halo steps + sharp core (9) + stroke copy + fill = 11.
  assert.equal(out.length, 11, 'blur halo + stroke copy + fill (transparent fill no longer suppresses the shadow)');
  assert.equal(out[out.length - 1], spec, 'fill identity last');
  const strokeCopy = createInstanceFields(out[out.length - 2]);
  assert.equal(strokeCopy.aParams[3] & STROKE_BIT, STROKE_BIT, 'second-to-last is the stroke copy');
  assert.equal(strokeCopy.aExtra[0], 2);
  closeArray(strokeCopy.aColor, [0, 0, 0, 0], 0, 'hollow stroke copy');
  // Every halo ring precedes the stroke copy; ring alphas rise inward and
  // the sharp core carries the full layer alpha (fill alpha 0 does NOT
  // scale the shadow — Chrome paints it at layer alpha).
  const ringAlphas = out.slice(0, -2).map((s) => createInstanceFields(s).aColor[3]);
  assert.equal(ringAlphas.length, 9);
  for (let i = 1; i < ringAlphas.length; i += 1) {
    assert.ok(ringAlphas[i] > ringAlphas[i - 1], `halo alpha rises inward (${i})`);
  }
  assert.ok(Math.abs(ringAlphas[ringAlphas.length - 1] - 0.1) < 1e-9, 'core ring at full layer alpha');
  // The outermost ring is the largest rect (grown by the full blur).
  const outer = createInstanceFields(out[0]).aPosSize;
  assert.deepEqual(outer, [-28, -18, 96, 100], 'outermost halo grown by blur=38 around shifted rect');
});

// --- (3) text-shadow blur honored on every emission path ------------------

test('M923 shadow blur: stepped halo profile is bounded and gaussian-shaped', () => {
  assert.deepEqual(textShadowBlurSteps(0, 0.5), [{ grow: 0, alphaFactor: 0.5 }], 'blur 0: single sharp copy');
  assert.deepEqual(textShadowBlurSteps(4, 0.5), [{ grow: 4, alphaFactor: 0.5 }], 'blur <= 4: legacy single copy grown by blur');
  const r18 = textShadowBlurSteps(18, 0.3);
  assert.equal(r18.length, 6, 'blur 18: 5 steps + core');
  assert.equal(r18[0].grow, 18, 'outermost ring at full blur');
  assert.equal(r18[r18.length - 1].grow, 0, 'core last (paints over halos)');
  for (let i = 1; i < r18.length; i += 1) {
    assert.ok(r18[i].alphaFactor >= r18[i - 1].alphaFactor, 'alpha non-decreasing inward');
    assert.ok(r18[i].grow < r18[i - 1].grow, 'grow strictly decreasing inward');
  }
  assert.ok(Math.abs(r18[r18.length - 1].alphaFactor - 0.3) < 1e-9, 'core factor = layer alpha');
  const huge = textShadowBlurSteps(1e6, 1);
  assert.ok(huge.length <= MAX_TEXT_SHADOW_HALO_STEPS + 1, 'ring count bounded by MAX_TEXT_SHADOW_HALO_STEPS + core');
  assert.equal(huge[0].grow, MAX_TEXT_SHADOW_BLUR_PX, 'blur clamped to MAX_TEXT_SHADOW_BLUR_PX');
  assert.ok(huge.every((r) => Number.isFinite(r.grow) && Number.isFinite(r.alphaFactor)), 'all finite');
  for (const bad of [NaN, Infinity, -5, undefined, null, 'x']) {
    const rings = textShadowBlurSteps(bad, 0.5);
    assert.equal(rings.length, 1, `blur ${String(bad)}: single copy, never throws`);
    assert.ok(Number.isFinite(rings[0].grow));
  }
});

test('M923 shadow blur: every emission path expands layers (direct, batcher, group, combined writer, buffer writer)', () => {
  const layer = { x: 2, y: 3, blur: 18, color: [1, 0, 0, 0.3] };
  const spec = glyphSpec({ textShadow: [layer] });
  const expected = 1 + textShadowBlurSteps(18, 0.3).length;

  const direct = expandGlyphTextShadowSpecs(spec);
  assert.equal(direct.length, expected, 'expandGlyphTextShadowSpecs');
  assert.equal(direct[direct.length - 1], spec);
  closeArray(direct[0].rect, [10 + 2 - 18, 20 + 3 - 18, 20 + 36, 24 + 36], 0, 'outermost halo rect = offset shifted, grown by full blur');
  closeArray(direct[0].color.slice(0, 3), [1, 0, 0], 0, 'halo rgb = layer rgb');
  assert.ok(direct[0].color[3] < 0.3, 'outermost halo alpha attenuated');
  assert.ok(Math.abs(direct[direct.length - 2].color[3] - 0.3) < 1e-9, 'core alpha = layer alpha (opaque fill)');

  assert.equal(expandShadowSpecs(spec).length, expected, 'expandShadowSpecs (combined writer path)');
  assert.equal(expandShadowSpecs(spec)[expected - 1], spec);

  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(spec);
  assert.equal(batcher.instanceCount, expected, 'RenderBatcher.push');
  assert.equal(fillIndex, expected - 1, 'push returns the fill index after all halos');
  assert.equal(batcher.build().count, expected);

  const grouped = groupInstances([spec]);
  assert.equal(grouped.instanceCount, expected, 'groupInstances');
  assert.equal(grouped.batches.length, 1, 'halos merge into one draw');
  assert.equal(grouped.batches[0].count, expected);

  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * (expected + 1));
  const next = writeInstanceWithTextShadow(target, 0, spec);
  assert.equal(next, expected, 'writeInstanceWithTextShadow');
  assert.deepEqual(Array.from(target.subarray(OFF_POS, OFF_POS + 4)), [10 + 2 - 18, 20 + 3 - 18, 56, 60],
    'buffer instance 0 is the outermost halo');
});

test('M923 shadow strings: CSS forms parse; malformed strings never throw and drop only the bad layer', () => {
  assert.deepEqual(parseTextShadowString('none'), []);
  assert.deepEqual(parseTextShadowString(''), []);
  assert.deepEqual(parseTextShadowString('   '), []);
  assert.deepEqual(
    parseTextShadowString('0 0 18px rgba(255, 176, 58, .3)'),
    [{ x: 0, y: 0, blur: 18, color: [1, 176 / 255, 58 / 255, 0.3] }],
    'brick .lead glow (M918)',
  );
  assert.deepEqual(
    parseTextShadowString('0 0 28px rgba(255, 207, 92, .34), 0 4px 0 rgba(0, 0, 0, .24)'),
    [
      { x: 0, y: 0, blur: 28, color: [1, 207 / 255, 92 / 255, 0.34] },
      { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.24] },
    ],
    'multi-layer fruit title string splits on top-level commas only',
  );
  assert.deepEqual(
    parseTextShadowString('rgba(255, 0, 0, .5) 2px 3px 4px'),
    [{ x: 2, y: 3, blur: 4, color: [1, 0, 0, 0.5] }],
    'color-first form',
  );
  assert.deepEqual(
    parseTextShadowString('2px 2px red'),
    [{ x: 2, y: 2, blur: 0, color: [1, 0, 0, 1] }],
    'named color, blur defaults 0',
  );
  assert.deepEqual(
    parseTextShadowString('0 12px 42px rgba(0, 0, 0, .52)'),
    [{ x: 0, y: 12, blur: 42, color: [0, 0, 0, 0.52] }],
    'fruit .title-solid offset shadow',
  );
  // Object/tuple forms with string lengths parse as px.
  assert.deepEqual(
    normalizeTextShadowLayers([{ x: '0px', y: '12px', blur: '42px', color: 'rgba(0,0,0,.52)' }]),
    [{ x: 0, y: 12, blur: 42, color: [0, 0, 0, 0.52] }],
    'string lengths in object form',
  );
  assert.deepEqual(
    normalizeTextShadowLayers([['1px', '2px', '3px', 0, [0, 0, 1, 1]]]),
    [{ x: 1, y: 2, blur: 3, color: [0, 0, 1, 1] }],
    'string lengths in tuple form',
  );
  // Malformed inputs: drop the layer, never throw.
  const bad = [
    'none', '0 0 NaNpx red', 'NaN NaN', '0 0 -3px red', 'inset 0 0 5px red',
    '0 0 5px red blue', 'foo bar baz', '0', '12em 12em red', '0 0 999999px red',
    ',', ',,', '0 0 5px rgba(1,2,3', '0 0 5px hsl(120 50% 50% / 2)',
  ];
  for (const s of bad) {
    let out;
    assert.doesNotThrow(() => { out = normalizeTextShadowLayers(s); }, `no throw: ${JSON.stringify(s)}`);
    assert.ok(Array.isArray(out), `array for ${JSON.stringify(s)}`);
    for (const layer of out) {
      assert.ok(Number.isFinite(layer.x) && Number.isFinite(layer.y) && Number.isFinite(layer.blur),
        `finite geometry for ${JSON.stringify(s)}`);
      assert.ok(layer.blur >= 0 && layer.blur <= MAX_TEXT_SHADOW_BLUR_PX, 'blur bounded');
    }
  }
  assert.deepEqual(normalizeTextShadowLayers('0 0 NaNpx red'), [], 'NaN length drops the layer');
  assert.deepEqual(normalizeTextShadowLayers('inset 0 0 5px red'), [], 'inset is invalid for text-shadow');
  assert.deepEqual(normalizeTextShadowLayers('0 0 -3px red'), [], 'negative blur drops the layer');
  assert.deepEqual(normalizeTextShadowLayers('0'), [], 'single length is not a layer');
  // A bad layer does not poison its siblings.
  const mixed = parseTextShadowString('0 0 NaNpx red, 1px 2px 3px blue, inset 0 0 1px red');
  assert.equal(mixed.length, 1, 'only the valid sibling survives');
  assert.deepEqual(mixed[0], { x: 1, y: 2, blur: 3, color: [0, 0, 1, 1] });
  // Hostile non-string inputs to the normalizers never throw.
  const hostile = [42, true, Symbol('s'), { x: { valueOf() { throw new Error('boom'); } } }];
  for (const h of hostile) {
    assert.doesNotThrow(() => normalizeTextShadowLayers(h));
    assert.doesNotThrow(() => parseTextShadowString(h));
  }
  // A spec carrying the CSS string form expands through the batch paths.
  const fromString = expandGlyphTextShadowSpecs(glyphSpec({
    textShadow: '0 0 10px rgba(255, 176, 58, .3)',
  }));
  assert.ok(fromString.length > 2, 'string textShadow on a spec expands to halo + fill');
  assert.equal(fromString[fromString.length - 1].rect.length, 4);
});

test('M923 shadow offsets/colors: dx/dy exact, alpha premultiplied by fill alpha for visible fills', () => {
  const spec = glyphSpec({
    color: [1, 1, 1, 0.5],
    textShadow: [{ x: -4, y: 7, blur: 0, color: [0.2, 0.4, 0.6, 0.8] }],
  });
  const [copy] = expandGlyphTextShadowSpecs(spec);
  assert.deepEqual(copy.rect, [6, 27, 20, 24], 'rect shifted by (dx, dy) exactly');
  closeArray(copy.color, [0.2, 0.4, 0.6, 0.4], 1e-9, 'alpha = layer 0.8 * fill 0.5 (M700 contract)');
  closeArray(createInstanceFields(copy).aColor, [0.2, 0.4, 0.6, 0.4], 1e-9, 'packed copy color matches');
  // Zero-offset zero-blur layer still emits its copy (legacy behavior).
  const zero = expandGlyphTextShadowSpecs(glyphSpec({
    textShadow: [{ x: 0, y: 0, blur: 0, color: [1, 0, 0, 1] }],
  }));
  assert.equal(zero.length, 2, '0 0 0 layer emits one sharp copy + fill');
});

test('M923 R2 GLYPH spec carrying boxShadow + stroke ends in exactly one fill, stroke before fill', () => {
  // expandBoxShadowSpecs and expandGlyphTextShadowSpecs have disjoint kind
  // domains (BOX/LINEAR_GRAD/RADIAL_GRAD/CONIC vs GLYPH, M772 contract), so
  // a GLYPH spec carrying a stray boxShadow field expands on the glyph path
  // only: [hollow stroke copy, fill] with exactly one fill identity at tail.
  // A BOX spec carrying stroke fields likewise never splits into glyph copies.
  const spec = glyphSpec({
    boxShadow: [{ x: 1, y: 2, blur: 3, spread: 0, color: [0, 0, 0, 1] }],
    textStroke: { width: 2, color: [0, 1, 0, 1] },
  });
  const out = expandShadowSpecs(spec);
  assert.equal(out.length, 2, 'GLYPH path: hollow stroke copy + fill (boxShadow field ignored on GLYPH kind)');
  assert.equal(out[out.length - 1], spec, 'single fill identity at tail');
  assert.equal(out.filter((s) => s === spec).length, 1, 'fill appears exactly once');
  closeArray(createInstanceFields(out[0]).aColor, [0, 0, 0, 0], 0, 'first element is the hollow stroke copy');
  assert.equal(createInstanceFields(out[0]).aParams[3] & STROKE_BIT, STROKE_BIT);
  assert.equal(createInstanceFields(out[0]).aParams[3] & 1, 0, 'stroke copy carries no box-shadow bit');

  const boxSpec = {
    kind: RENDER_KIND.BOX,
    rect: [0, 0, 40, 30],
    color: [1, 0, 0, 1],
    textStroke: { width: 2, color: [0, 1, 0, 1] },
    boxShadow: [{ x: 1, y: 2, blur: 3, spread: 0, color: [0, 0, 0, 1] }],
  };
  const boxOut = expandShadowSpecs(boxSpec);
  assert.equal(boxOut.length, 2, 'BOX path: box-shadow copy + fill, no glyph stroke split');
  assert.equal(boxOut[boxOut.length - 1], boxSpec, 'BOX fill identity last');
  assert.equal(createInstanceFields(boxOut[0]).aParams[3] & 1, 1, 'BOX first instance is the outer shadow');
});

test('M923 R2 P2-1 upstream record: plain grouped side-table threads textShadow, box-extras alone does not (air-runtime owns the fix)', () => {
  // rev-m923-rc07 P2-1 follow-up evidence, pinned inside air-render scope:
  // the grouped side-table link DOES carry textShadow for plain-object
  // styles (probe), while resolver box extras alone are dropped by
  // air-runtime normalizeStyle (textShadowRef []). The packed-record path
  // (normalizeStyleRecord) is the remaining untraced link owned by
  // air-runtime; see tower finding wfix-m923-0irh. These assertions lock
  // the *current* upstream contract so the follow-up fix flips exactly
  // the extras case (and must update this test when it lands).
  const layers = [{ x: 0, y: 0, blur: 38, color: [1, 0, 0, 0.5] }];
  const grouped = normalizeStyle(
    { shadowRef: 7 },
    { shadows: { 7: { boxShadow: [], textShadow: layers } } },
    null,
  );
  assert.deepEqual(grouped.textShadowRef, layers, 'grouped side-table textShadow reaches textShadowRef (plain path)');
  const fromExtras = normalizeStyle({}, null, { textShadow: layers });
  assert.deepEqual(fromExtras.textShadowRef, [], 'box-extras textShadow alone is dropped upstream today (P2-1 gap)');
  const rawStyle = normalizeStyle({ textShadow: layers }, null, null);
  assert.deepEqual(rawStyle.textShadowRef, layers, 'raw style textShadow field reaches textShadowRef');
});

test('M923 transparent fill carve-out: invisible un-stroked glyph stays identity (M700 contract)', () => {
  const invisible = glyphSpec({
    color: [1, 1, 1, 0],
    textShadow: [{ x: 1, y: 1, blur: 0, color: [0, 0, 0, 1] }],
  });
  const out = expandGlyphTextShadowSpecs(invisible);
  assert.equal(out.length, 1, 'no stroke payload: pass-through preserved');
  assert.equal(out[0], invisible);
  // ...but the same spec WITH a paintable stroke expands (hollow title).
  const hollow = glyphSpec({
    color: [1, 1, 1, 0],
    textStroke: { width: 2, color: [1, 0, 0, 1] },
    textShadow: [{ x: 1, y: 1, blur: 0, color: [0, 0, 0, 1] }],
  });
  const expanded = expandGlyphTextShadowSpecs(hollow);
  assert.equal(expanded.length, 3, 'shadow + stroke copy + fill');
  assert.equal(expanded[2], hollow);
});
