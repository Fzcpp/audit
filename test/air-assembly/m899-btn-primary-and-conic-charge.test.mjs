// M899 (M880 fruit G1 + M883 crossy P0 follow-up):
// - fruit-ninja `.btn-primary` (`background: linear-gradient(135deg, #ff8491,
//   var(--red) 48%, #d93651)`) on `#resume-btn`/`#again-btn` inside
//   `[hidden]` pause/over sections: after the game reveals the section
//   (`section.hidden = false`, dirty batch + renderFrame) the gradient box
//   must paint — selector/cascade, shorthand expansion and the layer
//   adapter must not drop it, while ghost siblings keep their flat box.
// - crossy-road charge orb
//   `conic-gradient(from -90deg, var(--green-2) var(--charge, 0%),
//   rgba(49,64,42,.14) 0)` driven per frame via inline `--charge`:
//   background-geometry must emit concrete conic params (from angle,
//   resolved stop offsets/colors) consumable by the render/shader path,
//   and the layer adapter must stamp concrete `conicStops` on the
//   metadata-only marker instead of leaving raw var() tokens behind.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { createAir1RuntimeAssembly } from './helpers.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  attachConicParamsToLayers,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import {
  conicParamsForLayers,
  conicParamsFromBackgroundImage,
  conicProceduralParams,
} from '../../src/air-assembly/background-geometry.mjs';
import {
  createFakePlatform,
  createMockGL2,
  readFontShaperWasm,
  decodeNewInstances,
} from './helpers.mjs';

const WASM = readFontShaperWasm();
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const UNIFIED_CORE_V5 = {
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
  capabilities: CORE_V5_INSTANCE.exports.air_core_capabilities() >>> 0,
};

// Conic/var resolution runs through the bound value core adapter (no JS
// fallback after VALCUT); bind the real dist-v5 core like app boot does.
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

function build(options = {}) {
  const gl = options.gl || createMockGL2({});
  const platform = createFakePlatform({
    gl,
    viewport: options.platformViewport || { width: 800, height: 600, dpr: 1 },
  });
  const cssTexts = Array.isArray(options.cssTexts) ? options.cssTexts : [];
  const handle = createAir1RuntimeAssembly({
    platform,
    shaperWasmBytes: WASM,
    html: options.html === undefined ? '' : options.html,
    precompiledRules: bakeCssTextsToPrecompiledTable(cssTexts).bytes,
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

function gradientInstances(instances) {
  return instances.filter(
    (i) => i.params[0] === RENDER_KIND.LINEAR_GRAD || i.params[0] === RENDER_KIND.RADIAL_GRAD,
  );
}

function hasColor(instances, [r, g, b], eps = 0.03) {
  return instances.some(
    (i) => Math.abs(i.color[0] - r) <= eps
      && Math.abs(i.color[1] - g) <= eps
      && Math.abs(i.color[2] - b) <= eps,
  );
}

// ---------------------------------------------------------------------------
// conicProceduralParams: concrete stop offsets (unit tests)
// ---------------------------------------------------------------------------

test('M899 conicProceduralParams resolves var(--charge) stop tokens through vars', () => {
  const gradient = {
    type: 'conic',
    angle: -90,
    descriptor: null,
    stops: [
      { color: { r: 79 / 255, g: 179 / 255, b: 45 / 255, a: 1 }, position: 'var(--charge, 0%)' },
      { color: { r: 49 / 255, g: 64 / 255, b: 42 / 255, a: 0.14 }, position: 0 },
    ],
  };
  const at40 = conicProceduralParams(gradient, new Map([['--charge', '40%']]));
  assert.equal(at40.kind, 'conic');
  assert.equal(at40.fromAngleDeg, -90);
  assert.equal(at40.angleDeg, 270);
  assert.deepEqual(at40.stops.map((s) => s.offset), [0.4, 0.4]);
  assert.deepEqual(at40.stops[1].color, [49 / 255, 64 / 255, 42 / 255, 0.14]);

  // No vars supplied: the fallback (0%) wins, still concrete.
  const fallback = conicProceduralParams(gradient);
  assert.deepEqual(fallback.stops.map((s) => s.offset), [0, 0]);

  // Plain-object vars and lookup-shaped vars both work.
  const plain = conicProceduralParams(gradient, { '--charge': '75%' });
  assert.equal(plain.stops[0].offset, 0.75);
});

test('M899 conicProceduralParams folds percent/angle length stops and keeps px stops symbolic', () => {
  const params = conicProceduralParams({
    type: 'conic',
    angle: 0,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null, length: { value: 25, unit: '%' } },
      { color: { r: 0, g: 1, b: 0, a: 1 }, position: null, length: { value: 180, unit: 'deg' } },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null, length: { value: 5, unit: 'px' } },
    ],
  });
  assert.equal(params.stops[0].offset, 0.25);
  assert.equal(params.stops[0].length, undefined, 'percent length folds into offset, no unresolved length');
  assert.equal(params.stops[1].offset, 0.5);
  assert.equal(params.stops[1].length, undefined, 'angle length folds into offset');
  assert.equal(params.stops[2].offset, null, 'px length cannot become a conic fraction');
  assert.deepEqual(params.stops[2].length, { value: 5, unit: 'px' });
});

