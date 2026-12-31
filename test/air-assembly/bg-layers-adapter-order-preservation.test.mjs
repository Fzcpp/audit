// M1361: background-layers-adapter CSS order + per-layer metadata pairing.
//
// Contract under test (CSS Backgrounds 3):
// - The adapter (`adaptBackgroundLayersForPaint`) returns layers in
//   CSS-declared order: index 0 is the FIRST/topmost layer. It never
//   reverses, sorts (by type or otherwise), or drops entries. The render
//   plan is the sole reversal point (it paints the last CSS layer first);
//   `backgroundLayerPaintOrder` names that paint order and the adapter
//   must NOT apply it to its output array.
// - Every layer keeps its OWN size/position/repeat/origin/clip metadata
//   paired with its OWN gradient/url handle. A rewrite (paintable conic
//   conversion, unsupported marker, hostile degradation, repeat stamp)
//   must never attach layer 1's `background-size` (or geometry record) to
//   layer 0's gradient — the misalignment these tests pin by giving every
//   layer distinct, recognizable metadata and stop colors.
// - Special layers (readable conic, malformed conic, hostile layers) are
//   converted/deferred IN PLACE: preceding and following valid layers keep
//   their indexes, handles, and metadata.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  CONIC_PAINT_UNSUPPORTED_TYPE,
  adaptBackgroundLayersForPaint,
  adaptBoxExtrasForPaint,
  attachConicParamsToLayers,
  backgroundLayerPaintOrder,
} from '../../src/air-assembly/background-layers-adapter.mjs';
import { createValueCoreAdapter } from '../../src/air-style/value-core-adapter.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const parseBackgroundImageLayers = (text, options) => adapter.parseBackgroundImageLayers(text, options);

// --- Self-contained layer factories (distinct metadata per layer) ----------

