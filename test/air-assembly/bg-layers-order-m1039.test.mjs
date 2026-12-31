// M1039: multi-layer background paint order + per-layer list cycling.
//
// Contract under test (CSS Backgrounds 3):
// - Layers are listed topmost FIRST: `background-image: linear-gradient(...),
//   url(card.png)` means the gradient paints OVER the image. The adapter
//   (`background-layers-adapter.mjs`) therefore returns layers in
//   CSS-declared order (index 0 = topmost) and never reorders; the render
//   plan is the sole reversal point (last CSS layer/bottom paints first).
// - Splitting a layer list on commas happens ONLY at top level: commas
//   inside `linear-gradient(90deg, red, blue)`, `rgba(...)`, or quoted
//   `url("a,b.png")` text must never split layers. The upstream parser
//   (`value-core-adapter` `parseBackgroundImageLayers` over the Rust value
//   kernel) is pinned here end-to-end together with the adapter's local
//   mirror (`splitBackgroundLayerList`), so a naive `value.split(',')`
//   regression at either boundary turns this file red.
// - Shorter per-layer lists (repeat/size/position/…) CYCLE modulo their
//   length over the layer count (§3.4): `background-repeat: no-repeat`
//   applies to every layer, never `undefined` past the list end. Pinned at
//   the adapter boundary (`cycleBackgroundLayerList` +
//   `normalizeBackgroundRepeatEntry`) and against the geometry consumer
//   (`resolveBackgroundGeometry`), which is the code that tiles in the
//   assembly draw boundary.
// - `background-color` is a single final value painted under all image
//   layers (render-plan BOX below the layers); it is never a per-layer
//   entry. Pinned via `expandShorthand('background', …)`: a trailing color
//   stays one `background-color`, and a color in a non-final layer makes
//   the shorthand invalid (null) instead of leaking into a layer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  adaptBackgroundLayersForPaint,
  backgroundLayerPaintOrder,
  cycleBackgroundLayerList,
  normalizeBackgroundRepeatEntry,
  splitBackgroundLayerList,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import { resolveBackgroundGeometry } from '../../src/air-assembly/background-geometry.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseBackgroundImageLayers = (text, options) => adapter.parseBackgroundImageLayers(text, options);
const expandShorthand = (prop, value, options) => adapter.expandShorthand(prop, value, options);