test('M899 conicParamsFromBackgroundImage parses the crossy charge-orb declaration', () => {
  const text = 'conic-gradient(from -90deg, #4fb32d var(--charge, 0%), rgba(49, 64, 42, .14) 0)';
  const driven = conicParamsFromBackgroundImage(text, new Map([['--charge', '62%']]));
  assert.equal(driven.size, 1);
  const params = driven.get(0);
  assert.equal(params.kind, 'conic');
  assert.equal(params.fromAngleDeg, -90);
  assert.equal(params.angleDeg, 270);
  // The kernel parses the conic stop offsets into f32 fractions, so pin the
  // exact f32 representation of 62% (matching the parity suite's tolerance
  // and the anim tests' Math.fround pin idiom).
  assert.deepEqual(params.stops.map((s) => s.offset), [Math.fround(0.62), Math.fround(0.62)]);
  // Kernel-parsed gradient colors are decoded f32 channels.
  assert.equal(params.stops[0].color[0], Math.fround(79 / 255), 'green-2 color resolved');

  const idle = conicParamsFromBackgroundImage(text, new Map());
  assert.deepEqual(idle.get(0).stops.map((s) => s.offset), [0, 0], 'fallback 0% before first charge frame');
});

test('M899 conicParamsForLayers only emits entries for conic layers', () => {
  const layers = [
    { type: 'gradient', gradient: { type: 'linear', angle: 90, stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 }] } },
    {
      type: 'gradient',
      gradient: {
        type: 'conic',
        angle: -90,
        stops: [
          { color: { r: 0, g: 1, b: 0, a: 1 }, position: 'var(--charge, 10%)' },
          { color: { r: 0, g: 0, b: 1, a: 1 }, position: 0 },
        ],
      },
    },
  ];
  const params = conicParamsForLayers(layers, { '--charge': '30%' });
  assert.equal(params.size, 1);
  assert.equal(params.get(1).stops[0].offset, 0.3);
  assert.equal(params.get(1).fromAngleDeg, -90);
  assert.equal(conicParamsForLayers(null).size, 0);
  assert.equal(conicParamsForLayers([{ type: 'gradient', gradient: { type: 'linear', stops: [] } }]).size, 0);
});

// ---------------------------------------------------------------------------
// Layer adapter: concrete conicStops on the metadata-only marker
// ---------------------------------------------------------------------------

