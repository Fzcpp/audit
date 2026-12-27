import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RenderBatcher,
  createInstanceFields,
  expandGlyphTextShadowSpecs,
  groupInstances,
  normalizeStops,
  normalizeTextShadowLayers,
  parseColor,
  writeInstanceWithTextShadow,
} from '../../src/air-render/batch.mjs';
import { parseColor as parseAirStyleColor } from '../../src/air-style/values.mjs';
import { parseColor as parseFieldMapperColor } from '../../src/field-mapper/values.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_POS = INSTANCE_ATTRIBS.find((a) => a.name === 'aPosSize').offsetFloats;
const OFF_COLOR = INSTANCE_ATTRIBS.find((a) => a.name === 'aColor').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

const MODERN_COLORS = [
  'hsl(120 50% 50%)',
  'hsl(120,50%,50%)',
  'hsla(120,50%,50%,0.5)',
  'hsl(-30deg 100% 50%)',
  'hsl(0.5turn 50% 50% / 25%)',
  'lab(50% 20 -30)',
  'lab(50% 20 -30 / 50%)',
  'lab(100% 0 0)',
  'lab(0% 0 0)',
  'lch(50% 30 120)',
  'oklch(0.5 0.1 180)',
  'oklch(50% 0.1 180deg / 0.5)',
  'oklab(0.5 0.1 -0.1)',
  'oklab(1 0 0)',
  'hwb(120 20% 30%)',
  'hwb(0 60% 60%)',
  'color(srgb 1 0 0.5)',
  'color(srgb 100% 0% 50% / 50%)',
  'oklch(none none none)',
];

// Post-M725 parity set (Refs: M761): field-mapper now matches air-style on
// the whole MODERN_COLORS matrix, `hsl(none …)` included — `none` resolves
// to initial values (hue 0, s/l 0%, alpha 1) in space/slash and comma syntax,
// and legacy comma hsl()/hsla() are aliases (3 components, or 4 with alpha).
// No field-mapper divergence remains in this set; the M725 suite
// (test/field-mapper/m725-hsl-color-forms.test.mjs) pins the wider matrix.

test('M700 air-render parseColor: hsl/lab/oklch family matches air-style parity', () => {
  for (const css of MODERN_COLORS) {
    const expected = parseAirStyleColor(css);
    assert.ok(expected, `air-style parses ${css}`);
    closeArray(parseColor(css), [expected.r, expected.g, expected.b, expected.a], 1e-9, css);
  }
});

test('M700 field-mapper parseColor: hsl/lab/oklch family matches air-style parity', () => {
  for (const css of MODERN_COLORS) {
    const expected = parseAirStyleColor(css);
    assert.ok(expected, `air-style parses ${css}`);
    closeArray(parseFieldMapperColor(css, { label: css }), [expected.r, expected.g, expected.b, expected.a], 1e-9, css);
  }
  // Post-M725 (Refs: M761): the former `hsl(none …)` divergence is closed —
  // field-mapper resolves `none` to initial values at parity with air-style
  // in space/slash and comma syntax, and comma hsl()/hsla() take an optional
  // 4th alpha component under either name.
  const noneParity = [
    'hsl(none none none)',
    'hsl(none 100% 25%)',
    'hsl(120 none 25%)',
    'hsl(120 100% 25% / none)',
    'hsl(none,100%,25%)',
    'hsla(none,none,none,none)',
    'hsl(120,100%,25%,0.5)',
    'hsla(120,100%,25%)',
    'color(srgb none none none)',
  ];
  for (const css of noneParity) {
    const expected = parseAirStyleColor(css);
    assert.ok(expected, `air-style parses ${css}`);
    closeArray(parseFieldMapperColor(css, { label: css }), [expected.r, expected.g, expected.b, expected.a], 1e-9, css);
  }
});

test('M700 parseColor malformed modern forms throw (per-module contracts preserved)', () => {
  const bad = [
    'hsl(120)',
    'hsl(120 50 50)',
    'oklch(0.5 0.1)',
    'lab(50% 20)',
    'hwb(120,20%,30%)',
    'lab(50%,20,-30)',
    'color(display-p3 1 0 0)',
    'color(srgb 1 0)',
  ];
  for (const css of bad) {
    assert.throws(() => parseColor(css), RangeError, `air-render rejects ${css}`);
    assert.throws(() => parseFieldMapperColor(css, { label: css }), RangeError, `field-mapper rejects ${css}`);
  }
  // Non-color strings keep the historical TypeError in air-render.
  assert.throws(() => parseColor('not-a-color'), TypeError);
  assert.throws(() => parseColor(42), TypeError);
});

