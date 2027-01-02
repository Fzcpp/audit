// M974: conic-gradient end-to-end paint wiring (crossy charge orb).
// - `background-layers-adapter` no longer rewrites readable conic layers
//   to the `conic-gradient` unsupported marker: they pass through as
//   structured paintable conic layers carrying concrete `conicStops`
//   (M899 var folding preserved), while hostile layers and malformed
//   conic (no readable stops) stay fail-closed markers and never throw.
// - The assembly draw boundary converts the runtime's linear emission
//   into the exact M900 conic item shape (kind 10, extra
//   `[fromAngleDeg, centerX, centerY, borderWidth]`, uvRect stop slots,
//   `gradient.kind === 'conic'` with no pre-interned stopBase) so
//   `air-render/batch.createInstanceFields` packs it and the shader
//   sweep starts at the CSS `from` angle (0deg = up, clockwise positive;
//   `from -90deg` wraps in the shader fract).
// - Hostile/M899 never-throws coverage stays green on the new path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  attachConicParamsToLayers,
  isConicGradientLayer,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import { applyBackgroundGeometryToPlan, conicProceduralParams } from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createInstanceFields, GradientTableBuilder } from '../../src/air-render/batch.mjs';
import { CONIC_GRAD_KIND, conicGradientT } from '../../src/air-render/shaders.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const GREEN = [166 / 255, 225 / 255, 92 / 255];
const CORE_WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
let unifiedCoreCache = null;
function unifiedCore() {
  if (unifiedCoreCache === null) {
    unifiedCoreCache = loadCoreWasm({ wasmBytes: CORE_WASM_BYTES, abi: 5 });
  }
  return unifiedCoreCache;
}

const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(CORE_WASM_BYTES),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

test.before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

test.after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    precompiledRules: bakeCssTextsToPrecompiledTable(options.cssTexts || []).bytes,
    viewport: options.viewport,
    unifiedCore: unifiedCore(),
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

function conicLayer(overrides = {}) {
  return {
    type: 'gradient',
    gradient: {
      type: 'conic',
      angle: -90,
      descriptor: null,
      stops: [
        { color: { r: GREEN[0], g: GREEN[1], b: GREEN[2], a: 1 }, position: 0.4 },
        { color: { r: 0, g: 0, b: 0, a: 0.14 }, position: 0 },
      ],
      ...overrides,
    },
  };
}

// ---------------------------------------------------------------------------
// Adapter: readable conic passes through paintable; malformed/hostile fails
// closed. Non-conic identity and M899 marker stamping are unchanged.
// ---------------------------------------------------------------------------

test('M974 adapter passes a readable conic layer through as a structured paintable conic layer', () => {
  const conic = conicLayer();
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const layers = [conic, linear];
  const adapted = adaptBackgroundLayersForPaint(layers, new Map([['--charge', '40%']]));

  assert.notEqual(adapted, layers);
  assert.equal(adapted.length, 2, 'layer indexes preserved');
  assert.equal(adapted[0].type, 'gradient', 'conic is no longer rewritten to the unsupported marker');
  assert.notEqual(adapted[0].gradient, null);
  assert.equal(adapted[0].gradient.kind, 'conic');
  assert.equal(adapted[0].gradient.type, 'conic');
  assert.equal(adapted[0].gradient.fromAngleDeg, -90, 'authored from angle preserved');
  assert.equal(adapted[0].gradient.angle, 270, 'normalized sweep angle');
  assert.deepEqual(adapted[0].gradient.stops.map((s) => s.offset), [0.4, 0]);
  assert.deepEqual(adapted[0].conicStops.map((s) => s.offset), [0.4, 0]);
  assert.equal(adapted[0].conicResolved, true);
  assert.ok(Math.abs(adapted[0].gradient.stops[0].color[0] - GREEN[0]) < 1e-9);
  assert.equal(adapted[0].gradient.stops[0].color[3], 1, 'first stop alpha is non-zero');
  assert.equal(adapted[1], linear, 'sibling layers pass through untouched');
  assert.equal(layers[0].type, 'gradient');
  assert.equal(layers[0].conicStops, undefined, 'input is not mutated');
  assert.equal(isConicGradientLayer(conic), true);
});

