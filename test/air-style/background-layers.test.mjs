import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_GRADIENT_KIND,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_PAINT_WORD } from '../../src/air-style/style-record-v2-emit.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { approx, doc, el } from './helpers.mjs';

// ADR-030/033: value parsing runs on the real Rust value kernel through
// value-core-adapter (the legacy JS value parser is retired, no fallback).
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueProvider = null;
before(() => {
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(priorValueProvider ?? null);
});
const expandShorthand = (prop, value) => valueCoreAdapter.expandShorthand(prop, value);
const parseBackgroundImageLayers = (text) => valueCoreAdapter.parseBackgroundImageLayers(text);
const parseGradient = (text) => valueCoreAdapter.parseGradient(text);

const VP = { width: 1000, height: 800 };

const CRT_GRADIENT = 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)';
const SCREEN_TITLE_GRADIENT = 'linear-gradient(90deg, rgba(4, 8, 14, .88) 0%, rgba(4, 8, 14, .6) 48%, rgba(4, 8, 14, .12) 100%), radial-gradient(circle at 80% 24%, rgba(255, 176, 58, .1), transparent 40%)';
const SCREEN_BACKGROUND = 'radial-gradient(circle at 18% 12%, rgba(255, 176, 58, .07), transparent 36%), radial-gradient(circle at 82% 82%, rgba(93, 232, 255, .06), transparent 40%), rgba(4, 8, 14, .55)';

function resolveAll(rules, nodes, options = {}) {
  const harness = createKernelTestHarness(rules, options);
  const res = harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, res };
}

const gradRefOf = (res, node) => {
  const row = res.stylesV2.get(node);
  if (!row) return null;
  const id = row[SIDE_TABLE_REF_WORD.gradients] >>> 0;
  return id === 0 || id === 0xffffffff ? null : id;
};
const bgImageRefOf = (res, node) => {
  const row = res.stylesV2.get(node);
  if (!row) return null;
  const id = row[SIDE_TABLE_REF_WORD.images] >>> 0;
  return id === 0 || id === 0xffffffff ? null : id;
};
const bgColorOf = (res, node, slot) => {
  const row = res.stylesV2.get(node);
  if (!row) return 0;
  return new Float32Array(row.buffer, row.byteOffset, row.length)[STYLE_V2_PAINT_WORD[slot]];
};

function imageUrl(harness, id) {
  if (!id) return null;
  const tables = harness.getStyleRecordV2SideTables();
  const imgRow = tables.images[id - 1];
  if (!imgRow) return null;
  return tables.resources[imgRow.resourceId - 1] ?? null;
}

test('parseGradient parses repeating-linear-gradient with percent stops', () => {
  const g = parseGradient('repeating-linear-gradient(90deg, red 0%, blue 25%)');
  assert.equal(g.type, 'linear');
  assert.equal(g.repeating, true);
  assert.equal(g.angle, 90);
  assert.equal(g.stops.length, 2);
  assert.equal(g.stops[0].position, 0);
  assert.equal(g.stops[1].position, 0.25);
  const plain = parseGradient('linear-gradient(90deg, red 0%, blue 25%)');
  assert.equal(plain.repeating, undefined);
  assert.equal('repeating' in plain, false);
});

test('parseGradient accepts -webkit-repeating-linear-gradient and repeating-radial-gradient', () => {
  const webkit = parseGradient('-webkit-repeating-linear-gradient(0deg, red 0%, blue 10%)');
  assert.equal(webkit.type, 'linear');
  assert.equal(webkit.repeating, true);
  assert.equal(webkit.angle, 0);
  approx(webkit.stops[1].position, 0.1);
  const webkitPlain = parseGradient('-webkit-linear-gradient(red, blue)');
  assert.equal(webkitPlain.type, 'linear');
  assert.equal('repeating' in webkitPlain, false);
  assert.equal(webkitPlain.angle, null);
  const radial = parseGradient('repeating-radial-gradient(circle, red 0%, blue 10%)');
  assert.equal(radial.type, 'radial');
  assert.equal(radial.repeating, true);
  assert.equal(radial.descriptor, 'circle');
  assert.equal(radial.stops.length, 2);
});