test('M700 gradient stops accept modern colors through normalizeStops', () => {
  const stops = normalizeStops([
    { color: 'hsl(120 50% 50%)', pos: 0 },
    { color: 'oklch(0.5 0.1 180)', pos: 0.5 },
    { color: 'lab(50% 20 -30)', pos: 1 },
  ]);
  const hsl = parseAirStyleColor('hsl(120 50% 50%)');
  closeArray(stops[0].color, [hsl.r, hsl.g, hsl.b, hsl.a]);
  assert.equal(stops[1].color.length, 4);
  assert.throws(() => normalizeStops([{ color: 'oklch(0.5)', pos: 0 }]), RangeError);
});

test('M700 normalizeTextShadowLayers: shapes, drops, and hostile input', () => {
  assert.deepEqual(normalizeTextShadowLayers(null), []);
  assert.deepEqual(normalizeTextShadowLayers(undefined), []);
  // M923: CSS shadow strings now parse (previously "strings are not layer
  // lists here"); a bare color word with no lengths still yields no layers.
  assert.deepEqual(
    normalizeTextShadowLayers('2px 2px red'),
    [{ x: 2, y: 2, blur: 0, color: [1, 0, 0, 1] }],
    'M923: CSS string form parses (offsets + named color)',
  );
  assert.deepEqual(normalizeTextShadowLayers('red'), [], 'bare color word is not a layer');
  assert.deepEqual(normalizeTextShadowLayers('none'), [], 'none yields no layers');
  assert.deepEqual(
    normalizeTextShadowLayers([{ x: 2, y: 3, blur: 4, color: [1, 0, 0, 0.5] }]),
    [{ x: 2, y: 3, blur: 4, color: [1, 0, 0, 0.5] }],
  );
  assert.deepEqual(
    normalizeTextShadowLayers([{ offsetX: 2, offsetY: 3, blur: -5, spread: 9, inset: true, color: { r: 0, g: 1, b: 0, a: 1 } }]),
    [{ x: 2, y: 3, blur: 0, color: [0, 1, 0, 1] }],
    'spread/inset dropped, negative blur clamped',
  );
  assert.deepEqual(
    normalizeTextShadowLayers([{ x: 1, y: 1, blur: 0, color: 'hsl(120 50% 50%)' }]),
    [{ x: 1, y: 1, blur: 0, color: [0.25, 0.75, 0.25, 1] }],
    'string colors parse through parseColor',
  );
  assert.deepEqual(normalizeTextShadowLayers([[2, 3, 4, 0, [0, 0, 1, 1]]]), [{ x: 2, y: 3, blur: 4, color: [0, 0, 1, 1] }]);
  assert.deepEqual(normalizeTextShadowLayers([2, 3, 4, 0, [0, 0, 1, 1]]), [{ x: 2, y: 3, blur: 4, color: [0, 0, 1, 1] }]);
  // Fully transparent layer drops; missing color defaults opaque black.
  assert.deepEqual(normalizeTextShadowLayers([{ x: 1, y: 1, blur: 0, color: [1, 0, 0, 0] }]), []);
  assert.deepEqual(normalizeTextShadowLayers([{ x: 1, y: 1, blur: 0 }]), [{ x: 1, y: 1, blur: 0, color: [0, 0, 0, 1] }]);
  // Non-finite geometry drops the layer, keeps the rest.
  assert.equal(normalizeTextShadowLayers([
    { x: NaN, y: 1, blur: 0, color: [1, 0, 0, 1] },
    { x: 5, y: 5, blur: 1, color: [0, 1, 0, 1] },
  ]).length, 1);
});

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