const STOPS = [
  { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
  { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
];

const linear = (extra = {}) => ({
  type: 'gradient',
  gradient: { type: 'linear', stops: STOPS },
  ...extra,
});
const radial = (extra = {}) => ({
  type: 'gradient',
  gradient: { type: 'radial', stops: STOPS },
  ...extra,
});
const conic = (extra = {}) => ({
  type: 'gradient',
  gradient: { type: 'conic', angle: 45, stops: STOPS },
  ...extra,
});
const urlLayer = (url, extra = {}) => ({ type: 'url', url, ...extra });

// ---------------------------------------------------------------------------
// Paint order: adapter keeps CSS-declared (topmost-first) order
// ---------------------------------------------------------------------------

test('M1039 adapter preserves CSS-declared order for gradient-over-url (topmost first)', () => {
  // background: linear-gradient(rgba overlay), url(card.png) — gradient OVER.
  const layers = parseBackgroundImageLayers(
    'linear-gradient(rgba(0,0,0,0.5), rgba(255,255,255,0.2)), url(card.png)');
  assert.ok(Array.isArray(layers) && layers.length === 2);
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.equal(adapted.length, 2);
  assert.equal(adapted[0].type, 'gradient', 'first CSS layer (gradient overlay) stays first/topmost');
  assert.equal(adapted[0].gradient.type, 'linear');
  assert.equal(adapted[1].type, 'url');
  assert.equal(adapted[1].url, 'card.png');
  // Paint order derived from the adapted list is bottom-first: url (1) then
  // gradient (0) — the render plan emits in exactly this order.
  assert.deepEqual(backgroundLayerPaintOrder(adapted.length), [1, 0]);
});

test('M1039 three-layer list keeps declared order through a conic rewrite', () => {
  // gradient overlay / conic / url: the conic layer in the middle rewrites
  // (paintable copy) but every entry keeps its CSS index.
  const layers = parseBackgroundImageLayers(
    'linear-gradient(90deg, red, blue), conic-gradient(from 45deg, red, blue), url(z.png)');
  assert.equal(layers.length, 3);
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.equal(adapted.length, 3);
  assert.deepEqual(adapted.map((layer) => layer.type), ['gradient', 'gradient', 'url']);
  assert.equal(adapted[0].gradient.type, 'linear', 'topmost linear stays on top');
  assert.equal(adapted[1].gradient.type, 'conic', 'middle conic keeps index 1');
  assert.equal(adapted[2].url, 'z.png', 'bottom url keeps index 2');
  assert.deepEqual(backgroundLayerPaintOrder(adapted.length), [2, 1, 0]);
});

test('M1039 hostile middle layer degrades in place without reordering siblings', () => {
  const hostile = {};
  Object.defineProperty(hostile, 'type', {
    enumerable: true,
    get() { throw new Error('unreadable layer'); },
  });
  const top = linear({ repeat: 'no-repeat' });
  const bottom = urlLayer('bottom.png', { repeat: 'repeat-x' });
  const adapted = adaptBackgroundLayersForPaint([top, hostile, bottom]);
  assert.equal(adapted.length, 3, 'hostile entry keeps its slot (no drop/shift)');
  assert.equal(adapted[0].type, 'gradient');
  assert.deepEqual(adapted[0].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.equal(adapted[1].type, 'conic-gradient', 'hostile layer fails closed as unsupported marker');
  assert.equal(adapted[1].gradient, null);
  assert.equal(adapted[2].type, 'url');
  assert.equal(adapted[2].url, 'bottom.png', 'bottom layer behind the hostile slot stays last');
  assert.deepEqual(adapted[2].backgroundRepeat, { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(backgroundLayerPaintOrder(adapted.length), [2, 1, 0]);
});

test('M1039 carrier-free lists keep identity and order (no reorder fast path)', () => {
  const layers = Object.freeze([linear(), urlLayer('a.png'), radial()]);
  assert.equal(adaptBackgroundLayersForPaint(layers), layers, 'unchanged list returned by reference');
  assert.deepEqual(backgroundLayerPaintOrder(0), []);
  assert.deepEqual(backgroundLayerPaintOrder(1), [0]);
  assert.deepEqual(backgroundLayerPaintOrder(2), [1, 0]);
});

// ---------------------------------------------------------------------------
// Top-level comma splitting: inner commas never split layers
// ---------------------------------------------------------------------------

test('M1039 splitBackgroundLayerList splits only at top-level commas', () => {
  const cases = [
    // [value, expected top-level parts (trimmed)]
    ['linear-gradient(90deg, red, blue), url(x.png)',
      ['linear-gradient(90deg, red, blue)', 'url(x.png)']],
    ['linear-gradient(rgba(0,0,0,0.5), rgb(255, 255, 255)), url(card.png)',
      ['linear-gradient(rgba(0,0,0,0.5), rgb(255, 255, 255))', 'url(card.png)']],
    ['url("a,b.png"), linear-gradient(90deg, red, blue)',
      ['url("a,b.png")', 'linear-gradient(90deg, red, blue)']],
    ["url('a,b.png'), url(c.png)",
      ["url('a,b.png')", 'url(c.png)']],
    ['radial-gradient(circle at 10px 20px, red 0%, blue 100%), conic-gradient(from 45deg, red, blue), url(z.png)',
      ['radial-gradient(circle at 10px 20px, red 0%, blue 100%)',
        'conic-gradient(from 45deg, red, blue)', 'url(z.png)']],
    // Escaped quote inside a quoted url must not end the quote early.
    ['url("a\\",b.png"), url(c.png)',
      ['url("a\\",b.png")', 'url(c.png)']],
    // Unbalanced close paren clamps at depth 0 (never negative).
    ['url(a.png)), url(b.png)',
      ['url(a.png))', 'url(b.png)']],
  ];
  for (const [value, expected] of cases) {
    const parts = splitBackgroundLayerList(value).map((part) => part.trim());
    assert.deepEqual(parts, expected, `top-level split of ${value}`);
    // A naive comma split would fragment every case above; pin that the
    // top-level result is strictly coarser than naive for at least the
    // gradient cases so this test cannot pass vacuously on plain lists.
  }
  assert.ok('linear-gradient(90deg, red, blue), url(x.png)'.split(',').length
    > splitBackgroundLayerList('linear-gradient(90deg, red, blue), url(x.png)').length,
  'naive split fragments inner gradient commas (regression guard premise)');
  assert.deepEqual(splitBackgroundLayerList(null), []);
  assert.deepEqual(splitBackgroundLayerList(42), []);
  assert.deepEqual(splitBackgroundLayerList(''), ['']);
});

test('M1039 upstream parser never splits layers on inner gradient/rgba/url commas', () => {
  const cases = [
    ['linear-gradient(90deg, red, blue), url(x.png)', ['gradient:linear', 'url:x.png']],
    ['linear-gradient(rgba(0,0,0,0.5), rgba(255,255,255,0.2)), url(card.png)',
      ['gradient:linear', 'url:card.png']],
    ['url("a,b.png"), linear-gradient(90deg, red, blue)', ['url:a,b.png', 'gradient:linear']],
    ["url('a,b.png'), url(c.png)", ['url:a,b.png', 'url:c.png']],
    // Double-position stop spellings keep extra commas inside the gradient
    // parens; percent fractions are used here because the kernel layer
    // decoder rejects length stop positions (the adapter double-offsets the
    // stop base, pinned as an honest todo below).
    ['repeating-linear-gradient(45deg, red 0 10%, blue 10% 20%), radial-gradient(circle, red, blue)',
      ['gradient:linear', 'gradient:radial']],
    ['conic-gradient(from 10deg at 50% 50%, red, blue), linear-gradient(90deg, red, blue)',
      ['gradient:conic', 'gradient:linear']],
  ];
  for (const [value, expected] of cases) {
    const layers = parseBackgroundImageLayers(value);
    assert.ok(Array.isArray(layers), `parses: ${value}`);
    assert.equal(layers.length, expected.length, `layer count for ${value}`);
    assert.deepEqual(
      layers.map((layer) => (layer.type === 'url' ? `url:${layer.url}` : `gradient:${layer.gradient.type}`)),
      expected,
      `declared order for ${value}`,
    );
    // The adapter must agree with the parser on count and order.
    const adapted = adaptBackgroundLayersForPaint(layers);
    assert.equal(adapted.length, layers.length, `adapter keeps count for ${value}`);
    assert.deepEqual(adapted.map((layer) => layer.type), layers.map((layer) => layer.type));
  }
});

test(
  'M1039 upstream parser accepts gradient layers with px-length stop positions',
  { todo: 'value-core-adapter parseBackgroundImageLayers throws VALUE_CORE_ADAPTER_KERNEL_FAILURE ("non-calc gradient stop length carries calc text fields") on any gradient layer with a px/em stop length position; the adapter parseGradient path handles them, so the double-offset in decodeGradientStopLength is the src gap' },
  () => {
    const layers = parseBackgroundImageLayers(
      'repeating-linear-gradient(45deg, red 0 10px, blue 10px 20px), radial-gradient(circle, red, blue)',
    );
    assert.ok(Array.isArray(layers), 'parses: px-length stop positions');
    assert.equal(layers.length, 2, 'layer count for px-length stops');
    assert.deepEqual(
      layers.map((layer) => (layer.type === 'url' ? `url:${layer.url}` : `gradient:${layer.gradient.type}`)),
      ['gradient:linear', 'gradient:radial'],
    );
  },
);

// ---------------------------------------------------------------------------
// Per-layer list cycling (CSS Backgrounds 3 §3.4)
// ---------------------------------------------------------------------------

test('M1039 cycleBackgroundLayerList cycles modulo list length, never undefined', () => {
  assert.deepEqual(cycleBackgroundLayerList(['no-repeat'], 3),
    ['no-repeat', 'no-repeat', 'no-repeat'], 'single repeat entry covers all layers');
  assert.deepEqual(cycleBackgroundLayerList(['a', 'b'], 5), ['a', 'b', 'a', 'b', 'a']);
  assert.deepEqual(cycleBackgroundLayerList(['a', 'b', 'c'], 2), ['a', 'b'],
    'list longer than layer count truncates from the front');
  assert.deepEqual(cycleBackgroundLayerList([], 3, (i) => `auto${i}`), ['auto0', 'auto1', 'auto2'],
    'empty list falls back per layer');
  assert.deepEqual(cycleBackgroundLayerList(null, 2, () => 'auto'), ['auto', 'auto']);
  assert.deepEqual(cycleBackgroundLayerList(['x'], 0), []);
  assert.deepEqual(cycleBackgroundLayerList(['x'], -1), []);
  assert.deepEqual(cycleBackgroundLayerList(['x'], NaN), []);
  // The bug this guards: direct indexing of a short list yields undefined.
  const short = ['no-repeat'];
  assert.equal(short[2], undefined, 'premise: direct indexing really does run off the end');
  assert.equal(cycleBackgroundLayerList(short, 3)[2], 'no-repeat');
});

test('M1039 geometry consumer cycles repeat/size/position lists over 3 layers', () => {
  const geometry = resolveBackgroundGeometry(new Map([
    ['background-repeat', 'no-repeat, repeat-x'],
    ['background-size', '100px 50px'],
    ['background-position', '10px 20px, 50% 50%'],
  ]), { layerCount: 3, viewport: { width: 300, height: 200 } });
  assert.ok(geometry, 'geometry resolves for 3 layers');
  assert.equal(geometry.layers.length, 3);
  // Repeat cycles [no-repeat, repeat-x] -> index 2 takes entry 0 again.
  assert.deepEqual(geometry.layers.map((layer) => layer.repeat), [
    { x: 'no-repeat', y: 'no-repeat' },
    { x: 'repeat', y: 'no-repeat' },
    { x: 'no-repeat', y: 'no-repeat' },
  ]);
  // Single-entry size list repeats verbatim for every layer.
  for (const layer of geometry.layers) {
    assert.equal(layer.size.kind, 'length');
    assert.deepEqual([layer.size.width.value, layer.size.height.value], [100, 50]);
  }
  // Position cycles [10px 20px, 50% 50%] -> layer 2 reuses 10px 20px.
  assert.deepEqual(geometry.layers[2].position, geometry.layers[0].position);
  assert.notDeepEqual(geometry.layers[1].position, geometry.layers[0].position);
});

test('M1039 repeat normalization: present axes, absent axes, and bogus-axis degradation', () => {
  // Full two-keyword and repeat-x/y forms.
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'repeat-x' }),
    { x: 'repeat', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ repeat: 'space no-repeat' }),
    { x: 'space', y: 'no-repeat' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'no-repeat', y: 'REPEAT' } }),
    { x: 'no-repeat', y: 'repeat' });
  // Genuinely absent axis mirrors the present axis (computed-form fill).
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'round' } }),
    { x: 'round', y: 'round' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { y: 'space' } }),
    { x: 'space', y: 'space' });
  // M1039 fix: a PRESENT but bogus axis degrades to the CSS initial
  // (`repeat`, as in background-geometry), never by copying the sibling:
  // {x:'bogus', y:'space'} must not become {x:'space', y:'space'}.
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'bogus', y: 'space' } }),
    { x: 'repeat', y: 'space' });
  assert.deepEqual(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'space', y: 'bogus' } }),
    { x: 'space', y: 'repeat' });
  // Both axes bogus/absent stays carrier-free (null), incl. the M935 pin.
  assert.equal(normalizeBackgroundRepeatEntry({ backgroundRepeat: { x: 'sideways', y: 3 } }), null);
  assert.equal(normalizeBackgroundRepeatEntry({ repeat: 'bogus' }), null);
  // The fixed normalization flows through the adapter stamp.
  const adapted = adaptBackgroundLayersForPaint([
    linear({ backgroundRepeat: { x: 'bogus', y: 'space' } }),
  ]);
  assert.deepEqual(adapted[0].backgroundRepeat, { x: 'repeat', y: 'space' });
});