test('M974 adapter resolves var(--charge) stop tokens on the paintable conic copy', () => {
  const layers = [{
    type: 'gradient',
    gradient: {
      type: 'conic',
      angle: -90,
      stops: [
        { color: { r: GREEN[0], g: GREEN[1], b: GREEN[2], a: 1 }, position: 'var(--charge, 0%)' },
        { color: { r: 0, g: 0, b: 0, a: 0.14 }, position: '0%' },
      ],
    },
  }];
  const driven = adaptBackgroundLayersForPaint(layers, new Map([['--charge', '40%']]));
  assert.equal(driven[0].type, 'gradient');
  assert.deepEqual(driven[0].gradient.stops.map((s) => s.offset), [0.4, 0]);
  assert.equal(driven[0].conicResolved, true);

  const idle = adaptBackgroundLayersForPaint(layers);
  assert.deepEqual(idle[0].gradient.stops.map((s) => s.offset), [0, 0], 'fallback token resolves when unset');
});

function causeChainIncludes(err, text) {
  for (let cur = err; cur; cur = cur.cause) {
    if (typeof cur.message === 'string' && cur.message.includes(text)) return true;
  }
  return false;
}

function isAdapterFaultWithCause(text) {
  return (err) => err && err.name === 'BackgroundLayerAdapterError'
    && err.code === 'ERR_BACKGROUND_LAYER_ADAPTER' && causeChainIncludes(err, text);
}