test('parseGradient captures pixel stop lengths for repeating scanline gradients', () => {
  const g = parseGradient(CRT_GRADIENT);
  assert.ok(g);
  assert.equal(g.type, 'linear');
  assert.equal(g.repeating, true);
  assert.equal(g.angle, 0);
  assert.equal(g.stops.length, 4);
  assert.equal(g.stops[0].position, 0);
  assert.equal(g.stops[0].length, undefined);
  approx(g.stops[0].color.a, 0.12);
  assert.equal(g.stops[1].position, null);
  assert.deepEqual(g.stops[1].length, { value: 1, unit: 'px' });
  approx(g.stops[1].color.a, 0.12);
  assert.equal(g.stops[2].position, null);
  assert.deepEqual(g.stops[2].length, { value: 1, unit: 'px' });
  assert.equal(g.stops[2].color.a, 0);
  assert.equal(g.stops[3].position, null);
  assert.deepEqual(g.stops[3].length, { value: 3, unit: 'px' });
  assert.equal(g.stops[3].color.a, 0);
});

test('parseGradient preserves existing single-gradient shapes and rejects malformed input', () => {
  const g1 = parseGradient('linear-gradient(45deg, #f00 0%, #00f 100%)');
  assert.deepEqual(g1, {
    type: 'linear',
    angle: 45,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
  });
  const g2 = parseGradient('linear-gradient(to right, red, blue)');
  assert.equal(g2.angle, 90);
  assert.deepEqual(g2.stops.map((s) => s.position), [null, null]);
  const g3 = parseGradient('radial-gradient(circle, red, blue)');
  assert.deepEqual(g3, {
    type: 'radial',
    descriptor: 'circle',
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  });
  for (const bad of [
    '',
    'nope',
    'linear-gradient(red)',
    'repeating-linear-gradient(red)',
    'linear-gradient(red, blue), radial-gradient(red, blue)',
    'linear-gradient(red, blue',
    'linear-gradient(red 10deg, blue)',
  ]) {
    assert.equal(parseGradient(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  for (const hostile of [null, undefined, 42]) {
    assert.throws(
      () => parseGradient(hostile),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
      `non-string input ${String(hostile)} fails closed with typed INPUT_INVALID`,
    );
  }
});

test('parseBackgroundImageLayers returns ordered gradient layers', () => {
  const layers = parseBackgroundImageLayers(SCREEN_TITLE_GRADIENT);
  assert.ok(Array.isArray(layers));
  assert.equal(layers.length, 2);
  assert.equal(layers[0].type, 'gradient');
  assert.equal(layers[0].gradient.type, 'linear');
  assert.equal(layers[0].gradient.angle, 90);
  assert.equal(layers[0].gradient.stops.length, 3);
  assert.equal(layers[1].type, 'gradient');
  assert.equal(layers[1].gradient.type, 'radial');
  assert.equal(layers[1].gradient.descriptor, 'circle at 80% 24%');
  assert.equal(layers[1].gradient.stops.length, 2);
  approx(layers[1].gradient.stops[1].position, 0.4);
});

test('parseBackgroundImageLayers handles none urls and mixed layer kinds', () => {
  assert.deepEqual(parseBackgroundImageLayers('none'), []);
  assert.deepEqual(parseBackgroundImageLayers('NONE'), []);
  assert.deepEqual(parseBackgroundImageLayers('url("img/a.png")'), [{ type: 'url', url: 'img/a.png' }]);
  assert.deepEqual(parseBackgroundImageLayers('url(img/b.png)'), [{ type: 'url', url: 'img/b.png' }]);
  assert.deepEqual(parseBackgroundImageLayers('url("data:image/png;base64,a,b")'), [
    { type: 'url', url: 'data:image/png;base64,a,b' },
  ]);
  const mixed = parseBackgroundImageLayers('url(a.png), linear-gradient(red, blue), url("b,c.png")');
  assert.equal(mixed.length, 3);
  assert.deepEqual(mixed[0], { type: 'url', url: 'a.png' });
  assert.equal(mixed[1].type, 'gradient');
  assert.equal(mixed[1].gradient.type, 'linear');
  assert.deepEqual(mixed[2], { type: 'url', url: 'b,c.png' });
  for (const hostile of [undefined, 42]) {
    assert.throws(
      () => parseBackgroundImageLayers(hostile),
      (error) => error instanceof ValueCoreAdapterError
        && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
      `non-string input ${String(hostile)} fails closed with typed INPUT_INVALID`,
    );
  }
});

test('parseBackgroundImageLayers rejects empty invalid and mixed-none lists', () => {
  for (const bad of [
    '',
    '   ',
    'bogus',
    'linear-gradient(red, blue), bogus(1)',
    'bogus(1), linear-gradient(red, blue)',
    'url(), linear-gradient(red, blue)',
    'none, linear-gradient(red, blue)',
    'linear-gradient(red)',
    'linear-gradient(red, blue),',
    'url(a.png), url()',
    'image-set("a.png" 1x)',
  ]) {
    assert.equal(parseBackgroundImageLayers(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('expandShorthand background parses multi-layer gradients and final color', () => {
  const screen = expandShorthand('background', SCREEN_BACKGROUND);
  assert.equal(screen['background-color'], 'rgba(4, 8, 14, .55)');
  const screenLayers = parseBackgroundImageLayers(screen['background-image']);
  assert.equal(screenLayers.length, 2);
  assert.equal(screenLayers[0].gradient.type, 'radial');
  assert.equal(screenLayers[1].gradient.type, 'radial');
  const title = expandShorthand('background', SCREEN_TITLE_GRADIENT);
  assert.equal(title['background-color'], 'transparent');
  assert.equal(parseBackgroundImageLayers(title['background-image']).length, 2);
  const crt = expandShorthand('background', CRT_GRADIENT);
  assert.equal(crt['background-color'], 'transparent');
  assert.equal(crt['background-image'], CRT_GRADIENT);
  const mixed = expandShorthand('background', 'url(a.png) no-repeat center, linear-gradient(red, blue)');
  assert.equal(mixed['background-image'], 'url(a.png), linear-gradient(red, blue)');
  assert.equal(expandShorthand('background', 'none')['background-image'], 'none');
  assert.equal(expandShorthand('background', 'linear-gradient(red, blue)')['background-image'], 'linear-gradient(red, blue)');
});

test('kernel keeps existing single linear and radial gradient GRAD_REF behavior', () => {
  const linear = el('div', { className: 'l' });
  const radial = el('div', { className: 'r' });
  const { harness, res } = resolveAll([
    { selector: '.l', declarations: { backgroundImage: 'linear-gradient(90deg, red 0%, blue 100%)' } },
    { selector: '.r', declarations: { backgroundImage: 'radial-gradient(circle, red, blue)' } },
  ], [linear, radial]);
  try {
    const lh = gradRefOf(res, linear);
    assert.notEqual(lh, null);
    assert.equal(res.sideTablesV2.gradients[lh - 1].kind, SIDE_V2_GRADIENT_KIND.linear);
    assert.equal(res.sideTablesV2.gradients[lh - 1].angle.value, 90);
    assert.equal(res.sideTablesV2.gradients[lh - 1].stops.length, 2);
    const rh = gradRefOf(res, radial);
    assert.notEqual(rh, null);
    assert.equal(res.sideTablesV2.gradients[rh - 1].kind, SIDE_V2_GRADIENT_KIND.radial);
    assert.deepEqual(harness.getBackgroundLayers(linear), parseBackgroundImageLayers('linear-gradient(90deg, red 0%, blue 100%)'));
    assert.equal(harness.getBackgroundLayers(radial).length, 1);
    assert.equal(res.sideTablesV2.backgroundLayers.length, 2);
  } finally {
    harness.dispose();
  }
});

test('kernel keeps single url BG_IMAGE_RES_ID and parses url and none metadata', () => {
  const quoted = el('div', { className: 'q' });
  const bare = el('div', { className: 'b' });
  const none = el('div', { className: 'n' });
  const plain = el('div');
  const { harness, res } = resolveAll([
    { selector: '.q', declarations: { backgroundImage: 'url("img/a.png")' } },
    { selector: '.b', declarations: { backgroundImage: 'url(img/b.png)' } },
    { selector: '.n', declarations: { backgroundImage: 'none' } },
  ], [quoted, bare, none, plain]);
  try {
    const qh = bgImageRefOf(res, quoted);
    assert.notEqual(qh, null);
    assert.equal(imageUrl(harness, qh), 'img/a.png');
    const bh = bgImageRefOf(res, bare);
    assert.notEqual(bh, null);
    assert.equal(imageUrl(harness, bh), 'img/b.png');
    assert.deepEqual(harness.getBackgroundLayers(quoted), [{ type: 'url', url: 'img/a.png' }]);
    assert.equal(bgImageRefOf(res, none), null);
    // Kernel contract: an explicit `background-image: none` produces no
    // backgroundLayers side row, so the reconstructed layer list is null
    // (same as an undeclared node).
    assert.equal(harness.getBackgroundLayers(none), null);
    assert.equal(harness.getBackgroundLayers(plain), null);
    assert.equal(harness.getBackgroundLayers(null), null);
  } finally {
    harness.dispose();
  }
});

test('kernel single repeating gradient with fractional stops sets GRAD_REF with repeating flag', () => {
  const node = el('div', { className: 'rep' });
  const { harness, res } = resolveAll([
    { selector: '.rep', declarations: { backgroundImage: 'repeating-linear-gradient(90deg, red 0%, blue 25%)' } },
  ], [node]);
  try {
    const handle = gradRefOf(res, node);
    assert.notEqual(handle, null);
    const grad = res.sideTablesV2.gradients[handle - 1];
    assert.equal(grad.kind, SIDE_V2_GRADIENT_KIND.repeatingLinear);
    assert.equal(grad.angle.value, 90);
    const layers = harness.getBackgroundLayers(node);
    assert.equal(layers.length, 1);
    assert.equal(layers[0].gradient.repeating, true);
    assert.equal(layers[0].gradient.stops[1].position, 0.25);
  } finally {
    harness.dispose();
  }
});

test('kernel -webkit-repeating-linear-gradient via background shorthand resolves like unprefixed', () => {
  const prefixed = el('div', { className: 'p' });
  const bare = el('div', { className: 'b' });
  const { harness, res } = resolveAll([
    { selector: '.p', declarations: { background: '-webkit-repeating-linear-gradient(0deg, red 0%, blue 10%)' } },
    { selector: '.b', declarations: { background: 'repeating-linear-gradient(0deg, red 0%, blue 10%)' } },
  ], [prefixed, bare]);
  try {
    const ph = gradRefOf(res, prefixed);
    const bh = gradRefOf(res, bare);
    assert.notEqual(ph, null);
    assert.equal(ph, bh);
    assert.equal(res.sideTablesV2.gradients[ph - 1].kind, SIDE_V2_GRADIENT_KIND.repeatingLinear);
    assert.equal(res.sideTablesV2.gradients[ph - 1].angle.value, 0);
    assert.deepEqual(harness.getBackgroundLayers(prefixed), harness.getBackgroundLayers(bare));
    assert.equal(harness.getBackgroundLayers(prefixed)[0].gradient.repeating, true);
  } finally {
    harness.dispose();
  }
});

test('kernel pixel-stop repeating gradient stays metadata-only when stops cannot be fractions', () => {
  const node = el('div', { className: 'crt' });
  const { harness, res } = resolveAll([
    { selector: '.crt', declarations: { background: CRT_GRADIENT } },
  ], [node]);
  try {
    assert.equal(gradRefOf(res, node), null, 'no single-gradient GRAD_REF for pixel-stop stops');
    assert.equal(bgImageRefOf(res, node), null);
    // The layer list still references a gradient side row (repeating linear,
    // 0deg, four pixel-length stops) through the backgroundLayers table.
    assert.equal(res.sideTablesV2.gradients.length, 1);
    assert.equal(res.sideTablesV2.gradients[0].kind, SIDE_V2_GRADIENT_KIND.repeatingLinear);
    assert.equal(res.sideTablesV2.gradients[0].angle.value, 0);
    const layers = harness.getBackgroundLayers(node);
    assert.equal(layers.length, 1);
    const grad = layers[0].gradient;
    assert.equal(grad.repeating, true);
    assert.equal(grad.angle, 0);
    assert.equal(grad.stops.length, 4);
    assert.deepEqual(grad.stops.map((s) => s.length || null), [
      null,
      { value: 1, unit: 'px' },
      { value: 1, unit: 'px' },
      { value: 3, unit: 'px' },
    ]);
    assert.equal(res.sideTablesV2.backgroundLayers.length, 1);
  } finally {
    harness.dispose();
  }
});

test('kernel multi-layer background-image yields ordered metadata and no GRAD_REF', () => {
  const a = el('div', { className: 'title' });
  const b = el('div', { className: 'title' });
  const { harness, res } = resolveAll([
    { selector: '.title', declarations: { background: SCREEN_TITLE_GRADIENT } },
  ], [a, b]);
  try {
    assert.equal(gradRefOf(res, a), null, 'multi-layer lists carry no single-gradient GRAD_REF');
    assert.equal(bgImageRefOf(res, a), null);
    // Each layer owns a gradient side row (linear then radial).
    assert.deepEqual(
      res.sideTablesV2.gradients.map((g) => g.kind),
      [SIDE_V2_GRADIENT_KIND.linear, SIDE_V2_GRADIENT_KIND.radial],
    );
    const layers = harness.getBackgroundLayers(a);
    assert.equal(layers.length, 2);
    assert.equal(layers[0].gradient.type, 'linear');
    assert.equal(layers[0].gradient.angle, 90);
    assert.equal(layers[0].gradient.stops.length, 3);
    assert.equal(layers[1].gradient.type, 'radial');
    assert.equal(layers[1].gradient.descriptor, 'circle at 80% 24%');
    assert.equal(layers[1].gradient.stops.length, 2);
    approx(layers[1].gradient.stops[1].position, 0.4);
    assert.deepEqual(harness.getBackgroundLayers(b), layers);
    assert.equal(res.sideTablesV2.backgroundLayers.length, 1, 'identical layer lists intern once');
  } finally {
    harness.dispose();
  }
});

test('kernel multi-layer background shorthand preserves background color', () => {
  const node = el('div', { className: 'screen' });
  const { harness, res } = resolveAll([
    { selector: '.screen', declarations: { background: SCREEN_BACKGROUND } },
  ], [node]);
  try {
    approx(bgColorOf(res, node, 'BACKGROUND_COLOR_R'), 4 / 255);
    approx(bgColorOf(res, node, 'BACKGROUND_COLOR_G'), 8 / 255);
    approx(bgColorOf(res, node, 'BACKGROUND_COLOR_B'), 14 / 255);
    approx(bgColorOf(res, node, 'BACKGROUND_COLOR_A'), 0.55);
    assert.equal(gradRefOf(res, node), null);
    const layers = harness.getBackgroundLayers(node);
    assert.equal(layers.length, 2);
    assert.equal(layers[0].gradient.type, 'radial');
    assert.equal(layers[1].gradient.type, 'radial');
  } finally {
    harness.dispose();
  }
});

test('kernel multi-url background-image yields metadata and clears single image ref', () => {
  const multi = el('div', { className: 'm' });
  const single = el('div', { className: 's' });
  const { harness, res } = resolveAll([
    { selector: '.m', declarations: { backgroundImage: 'url(a.png), url(b.png)' } },
    { selector: '.s', declarations: { backgroundImage: 'url(s.png)' } },
  ], [multi, single]);
  try {
    assert.equal(bgImageRefOf(res, multi), null);
    assert.deepEqual(harness.getBackgroundLayers(multi), [
      { type: 'url', url: 'a.png' },
      { type: 'url', url: 'b.png' },
    ]);
    const sh = bgImageRefOf(res, single);
    assert.notEqual(sh, null);
    assert.equal(imageUrl(harness, sh), 's.png');
  } finally {
    harness.dispose();
  }
});

test('kernel invalid multi-layer background falls back without metadata or refs', () => {
  const bad = el('div', { className: 'bad' });
  const { harness, res } = resolveAll([
    { selector: '.bad', declarations: { backgroundImage: 'linear-gradient(red, blue), bogus(1)' } },
  ], [bad]);
  try {
    assert.equal(harness.getBackgroundLayers(bad), null);
    assert.equal(gradRefOf(res, bad), null);
    assert.equal(bgImageRefOf(res, bad), null);
    assert.equal(res.sideTablesV2.backgroundLayers.length, 0);
    assert.equal(res.sideTablesV2.gradients.length, 0);
  } finally {
    harness.dispose();
  }
});

test('background layers honor cascade inline priority var() and initial reset', () => {
  const v = el('span', { className: 'v' });
  const inline = el('span', { className: 'v', style: { backgroundImage: 'radial-gradient(red, blue)' } });
  const imp = el('span', { className: 'imp', style: { backgroundImage: 'radial-gradient(red, blue)' } });
  const init = el('span', { className: 'init' });
  const { harness, res } = resolveAll([
    { selector: '.v', declarations: { '--bg': 'linear-gradient(red, blue), radial-gradient(red, blue)', backgroundImage: 'var(--bg)' } },
    { selector: '.imp', declarations: { backgroundImage: 'linear-gradient(red, blue), radial-gradient(red, blue) !important' } },
    { selector: '.init', declarations: { backgroundImage: 'linear-gradient(red, blue)', backgroundColor: 'red' } },
    { selector: '.init', declarations: { backgroundImage: 'initial' } },
  ], [v, inline, imp, init]);
  try {
    assert.equal(harness.getBackgroundLayers(v).length, 2);
    assert.equal(harness.getBackgroundLayers(inline).length, 1);
    assert.equal(harness.getBackgroundLayers(inline)[0].gradient.type, 'radial');
    assert.notEqual(gradRefOf(res, inline), null);
    assert.equal(harness.getBackgroundLayers(imp).length, 2);
    assert.equal(gradRefOf(res, imp), null);
    // `background-image: initial` resets the layers; backgroundColor: red stays.
    assert.equal(harness.getBackgroundLayers(init), null);
    assert.equal(gradRefOf(res, init), null);
    approx(bgColorOf(res, init, 'BACKGROUND_COLOR_A'), 1);
  } finally {
    harness.dispose();
  }
});

test('background layers resolve on pseudo-elements via getBackgroundLayers', () => {
  const q = el('div', { className: 'q' });
  const { harness } = resolveAll([
    { selector: '.q::before', declarations: { content: '""', backgroundImage: 'linear-gradient(red, blue), radial-gradient(red, blue)' } },
  ], [q]);
  try {
    assert.equal(harness.getBackgroundLayers(q), null);
    assert.ok(harness.resolvePseudo(q, '::before', { viewport: VP }));
    const layers = harness.getBackgroundLayers(q, '::before');
    assert.equal(layers.length, 2);
    assert.equal(layers[0].gradient.type, 'linear');
    assert.equal(layers[1].gradient.type, 'radial');
    assert.equal(harness.getBackgroundLayers(q, '::after'), null);
  } finally {
    harness.dispose();
  }
});

test('resolveDirty style-only updates background layers and side table', () => {
  const harness = createKernelTestHarness([
    { selector: '.d', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
  ]);
  try {
    const node = el('div', { className: 'd' });
    const first = harness.resolveTree(doc([node]), { viewport: VP });
    assert.equal(first.recomputedCount, 1);
    assert.equal(harness.getBackgroundLayers(node).length, 1);
    assert.notEqual(gradRefOf(first, node), null);
    assert.equal(first.sideTablesV2.backgroundLayers.length, 1);

    node.style = { backgroundImage: 'linear-gradient(red, blue), radial-gradient(red, blue)' };
    const dirty = harness.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
    assert.equal(dirty.recomputedCount, 1);
    assert.equal(harness.getBackgroundLayers(node).length, 2);
    assert.equal(gradRefOf(dirty, node), null);
    assert.equal(dirty.sideTablesV2.backgroundLayers.length, 1, 'old multi-gradient list already interned');
  } finally {
    harness.dispose();
  }
});

test('side tables dedupe identical gradients and background layer lists', () => {
  const rules = [
    { selector: '.multi', declarations: { backgroundImage: 'linear-gradient(red, blue), radial-gradient(red, blue)' } },
    { selector: '.single', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
  ];
  const nodes = [
    el('div', { className: 'multi' }),
    el('div', { className: 'multi' }),
    el('div', { className: 'single' }),
    el('div', { className: 'single' }),
  ];
  const { harness, res } = resolveAll(rules, nodes);
  try {
    assert.equal(res.sideTablesV2.backgroundLayers.length, 2);
    assert.deepEqual(harness.getBackgroundLayers(nodes[0]), harness.getBackgroundLayers(nodes[1]));
    // The shared linear-gradient(red, blue) layer interns one gradient row
    // (plus one radial row for the multi-layer list): both .single nodes
    // carry the same GRAD_REF and the .multi nodes carry none.
    assert.equal(res.sideTablesV2.gradients.length, 2, 'linear + radial gradient rows interned once each');
    assert.deepEqual(
      res.sideTablesV2.gradients.map((g) => g.kind),
      [SIDE_V2_GRADIENT_KIND.linear, SIDE_V2_GRADIENT_KIND.radial],
    );
    assert.notEqual(gradRefOf(res, nodes[2]), null);
    assert.equal(gradRefOf(res, nodes[2]), gradRefOf(res, nodes[3]));
    assert.equal(gradRefOf(res, nodes[0]), null, 'multi-layer lists carry no single-gradient GRAD_REF');
  } finally {
    harness.dispose();
  }
});

test('StyleRecord v2 stays 128 words for styled elements with stroke and layered backgrounds', () => {
  const node = el('span', { className: 'all' });
  const { harness, res } = resolveAll([
    { selector: '.all', declarations: { '-webkit-text-stroke': '2px red', background: SCREEN_TITLE_GRADIENT } },
  ], [node]);
  try {
    const row = res.stylesV2.get(node);
    assert.equal(row.length, STYLE_RECORD_V2_STRIDE_WORDS);
    assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);
    assert.equal(row.buffer.byteLength, STYLE_RECORD_V2_STRIDE_WORDS * 4);
  } finally {
    harness.dispose();
  }
});

test('currentColor inside multi-layer gradients resolves against element color', () => {
  const node = el('div', { className: 'c' });
  const { harness } = resolveAll([
    { selector: '.c', declarations: { color: '#ff0000', backgroundImage: 'linear-gradient(red, currentColor), radial-gradient(currentColor, transparent)' } },
  ], [node]);
  try {
    const layers = harness.getBackgroundLayers(node);
    assert.equal(layers.length, 2);
    assert.deepEqual(layers[0].gradient.stops[1].color, { r: 1, g: 0, b: 0, a: 1 });
    assert.deepEqual(layers[1].gradient.stops[0].color, { r: 1, g: 0, b: 0, a: 1 });
    assert.deepEqual(layers[1].gradient.stops[1].color, { r: 0, g: 0, b: 0, a: 0 });
  } finally {
    harness.dispose();
  }
});