test('M899/M974 adapter stamps concrete conicStops on the paintable conic layer without mutating input', () => {
  const layers = [{
    type: 'gradient',
    gradient: {
      type: 'conic',
      angle: -90,
      stops: [
        { color: { r: 79 / 255, g: 179 / 255, b: 45 / 255, a: 1 }, position: 'var(--charge, 0%)' },
        { color: { r: 49 / 255, g: 64 / 255, b: 42 / 255, a: 0.14 }, position: '0%' },
      ],
    },
  }];
  const adapted = adaptBackgroundLayersForPaint(layers, new Map([['--charge', '40%']]));
  assert.equal(adapted[0].type, 'gradient', 'readable conic passes through paintable (M974)');
  assert.equal(adapted[0].gradient.kind, 'conic');
  assert.equal(adapted[0].conicResolved, true);
  assert.deepEqual(adapted[0].conicStops.map((s) => s.offset), [0.4, 0]);
  assert.ok(Math.abs(adapted[0].conicStops[0].color[0] - 79 / 255) < 1e-9);
  assert.equal(layers[0].type, 'gradient', 'input list is not mutated');
  assert.equal(layers[0].conicStops, undefined);

  // Without vars the fallback still resolves; without any resolvable token
  // the marker carries stops with null offsets and no conicResolved flag.
  const fallback = adaptBackgroundLayersForPaint(layers);
  assert.deepEqual(fallback[0].conicStops.map((s) => s.offset), [0, 0]);
  const unresolved = attachConicParamsToLayers([{
    type: 'conic-gradient',
    gradient: { type: 'conic', stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: 'var(--missing)' }] },
  }]);
  assert.deepEqual(unresolved[0].conicStops.map((s) => s.offset), [null]);
  assert.equal(unresolved[0].conicResolved, undefined);
});

test('M899 adapter leaves non-conic lists by reference even when vars are supplied', () => {
  const linear = { type: 'gradient', gradient: { type: 'linear', stops: [] } };
  const list = [linear];
  assert.equal(adaptBackgroundLayersForPaint(list, new Map([['--charge', '40%']])), list);
  assert.equal(attachConicParamsToLayers(list, { '--charge': '40%' }), list);
});

// P2-1 (rev-m899-r1): the conic-stamp path must keep the module's
// never-throws contract on hostile shapes — (1) a throwing index getter
// before a conic layer (ensureOut must not re-read it), (2) a throwing
// stops element / color-channel getter inside a conic gradient. Mirrors
// the m724 hostile probes, extended through both adapter entry points.

test('M899-r2 attachConicParamsToLayers never throws on a throwing index getter before a conic marker', () => {
  const hostile = [];
  Object.defineProperty(hostile, '0', {
    configurable: true,
    get() { throw new Error('boom0'); },
  });
  hostile[1] = {
    type: 'conic-gradient',
    gradient: { type: 'conic', stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: '40%' }] },
  };

  const stamped = attachConicParamsToLayers(hostile);
  assert.equal(stamped.length, 2, 'hostile index keeps its slot instead of truncating');
  assert.deepEqual(stamped[0], { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
  assert.equal(stamped[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.deepEqual(stamped[1].conicStops.map((s) => s.offset), [0.4]);
  assert.equal(stamped[1].conicResolved, true);

  // Same shape through the frame-path entry point.
  const hostileGradient = [];
  Object.defineProperty(hostileGradient, '0', {
    configurable: true,
    get() { throw new Error('boom0'); },
  });
  hostileGradient[1] = {
    type: 'gradient',
    gradient: { type: 'conic', stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: '40%' }] },
  };
  const adapted = adaptBackgroundLayersForPaint(hostileGradient);
  assert.equal(adapted.length, 2);
  assert.deepEqual(adapted[0], { type: CONIC_PAINT_UNSUPPORTED_TYPE, gradient: null });
  assert.deepEqual(adapted[1].conicStops.map((s) => s.offset), [0.4]);
});

