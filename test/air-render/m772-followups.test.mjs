import test, { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  RenderBatcher,
  createInstanceFields,
  expandBoxShadowSpecs,
  expandShadowSpecs,
  normalizeBoxShadowLayers,
  normalizeTextShadowLayers,
  parseColor,
} from '../../src/air-render/batch.mjs';
import { packRenderPlan } from '../../src/air-runtime/render-plan-pack.mjs';
import { normalizeBoxShadows } from '../../src/air-runtime/render-plan-style.mjs';
import { NAMED_COLORS, parseColor as parseStyleColor } from '../../src/air-style/values.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  INSTANCE_ATTRIBS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';

const OFF_PARAMS = INSTANCE_ATTRIBS.find((a) => a.name === 'aParams').offsetFloats;
const OFF_EXTRA = INSTANCE_ATTRIBS.find((a) => a.name === 'aExtra').offsetFloats;
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));

const LAYER = { x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5] };

// Kernel value-core parseColor returns f32 channels, so parity with JS f64
// values.mjs uses 1e-6 (same tolerance as batch-color-canonical-parity).
const KERNEL_COLOR_EPS = 1e-6;

const priorValueProvider = getValueCoreAdapterProvider();
const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url))))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({ exports: valueCoreInstance.exports, memory: valueCoreInstance.exports.memory });

