// M724: M709 conic paint-boundary hardening.
// - The background-layers adapter never throws on hostile layers and treats
//   any conic-declaring kind carrier (type/kind/gradientType) as conic, so a
//   shadowed `{ type: 'linear', kind: 'conic' }` layer cannot paint as linear.
// - Assembly box-extras hooks run the same guard: a backgroundLayers list
//   carried on BoxExtras (consumed ahead of the getBackgroundLayers provider)
//   must not paint conic as linear for elements or pseudo-elements.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  isConicGradientLayer,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(fs.readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
);
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};

function rulesBytesFor(html, cssTexts) {
  const texts = [];
  const source = typeof html === 'string' ? html : '';
  const re = /<style[^>]*>([\s\S]*?)<\/style>/gi;
  let match;
  while ((match = re.exec(source)) !== null) texts.push(match[1]);
  if (Array.isArray(cssTexts)) texts.push(...cssTexts);
  return bakeCssTextsToPrecompiledTable(texts).bytes;
}

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const html = options.html === undefined ? '' : options.html;
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html,
    precompiledRules: rulesBytesFor(html, options.cssTexts),
    unifiedCore: UNIFIED_CORE_V5,
    renderPlanMode: 'kernel',
    viewport: options.viewport,
  });
  return { gl, platform, handle };
}

function closeHandle(handle) {
  try {
    handle.dispose();
  } catch (_error) {
    // ignore cleanup errors in tests that already asserted
  }
}