test('M700 expandGlyphTextShadowSpecs: copies precede fill in reverse layer order', () => {
  const spec = glyphSpec({
    textShadow: [
      { x: 2, y: 0, blur: 0, color: [1, 0, 0, 1] },
      { x: 0, y: 4, blur: 2, color: [0, 0, 1, 0.5] },
    ],
    textStroke: { width: 3, color: [0, 1, 0, 1] },
  });
  const out = expandGlyphTextShadowSpecs(spec);
  // M923: the paintable stroke adds a hollow stroke-under-fill copy
  // between the shadow copies and the fill.
  assert.equal(out.length, 4, '2 shadow copies + M923 stroke copy + fill');
  assert.equal(out[3], spec, 'fill spec identity preserved last');
  // CSS paints first-listed shadow on top => emitted first is the LAST layer.
  closeArray(out[0].rect, [8, 22, 24, 28], 0, 'blurred layer rect: shifted by (0,4), grown by blur=2 on every side');
  closeArray(out[0].color, [0, 0, 1, 0.5]);
  closeArray(out[1].rect, [12, 20, 20, 24], 0, 'sharp layer rect: shifted by x=2 only');
  closeArray(out[1].color, [1, 0, 0, 1]);
  // Copies carry no stroke/shadow payload and share the fill UVs/flags path.
  for (const copy of out.slice(0, 2)) {
    assert.equal(copy.textStroke, undefined);
    assert.equal(copy.textShadow, undefined);
    assert.deepEqual(copy.uvRect, spec.uvRect);
    assert.equal(copy.kind, RENDER_KIND.GLYPH);
  }
  // M923 stroke copy: hollow (transparent fill), same rect as the fill,
  // carries the full stroke encoding so createInstanceFields packs it as
  // a stroke instance beneath the real fill.
  const strokeFields = createInstanceFields(out[2]);
  closeArray(strokeFields.aPosSize, spec.rect, 0, 'stroke copy rect = fill rect');
  closeArray(strokeFields.aColor, [0, 0, 0, 0], 0, 'stroke copy fill is transparent (hollow)');
  assert.equal(strokeFields.aParams[3] & 64, 64, 'stroke copy carries GLYPH_STROKE');
  assert.equal(strokeFields.aExtra[0], 3, 'stroke copy width = spec width');
  closeArray(strokeFields.aBorderColor, [0, 1, 0, 1], 0, 'stroke copy border = stroke color');
  // Fill keeps its stroke spec.
  assert.deepEqual(out[3].textStroke, spec.textStroke);
});

test('M700 expandGlyphTextShadowSpecs: pass-through cases stay identity', () => {
  const plain = glyphSpec();
  assert.equal(expandGlyphTextShadowSpecs(plain)[0], plain);
  const box = { kind: RENDER_KIND.BOX, rect: [0, 0, 10, 10], color: [1, 0, 0, 1], textShadow: [{ x: 1, y: 1, blur: 1, color: [0, 0, 0, 1] }] };
  assert.equal(expandGlyphTextShadowSpecs(box)[0], box, 'non-GLYPH untouched');
  const withBoxShadow = glyphSpec({
    shadow: { blur: 2, spread: 0, offsetX: 1, offsetY: 1 },
    textShadow: [{ x: 1, y: 1, blur: 0, color: [0, 0, 0, 1] }],
  });
  assert.equal(expandGlyphTextShadowSpecs(withBoxShadow)[0], withBoxShadow, 'box-shadow spec untouched');
  const transparentFill = glyphSpec({ color: [1, 1, 1, 0], textShadow: [{ x: 1, y: 1, blur: 0, color: [0, 0, 0, 1] }] });
  assert.equal(expandGlyphTextShadowSpecs(transparentFill)[0], transparentFill, 'transparent fill untouched');
  assert.deepEqual(expandGlyphTextShadowSpecs(null), [null]);
  assert.deepEqual(expandGlyphTextShadowSpecs(42), [42]);
});

test('M700 writeInstanceWithTextShadow: copies land before fill in the buffer', () => {
  const target = new Float32Array(INSTANCE_STRIDE_FLOATS * 4);
  const spec = glyphSpec({
    textShadow: [{ x: 3, y: 0, blur: 0, color: [1, 0, 0, 1] }],
  });
  const written = [];
  const next = writeInstanceWithTextShadow(target, 0, spec, undefined, (item, index) => written.push(index));
  assert.equal(next, 2);
  assert.deepEqual(written, [0, 1]);
  closeArray(Array.from(target.subarray(OFF_POS, OFF_POS + 4)), [13, 20, 20, 24], 0, 'shadow copy shifted');
  closeArray(Array.from(target.subarray(OFF_COLOR, OFF_COLOR + 4)), [1, 0, 0, 1]);
  closeArray(Array.from(target.subarray(INSTANCE_STRIDE_FLOATS + OFF_POS, INSTANCE_STRIDE_FLOATS + OFF_POS + 4)), [10, 20, 20, 24], 0, 'fill unshifted');
  closeArray(Array.from(target.subarray(INSTANCE_STRIDE_FLOATS + OFF_COLOR, INSTANCE_STRIDE_FLOATS + OFF_COLOR + 4)), [1, 1, 1, 1]);
  assert.equal(Math.round(target[OFF_PARAMS]), RENDER_KIND.GLYPH);
  assert.equal(Math.round(target[INSTANCE_STRIDE_FLOATS + OFF_PARAMS]), RENDER_KIND.GLYPH);
});