test('M974 adapter keeps the unsupported marker for unreadable conic grammar and fails closed on hostile getters', () => {
  // No readable stops at all -> fail-closed marker (never paints linear).
  const empty = adaptBackgroundLayersForPaint([{ type: 'gradient', gradient: { type: 'conic', stops: [] } }]);
  assert.equal(empty[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(empty[0].gradient.type, 'conic', 'original metadata kept on the marker');

  const noGradient = adaptBackgroundLayersForPaint([{ type: 'gradient', gradient: { kind: 'conic' } }]);
  assert.equal(noGradient[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);

  // Hostile layer getters fail closed with BackgroundLayerAdapterError + cause.
  const hostileType = { get type() { throw new Error('boom-type'); } };
  const hostileGradient = { type: 'gradient', get gradient() { throw new Error('boom-gradient'); } };
  for (const [hostile, causeText] of [[hostileType, 'boom-type'], [hostileGradient, 'boom-gradient']]) {
    assert.throws(() => adaptBackgroundLayersForPaint([hostile]), isAdapterFaultWithCause(causeText));
  }

  // Non-conic identity is unchanged.
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const clean = [linear];
  assert.equal(adaptBackgroundLayersForPaint(clean, new Map([['--charge', '40%']])), clean);
  assert.equal(adaptBackgroundLayersForPaint(null), null);
  assert.equal(adaptBackgroundLayersForPaint('nope'), 'nope');

  // The direct M899 marker-stamping entry point keeps its contract.
  const stamped = attachConicParamsToLayers([{
    type: 'conic-gradient',
    gradient: { type: 'conic', stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: '40%' }] },
  }]);
  assert.equal(stamped[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.deepEqual(stamped[0].conicStops.map((s) => s.offset), [0.4]);
  assert.equal(stamped[0].conicResolved, true);
});

test('M974 adapter fails closed on hostile conic traps and clean conics ahead of siblings still convert', () => {
  // Throwing stops element: fails closed instead of degrading per stop.
  const stops = [];
  Object.defineProperty(stops, '0', {
    configurable: true,
    get() { throw new Error('boomstop'); },
  });
  stops[1] = { color: { r: 0, g: 0, b: 1, a: 1 }, position: '50%' };
  assert.throws(
    () => adaptBackgroundLayersForPaint([{ type: 'gradient', gradient: { type: 'conic', stops } }]),
    isAdapterFaultWithCause('boomstop'),
  );

  // Throwing layer index in a multi-layer array fails closed for the whole call.
  const hostileIndex = [];
  hostileIndex[0] = conicLayer();
  Object.defineProperty(hostileIndex, '1', {
    configurable: true,
    get() { throw new Error('boom-index'); },
  });
  assert.throws(() => adaptBackgroundLayersForPaint(hostileIndex), isAdapterFaultWithCause('boom-index'));

  // Clean sibling list still converts the conic layer in place.
  const cleanMixed = adaptBackgroundLayersForPaint([
    conicLayer(),
    { type: 'gradient', gradient: { type: 'linear', stops: [] } },
  ]);
  assert.equal(cleanMixed.length, 2);
  assert.equal(cleanMixed[0].type, 'gradient');
  assert.equal(cleanMixed[0].gradient.kind, 'conic');

  // Box-extras alias path converts the same way and drops the alias.
  const extras = { background_layers: [conicLayer()] };
  const adaptedExtras = adaptBoxExtrasForPaint(extras);
  assert.equal(adaptedExtras.backgroundLayers[0].type, 'gradient');
  assert.equal(adaptedExtras.backgroundLayers[0].gradient.kind, 'conic');
  assert.equal(Object.prototype.hasOwnProperty.call(adaptedExtras, 'background_layers'), false);
  assert.equal(extras.background_layers[0].gradient.kind, undefined, 'input extras are not mutated');
});

// ---------------------------------------------------------------------------
// Draw-boundary conversion (pure plan level): exact M900 item shape
// ---------------------------------------------------------------------------

function fakeLinearConicPlan() {
  return {
    items: [{
      kind: RENDER_KIND.LINEAR_GRAD,
      role: 'gradient',
      nodeId: 6,
      rect: [0, 0, 44, 44],
      radius: [0, 0, 0, 0],
      color: GREEN.concat([1]).slice(0, 4),
      extra: [270, 99, 2, 0],
      uvRect: null,
      gradient: {
        kind: 'linear',
        angle: 270,
        descriptor: null,
        radius: null,
        rx: null,
        ry: null,
        centerX: null,
        centerY: null,
        repeating: false,
        stopBase: 99,
        stopCount: 2,
        stops: [
          { offset: 0.4, color: GREEN.concat([1]) },
          { offset: 0.4, color: [0, 0, 0, 0.14] },
        ],
      },
    }],
    boxes: [],
    images: [],
    textRuns: [],
    backgroundLayers: [{
      nodeId: 6,
      layerCount: 1,
      layers: [{ index: 0, type: 'gradient', repeat: false, paint: 'single', itemIndex: 0, itemCount: 1 }],
    }],
    itemCount: 1,
    texturePages: [0],
  };
}

test('M974 applyBackgroundGeometryToPlan converts the linear emission to the exact M900 conic item', () => {
  const procedural = conicProceduralParams({
    type: 'conic',
    angle: -90,
    descriptor: null,
    stops: [
      { color: { r: GREEN[0], g: GREEN[1], b: GREEN[2], a: 1 }, position: 0.4 },
      { color: { r: 0, g: 0, b: 0, a: 0.14 }, position: 0 },
    ],
  });
  const plan = fakeLinearConicPlan();
  const info = new Map([['6|', { geometry: null, conic: new Map([[0, procedural]]), viewport: { width: 800, height: 600 } }]]);
  const applied = applyBackgroundGeometryToPlan(plan, info);
  assert.equal(applied.changed, true);
  assert.equal(plan.items[0].kind, RENDER_KIND.LINEAR_GRAD, 'input plan is not mutated');

  const item = applied.plan.items[0];
  assert.equal(CONIC_GRAD_KIND, 10);
  assert.equal(item.kind, 10, 'numeric CONTRACT_KIND.CONIC_GRAD kind');
  assert.equal(item.gradient.kind, 'conic');
  assert.equal(item.gradient.stopBase, undefined, 'no pre-interned stopBase: the renderer repack interns it');
  assert.deepEqual(item.extra, [-90, 22, 22, 0], 'extra carries authored from angle and box-center px offsets');
  assert.deepEqual(item.uvRect, [0, 2, 0, 0], 'stop slots ride aUVRect[0..1] (radial discipline)');
  assert.deepEqual(item.gradient.stops.map((s) => s.offset), [0.4, 0.4]);
  assert.equal(item.gradient.stops[0].color[3], 1, 'first stop alpha is non-zero');
  const layer = applied.plan.backgroundLayers[0].layers[0];
  assert.equal(layer.paint, 'single');
  assert.equal(layer.procedural.fromAngleDeg, -90);
  assert.equal(layer.itemIndex, 0);

  // The converted item packs through the real M900 batch path.
  const builder = new GradientTableBuilder();
  const fields = createInstanceFields(item, builder);
  assert.deepEqual(fields.aParams, [10, 0, -1, 0]);
  assert.deepEqual(fields.aExtra, [-90, 22, 22, 0]);
  assert.deepEqual(fields.aUVRect, [0, 2, 0, 0]);
  const table = builder.build();
  assert.ok(table.data.length > 0, 'stops interned into the gradient table');
  assert.ok(Math.abs(table.data[0] - GREEN[0]) < 1e-6, 'first stop color interned');
  assert.ok(Math.abs(table.data[3] - 1) < 1e-6, 'first stop alpha interned');
  assert.ok(Math.abs(table.data[8] - 0) < 1e-6 && Math.abs(table.data[11] - 0.14) < 1e-6, 'second stop interned');
  assert.ok(Math.abs(table.data[4] - 0.4) < 1e-6, 'concrete 40% stop offset interned');
});

test('M974 shader angle convention: from -90deg starts the sweep at the left (9 o\'clock), from 0deg at the top', () => {
  // CSS conic starts at `from` clockwise from 12 o'clock; the M900 shader
  // t = fract(atan2(x,-y)/2pi - from/360) must land t=0 at the from ray.
  assert.equal(conicGradientT(0, -1, 0), 0, 'top ray is t=0 for from 0deg');
  assert.equal(conicGradientT(0, -1, -90), 0.25, 'top ray is a quarter sweep after from -90deg');
  assert.equal(conicGradientT(-1, 0, -90), 0, 'left ray is t=0 for from -90deg');
  assert.equal(conicGradientT(1, 0, 0), 0.25, 'right ray is a quarter sweep after from 0deg');
  // Wraparound: from 360deg behaves like from 0deg.
  assert.equal(conicGradientT(0, -1, 360), 0);
});

test('M974 applyBackgroundGeometryToPlan honors an `at` center and drops unresolvable conic items to metadata-only', () => {
  const atProcedural = conicProceduralParams({
    type: 'conic',
    angle: 45,
    descriptor: 'at 30% 70%',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  });
  const plan = fakeLinearConicPlan();
  plan.items[0].gradient.stops = [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ];
  const info = new Map([['6|', { geometry: null, conic: new Map([[0, atProcedural]]), viewport: { width: 800, height: 600 } }]]);
  const applied = applyBackgroundGeometryToPlan(plan, info);
  const item = applied.plan.items[0];
  assert.equal(item.kind, 10);
  assert.ok(Math.abs(item.extra[0] - 45) < 1e-9, 'from angle packs');
  assert.ok(Math.abs(item.extra[1] - 13.2) < 1e-9, 'at 30% of 44px width packs');
  assert.ok(Math.abs(item.extra[2] - 30.8) < 1e-9, 'at 70% of 44px height packs');

  // A conic layer whose runtime item has no usable stops never paints.
  const broken = fakeLinearConicPlan();
  broken.items[0].gradient.stops = [];
  const dropped = applyBackgroundGeometryToPlan(broken, info);
  assert.equal(dropped.changed, true);
  assert.equal(dropped.plan.items.length, 0);
  const layer = dropped.plan.backgroundLayers[0].layers[0];
  assert.equal(layer.paint, 'metadata-only');
  assert.equal(layer.reason, 'conic-unresolved');
  assert.equal(layer.itemCount, 0);

  // Null input is inert; hostile item getters fail closed with BackgroundGeometryError + cause chain.
  assert.equal(applyBackgroundGeometryToPlan(null, null).changed, false);
  const hostilePlan = fakeLinearConicPlan();
  Object.defineProperty(hostilePlan.items[0], 'gradient', {
    configurable: true,
    get() { throw new Error('boom-gradient'); },
  });
  assert.throws(
    () => applyBackgroundGeometryToPlan(hostilePlan, info),
    (err) => err && err.name === 'BackgroundGeometryError' && err.code === 'AIR_ASSEMBLY_BG_GEOMETRY_FAILED'
      && causeChainIncludes(err, 'boom-gradient'),
  );
});

// ---------------------------------------------------------------------------
// End to end through the real StyleResolver + assembly
// ---------------------------------------------------------------------------

test('M974 assembly paints the crossy charge-orb conic as kind 10 with concrete stops (literal 40%)', () => {
  const { gl, handle } = build({
    html: '<div id="o" style="width:44px;height:44px;background: conic-gradient(from -90deg, rgb(166,225,92) 40%, rgba(0,0,0,0.14) 0)"></div>',
  });
  try {
    const result = handle.renderFrame(10);
    assert.equal(result.rendered, true);
    const instances = decodeNewInstances(gl);
    const conic = instances.filter((i) => i.params[0] === 10);
    assert.equal(conic.length, 1, 'exactly one conic paint instance');
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length, 0, 'conic never paints as linear');
    assert.deepEqual(conic[0].extra, [-90, 22, 22, 0], 'packed from/center match the CSS from -90deg at box center');
    assert.deepEqual(conic[0].posSize, [0, 0, 44, 44]);
    assert.ok(Math.abs(conic[0].color[0] - GREEN[0]) < 0.02);
    assert.ok(Math.abs(conic[0].color[1] - GREEN[1]) < 0.02);
    assert.ok(Math.abs(conic[0].color[2] - GREEN[2]) < 0.02);
    assert.equal(conic[0].color[3], 1, 'first stop alpha is non-zero on the packed instance');

    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror.length, 1);
    const layer = mirror[0].layers[0];
    assert.equal(layer.type, 'gradient', 'mirror layer is paintable, not the unsupported marker');
    assert.equal(layer.paint, 'single');
    assert.equal(layer.procedural.kind, 'conic');
    assert.equal(layer.procedural.fromAngleDeg, -90);
    assert.deepEqual(layer.procedural.stops.map((s) => s.offset), [0.4, 0.4], 'concrete 40% offsets on the mirror');
  } finally {
    closeHandle(handle);
  }
});

test('M974 assembly resolves var(--charge) per frame into the painted conic sweep', () => {
  const { gl, handle } = build({
    html: '<div id="o" style="--charge:40%;width:44px;height:44px;background: conic-gradient(from -90deg, rgb(166,225,92) var(--charge,0%), rgba(0,0,0,0.14) 0)"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const orb = handle.doc.getElementById('o');
    const mirrorLayer = () => handle.getBackgroundMirror().find((e) => e.nodeId === orb.nodeId).layers[0];
    assert.deepEqual(mirrorLayer().procedural.stops.map((s) => s.offset), [0.4, 0.4]);
    assert.equal(decodeNewInstances(gl).filter((i) => i.params[0] === 10).length, 1);

    orb.style.setProperty('--charge', '75%');
    const cursor = gl.state.draws.length;
    assert.equal(handle.renderFrame(20).rendered, true);
    assert.deepEqual(mirrorLayer().procedural.stops.map((s) => s.offset), [0.75, 0.75], 'per-frame --charge reaches the conic params');
    const instances = decodeNewInstances(gl, cursor);
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'updated frame still paints one conic');
    assert.deepEqual(instances.find((i) => i.params[0] === 10).extra, [-90, 22, 22, 0]);
  } finally {
    closeHandle(handle);
  }
});

test('M974 assembly keeps mixed conic + linear layers painting each layer in its own kind', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image:conic-gradient(from -90deg, rgb(166,225,92) 40%, rgba(0,0,0,0.14) 0), linear-gradient(90deg, red, blue)"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'conic layer paints as conic');
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length, 1, 'linear layer still paints as linear');
    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror[0].layers[0].procedural.kind, 'conic');
    assert.equal(mirror[0].layers[0].paint, 'single');
    assert.equal(mirror[0].layers[1].paint, 'single');
  } finally {
    closeHandle(handle);
  }
});

