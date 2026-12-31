// M709: M685 G6 follow-up — conic gradients are metadata-only in the resolver;
// the assembly adapts resolver background layers so the runtime/render plan
// never coerces conic into a linear gradient paint.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  isConicGradientLayer,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
  colorMatches,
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

const GRADIENT_KINDS = new Set([RENDER_KIND.LINEAR_GRAD, RENDER_KIND.RADIAL_GRAD]);

test('M709 layer adapter passes readable conic gradients through paintable and preserves other layers by reference (M974)', () => {
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const radial = { type: 'gradient', gradient: { type: 'radial', stops: [] } };
  const url = { type: 'url', url: 'hero.png' };
  const conic = { type: 'gradient', gradient: { type: 'conic', angle: 45, stops: [] } };
  const conicByKind = { type: 'gradient', gradient: { kind: 'Conic', stops: [] } };

  assert.equal(isConicGradientLayer(conic), true);
  assert.equal(isConicGradientLayer(conicByKind), true);
  assert.equal(isConicGradientLayer(linear), false);
  assert.equal(isConicGradientLayer(radial), false);
  assert.equal(isConicGradientLayer(url), false);
  assert.equal(isConicGradientLayer(null), false);
  assert.equal(isConicGradientLayer({ type: 'conic-gradient', gradient: {} }), false);

  const plain = [linear, radial, url];
  assert.equal(adaptBackgroundLayersForPaint(plain), plain, 'non-conic lists keep identity');
  assert.equal(adaptBackgroundLayersForPaint(null), null);
  assert.equal(adaptBackgroundLayersForPaint(undefined), undefined);
  assert.equal(adaptBackgroundLayersForPaint('nope'), 'nope');

  const mixed = [conic, linear, url];
  const adapted = adaptBackgroundLayersForPaint(mixed);
  assert.notEqual(adapted, mixed);
  assert.equal(adapted.length, 3);
  // M974: a conic layer with no readable stops at all still fails closed
  // to the unsupported marker (this fixture carries `stops: []`).
  assert.deepEqual(adapted[0], { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: conic.gradient });
  assert.equal(adapted[1], linear);
  assert.equal(adapted[2], url);
  assert.equal(mixed[0], conic, 'input resolver list is not mutated');

  const conicOnly = adaptBackgroundLayersForPaint([conicByKind]);
  assert.equal(conicOnly.length, 1);
  assert.equal(conicOnly[0].type, 'conic-gradient');
});

test('M709/M974 assembly renders a conic-only background as its background color box plus one conic paint, never as a linear gradient', () => {
  const { gl, handle } = build({
    html: '<div style="width:40px;height:20px;background-color:#00ff00;background-image:conic-gradient(red, blue)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.filter((i) => GRADIENT_KINDS.has(i.params[0])).length, 0, 'conic must not emit linear/radial paint');
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'conic paints once as M900 kind 10');
    const box = instances.find((i) => i.params[0] === RENDER_KIND.BOX && colorMatches(i.color, [0, 1, 0, 1], 0.02));
    assert.ok(box, 'background-color box still painted');
    assert.ok(Math.abs(box.posSize[2] - 40) < 1e-4);
    assert.ok(Math.abs(box.posSize[3] - 20) < 1e-4);
  } finally {
    closeHandle(handle);
  }
});

test('M709/M974 assembly conic-only background without color/border paints one conic instance', () => {
  const { gl, handle } = build({
    html: '<div style="width:40px;height:20px;background-image:conic-gradient(red, blue)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.filter((i) => GRADIENT_KINDS.has(i.params[0])).length, 0);
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'the conic layer itself paints');
    assert.equal(result.instanceCount, 1, 'one conic paint item, no legacy linear emission');
  } finally {
    closeHandle(handle);
  }
});

test('M709/M974 assembly keeps paintable linear/radial layers in mixed conic lists, each in its own kind', () => {
  const linear = build({
    html: '<div style="width:100px;height:50px;background-image:conic-gradient(red, blue), linear-gradient(90deg, red, blue)"></div>',
  });
  try {
    const result = linear.handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(linear.gl);
    const linearInstances = instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD);
    assert.equal(linearInstances.length, 1, 'the linear layer paints as linear');
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'the conic layer paints as conic');
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD).length, 0);
    assert.ok(Math.abs(linearInstances[0].posSize[2] - 100) < 1e-4);
    assert.ok(Math.abs(linearInstances[0].posSize[3] - 50) < 1e-4);
  } finally {
    closeHandle(linear.handle);
  }

  const radial = build({
    // Kernel radial grammar: bare `radial-gradient(red, blue)` resolves to the
    // RADIAL_GRAD kind; explicit `circle at center` shapes hit the kernel's
    // gradient-ref-without-table feature gate (feature 1) and fail the frame.
    html: '<div style="width:80px;height:80px;background-image:radial-gradient(red, blue), repeating-conic-gradient(from 45deg, red 0deg 10deg, blue 20deg)"></div>',
  });
  try {
    const result = radial.handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(radial.gl);
    const radialInstances = instances.filter((i) => i.params[0] === RENDER_KIND.RADIAL_GRAD);
    assert.equal(radialInstances.length, 1, 'radial layer paints once');
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'repeating conic paints once as conic');
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length, 0, 'repeating conic does not paint linear');
  } finally {
    closeHandle(radial.handle);
  }
});

test('M709/M974 assembly pseudo-element conic gradient paints as conic, never as linear', () => {
  const { gl, handle } = build({
    html: '<style>.p::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; background-image: conic-gradient(red, blue); }</style><div class="p" style="position: relative; width: 60px; height: 40px;"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.filter((i) => GRADIENT_KINDS.has(i.params[0])).length, 0, 'pseudo conic must not paint as linear');
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'pseudo conic paints as conic');
    const resolved = handle.styleResolver;
    const origin = handle.doc.querySelector('.p');
    const layers = resolved.getBackgroundLayers(origin, '::before');
    assert.ok(Array.isArray(layers) && layers.length === 1, 'resolver metadata keeps the pseudo conic layer');
    assert.equal(layers[0].gradient.type, 'conic');
  } finally {
    closeHandle(handle);
  }
});