test('M700 RenderBatcher.push expands text-shadow copies; fill index returned', () => {
  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(glyphSpec({
    textShadow: [
      { x: 1, y: 0, blur: 0, color: [1, 0, 0, 1] },
      { x: 0, y: 1, blur: 0, color: [0, 0, 1, 1] },
    ],
  }));
  assert.equal(batcher.instanceCount, 3);
  assert.equal(fillIndex, 2, 'returned index is the fill (copies precede it)');
  const data = batcher.instances;
  closeArray(Array.from(data.subarray(OFF_POS, OFF_POS + 4)), [10, 21, 20, 24], 0, 'copy for last layer first');
  closeArray(Array.from(data.subarray(OFF_COLOR, OFF_COLOR + 4)), [0, 0, 1, 1]);
  closeArray(Array.from(data.subarray(INSTANCE_STRIDE_FLOATS + OFF_POS, INSTANCE_STRIDE_FLOATS + OFF_POS + 4)), [11, 20, 20, 24], 0);
  closeArray(Array.from(data.subarray(2 * INSTANCE_STRIDE_FLOATS + OFF_POS, 2 * INSTANCE_STRIDE_FLOATS + OFF_POS + 4)), [10, 20, 20, 24], 0, 'fill last');
  const built = batcher.build();
  assert.equal(built.count, 3);
  assert.equal(built.drawCalls, 1, 'copies share page/program and merge into one draw');
});

test('M700 groupInstances expands text-shadow copies and keeps meta aligned', () => {
  const specs = [
    { kind: RENDER_KIND.BOX, rect: [0, 0, 5, 5], color: [1, 0, 0, 1] },
    glyphSpec({ textShadow: [{ x: 2, y: 0, blur: 1, color: [0, 0, 0, 1] }] }),
  ];
  const result = groupInstances(specs);
  assert.equal(result.instanceCount, 3, 'box + shadow copy + fill');
  assert.equal(result.count, 3);
  closeArray(Array.from(result.instances.subarray(INSTANCE_STRIDE_FLOATS + OFF_POS, INSTANCE_STRIDE_FLOATS + OFF_POS + 4)), [11, 19, 22, 26], 0, 'copy blurred rect');
  closeArray(Array.from(result.instances.subarray(2 * INSTANCE_STRIDE_FLOATS + OFF_POS, 2 * INSTANCE_STRIDE_FLOATS + OFF_POS + 4)), [10, 20, 20, 24], 0, 'fill rect');
});

test('M700 shadow copy alpha multiplies fill alpha; stroke stays on fill only', () => {
  const fields = createInstanceFields(glyphSpec({
    color: [1, 1, 1, 0.5],
    textStroke: { width: 2, color: [0, 1, 0, 1] },
  }));
  assert.equal(fields.aParams[3] & 64, 64, 'fill carries GLYPH_STROKE (sanity)');
  assessCopy();
  function assessCopy() {
    const [copy] = expandGlyphTextShadowSpecs(glyphSpec({
      color: [1, 1, 1, 0.5],
      textShadow: [{ x: 1, y: 0, blur: 0, color: [0, 0, 0, 0.8] }],
    }));
    const copyFields = createInstanceFields(copy);
    closeArray(copyFields.aColor, [0, 0, 0, 0.4], 1e-9, 'layer alpha 0.8 * fill alpha 0.5');
    assert.deepEqual(copyFields.aExtra, [0, 0, 0, 0], 'copy carries no stroke slots');
    assert.equal(copyFields.aParams[3] & 64, 0, 'copy carries no GLYPH_STROKE bit');
    assert.deepEqual(copyFields.aBorderColor, [0, 0, 0, 0], 'copy carries transparent border');
  }
});