test('M1039 adapter stamps cycled repeat flags per layer without mutating inputs', () => {
  // Simulates a caller fanning a 1-entry repeat list over 2 layers via the
  // cycling helper, then adapting: each layer carries its own stamp at its
  // own index, inputs untouched.
  const entries = cycleBackgroundLayerList(['no-repeat'], 2);
  const layers = [linear({ repeat: entries[0] }), urlLayer('a.png', { repeat: entries[1] })];
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.deepEqual(adapted[0].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.deepEqual(adapted[1].backgroundRepeat, { x: 'no-repeat', y: 'no-repeat' });
  assert.equal(layers[0].backgroundRepeat, undefined, 'input layer 0 not mutated');
  assert.equal(layers[1].backgroundRepeat, undefined, 'input layer 1 not mutated');
  assert.notEqual(adapted[0], layers[0], 'stamped layers are copies');
});

// ---------------------------------------------------------------------------
// background-color: single final value under all layers, never per-layer
// ---------------------------------------------------------------------------

test('M1039 background shorthand keeps a single final color and rejects mid-list colors', () => {
  const expanded = expandShorthand(
    'background', 'linear-gradient(rgba(0,0,0,0.5), blue), url(card.png) no-repeat, red');
  assert.ok(expanded, 'two-layer shorthand with final color expands');
  assert.equal(expanded['background-color'], 'red', 'one final background-color for the element');
  assert.deepEqual(
    splitBackgroundLayerList(expanded['background-image']).map((s) => s.trim()),
    ['linear-gradient(rgba(0,0,0,0.5), blue)', 'url(card.png)'],
    'color does not become a third image layer',
  );
  const layers = parseBackgroundImageLayers(expanded['background-image']);
  assert.equal(layers.length, 2, 'exactly the two image layers, color excluded');

  // A color in a non-final layer is invalid CSS: the whole shorthand is
  // rejected rather than smuggling the color into a per-layer slot.
  assert.equal(
    expandShorthand('background', 'red, url(card.png)'), null,
    'non-final color invalidates the shorthand',
  );
  assert.equal(
    expandShorthand('background', 'url(a.png) red, linear-gradient(red, blue)'), null,
    'color on a non-final layer invalidates the shorthand',
  );
});