test('M974 assembly paints a sized conic into its background-size tile rectangle', () => {
  const { gl, handle } = build({
    html: '<div style="width:100px;height:50px;background-image:conic-gradient(from -90deg, rgb(166,225,92) 40%, rgba(0,0,0,0.14) 0);background-size:20px 10px;background-position:5px 6px;background-repeat:no-repeat"></div>',
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].params[0], 10, 'tiled conic keeps the conic kind');
    assert.deepEqual(instances[0].posSize, [5, 6, 20, 10]);
    assert.deepEqual(instances[0].extra, [-90, 10, 5, 0], 'center resolves per tile (20x10 box)');
    const mirror = handle.getBackgroundMirror();
    assert.equal(mirror[0].layers[0].paint, 'tiles');
  } finally {
    closeHandle(handle);
  }
});

test('M974 assembly pseudo-element conic paints as conic, never as linear', () => {
  const { gl, handle } = build({
    html: '<div class="p" style="position: relative; width: 60px; height: 40px;"></div>',
    cssTexts: ['.p::before { content: ""; position: absolute; left: 0; top: 0; width: 30px; height: 20px; background-image: conic-gradient(from -90deg, rgb(166,225,92) 40%, rgba(0,0,0,0.14) 0); }'],
  });
  try {
    assert.equal(handle.renderFrame(10).rendered, true);
    const instances = decodeNewInstances(gl);
    assert.equal(instances.filter((i) => i.params[0] === RENDER_KIND.LINEAR_GRAD).length, 0);
    assert.equal(instances.filter((i) => i.params[0] === 10).length, 1, 'pseudo conic paints as conic');
  } finally {
    closeHandle(handle);
  }
});