const CONIC_GRADIENT = {
  type: 'conic',
  angle: 0,
  stops: [
    { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
    { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
  ],
};

test('M724 adapter never throws on hostile layers and rewrites unreadable layers to the unsupported marker', () => {
  const hostileType = { get type() { throw new Error('boom-type'); } };
  const hostileGradient = { type: 'gradient', get gradient() { throw new Error('boom-gradient'); } };
  const hostileKind = { type: 'gradient', gradient: { get type() { throw new Error('boom-kind'); } } };

  assert.equal(isConicGradientLayer(hostileType), false);
  assert.equal(isConicGradientLayer(hostileGradient), false);
  assert.equal(isConicGradientLayer(hostileKind), false);

  for (const hostile of [hostileType, hostileGradient, hostileKind]) {
    const adapted = adaptBackgroundLayersForPaint([hostile]);
    assert.equal(adapted.length, 1);
    assert.equal(adapted[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  }
  assert.equal(adaptBackgroundLayersForPaint([hostileGradient])[0].gradient, null);

  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const mixed = adaptBackgroundLayersForPaint([linear, hostileType]);
  assert.equal(mixed[0], linear, 'readable paintable layers pass through by reference');
  assert.equal(mixed[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
});

test('M724 any conic-declaring kind carrier makes the layer conic (shadowing cannot resurrect linear paint)', () => {
  const shadowed = { type: 'gradient', gradient: { type: 'linear', kind: 'conic', stops: [] } };
  const numericType = { type: 'gradient', gradient: { type: 123, kind: 'conic', stops: [] } };
  const gradientTypeField = { type: 'gradient', gradient: { gradientType: 'Conic', stops: [] } };

  assert.equal(isConicGradientLayer(shadowed), true);
  assert.equal(isConicGradientLayer(numericType), true);
  assert.equal(isConicGradientLayer(gradientTypeField), true);
  for (const layer of [shadowed, numericType, gradientTypeField]) {
    const adapted = adaptBackgroundLayersForPaint([layer]);
    assert.equal(adapted[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  }

  const agreeing = { type: 'gradient', gradient: { type: 'conic', kind: 'conic', stops: [] } };
  assert.equal(isConicGradientLayer(agreeing), true);
  const plainLinear = { type: 'gradient', gradient: { type: 'linear', kind: 'linear', stops: [] } };
  assert.equal(isConicGradientLayer(plainLinear), false);
  assert.equal(adaptBackgroundLayersForPaint([plainLinear])[0], plainLinear);
});

test('M724 adaptBoxExtrasForPaint guards backgroundLayers and its alias without mutating or copying clean records', () => {
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const clean = { objectFit: 'cover', backgroundLayers: [linear] };
  assert.equal(adaptBoxExtrasForPaint(clean), clean, 'clean records keep identity');

  const conicExtras = { objectFit: 'cover', backgroundLayers: [{ type: 'gradient', gradient: CONIC_GRADIENT }] };
  const adaptedConic = adaptBoxExtrasForPaint(conicExtras);
  assert.notEqual(adaptedConic, conicExtras);
  // M974: a readable conic layer converts to a paintable conic layer.
  assert.equal(adaptedConic.backgroundLayers[0].type, 'gradient');
  assert.equal(adaptedConic.backgroundLayers[0].gradient.kind, 'conic');
  assert.equal(adaptedConic.objectFit, 'cover', 'unrelated extras fields survive the copy');
  assert.equal(conicExtras.backgroundLayers[0].type, 'gradient', 'input record is not mutated');

  const aliasExtras = { background_layers: [{ type: 'gradient', gradient: CONIC_GRADIENT }] };
  const adaptedAlias = adaptBoxExtrasForPaint(aliasExtras);
  assert.equal(adaptedAlias.backgroundLayers[0].type, 'gradient');
  assert.equal(adaptedAlias.backgroundLayers[0].gradient.kind, 'conic');
  assert.equal(Object.prototype.hasOwnProperty.call(adaptedAlias, 'background_layers'), false, 'unadapted alias is dropped from the copy');
  assert.equal(aliasExtras.background_layers[0].type, 'gradient', 'input alias list is not mutated');

  assert.equal(adaptBoxExtrasForPaint(null), null);
  assert.equal(adaptBoxExtrasForPaint('nope'), 'nope');
  assert.equal(adaptBoxExtrasForPaint({ backgroundLayers: 'nope' }).backgroundLayers, 'nope');
  assert.equal(adaptBoxExtrasForPaint({ get backgroundLayers() { throw new Error('boom-extras'); } }), null);
});

test('M724-r2 hostile index getter before the first rewrite preserves layer count and order', () => {
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const conicLayer = { type: 'gradient', gradient: CONIC_GRADIENT };
  const hostileIndex = [];
  hostileIndex[0] = linear;
  Object.defineProperty(hostileIndex, '1', {
    configurable: true,
    get() { throw new Error('boom-index'); },
  });
  hostileIndex[2] = conicLayer;

  const adapted = adaptBackgroundLayersForPaint(hostileIndex);
  assert.equal(adapted.length, 3, 'hostile index must not truncate the layer list');
  assert.equal(adapted[0], linear, 'clean layers before the hostile index are preserved by reference');
  assert.equal(adapted[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(adapted[1].gradient, null);
  assert.equal(adapted[2].type, 'gradient', 'readable conic layers after the hostile index still convert (M974)');
  assert.equal(adapted[2].gradient.kind, 'conic');
});

test('M724-r2 adaptBoxExtrasForPaint falls through a present-but-null primary to the alias list', () => {
  const nullPrimary = { backgroundLayers: null, background_layers: [{ type: 'gradient', gradient: CONIC_GRADIENT }] };
  const adapted = adaptBoxExtrasForPaint(nullPrimary);
  assert.notEqual(adapted, nullPrimary);
  assert.equal(adapted.backgroundLayers[0].type, 'gradient');
  assert.equal(adapted.backgroundLayers[0].gradient.kind, 'conic');
  assert.equal(Object.prototype.hasOwnProperty.call(adapted, 'background_layers'), false);
  assert.equal(nullPrimary.background_layers[0].type, 'gradient', 'input record is not mutated');

  const cleanAlias = { backgroundLayers: null, background_layers: [{ type: 'gradient', gradient: { type: 'linear', stops: [] } }] };
  assert.equal(adaptBoxExtrasForPaint(cleanAlias), cleanAlias, 'clean alias lists keep the record by reference');
});

test('M724-r2 adapter entry points never throw on revoked proxies or length-throwing lists', () => {
  const { proxy: revokedList, revoke: revokeList } = Proxy.revocable([{ type: 'gradient', gradient: CONIC_GRADIENT }], {});
  const { proxy: revokedExtras, revoke: revokeExtras } = Proxy.revocable({ backgroundLayers: [] }, {});
  revokeList();
  revokeExtras();

  assert.equal(adaptBackgroundLayersForPaint(revokedList), revokedList);
  assert.equal(adaptBoxExtrasForPaint(revokedExtras), null);

  const lengthThrows = new Proxy([{ type: 'gradient', gradient: CONIC_GRADIENT }], {
    get(target, prop, receiver) {
      if (prop === 'length') throw new Error('boom-length');
      return Reflect.get(target, prop, receiver);
    },
  });
  const adapted = adaptBackgroundLayersForPaint(lengthThrows);
  assert.deepEqual(adapted, [{ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null }]);
  assert.deepEqual(
    adaptBoxExtrasForPaint({ backgroundLayers: lengthThrows }).backgroundLayers,
    [{ type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null }],
  );
});

test('M724 assembly conic background layer never paints as linear (element)', () => {
  const { gl, handle } = build({
    html: '<div class="x" style="width:40px;height:20px;background-image:conic-gradient(red, blue)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame rendered');
    const instances = decodeNewInstances(gl);
    assert.equal(
      instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length,
      0,
      'conic carried on the background layer must not paint as a linear gradient',
    );
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD).length, 0);
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'conic paints once as conic');
  } finally {
    closeHandle(handle);
  }
});

test('M724 assembly pseudo-element conic background layer never paints as linear', () => {
  const { gl, handle } = build({
    html: '<style>.p::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; background-image: conic-gradient(red, blue); }</style><div class="p" style="position: relative; width: 60px; height: 40px;"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame rendered');
    const instances = decodeNewInstances(gl);
    assert.equal(
      instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length,
      0,
      'pseudo conic carried on the background layer must not paint as a linear gradient',
    );
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD).length, 0);
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'pseudo conic paints as conic');
  } finally {
    closeHandle(handle);
  }
});

test('M724 assembly keeps a paintable linear background layer painting', () => {
  const { gl, handle } = build({
    html: '<div class="x" style="width:40px;height:20px;background-image:linear-gradient(90deg, red, blue)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true, result.error || 'frame rendered');
    const instances = decodeNewInstances(gl);
    assert.ok(
      instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length >= 1,
      'the paint-safety guard must not suppress paintable linear layers',
    );
  } finally {
    closeHandle(handle);
  }
});