const RED_STOPS = [
  { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
  { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
];
const BLUE_STOPS = [
  { color: { r: 0, g: 0, b: 1, a: 1 }, position: 0 },
  { color: { r: 0, g: 0.5, b: 1, a: 1 }, position: 1 },
];
const CONIC_STOPS = [
  { color: { r: 0, g: 1, b: 0.25, a: 1 }, position: 0.25 },
  { color: { r: 0.1, g: 0.2, b: 0.3, a: 0.9 }, position: 0.75 },
];

function geometry(tag) {
  return {
    size: `${tag}px ${tag}px`,
    position: `${tag}px ${tag}px`,
    repeat: { x: 'repeat', y: 'repeat' },
    origin: 'content-box',
    clip: 'border-box',
    tag,
  };
}

// `meta` carries the distinct per-layer geometry the pairing assertions
// check: every field differs per layer index so any cross-layer swap,
// sort, or drop turns these tests red.
function meta(index) {
  const sizes = ['100px 10px', '50px 50px', '20px 20px'];
  const positions = ['0px 0px', '5px 6px', '9px 9px'];
  const repeats = ['no-repeat', 'repeat-x', 'space'];
  const origins = ['border-box', 'content-box', 'padding-box'];
  const clips = ['padding-box', 'border-box', 'content-box'];
  const normalizedRepeats = [
    { x: 'no-repeat', y: 'no-repeat' },
    { x: 'repeat', y: 'no-repeat' },
    { x: 'space', y: 'space' },
  ];
  return {
    index,
    size: sizes[index],
    position: positions[index],
    repeat: repeats[index],
    origin: origins[index],
    clip: clips[index],
    backgroundSize: sizes[index],
    backgroundPosition: positions[index],
    backgroundOrigin: origins[index],
    backgroundClip: clips[index],
    normalizedRepeat: normalizedRepeats[index],
    geometry: geometry(index + 1),
  };
}

function linearLayer(index) {
  const m = meta(index);
  return {
    type: 'gradient',
    gradient: { type: 'linear', stops: index === 0 ? RED_STOPS : BLUE_STOPS },
    size: m.size,
    position: m.position,
    repeat: m.repeat,
    origin: m.origin,
    clip: m.clip,
    backgroundSize: m.backgroundSize,
    backgroundPosition: m.backgroundPosition,
    backgroundOrigin: m.backgroundOrigin,
    backgroundClip: m.backgroundClip,
    backgroundGeometry: m.geometry,
  };
}

function urlLayer(index, url) {
  const m = meta(index);
  return {
    type: 'url',
    url,
    size: m.size,
    position: m.position,
    repeat: m.repeat,
    origin: m.origin,
    clip: m.clip,
    backgroundSize: m.backgroundSize,
    backgroundPosition: m.backgroundPosition,
    backgroundOrigin: m.backgroundOrigin,
    backgroundClip: m.backgroundClip,
    backgroundGeometry: m.geometry,
  };
}

function conicLayer(index) {
  const m = meta(index);
  return {
    type: 'gradient',
    gradient: { type: 'conic', angle: 45, stops: CONIC_STOPS },
    size: m.size,
    position: m.position,
    repeat: m.repeat,
    origin: m.origin,
    clip: m.clip,
    backgroundSize: m.backgroundSize,
    backgroundPosition: m.backgroundPosition,
    backgroundOrigin: m.backgroundOrigin,
    backgroundClip: m.backgroundClip,
    backgroundGeometry: m.geometry,
  };
}

// Assert `layer` still pairs index `i`'s metadata with its own handle.
// `m.geometry` is a fresh record per `meta()` call, so identity against
// `m.geometry` only holds when the caller passed the metadata through;
// compare the record's content/tag instead of identity.
function assertOwnMetadata(layer, m, label) {
  assert.equal(layer.size, m.size, `${label}: own size`);
  assert.equal(layer.position, m.position, `${label}: own position`);
  assert.equal(layer.origin, m.origin, `${label}: own origin`);
  assert.equal(layer.clip, m.clip, `${label}: own clip`);
  assert.equal(layer.backgroundSize, m.backgroundSize, `${label}: own backgroundSize`);
  assert.equal(layer.backgroundPosition, m.backgroundPosition, `${label}: own backgroundPosition`);
  assert.equal(layer.backgroundOrigin, m.backgroundOrigin, `${label}: own backgroundOrigin`);
  assert.equal(layer.backgroundClip, m.backgroundClip, `${label}: own backgroundClip`);
  assert.deepEqual(layer.backgroundGeometry, m.geometry, `${label}: own geometry record`);
  assert.deepEqual(layer.backgroundRepeat, m.normalizedRepeat, `${label}: own normalized repeat`);
}

// --- Core triple: [linear(red), url, linear(blue)] -------------------------

test('M1361 adapter keeps CSS order and per-layer pairing for [linear, url, linear]', () => {
  const layers = [linearLayer(0), urlLayer(1, 'img.png'), linearLayer(2)];
  const adapted = adaptBackgroundLayersForPaint(layers);

  assert.equal(adapted.length, 3, 'no layer dropped');
  assert.notEqual(adapted, layers, 'repeat carriers force copy-on-write');
  // CSS-declared (topmost-first) order — NOT reversed, NOT sorted by type
  // (a type sort would group the two gradients together).
  assert.deepEqual(adapted.map((layer) => layer.type), ['gradient', 'url', 'gradient']);
  // Paint order is the render plan's reversal; the adapter output itself
  // stays CSS-ordered, so index i in the output is CSS layer i.
  assert.deepEqual(backgroundLayerPaintOrder(adapted.length), [2, 1, 0]);

  // Layer 0: topmost red linear with ITS OWN metadata.
  assert.equal(adapted[0].gradient, layers[0].gradient, 'layer 0 keeps its gradient handle');
  assert.equal(adapted[0].gradient.stops, RED_STOPS, 'layer 0 stops are the red ramp');
  assert.equal(adapted[0].gradient.stops[0].color.r, 1, 'layer 0 stop color is red');
  assertOwnMetadata(adapted[0], meta(0), 'layer 0');

  // Layer 1: the url with its own metadata.
  assert.equal(adapted[1].url, 'img.png', 'layer 1 keeps its url');
  assertOwnMetadata(adapted[1], meta(1), 'layer 1');

  // Layer 2: bottom blue linear with ITS OWN metadata (no layer-0/1 swap).
  assert.equal(adapted[2].gradient, layers[2].gradient, 'layer 2 keeps its gradient handle');
  assert.equal(adapted[2].gradient.stops, BLUE_STOPS, 'layer 2 stops are the blue ramp');
  assert.equal(adapted[2].gradient.stops[1].color.g, 0.5, 'layer 2 stop color is the blue ramp');
  assertOwnMetadata(adapted[2], meta(2), 'layer 2');

  // Distinctness premise: a cross-layer misalignment would be visible.
  assert.notEqual(adapted[0].backgroundSize, adapted[1].backgroundSize);
  assert.notEqual(adapted[0].backgroundSize, adapted[2].backgroundSize);
  assert.notEqual(adapted[1].backgroundSize, adapted[2].backgroundSize);

  // Input unmutated.
  for (const layer of layers) {
    assert.equal(layer.backgroundRepeat, undefined, 'input layer not stamped in place');
    assert.equal(layer.conicStops, undefined, 'input layer not stamped in place');
  }
});

test('M1361 parsed CSS triple [linear(red), url, linear(blue)] survives adaptation in order', () => {
  const parsed = parseBackgroundImageLayers(
    'linear-gradient(red, blue), url(img.png), linear-gradient(blue, green)');
  assert.ok(Array.isArray(parsed) && parsed.length === 3);
  const metas = [meta(0), meta(1), meta(2)];
  parsed.forEach((layer, i) => {
    layer.size = metas[i].size;
    layer.position = metas[i].position;
    layer.repeat = metas[i].repeat;
    layer.origin = metas[i].origin;
    layer.clip = metas[i].clip;
    layer.backgroundSize = metas[i].backgroundSize;
    layer.backgroundPosition = metas[i].backgroundPosition;
    layer.backgroundOrigin = metas[i].backgroundOrigin;
    layer.backgroundClip = metas[i].backgroundClip;
    layer.backgroundGeometry = metas[i].geometry;
  });

  const adapted = adaptBackgroundLayersForPaint(parsed);
  assert.equal(adapted.length, 3);
  assert.deepEqual(adapted.map((layer) => layer.type), ['gradient', 'url', 'gradient']);
  assert.equal(adapted[0].gradient.stops[0].color.r, 1, 'first parsed layer is the red gradient');
  assert.equal(adapted[1].url, 'img.png', 'middle parsed layer is the url');
  // Kernel colors are decoded f32 values: green 128/255 rounds to f32.
  const lastStopGreen = adapted[2].gradient.stops[1].color.g;
  assert.ok(
    Math.abs(lastStopGreen - 128 / 255) <= 1e-6,
    `last parsed layer is the blue→green gradient (got ${lastStopGreen})`,
  );
  adapted.forEach((layer, i) => assertOwnMetadata(layer, metas[i], `parsed layer ${i}`));
});

test('M1361 url-first triple is not type-sorted and carrier-free lists keep identity/order', () => {
  const layers = [urlLayer(0, 'top.png'), linearLayer(1), urlLayer(2, 'bottom.png')];
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.deepEqual(adapted.map((layer) => layer.type), ['url', 'gradient', 'url'],
    'urls stay at both ends (a by-type sort would group them)');
  assert.equal(adapted[0].url, 'top.png');
  assert.equal(adapted[2].url, 'bottom.png');
  adapted.forEach((layer, i) => assertOwnMetadata(layer, meta(i), `url-first layer ${i}`));

  // No repeat carrier anywhere: the by-reference fast path must return the
  // very same frozen list, order and pairing intact.
  const plain = Object.freeze([
    { type: 'gradient', gradient: { type: 'linear', stops: RED_STOPS } },
    { type: 'url', url: 'plain.png' },
    { type: 'gradient', gradient: { type: 'radial', stops: BLUE_STOPS } },
  ]);
  assert.equal(adaptBackgroundLayersForPaint(plain), plain, 'carrier-free list returned by reference');
  assert.deepEqual(plain.map((layer) => layer.type), ['gradient', 'url', 'gradient']);
});

// --- Conic layers: paintable conversion keeps index + own metadata ---------

test('M1361 readable conic in the middle converts in place keeping its own metadata', () => {
  const layers = [linearLayer(0), conicLayer(1), linearLayer(2)];
  const adapted = adaptBackgroundLayersForPaint(layers);

  assert.equal(adapted.length, 3, 'conic conversion drops nothing');
  assert.deepEqual(adapted.map((layer) => layer.type), ['gradient', 'gradient', 'gradient']);
  assert.equal(adapted[0].gradient.type, 'linear', 'top linear stays top');
  assert.equal(adapted[2].gradient.type, 'linear', 'bottom linear stays bottom');

  // The conic layer: paintable copy, its own stops, its own metadata.
  assert.equal(adapted[1].gradient.kind, 'conic', 'middle layer is the conic');
  assert.equal(adapted[1].gradient.type, 'conic');
  assert.deepEqual(
    adapted[1].conicStops.map((stop) => stop.offset),
    [0.25, 0.75],
    'conic stops come from the conic layer itself',
  );
  assert.deepEqual(adapted[1].conicStops[0].color, [0, 1, 0.25, 1]);
  assertOwnMetadata(adapted[1], meta(1), 'conic layer 1');

  // Siblings keep their own handles + metadata (no shift, no swap).
  assert.equal(adapted[0].gradient, layers[0].gradient);
  assert.equal(adapted[0].gradient.stops, RED_STOPS);
  assertOwnMetadata(adapted[0], meta(0), 'linear layer 0');
  assert.equal(adapted[2].gradient, layers[2].gradient);
  assert.equal(adapted[2].gradient.stops, BLUE_STOPS);
  assertOwnMetadata(adapted[2], meta(2), 'linear layer 2');

  // Input conic untouched.
  assert.equal(layers[1].conicStops, undefined, 'input conic layer is not mutated');
  assert.equal(layers[1].gradient.kind, undefined, 'input conic gradient is not rewritten');
});

test('M1361 conic ahead of a rewriting sibling still converts with its own metadata', () => {
  // Conic at index 0, repeat-carrying linear at index 1: materializing the
  // list at the sibling must convert the earlier conic too (deferred path).
  const layers = [conicLayer(0), linearLayer(1)];
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.equal(adapted.length, 2);
  assert.equal(adapted[0].gradient.kind, 'conic', 'leading conic converts, not carried through raw');
  assertOwnMetadata(adapted[0], meta(0), 'leading conic');
  assert.equal(adapted[1].gradient.type, 'linear');
  assertOwnMetadata(adapted[1], meta(1), 'trailing linear');
});

test('M1361 shadowed conic carrier paints as conic with its own metadata, never linear', () => {
  const shadowed = conicLayer(1);
  shadowed.gradient = { type: 'linear', kind: 'conic', stops: CONIC_STOPS };
  const layers = [linearLayer(0), shadowed, urlLayer(2, 'below.png')];
  const adapted = adaptBackgroundLayersForPaint(layers);
  assert.equal(adapted.length, 3);
  assert.equal(adapted[1].gradient.kind, 'conic', 'kind carrier wins: layer is conic');
  assert.equal(adapted[1].gradient.type, 'conic');
  assertOwnMetadata(adapted[1], meta(1), 'shadowed conic');
  assert.equal(adapted[2].url, 'below.png', 'following layer kept at its index');
  assertOwnMetadata(adapted[2], meta(2), 'following url');
});

// --- Malformed / hostile layers: fail-closed in place, siblings survive ----

test('M1361 malformed conic (no stops) becomes an in-place marker keeping its own metadata', () => {
  const malformed = conicLayer(1);
  malformed.gradient = { type: 'conic', stops: [] };
  const layers = [linearLayer(0), malformed, linearLayer(2)];
  const adapted = adaptBackgroundLayersForPaint(layers);

  assert.equal(adapted.length, 3, 'marker keeps its slot');
  assert.equal(adapted[1].type, CONIC_PAINT_UNSUPPORTED_TYPE, 'malformed conic fails closed');
  assert.equal(adapted[1].gradient, malformed.gradient, 'original gradient metadata kept on the marker');
  assertOwnMetadata(adapted[1], meta(1), 'malformed conic marker');

  // Preceding and following valid layers are neither dropped nor shifted.
  assert.equal(adapted[0].gradient, layers[0].gradient);
  assert.equal(adapted[0].gradient.stops, RED_STOPS);
  assertOwnMetadata(adapted[0], meta(0), 'preceding linear');
  assert.equal(adapted[2].gradient, layers[2].gradient);
  assert.equal(adapted[2].gradient.stops, BLUE_STOPS);
  assertOwnMetadata(adapted[2], meta(2), 'following linear');

  // Conic with no stops carrier at all fails closed the same way.
  const noStops = conicLayer(0);
  noStops.gradient = { kind: 'conic' };
  const adaptedNoStops = adaptBackgroundLayersForPaint([noStops, linearLayer(1)]);
  assert.equal(adaptedNoStops[0].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assertOwnMetadata(adaptedNoStops[0], meta(0), 'stop-less conic marker');
  assert.equal(adaptedNoStops[1].gradient.type, 'linear', 'following layer survives');
});

test('M1361 hostile middle layer degrades in place keeping readable metadata and siblings', () => {
  const hostile = {
    size: meta(1).size,
    position: meta(1).position,
    repeat: meta(1).repeat,
    origin: meta(1).origin,
    clip: meta(1).clip,
    backgroundSize: meta(1).backgroundSize,
    backgroundGeometry: meta(1).geometry,
  };
  Object.defineProperty(hostile, 'type', {
    enumerable: true,
    get() { throw new Error('unreadable layer'); },
  });
  const layers = [linearLayer(0), hostile, urlLayer(2, 'bottom.png')];
  const adapted = adaptBackgroundLayersForPaint(layers);

  assert.equal(adapted.length, 3, 'hostile slot is kept (no drop/shift)');
  assert.equal(adapted[0].gradient, layers[0].gradient, 'preceding layer intact');
  assertOwnMetadata(adapted[0], meta(0), 'preceding linear');
  assert.equal(adapted[1].type, CONIC_PAINT_UNSUPPORTED_TYPE, 'hostile layer fails closed');
  assert.equal(adapted[1].gradient, null);
  assert.equal(adapted[1].size, meta(1).size, 'hostile layer keeps its readable size');
  assert.equal(adapted[1].position, meta(1).position, 'hostile layer keeps its readable position');
  assert.equal(adapted[1].backgroundSize, meta(1).backgroundSize);
  assert.equal(adapted[1].backgroundGeometry.size, '2px 2px', 'hostile layer keeps its geometry record');
  assert.deepEqual(adapted[1].backgroundRepeat, meta(1).normalizedRepeat);
  assert.equal(adapted[2].url, 'bottom.png', 'following layer intact at its index');
  assertOwnMetadata(adapted[2], meta(2), 'following url');

  // Throwing `gradient` getter degrades identically, in place.
  const hostileGradient = { type: 'gradient', ...meta(1) };
  delete hostileGradient.normalizedRepeat;
  delete hostileGradient.index;
  Object.defineProperty(hostileGradient, 'gradient', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('unreadable gradient'); },
  });
  const adaptedGradient = adaptBackgroundLayersForPaint([linearLayer(0), hostileGradient, linearLayer(2)]);
  assert.equal(adaptedGradient.length, 3);
  assert.equal(adaptedGradient[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(adaptedGradient[1].gradient, null);
  assert.equal(adaptedGradient[1].size, meta(1).size, 'readable size survives a hostile gradient getter');
  assert.equal(adaptedGradient[2].gradient.stops, BLUE_STOPS, 'following layer survives');
});

// --- Unsupported-marker input x direct M899 stamping ------------------------

test('M1361 pre-existing conic marker keeps index/metadata and gains its own conic stops', () => {
  const marker = {
    type: CONIC_PAINT_UNSUPPORTED_TYPE,
    gradient: { type: 'conic', stops: CONIC_STOPS },
    size: meta(0).size,
    position: meta(0).position,
    repeat: meta(0).repeat,
    origin: meta(0).origin,
    clip: meta(0).clip,
    backgroundSize: meta(0).backgroundSize,
    backgroundPosition: meta(0).backgroundPosition,
    backgroundOrigin: meta(0).backgroundOrigin,
    backgroundClip: meta(0).backgroundClip,
    backgroundGeometry: meta(0).geometry,
  };
  const layers = [marker, urlLayer(1, 'under.png')];
  const adapted = adaptBackgroundLayersForPaint(layers);

  assert.equal(adapted.length, 2, 'marker stays first/topmost');
  assert.equal(adapted[0].type, CONIC_PAINT_UNSUPPORTED_TYPE, 'marker is not resurrected into a gradient');
  assert.equal(adapted[0].gradient, marker.gradient, 'marker keeps its own gradient record');
  assert.deepEqual(adapted[0].conicStops.map((stop) => stop.offset), [0.25, 0.75],
    'stops stamped from the marker gradient itself');
  assertOwnMetadata(adapted[0], meta(0), 'marker layer 0');
  assert.equal(adapted[1].url, 'under.png', 'following layer kept');
  assertOwnMetadata(adapted[1], meta(1), 'following url');

  // Direct M899 entry point: same index/metadata discipline, sibling by ref.
  const stamped = attachConicParamsToLayers([urlLayer(2, 'top.png'), marker]);
  assert.equal(stamped[0].url, 'top.png');
  assert.equal(stamped[1].type, CONIC_PAINT_UNSUPPORTED_TYPE);
  assert.equal(stamped[1].size, meta(0).size, 'direct stamping keeps marker metadata');
  assert.deepEqual(stamped[1].conicStops.map((stop) => stop.offset), [0.25, 0.75]);
});

// --- Box-extras surface: same order/pairing contract ------------------------

test('M1361 adaptBoxExtrasForPaint preserves order and pairing across the alias path', () => {
  const layers = [linearLayer(0), conicLayer(1), urlLayer(2, 'card.png')];
  const extras = { objectFit: 'cover', background_layers: layers };
  const adaptedExtras = adaptBoxExtrasForPaint(extras);

  assert.notEqual(adaptedExtras, extras);
  assert.equal(adaptedExtras.objectFit, 'cover', 'unrelated extras fields survive');
  assert.equal(Object.prototype.hasOwnProperty.call(adaptedExtras, 'background_layers'), false,
    'unadapted alias dropped from the copy');
  const adapted = adaptedExtras.backgroundLayers;
  assert.equal(adapted.length, 3);
  assert.deepEqual(adapted.map((layer) => layer.type), ['gradient', 'gradient', 'url']);
  assert.equal(adapted[0].gradient, layers[0].gradient);
  assert.equal(adapted[1].gradient.kind, 'conic');
  assert.equal(adapted[2].url, 'card.png');
  adapted.forEach((layer, i) => assertOwnMetadata(layer, meta(i), `extras layer ${i}`));
  assert.equal(layers[1].conicStops, undefined, 'input extras list is not mutated');

  // Non-array inputs pass through untouched (no order to preserve).
  assert.equal(adaptBackgroundLayersForPaint(null), null);
  assert.equal(adaptBackgroundLayersForPaint(undefined), undefined);
  assert.equal(adaptBackgroundLayersForPaint('nope'), 'nope');
});