before(() => {
  setValueCoreAdapterProvider(valueCoreAdapter);
});
afterEach(() => {
  setValueCoreAdapterProvider(valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

function closeArray(actual, expected, eps = 1e-9, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${expected[i]}, got ${actual[i]}`);
  }
}

// --- M772: CSS named colors in parseColor + shadow normalizers -----------

test('M772 parseColor: CSS named colors resolve; currentColor and unknown names still throw TypeError', () => {
  closeArray(parseColor('red'), [1, 0, 0, 1], KERNEL_COLOR_EPS, 'red');
  closeArray(parseColor('RED'), [1, 0, 0, 1], KERNEL_COLOR_EPS, 'case-insensitive');
  closeArray(parseColor(' blue '), [0, 0, 1, 1], KERNEL_COLOR_EPS, 'trimmed blue');
  closeArray(parseColor('rebeccapurple'), [102 / 255, 51 / 255, 153 / 255, 1], KERNEL_COLOR_EPS, 'rebeccapurple');
  closeArray(parseColor('transparent'), [0, 0, 0, 0], KERNEL_COLOR_EPS, 'transparent keyword');
  assert.throws(() => parseColor('currentColor'), TypeError, 'currentColor has no resolvable value in a bare spec');
  assert.throws(() => parseColor('not-a-color'), TypeError, 'unknown bare names keep the TypeError contract');
  // M163: the canonical air-style table widened 47 -> 149 keys (incl.
  // transparent), so the standard CSS names below resolve through the
  // kernel value parser with canonical parity (f32 channels within 1e-6).
  closeArray(parseColor('aliceblue'), [240 / 255, 248 / 255, 1, 1], KERNEL_COLOR_EPS, 'M163 aliceblue resolves');
  closeArray(parseColor('dimgrey'), [105 / 255, 105 / 255, 105 / 255, 1], KERNEL_COLOR_EPS, 'M163 dimgrey resolves');
  closeArray(parseColor('slategrey'), [112 / 255, 128 / 255, 144 / 255, 1], KERNEL_COLOR_EPS, 'M163 slategrey resolves');
  // Case-insensitivity + surrounding whitespace still apply to named colors.
  closeArray(parseColor(' AliceBlue '), [240 / 255, 248 / 255, 1, 1], KERNEL_COLOR_EPS, 'M163 case/trim named color');
});

test('M163 named-color parity: every canonical name resolves identically in air-render', () => {
  // M163: the canonical air-style NAMED_COLORS is the single source of
  // truth (149 keys incl. transparent, expanded 47 -> 149); air-render
  // delegates to it, so every name it knows must agree exactly.
  const shared = ['transparent', 'black', 'white', 'red', 'green', 'lime', 'blue', 'yellow',
    'cyan', 'aqua', 'magenta', 'fuchsia', 'gray', 'grey', 'silver', 'maroon', 'olive', 'teal',
    'navy', 'purple', 'orange', 'gold', 'pink', 'brown', 'indigo', 'violet', 'coral', 'tomato',
    'crimson', 'darkgray', 'darkgrey', 'lightgray', 'lightgrey', 'dimgray',
    'whitesmoke', 'beige', 'ivory', 'khaki', 'skyblue', 'steelblue', 'slategray',
    'midnightblue', 'darkblue', 'darkgreen', 'darkred', 'darkorange', 'rebeccapurple',
    'aliceblue', 'dimgrey', 'slategrey', 'antiquewhite', 'azure', 'bisque',
    'cornflowerblue', 'darkslategrey', 'dodgerblue', 'floralwhite', 'ghostwhite',
    'honeydew', 'hotpink', 'lavender', 'lightblue', 'limegreen', 'linen',
    'mediumslateblue', 'mintcream', 'moccasin', 'oldlace', 'orchid', 'papayawhip',
    'peachpuff', 'peru', 'plum', 'powderblue', 'rosybrown', 'royalblue',
    'saddlebrown', 'salmon', 'seagreen', 'seashell', 'sienna', 'slateblue',
    'snow', 'springgreen', 'tan', 'thistle', 'turquoise', 'wheat', 'yellowgreen'];
  const missing = shared.filter((name) => !(name in NAMED_COLORS));
  assert.deepEqual(missing, [], 'every parity-fixture name exists in the canonical table');
  assert.equal(Object.keys(NAMED_COLORS).length, 149, 'canonical table has 149 keys (incl. transparent)');
  for (const name of shared) {
    const style = parseStyleColor(name);
    assert.ok(style, `air-style knows ${name}`);
    closeArray(parseColor(name), [style.r, style.g, style.b, style.a], KERNEL_COLOR_EPS, `parity ${name}`);
  }
  // M163 additionally pins every key of the canonical table, so a future
  // removal or batch-parser break cannot hide behind a subset fixture.
  for (const name of Object.keys(NAMED_COLORS)) {
    const style = parseStyleColor(name);
    assert.ok(style, `air-style knows canonical ${name}`);
    closeArray(parseColor(name), [style.r, style.g, style.b, style.a], KERNEL_COLOR_EPS, `canonical parity ${name}`);
  }
});

test('M772 shadow normalizers: named colors paint their own color; currentColor degrades to opaque black', () => {
  assert.deepEqual(
    normalizeBoxShadowLayers([{ x: 1, y: 2, blur: 3, spread: 4, color: 'red' }]),
    [{ x: 1, y: 2, blur: 3, spread: 4, color: [1, 0, 0, 1], inset: false }],
    'box-shadow named color is no longer degraded to black',
  );
  assert.deepEqual(
    normalizeTextShadowLayers([{ x: 1, y: 2, blur: 3, color: 'blue' }]),
    [{ x: 1, y: 2, blur: 3, color: [0, 0, 1, 1] }],
    'text-shadow named color',
  );
  assert.deepEqual(
    normalizeBoxShadowLayers([{ x: 1, y: 2, blur: 3, spread: 4, color: 'currentColor' }]),
    [{ x: 1, y: 2, blur: 3, spread: 4, color: [0, 0, 0, 1], inset: false }],
    'currentColor degrades explicitly to opaque black (documented)',
  );
  assert.deepEqual(
    normalizeBoxShadowLayers([{ x: 1, y: 2, blur: 3, spread: 0, color: 'transparent' }]),
    [],
    'transparent named layer drops',
  );
});

// --- M772: gradient fills carry box-shadow --------------------------------

test('M772 expandBoxShadowSpecs: LINEAR_GRAD/RADIAL_GRAD fills expand; textured kinds pass through', () => {
  const linear = {
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [10, 10, 100, 50],
    gradient: { angle: 45, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    boxShadow: [{ ...LAYER }],
  };
  const linearOut = expandBoxShadowSpecs(linear);
  assert.equal(linearOut.length, 2, 'gradient fill with one box-shadow layer expands to copy + fill');
  const copyFields = createInstanceFields(linearOut[0]);
  assert.equal(copyFields.aParams[0], RENDER_KIND.LINEAR_GRAD, 'copy keeps gradient kind');
  assert.equal(copyFields.aParams[3] & 1, 1, 'copy carries OUTER_SHADOW (shader checks shadow before kind)');
  closeArray(copyFields.aExtra, [12, 4, 0, 6], 0, 'copy aExtra is the shadow encoding, not gradient slots');
  closeArray(copyFields.aColor, [0, 0, 0, 0.5], 0, 'copy takes layer color');
  assert.equal(linearOut[1], linear, 'fill identity preserved');

  const radial = {
    kind: RENDER_KIND.RADIAL_GRAD,
    rect: [10, 10, 100, 50],
    gradient: { kind: 'radial', radius: [40, 40], center: [50, 25], stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    boxShadow: [{ ...LAYER }],
  };
  const radialOut = expandBoxShadowSpecs(radial);
  assert.equal(radialOut.length, 2, 'radial gradient fill expands');
  assert.equal(createInstanceFields(radialOut[0]).aParams[3] & 1, 1, 'radial copy carries OUTER_SHADOW');
  closeArray(createInstanceFields(radialOut[0]).aExtra, [12, 4, 0, 6], 0, 'radial copy aExtra');

  for (const kind of [RENDER_KIND.TEXTURE_QUAD, RENDER_KIND.GLYPH, RENDER_KIND.ART_TEXT_QUAD,
    RENDER_KIND.SVG_QUAD, RENDER_KIND.BACKDROP_BLUR, RENDER_KIND.LAYER_QUAD]) {
    const spec = { kind, rect: [0, 0, 10, 10], color: [1, 1, 1, 1], boxShadow: [{ ...LAYER }] };
    assert.equal(expandBoxShadowSpecs(spec)[0], spec, `textured kind ${kind} passes through by identity`);
  }

  const batcher = new RenderBatcher();
  const fillIndex = batcher.push(linear);
  assert.equal(batcher.instanceCount, 2, 'batcher emits gradient shadow copy + fill');
  assert.equal(fillIndex, 1, 'returned index is the fill');
});

// --- M772: combined expansion contract -------------------------------------

test('M772 expandShadowSpecs: disjoint kinds keep their own list; combined entry never drops the firing list', () => {
  const boxBoth = {
    kind: RENDER_KIND.BOX,
    rect: [10, 10, 100, 50],
    color: [1, 0, 0, 1],
    boxShadow: [{ ...LAYER }],
    textShadow: [{ x: 3, y: 0, blur: 2, color: [1, 0, 0, 1] }],
  };
  const boxOut = expandShadowSpecs(boxBoth);
  assert.equal(boxOut.length, 2, 'BOX spec expands its box-shadow list');
  assert.equal(createInstanceFields(boxOut[0]).aParams[3] & 1, 1, 'first instance is the box-shadow copy');
  assert.equal(boxOut[1], boxBoth, 'fill identity last');

  const glyphBoth = {
    kind: RENDER_KIND.GLYPH,
    rect: [0, 0, 20, 24],
    color: [1, 1, 1, 1],
    boxShadow: [{ ...LAYER }],
    textShadow: [{ x: 3, y: 0, blur: 2, color: [1, 0, 0, 1] }],
  };
  const glyphOut = expandShadowSpecs(glyphBoth);
  assert.equal(glyphOut.length, 25, 'GLYPH spec expands its text-shadow list as 24 Gaussian taps + fill');
  for (const shadow of glyphOut.slice(0, -1)) {
    const f = createInstanceFields(shadow);
    closeArray(f.aColor, [1, 0, 0, 1], 0, 'glyph tap takes text-shadow layer color');
    closeArray(f.aPosSize.slice(2), [20, 24], 0, 'tap keeps natural quad size (no blur magnification)');
  }
  assert.equal(glyphOut[glyphOut.length - 1], glyphBoth, 'fill identity last');
});

// --- M772: grouped side-table end-to-end (M741 P2-2 coverage) -------------

function groupedPlan(shadowEntry) {
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, dpr: 1 };
  const boxShadow = normalizeBoxShadows(shadowEntry.boxShadow);
  const items = [];
  if (boxShadow.length > 0) {
    const layer = boxShadow[0];
    items.push({
      kind: RENDER_KIND.BOX,
      role: 'shadow',
      rect: [10 - layer.spread, 10 - layer.spread, 100 + layer.spread * 2, 50 + layer.spread * 2],
      color: layer.color,
      flags: 1,
      radius: [0, 0, 0, 0],
      extra: [layer.blur, layer.spread, 0, layer.y],
      shadow: layer,
    });
  }
  items.push({ kind: RENDER_KIND.BOX, role: 'background', rect: [10, 10, 100, 50], color: [1, 0, 0, 1], radius: [0, 0, 0, 0], flags: 0 });
  return { items, viewport };
}

test('M772 grouped entry end-to-end: resolver grouped boxShadow -> plan role:shadow -> packed OUTER instance -> drawPlan', () => {
  const plan = groupedPlan({
    boxShadow: [{ x: 0, y: 6, blur: 12, spread: 4, color: [0, 0, 0, 0.5] }],
    textShadow: [{ x: 3, y: 0, blur: 2, color: [1, 0, 0, 1] }],
  });
  assert.equal(plan.items.length, 2, 'grouped entry yields shadow + background items');
  assert.equal(plan.items[0].role, 'shadow');
  assert.equal(plan.items[0].flags & 1, 1, 'plan shadow item carries OUTER_SHADOW');

  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, 2);
  assert.equal(Math.round(packed.buffer[OFF_PARAMS + 3]) & 1, 1, 'packed instance 0 is the shadow');
  closeArray(Array.from(packed.buffer.subarray(OFF_EXTRA, OFF_EXTRA + 4)), [12, 4, 0, 6], 0, 'packed shadow aExtra');

  const gl = createMockGL2();
  const tex = gl.createTexture();
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, textures: [tex] });
  r.beginFrame({ plan, packed, viewport: plan.viewport });
  const stats = r.drawPlan(plan, packed, { viewport: plan.viewport });
  r.endFrame();
  assert.equal(stats.instanceCount, 2, 'drawPlan draws both instances without repack');
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  assert.equal(draws.length, 1);
  assert.equal(Math.round(fetchInstancedAttribute(draws[0], LOC.aParams, 0)[3]) & 1, 1, 'drawn instance 0 carries OUTER_SHADOW');
});

test('M772 grouped text-only entry (M741 P2-1 fixed by M992): text layers no longer mis-emit as a BOX shadow', () => {
  // M992 fixed the air-runtime leak (`normalizeBoxShadows` returns [] for a
  // grouped entry carrying only a textShadow half, instead of falling back
  // to it as box-shadow layers). This characterization is updated
  // deliberately to the corrected behaviour: the text-only element paints
  // exactly one background item and no shadow item; the glyph text-shadow
  // itself is covered by the M700 GLYPH path.
  const plan = groupedPlan({ textShadow: [{ x: 3, y: 0, blur: 2, color: [1, 0, 0, 1] }] });
  assert.equal(plan.items.length, 1, 'text-only grouped entry yields just the background item');
  assert.equal(plan.items[0].role, 'background', 'no BOX shadow item is emitted for text layers (M992)');
  assert.equal(plan.items[0].flags & 1, 0, 'background item carries no OUTER_SHADOW flag');
});

// --- M772: hostile getters degrade to identity -----------------------------

test('M772 expandBoxShadowSpecs: hostile enumerable getters degrade to identity, never throw', () => {
  const withFieldsBoom = { kind: 1, rect: [10, 10, 100, 50], color: [1, 0, 0, 1], boxShadow: [{ ...LAYER }] };
  Object.defineProperty(withFieldsBoom, 'fields', {
    enumerable: true, configurable: true, get() { throw new Error('fields boom'); },
  });
  let out;
  assert.doesNotThrow(() => { out = expandBoxShadowSpecs(withFieldsBoom); });
  assert.equal(out.length, 1, 'hostile fields getter: single fill instance');
  assert.equal(out[0], withFieldsBoom);

  const withRectBoom = { kind: 1, color: [1, 0, 0, 1], boxShadow: [{ ...LAYER }] };
  Object.defineProperty(withRectBoom, 'rect', {
    enumerable: true, configurable: true, get() { throw new Error('rect boom'); },
  });
  assert.doesNotThrow(() => { out = expandBoxShadowSpecs(withRectBoom); });
  assert.equal(out.length, 1, 'hostile rect getter: spread throws, degrade to identity');
  assert.equal(out[0], withRectBoom);
});