// M700 R2 (rev2 P2-1): every stroke form the fill can derive from must stay
// off the shadow copy — flat aliases, fields-nested textStroke, the raw
// GLYPH_STROKE bit (flags/aParams), and prepacked stroke slots.
test('M700 R2 P2-1: copies strip flat stroke aliases, fields-nested stroke, and raw GLYPH_STROKE bit', () => {
  const layer = [{ x: 1, y: 0, blur: 0, color: [0, 0, 0, 1] }];
  const shapes = [
    ['flat strokeWidth/strokeColor', glyphSpec({ textShadow: layer, strokeWidth: 2, strokeColor: [0, 1, 0, 1], sdfRadiusPx: 1.5 })],
    ['fields-nested textStroke', glyphSpec({ textShadow: layer, fields: { textStroke: { width: 2, color: [0, 1, 0, 1] } } })],
    ['fields-nested flat aliases', glyphSpec({ textShadow: layer, fields: { strokeWidth: 2, strokeColor: [0, 1, 0, 1] } })],
    ['raw flags bit', glyphSpec({ textShadow: layer, flags: 64 })],
    ['raw aParams bit', glyphSpec({ textShadow: layer, aParams: [RENDER_KIND.GLYPH, 0, -1, 64] })],
    ['prepacked aExtra/aBorderColor', glyphSpec({ textShadow: layer, aExtra: [2, 1.5, 0, 0], aBorderColor: [0, 1, 0, 1], flags: 64 })],
    ['aPosSize + prepacked slots', glyphSpec({ textShadow: layer, rect: undefined, aPosSize: [10, 20, 20, 24], aExtra: [2, 1.5, 0, 0], aBorderColor: [0, 1, 0, 1] })],
  ];
  for (const [name, spec] of shapes) {
    const out = expandGlyphTextShadowSpecs(spec);
    // M923: shapes carrying a paintable stroke spec additionally emit a
    // hollow stroke-under-fill copy (index 1) before the fill; raw-bit
    // shapes (no stroke payload, M923 normalizeTextStrokeSpec = null)
    // keep the legacy [copy, fill] shape.
    const expectStrokeCopy = !name.startsWith('raw ') && !name.startsWith('prepacked') && !name.startsWith('aPosSize');
    assert.equal(out.length, expectStrokeCopy ? 3 : 2, `${name}: expands to copy(+stroke copy) + fill`);
    assert.equal(out[out.length - 1], spec, `${name}: fill spec identity preserved`);
    if (expectStrokeCopy) {
      const strokeFields = createInstanceFields(out[1]);
      closeArray(strokeFields.aColor, [0, 0, 0, 0], 0, `${name}: stroke copy is hollow`);
      assert.equal(strokeFields.aParams[3] & 64, 64, `${name}: stroke copy carries GLYPH_STROKE`);
      assert.equal(strokeFields.aExtra[0], 2, `${name}: stroke copy width`);
    }
    const copyFields = createInstanceFields(out[0]);
    assert.deepEqual(copyFields.aExtra, [0, 0, 0, 0], `${name}: copy aExtra zeroed`);
    assert.deepEqual(copyFields.aBorderColor, [0, 0, 0, 0], `${name}: copy border transparent`);
    assert.equal(copyFields.aParams[3] & 64, 0, `${name}: copy GLYPH_STROKE cleared`);
    // The fill still encodes its stroke (when the shape actually packs one).
    // Raw-bit shapes carry no stroke spec payload, so the M660 reconciliation
    // clears the bit on the fill too — only the copy clearing is asserted.
    // (The aPosSize shape prepacks slots without the bit set, so the same
    // reconciliation applies there.)
    const fillFields = createInstanceFields(spec);
    if (!name.startsWith('raw ') && !name.startsWith('aPosSize') && name !== 'fields-nested flat aliases') {
      assert.equal(fillFields.aParams[3] & 64, 64, `${name}: fill keeps GLYPH_STROKE`);
    }
    // Original spec is not mutated by expansion.
    assert.equal(spec.textShadow, layer, `${name}: source spec untouched`);
  }
});