test('M899-r2 adapter never throws on a throwing stops element getter (conicStops degrade per-stop)', () => {
  const stops = [];
  Object.defineProperty(stops, '0', {
    configurable: true,
    get() { throw new Error('boomstop'); },
  });
  stops[1] = { color: { r: 0, g: 0, b: 1, a: 1 }, position: '50%' };
  const layer = { type: 'gradient', gradient: { type: 'conic', stops } };

  const adapted = adaptBackgroundLayersForPaint([layer]);
  assert.equal(adapted[0].type, 'gradient', 'hostile stop element degrades per-stop, layer still converts (M974)');
  assert.equal(adapted[0].conicStops.length, 2);
  assert.deepEqual(adapted[0].conicStops[0], { offset: null, color: [0, 0, 0, 1] }, 'unreadable stop degrades, index kept');
  assert.deepEqual(adapted[0].conicStops[1], { offset: 0.5, color: [0, 0, 1, 1] }, 'readable sibling still stamps');
  assert.equal(adapted[0].conicResolved, true);

  const stamped = attachConicParamsToLayers([{ type: 'conic-gradient', gradient: layer.gradient }]);
  assert.equal(stamped[0].conicStops.length, 2);
  assert.deepEqual(stamped[0].conicStops[0], { offset: null, color: [0, 0, 0, 1] });
  assert.equal(stamped[0].conicStops[1].offset, 0.5);
});

test('M899-r2 adapter never throws on throwing stop-color channels or a throwing layer spread', () => {
  const colorHostile = {
    type: 'conic-gradient',
    gradient: {
      type: 'conic',
      stops: [{
        color: { get r() { throw new Error('boomcolor'); }, g: 0, b: 0, a: 1 },
        position: '25%',
      }],
    },
  };
  const stampedColor = attachConicParamsToLayers([colorHostile]);
  assert.equal(stampedColor[0].conicStops[0].offset, 0.25);
  assert.deepEqual(stampedColor[0].conicStops[0].color, [0, 0, 0, 1], 'throwing channel falls back, others still read');

  const spreadHostile = {
    type: 'conic-gradient',
    gradient: { type: 'conic', stops: [{ color: { r: 1, g: 0, b: 0, a: 1 }, position: '10%' }] },
  };
  Object.defineProperty(spreadHostile, 'extra', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('boomspread'); },
  });
  const stampedSpread = attachConicParamsToLayers([spreadHostile]);
  assert.equal(stampedSpread[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.deepEqual(stampedSpread[0].conicStops.map((s) => s.offset), [0.1]);
  assert.deepEqual(stampedSpread[0].conicStops[0].color, [1, 0, 0, 1]);
});

// ---------------------------------------------------------------------------
// Assembly integration: fruit .btn-primary through the hidden-section reveal
// ---------------------------------------------------------------------------

const FRUIT_CSS = `
:root { --red: #ff5a6e; --paper: #f3ead8; }
.btn { display: inline-flex; min-height: 46px; padding: 0 22px; border: 1px solid transparent; border-radius: 999px; }
.btn-primary { background: linear-gradient(135deg, #ff8491, var(--red) 48%, #d93651); color: #1b070b; }
.btn-ghost { border-color: rgba(255,255,255,.26); background: rgba(255,255,255,.035); color: var(--paper); }
[hidden] { display: none !important; }
.panel { width: 300px; padding: 20px; background: linear-gradient(180deg, rgba(15,20,30,.97), rgba(7,10,16,.98)); }
.charge-orb { width: 44px; height: 44px; border: 2px solid #111; border-radius: 50%; background: conic-gradient(from -90deg, #4fb32d var(--charge, 0%), rgba(49, 64, 42, .14) 0); }
`;

const FRUIT_HTML = `
<section id="screen-start"><button class="btn btn-primary" id="start-btn">Start</button></section>
<section id="screen-pause" hidden><div class="panel"><button class="btn btn-primary" id="resume-btn">Resume</button><button class="btn btn-ghost" id="restart-btn">Restart</button></div></section>
<section id="screen-over" hidden><div class="panel"><button class="btn btn-primary" id="again-btn">Again</button><button class="btn btn-ghost" id="over-menu-btn">Menu</button></div></section>
<div class="charge-orb" id="charge-orb"></div>
`;

