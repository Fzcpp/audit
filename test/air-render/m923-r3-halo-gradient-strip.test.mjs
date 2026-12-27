import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GradientTableBuilder,
  MAX_TEXT_SHADOW_HALO_STEPS,
  RenderBatcher,
  createInstanceFields,
  expandGlyphStrokeSpecs,
  expandGlyphTextShadowSpecs,
  expandShadowSpecs,
  groupInstances,
  normalizeTextShadowLayers,
  writeInstanceWithBoxShadow,
  writeInstanceWithFormControl,
  writeInstanceWithOutline,
  writeInstanceWithTextShadow,
  writeInstanceWithTextStroke,
} from '../../src/air-render/batch.mjs';
import { WebGL2InstancedRenderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { INSTANCE_FLAGS } from '../../src/air-render/shaders.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const OFF_POS = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const OFF_RADIUS = INSTANCE_ATTRIBS.find((a) => a.name === 'aRadius').offsetFloats;

const GRADIENT_MASK = INSTANCE_FLAGS.GLYPH_GRADIENT_FILL | INSTANCE_FLAGS.GRADIENT_REPEAT;

function closeArray(actual, expected, eps = 1e-5, msg) {
  assert.ok(actual && typeof actual.length === 'number', msg || 'expected array-like');
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

const GRADIENT = {
  kind: 'linear',
  angle: 90,
  stops: [
    { offset: 0, color: [1, 0.2, 0.3, 1] },
    { offset: 1, color: [0.2, 0.4, 1, 1] },
  ],
};

function gradientShadowSpec(extra = {}) {
  return {
    kind: RENDER_KIND.GLYPH,
    role: 'glyph',
    rect: [100, 50, 120, 60],
    extra: [0, 0, 0, 0],
    color: [0.8, 0.3, 0.4, 0.9],
    opacity: 1,
    texturePage: 0,
    uvRect: [0, 0, 0.5, 0.5],
    textGradient: GRADIENT,
    textGradientFrame: { x: 100, y: 50, w: 120, h: 60 },
    textShadow: '0 0 18px rgba(255, 176, 58, 0.3)',
    ...extra,
  };
}

function assertHaloPacking(spec, countInstances, instances, label) {
  const halos = countInstances - 1;
  assert.ok(halos >= 2, `${label}: expected multiple halo copies + fill, got ${countInstances}`);
  assert.ok(halos <= MAX_TEXT_SHADOW_HALO_STEPS + 1, `${label}: halo count bounded (${halos})`);
  const gradTableBuilder = new GradientTableBuilder();
  const expanded = expandShadowSpecs(spec);
  assert.equal(expanded.length, countInstances, `${label}: expanded spec count matches packed count`);
  for (let i = 0; i < halos; i += 1) {
    const base = i * INSTANCE_STRIDE_FLOATS;
    const flags = Math.round(instances[base + OFF_PARAMS + 3]);
    const aColor = Array.from(instances.subarray(base + OFF_COLOR, base + OFF_COLOR + 4));
    const aRadius = Array.from(instances.subarray(base + OFF_RADIUS, base + OFF_RADIUS + 4));
    const aExtra = Array.from(instances.subarray(base + OFF_EXTRA, base + OFF_EXTRA + 4));
    assert.equal(flags & GRADIENT_MASK, 0, `${label} halo ${i}: GLYPH_GRADIENT_FILL and GRADIENT_REPEAT cleared`);
    assert.equal(flags & INSTANCE_FLAGS.GLYPH_STROKE, 0, `${label} halo ${i}: no stroke bit`);
    closeArray(aColor, expanded[i].color, 1e-5, `${label} halo ${i}: packed aColor is halo shadow color, not gradient geometry`);
    closeArray(aRadius, [0, 0, 0, 0], 0, `${label} halo ${i}: aRadius not carrying gradient stop base/count`);
    closeArray(aExtra, [0, 0, 0, 0], 0, `${label} halo ${i}: aExtra clean`);
  }
  const fillBase = halos * INSTANCE_STRIDE_FLOATS;
  const fillFlags = Math.round(instances[fillBase + OFF_PARAMS + 3]);
  assert.notEqual(fillFlags & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0,
    `${label}: fill instance still paints with GLYPH_GRADIENT_FILL`);
  return { fillFlags };
}

test('M923 R3 P2-2: halo copies strip textGradient/textGradientFrame and pack shadow RGBA (groupInstances + GradientTableBuilder)', () => {
  const spec = gradientShadowSpec();
  const grad = new GradientTableBuilder();
  const fields = createInstanceFields(spec, grad);
  assert.notEqual(fields.aParams[3] & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0, 'source spec packs as gradient fill');

  const grouped = groupInstances([spec], 1);
  assertHaloPacking(spec, grouped.instanceCount, grouped.instances, 'groupInstances');

  const result = groupInstances([spec], 1, { gradientTableBuilder: new GradientTableBuilder() });
  assertHaloPacking(spec, result.instanceCount, result.instances, 'groupInstances shared builder');

  // Explicit plan shape without textGradientFrame (falls back to glyph rect).
  const noFrame = gradientShadowSpec({ textGradientFrame: undefined });
  delete noFrame.textGradientFrame;
  const r2 = groupInstances([noFrame], 1);
  assertHaloPacking(noFrame, r2.instanceCount, r2.instances, 'no textGradientFrame');

  // Repeating gradient also drops GRADIENT_REPEAT on halo copies.
  const rep = gradientShadowSpec({
    textGradient: { ...GRADIENT, repeating: true },
  });
  const r3 = groupInstances([rep], 1);
  assertHaloPacking(rep, r3.instanceCount, r3.instances, 'repeating gradient');
});

test('M923 R3 P2-2: legacy blur<=4 single copy also packs as solid colored shadow, not gradient', () => {
  const spec = gradientShadowSpec({ textShadow: [{ x: 5, y: -3, blur: 4, color: [0.1, 0.5, 0.9, 0.8] }] });
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, 2, 'legacy blur=4 emits one sharp copy + fill');
  assert.equal(out[1], spec, 'fill identity last');
  assert.ok(!('textGradient' in out[0]) && !('textGradientFrame' in out[0]), 'legacy copy has no gradient fields');
  const f = createInstanceFields(out[0], new GradientTableBuilder());
  assert.equal(f.aParams[3] & GRADIENT_MASK, 0, 'legacy copy has no gradient flags');
  closeArray(f.aColor, [0.1, 0.5, 0.9, 0.8 * 0.9], 1e-9, 'legacy copy aColor is shadow RGBA');
  closeArray(out[0].rect, [100 + 5 - 4, 50 - 3 - 4, 120 + 8, 60 + 8], 0, 'legacy copy rect grown by blur 4 and shifted by (5,-3)');
  assert.ok(Math.abs(out[0].rect[0] - (100 + 5 - 4)) < 1e-9);
  assert.ok(Math.abs(out[0].rect[1] - (50 - 3 - 4)) < 1e-9);

  const grouped = groupInstances([spec], 1);
  assert.equal(grouped.instanceCount, 2);
  const flags0 = Math.round(grouped.instances[OFF_PARAMS + 3]);
  assert.equal(flags0 & GRADIENT_MASK, 0);
  closeArray(grouped.instances.subarray(OFF_COLOR, OFF_COLOR + 4), [0.1, 0.5, 0.9, 0.8 * 0.9], 1e-5);
  const flagsFill = Math.round(grouped.instances[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]);
  assert.notEqual(flagsFill & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0, 'fill keeps gradient');
});

test('M923 R3 P2-2: nested fields carriers, prepacked flags/aParams, and explicit stopBase all stripped on halos', () => {
  const spec = {
    kind: RENDER_KIND.GLYPH,
    rect: [10, 20, 30, 40],
    fields: {
      flags: INSTANCE_FLAGS.GLYPH_GRADIENT_FILL | INSTANCE_FLAGS.GLYPH_STROKE | INSTANCE_FLAGS.GRADIENT_REPEAT,
      textGradient: GRADIENT,
      textGradientFrame: [0, 0, 200, 100],
      glyphGradientStopBase: 7,
      glyphGradientStopCount: 2,
      aRadius: [7, 2, 0, 0],
      aParams: [RENDER_KIND.GLYPH, 0, -1, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL | INSTANCE_FLAGS.GRADIENT_REPEAT],
    },
    textGradient: GRADIENT,
    textGradientFrame: [0, 0, 200, 100],
    glyphGradientStopBase: 7,
    glyphGradientStopCount: 2,
    flags: INSTANCE_FLAGS.GLYPH_GRADIENT_FILL | INSTANCE_FLAGS.GRADIENT_REPEAT,
    aParams: [RENDER_KIND.GLYPH, 0, -1, INSTANCE_FLAGS.GLYPH_GRADIENT_FILL | INSTANCE_FLAGS.GRADIENT_REPEAT],
    aRadius: [7, 2, 0, 0],
    textShadow: [{ x: 0, y: 0, blur: 0, color: [0.2, 0.6, 0.4, 0.75] }],
  };
  const out = expandGlyphTextShadowSpecs(spec);
  assert.equal(out.length, 2, 'one sharp halo + fill');
  assertHaloCopyShape(out[0], [0.2, 0.6, 0.4, 0.75], 'sharp halo with prepacked carriers');
  const blurred = expandGlyphTextShadowSpecs({ ...spec, textShadow: '0 0 30px rgba(50, 150, 100, 0.75)' })[0];
  assertHaloCopyShape(blurred, blurred.color, 'blurred halo with prepacked carriers');

  function assertHaloCopyShape(halo, expectedColor, label) {
    assert.ok(!('textGradient' in halo) && !('textGradientFrame' in halo));
    assert.ok(!('textGradient' in halo.fields) && !('textGradientFrame' in halo.fields));
    const f = createInstanceFields(halo, new GradientTableBuilder());
    assert.equal(f.aParams[3] & GRADIENT_MASK, 0, `${label}: packed flags clear gradient bits`);
    closeArray(f.aColor, expectedColor, 1e-9, `${label}: packed aColor is halo color`);
  }
});

test('M923 R3 P2-2: all batch/writer paths and renderer repack pack halo copies without gradient flags', () => {
  const spec = gradientShadowSpec({
    textStroke: { width: 2, color: [0.1, 0.2, 0.3, 1] },
  });
  // With stroke: [halos..., hollow stroke, fill]; without stroke: [halos..., fill].
  const expanded = expandShadowSpecs(spec);
  const haloCount = expanded.length - 2;
  assert.ok(haloCount >= 2, 'stroke + shadow expands into multiple halos + stroke copy + fill');

  const assertBuffer = (label, buf, total, expectedHalos, strokeExpected) => {
    assert.equal(total, expanded.length, `${label}: instance count`);
    for (let i = 0; i < expectedHalos; i += 1) {
      const base = i * INSTANCE_STRIDE_FLOATS;
      const flags = Math.round(buf[base + OFF_PARAMS + 3]);
      assert.equal(flags & (GRADIENT_MASK | INSTANCE_FLAGS.GLYPH_STROKE), 0,
        `${label} halo ${i}: no gradient or stroke bits`);
      closeArray(Array.from(buf.subarray(base + OFF_COLOR, base + OFF_COLOR + 4)), expanded[i].color, 1e-5,
        `${label} halo ${i}: aColor is halo color`);
    }
    const fillBase = (total - 1) * INSTANCE_STRIDE_FLOATS;
    assert.notEqual(Math.round(buf[fillBase + OFF_PARAMS + 3]) & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0,
      `${label}: tail fill keeps gradient fill`);
    if (strokeExpected) {
      const strokeBase = (total - 2) * INSTANCE_STRIDE_FLOATS;
      assert.notEqual(Math.round(buf[strokeBase + OFF_PARAMS + 3]) & INSTANCE_FLAGS.GLYPH_STROKE, 0,
        `${label}: stroke copy sits between halos and fill`);
      assert.equal(Math.round(buf[strokeBase + OFF_PARAMS + 3]) & GRADIENT_MASK, 0,
        `${label}: hollow stroke copy also strips gradient flags`);
    }
  };

  const b1 = new RenderBatcher();
  b1.push(spec);
  assertBuffer('RenderBatcher.push', b1.data, b1.count, haloCount, true);
  const b2 = new RenderBatcher();
  b2.batch([spec], 1);
  assertBuffer('RenderBatcher.batch', b2.data, b2.count, haloCount, true);
  const g = groupInstances([spec], 1);
  assertBuffer('groupInstances', g.instances, g.instanceCount, haloCount, true);

  for (const [name, fn] of [
    ['writeInstanceWithTextShadow', writeInstanceWithTextShadow],
    ['writeInstanceWithBoxShadow', writeInstanceWithBoxShadow],
    ['writeInstanceWithOutline', writeInstanceWithOutline],
    ['writeInstanceWithFormControl', writeInstanceWithFormControl],
    ['writeInstanceWithTextStroke', writeInstanceWithTextStroke],
  ]) {
    const buf = new Float32Array(64 * INSTANCE_STRIDE_FLOATS);
    const next = fn(buf, 0, spec, new GradientTableBuilder());
    assertBuffer(name, buf, next, haloCount, true);
  }

  // Renderer legacy-plan repack path via planItemRequiresCanonicalization trigger.
  const gl = createMockGL2();
  const renderer = new WebGL2InstancedRenderer({ gl, width: 800, height: 600, dpr: 1 });
  const repacked = renderer._repackLegacyPlanItems([spec], undefined, undefined);
  assertBuffer('renderer._repackLegacyPlanItems', repacked.data, repacked.instanceCount, haloCount, true);

  // Stroke-only gradient text: hollow stroke copy also has GLYPH_GRADIENT_FILL === 0 and fill keeps it.
  const strokeOnly = gradientShadowSpec({ textStroke: { width: 3, color: [0, 0, 0, 1] }, textShadow: undefined });
  delete strokeOnly.textShadow;
  const sOut = expandGlyphStrokeSpecs(strokeOnly);
  assert.equal(sOut.length, 2);
  const sg = groupInstances([strokeOnly], 1);
  assert.equal(sg.instanceCount, 2);
  assert.equal(Math.round(sg.instances[OFF_PARAMS + 3]) & (GRADIENT_MASK | INSTANCE_FLAGS.GLYPH_STROKE), INSTANCE_FLAGS.GLYPH_STROKE);
  assert.notEqual(Math.round(sg.instances[INSTANCE_STRIDE_FLOATS + OFF_PARAMS + 3]) & INSTANCE_FLAGS.GLYPH_GRADIENT_FILL, 0);
});

test('M923 R3 hygiene: normalizeTextShadowLayers never throws on throwing Symbol.iterator or list Proxy', () => {
  const badIter = [];
  Object.defineProperty(badIter, Symbol.iterator, {
    value() { throw new Error('hostile iterator'); },
  });
  assert.doesNotThrow(() => normalizeTextShadowLayers(badIter));
  assert.deepEqual(normalizeTextShadowLayers(badIter), []);

  const partialThenThrow = {
    length: 2,
    0: { x: 1, y: 2, blur: 0, color: [1, 0, 0, 1] },
    [Symbol.iterator]() {
      let done = false;
      return {
        next() {
          if (!done) { done = true; return { value: this0(), done: false }; }
          throw new Error('iterator blew up mid-way');
        },
      };
      function this0() { return { x: 1, y: 2, blur: 0, color: [1, 0, 0, 1] }; }
    },
  };
  // Array.isArray is false for plain iterable objects -> treated as single object layer or [] without throwing.
  assert.doesNotThrow(() => normalizeTextShadowLayers(partialThenThrow));

  const realArrThrowIter = [{ x: 3, y: 4, blur: 2, color: [0, 1, 0, 0.5] }];
  realArrThrowIter[Symbol.iterator] = function* hostileGen() {
    yield { x: 3, y: 4, blur: 2, color: [0, 1, 0, 0.5] };
    throw new Error('second step throws');
  };
  let out;
  assert.doesNotThrow(() => { out = normalizeTextShadowLayers(realArrThrowIter); });
  assert.equal(out.length, 1, 'layers collected before iterator throw are preserved');
  closeArray(out[0].color, [0, 1, 0, 0.5], 0);
  assert.equal(out[0].x, 3);

  // Array whose length getter (typed-array-like path) or raw[0] getter throws.
  const hostileProxy = new Proxy([{ x: 0, y: 0, blur: 0, color: [1, 1, 1, 1] }], {
    get(target, prop) {
      if (prop === 'length' || prop === '0' || prop === Symbol.iterator) throw new Error('proxy trap');
      return Reflect.get(target, prop);
    },
  });
  assert.doesNotThrow(() => normalizeTextShadowLayers(hostileProxy));
  assert.deepEqual(normalizeTextShadowLayers(hostileProxy), []);
});