// M700 R2 fills the review nits: string/nested fill colors premultiply via
// parseColor, and a rect living only in `fields` (or as x/y/w/h) expands.
test('M700 R2 fill alpha: string and fields-nested fills premultiply copies; nested rect expands', () => {
  const stringFill = expandGlyphTextShadowSpecs(glyphSpec({
    color: 'rgb(255 255 255 / 0.5)',
    textShadow: [{ x: 1, y: 0, blur: 0, color: [0, 0, 0, 0.8] }],
  }));
  assert.equal(stringFill.length, 2, 'string fill expands');
  closeArray(createInstanceFields(stringFill[0]).aColor, [0, 0, 0, 0.4], 1e-9, 'string fill alpha 0.5 * layer 0.8');

  const nested = expandGlyphTextShadowSpecs(glyphSpec({
    color: undefined,
    fields: { color: [1, 1, 1, 0.25], rect: [10, 20, 20, 24] },
    textShadow: [{ x: 2, y: 0, blur: 0, color: [1, 0, 0, 1] }],
  }));
  assert.equal(nested.length, 2, 'fields.rect expands');
  closeArray(nested[0].rect, [12, 20, 20, 24], 0, 'copy shifted from nested rect');
  closeArray(createInstanceFields(nested[0]).aColor, [1, 0, 0, 0.25], 1e-9, 'nested fill alpha premultiplies');

  const xywh = expandGlyphTextShadowSpecs({
    kind: RENDER_KIND.GLYPH, x: 10, y: 20, w: 20, h: 24, color: [1, 1, 1, 1],
    textShadow: [{ x: 3, y: 1, blur: 0, color: [0, 0, 1, 1] }],
  });
  assert.equal(xywh.length, 2, 'x/y/w/h rect expands');
  closeArray(xywh[0].rect, [13, 21, 20, 24], 0, 'xywh copy shifted');
});

// M700 R3 (rev3-m700-r2 P2): the per-layer copy construction used object
// spread outside any try/catch, so an enumerable throwing getter on ANY
// spec key made expandGlyphTextShadowSpecs throw out of the batch/draw path
// instead of degrading to the identity/no-expansion contract the M629
// stroke guards already honor. Every hostile shape must pass through as
// the untouched fill spec (length 1, identity).
test('M700 R3 hostile getters: expand degrades to identity, never throws', () => {
  const layer = [{ x: 1, y: 0, blur: 0, color: [0, 0, 0, 1] }];
  const boom = () => { throw new Error('hostile getter'); };
  const hostileOuterKeys = [
    'strokeWidth', 'strokeColor', 'textStroke', 'sdfRadiusPx', 'flags',
    'aParams', 'aExtra', 'aBorderColor', 'color', 'opacity', 'aUVRect',
    'texturePage', 'customUnrelatedKey',
  ];
  for (const key of hostileOuterKeys) {
    const spec = glyphSpec({ textShadow: layer });
    Object.defineProperty(spec, key, { enumerable: true, configurable: true, get: boom });
    let out;
    assert.doesNotThrow(() => { out = expandGlyphTextShadowSpecs(spec); }, `outer ${key} getter`);
    assert.equal(out.length, 1, `outer ${key}: degrades to single fill instance`);
    assert.equal(out[0], spec, `outer ${key}: identity pass-through`);
  }
  // fields-nested hostiles (spec.fields itself, and throwing fields keys).
  const fieldsHostiles = [null, 'textStroke', 'strokeWidth', 'color'];
  for (const key of fieldsHostiles) {
    const spec = glyphSpec({ textShadow: layer, fields: { color: [1, 1, 1, 1] } });
    if (key === null) {
      Object.defineProperty(spec, 'fields', { enumerable: true, configurable: true, get: boom });
    } else {
      Object.defineProperty(spec.fields, key, { enumerable: true, configurable: true, get: boom });
    }
    let out;
    assert.doesNotThrow(() => { out = expandGlyphTextShadowSpecs(spec); }, `fields ${String(key)} getter`);
    assert.equal(out.length, 1, `fields ${String(key)}: degrades to single fill instance`);
    assert.equal(out[0], spec, `fields ${String(key)}: identity pass-through`);
  }
  // Non-enumerable hostiles are invisible to spread and keep expanding.
  const hidden = glyphSpec({ textShadow: layer, strokeWidth: 2, strokeColor: [0, 1, 0, 1] });
  Object.defineProperty(hidden, 'strokeWidth', { enumerable: false, configurable: true, get: boom });
  const hiddenOut = expandGlyphTextShadowSpecs(hidden);
  assert.equal(hiddenOut.length, 2, 'non-enumerable throwing getter still expands');
  assert.deepEqual(createInstanceFields(hiddenOut[0]).aExtra, [0, 0, 0, 0]);
  // The degrade also holds through the batcher's expansion counting/writing
  // for an accessor on a key the fill path never reads (expand is the only
  // consumer) — one fill instance, no throw.
  const bad = glyphSpec({ textShadow: layer });
  Object.defineProperty(bad, 'customUnrelatedKey', { enumerable: true, configurable: true, get: boom });
  const batcher = new RenderBatcher();
  assert.doesNotThrow(() => batcher.push(bad));
  assert.equal(batcher.instanceCount, 1, 'hostile spec pushes one fill instance only');
  assert.equal(batcher.build().count, 1);
});