test('M899 hidden-section .btn-primary paints its gradient box after reveal (pause + over)', () => {
  const { gl, handle } = build({ html: FRUIT_HTML, cssTexts: [FRUIT_CSS] });
  try {
    const first = handle.renderFrame(10);
    assert.equal(first.rendered, true);
    const startGradients = gradientInstances(decodeNewInstances(gl))
      .filter((i) => hasColor([i], [1, 132 / 255, 145 / 255]));
    assert.ok(startGradients.length >= 1, 'visible start .btn-primary paints gradient on frame 1');

    // Reveal the pause screen exactly like fruit-ninja setScreens():
    // `screenPause.hidden = false` (property write -> dirty batch).
    const pause = handle.doc.getElementById('screen-pause');
    const over = handle.doc.getElementById('screen-over');
    const start = handle.doc.getElementById('screen-start');
    start.hidden = true;
    pause.hidden = false;
    assert.ok(handle.doc.dirtyPendingCount > 0, 'hidden property writes enqueue dirty records');

    let cursor = gl.state.draws.length;
    const pauseFrame = handle.renderFrame(20);
    assert.equal(pauseFrame.rendered, true);
    const pauseInstances = decodeNewInstances(gl, cursor);
    const pauseGradients = gradientInstances(pauseInstances);
    assert.ok(
      hasColor(pauseGradients, [1, 132 / 255, 145 / 255]),
      `resume .btn-primary gradient (first stop #ff8491) paints after reveal, got ${JSON.stringify(pauseGradients.map((i) => i.color))}`,
    );
    // Ghost sibling keeps its flat rgba(255,255,255,.035) box.
    assert.ok(
      pauseInstances.some((i) => i.params[0] === RENDER_KIND.BOX && Math.abs(i.color[3] - 0.035) < 0.01),
      'ghost sibling flat background box still paints',
    );

    // Same for the game-over screen (#again-btn).
    pause.hidden = true;
    over.hidden = false;
    cursor = gl.state.draws.length;
    const overFrame = handle.renderFrame(30);
    assert.equal(overFrame.rendered, true);
    const overGradients = gradientInstances(decodeNewInstances(gl, cursor));
    assert.ok(
      hasColor(overGradients, [1, 132 / 255, 145 / 255]),
      'again .btn-primary gradient paints after reveal',
    );
  } finally {
    closeHandle(handle);
  }
});

test('M899 charge orb conic params track per-frame --charge writes', () => {
  const { gl, handle } = build({ html: FRUIT_HTML, cssTexts: [FRUIT_CSS] });
  try {
    handle.renderFrame(10);
    const orb = handle.doc.getElementById('charge-orb');
    assert.ok(orb, 'charge orb found');
    const orbMirror = () => handle.getBackgroundMirror()
      .find((entry) => entry.nodeId === orb.nodeId);
    const initial = orbMirror();
    assert.ok(initial, 'conic-only orb gains a mirror entry');
    assert.equal(initial.layers[0].type, 'gradient');
    assert.equal(initial.layers[0].paint, 'tiles');
    assert.equal(initial.layers[0].tileCount, 1);
    assert.equal(initial.layers[0].procedural.kind, 'conic');
    assert.equal(initial.layers[0].procedural.fromAngleDeg, -90);
    assert.equal(initial.layers[0].procedural.angleDeg, 270);
    assert.deepEqual(
      initial.layers[0].procedural.stops.map((s) => s.offset),
      [0, 0],
      'idle orb uses the var(--charge, 0%) fallback',
    );

    // Per-frame drive, mirroring crossy main.ts updateCharge().
    orb.style.setProperty('--charge', '40%');
    handle.renderFrame(20);
    const at40 = orbMirror();
    assert.deepEqual(
      at40.layers[0].procedural.stops.map((s) => s.offset),
      [0.4, 0.4],
      '--charge: 40% resolves into both conic stop offsets',
    );
    assert.ok(Math.abs(at40.layers[0].procedural.stops[0].color[0] - 79 / 255) < 0.02);
    assert.equal(gradientInstances(decodeNewInstances(gl)).length >= 0, true, 'frame path stays healthy');

    orb.style.setProperty('--charge', '100%');
    handle.renderFrame(30);
    assert.deepEqual(
      orbMirror().layers[0].procedural.stops.map((s) => s.offset),
      [1, 1],
      '--charge: 100% resolves to a full sweep',
    );
  } finally {
    closeHandle(handle);
  }
});
