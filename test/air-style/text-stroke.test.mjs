import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  isShorthand,
  shorthandLonghands,
} from '../../src/air-contracts/side-records.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el } from './helpers.mjs';

// ADR-030/033: shorthand expansion runs on the real Rust value kernel through
// value-core-adapter (the retired JS value parser has no fallback).
const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  ))),
  {},
).exports;
const adapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const expandShorthand = (prop, value) => adapter.expandShorthand(prop, value);

let priorProvider = null;
before(() => {
  priorProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => adapter);
});
after(() => {
  setValueCoreAdapterProvider(priorProvider);
});

const VP = { width: 1000, height: 800 };

function resolveAll(rules, nodes, options = {}) {
  const harness = createKernelTestHarness(rules, options);
  const res = harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, res };
}

function near(actual, expected, label, eps = 1e-6) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${actual} to be within ${eps} of ${expected}`,
  );
}

function assertColor(actual, expected, eps = 1e-6) {
  assert.ok(actual, 'expected a color object');
  near(actual.r, expected.r, 'color.r', eps);
  near(actual.g, expected.g, 'color.g', eps);
  near(actual.b, expected.b, 'color.b', eps);
  near(actual.a, expected.a, 'color.a', eps);
}

function assertStroke(actual, expected, label) {
  assert.ok(actual, `${label}: expected a textStroke object`);
  near(actual.width, expected.width, `${label}.width`);
  assertColor(actual.color, expected.color, 1e-6);
}

const RED = { r: 1, g: 0, b: 0, a: 1 };
const GREEN = { r: 0, g: 1, b: 0, a: 1 };
const BLUE = { r: 0, g: 0, b: 1, a: 1 };
const BLACK = { r: 0, g: 0, b: 0, a: 1 };

test('expandShorthand parses text-stroke width and color in either order', () => {
  assert.equal(isShorthand('text-stroke'), true);
  assert.deepEqual(shorthandLonghands('text-stroke'), ['text-stroke-width', 'text-stroke-color']);
  assert.deepEqual(expandShorthand('text-stroke', '1.6px rgba(237, 245, 250, .75)'), {
    'text-stroke-width': '1.6px',
    'text-stroke-color': 'rgba(237, 245, 250, .75)',
  });
  assert.deepEqual(expandShorthand('text-stroke', '#00ff00 2px'), {
    'text-stroke-width': '2px',
    'text-stroke-color': '#00ff00',
  });
  assert.deepEqual(expandShorthand('text-stroke', 'red'), {
    'text-stroke-width': '0',
    'text-stroke-color': 'red',
  });
  assert.deepEqual(expandShorthand('text-stroke', '3px'), {
    'text-stroke-width': '3px',
    'text-stroke-color': 'currentcolor',
  });
  for (const bad of ['', '-2px red', '10% red', '2px red blue', 'thin red', '2px 3px', 'bogus']) {
    assert.equal(expandShorthand('text-stroke', bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

test('-webkit-text-stroke shorthand populates computed box textStroke', () => {
  const node = el('span', { className: 'title-outline' });
  const { harness } = resolveAll([
    { selector: '.title-outline', declarations: { color: 'transparent', '-webkit-text-stroke': '1.6px rgba(237, 245, 250, .75)' } },
  ], [node]);
  try {
    const box = harness.getComputedBox(node);
    assert.ok(box);
    assert.ok(Object.prototype.hasOwnProperty.call(box, 'textStroke'));
    near(box.textStroke.width, 1.6, 'stroke width');
    assertColor(box.textStroke.color, { r: 237 / 255, g: 245 / 255, b: 250 / 255, a: 0.75 });
  } finally {
    harness.dispose();
  }
});

test('unprefixed text-stroke and WebkitTextStroke camelCase spellings resolve identically', () => {
  const nodes = ['a', 'b', 'c'].map((c) => el('span', { className: c }));
  const { harness } = resolveAll([
    { selector: '.a', declarations: { 'text-stroke': '2px #ff0000' } },
    { selector: '.b', declarations: { WebkitTextStroke: '2px #ff0000' } },
    { selector: '.c', declarations: { webkitTextStroke: '2px #ff0000' } },
  ], nodes);
  try {
    const a = harness.getComputedBox(nodes[0]).textStroke;
    const b = harness.getComputedBox(nodes[1]).textStroke;
    const c = harness.getComputedBox(nodes[2]).textStroke;
    assertStroke(a, { width: 2, color: RED }, 'unprefixed');
    assertStroke(b, { width: 2, color: RED }, 'WebkitTextStroke');
    assertStroke(c, { width: 2, color: RED }, 'webkitTextStroke');
    assert.deepEqual(b, a);
    assert.deepEqual(c, a);
  } finally {
    harness.dispose();
  }
});

test('-webkit-text-stroke-width and -webkit-text-stroke-color combine as longhands', () => {
  const combo = el('span', { className: 'combo' });
  const widthOnly = el('span', { className: 'w' });
  const { harness } = resolveAll([
    { selector: '.combo', declarations: { '-webkit-text-stroke-width': '3px', '-webkit-text-stroke-color': '#00ff00' } },
    { selector: '.w', declarations: { '-webkit-text-stroke-width': '2px', color: 'red' } },
  ], [combo, widthOnly]);
  try {
    assertStroke(harness.getComputedBox(combo).textStroke, { width: 3, color: GREEN }, 'combo');
    assertStroke(harness.getComputedBox(widthOnly).textStroke, { width: 2, color: RED }, 'widthOnly');
  } finally {
    harness.dispose();
  }
});

test('color-only text-stroke defaults width to 0 and width-only defaults color to currentColor', () => {
  const colorOnly = el('span', { className: 'c' });
  const widthOnly = el('span', { className: 'w' });
  const { harness } = resolveAll([
    { selector: '.c', declarations: { color: '#0000ff', textStrokeColor: 'red' } },
    { selector: '.w', declarations: { color: '#0000ff', textStrokeWidth: '4px' } },
  ], [colorOnly, widthOnly]);
  try {
    assertStroke(harness.getComputedBox(colorOnly).textStroke, { width: 0, color: RED }, 'colorOnly');
    assertStroke(harness.getComputedBox(widthOnly).textStroke, { width: 4, color: BLUE }, 'widthOnly');
  } finally {
    harness.dispose();
  }
});

test('text-stroke width units resolve em against own font-size and rem against root', () => {
  const emNode = el('span', { className: 'em' });
  const vwNode = el('span', { className: 'vw' });
  const root = el('html', { style: { fontSize: '20px' } });
  const remNode = el('span', { className: 'rem' });
  append(root, remNode);
  const { harness } = resolveAll([
    { selector: '.em', declarations: { fontSize: '20px', textStrokeWidth: '0.1em' } },
    { selector: '.rem', declarations: { textStrokeWidth: '0.125rem' } },
    { selector: '.vw', declarations: { textStrokeWidth: '1vw' } },
  ], [emNode, root, vwNode]);
  try {
    near(harness.getComputedBox(emNode).textStroke.width, 2, 'em width');
    near(harness.getComputedBox(remNode).textStroke.width, 2.5, 'rem width');
    near(harness.getComputedBox(vwNode).textStroke.width, 10, 'vw width');
  } finally {
    harness.dispose();
  }
});

test('text-stroke calc widths validate and resolve; invalid calc widths are ignored', () => {
  const ok = el('span', { className: 'ok' });
  const bad = el('span', { className: 'bad' });
  const neg = el('span', { className: 'neg' });
  const { harness } = resolveAll([
    { selector: '.ok', declarations: { fontSize: '10px', textStrokeWidth: 'calc(1em + 2px)', textStrokeColor: 'red' } },
    { selector: '.bad', declarations: { textStroke: 'calc(bogus) red' } },
    { selector: '.neg', declarations: { textStrokeWidth: 'calc(1px - 10px)' } },
  ], [ok, bad, neg]);
  try {
    assertStroke(harness.getComputedBox(ok).textStroke, { width: 12, color: RED }, 'ok');
    assert.equal(harness.getComputedBox(bad).relevant, false);
    assert.equal(harness.getComputedBox(bad).textStroke, null);
    assert.equal(harness.getComputedBox(neg).relevant, false);
    assert.equal(harness.getComputedBox(neg).textStroke, null);
  } finally {
    harness.dispose();
  }
});

test('invalid text-stroke declarations fall back to valid lower-priority declarations', () => {
  const node = el('span', { className: 'x', id: 'bad', style: { textStrokeWidth: '-3px', textStrokeColor: 'bogus' } });
  const { harness } = resolveAll([
    { selector: '.x', declarations: { textStroke: '2px red' } },
    { selector: '#bad', declarations: { textStrokeWidth: '-4px', textStrokeColor: 'not-a-color' } },
  ], [node]);
  try {
    assertStroke(harness.getComputedBox(node).textStroke, { width: 2, color: RED }, 'fallback');
  } finally {
    harness.dispose();
  }
});

test('text-stroke cascade honors specificity order !important and inline style', () => {
  const spec = el('span', { className: 'c', id: 'i' });
  const order = el('span', { className: 'order' });
  const important = el('span', { className: 'c', style: { textStroke: '2px #00ff00' } });
  const inlineImportant = el('span', { className: 'imp', style: { textStroke: '3px blue !important' } });
  const { harness } = resolveAll([
    { selector: '.c', declarations: { textStroke: '1px red' } },
    { selector: '#i', declarations: { textStroke: '3px blue' } },
    { selector: '.order', declarations: { textStroke: '1px red' } },
    { selector: '.order', declarations: { textStroke: '2px #00ff00' } },
    { selector: '.c', declarations: { textStroke: '2px #00ff00' } },
    { selector: '.imp', declarations: { textStroke: '1px red !important' } },
  ], [spec, order, important, inlineImportant]);
  try {
    assertStroke(harness.getComputedBox(spec).textStroke, { width: 3, color: BLUE }, 'specificity');
    assertStroke(harness.getComputedBox(order).textStroke, { width: 2, color: GREEN }, 'order');
    assertStroke(harness.getComputedBox(important).textStroke, { width: 2, color: GREEN }, 'inline normal');
    assertStroke(harness.getComputedBox(inlineImportant).textStroke, { width: 3, color: BLUE }, 'inline !important');
  } finally {
    harness.dispose();
  }
});

test('text-stroke inherits to descendants and child overrides keep inherited sibling fields', () => {
  const parent = el('div', { className: 'p' });
  const plain = el('span');
  const widthOnly = el('span', { className: 'w' });
  const colorOnly = el('span', { className: 'c' });
  append(parent, plain);
  append(parent, widthOnly);
  append(parent, colorOnly);
  const { harness } = resolveAll([
    { selector: '.p', declarations: { textStroke: '2px #ff0000' } },
    { selector: '.w', declarations: { textStrokeWidth: '4px' } },
    { selector: '.c', declarations: { textStrokeColor: '#00ff00' } },
  ], [parent]);
  try {
    assertStroke(harness.getComputedBox(parent).textStroke, { width: 2, color: RED }, 'parent');
    assertStroke(harness.getComputedBox(plain).textStroke, { width: 2, color: RED }, 'plain');
    assertStroke(harness.getComputedBox(widthOnly).textStroke, { width: 4, color: RED }, 'widthOnly');
    assertStroke(harness.getComputedBox(colorOnly).textStroke, { width: 2, color: GREEN }, 'colorOnly');
  } finally {
    harness.dispose();
  }
});

test('text-stroke initial resets and blocks inheritance from parent', () => {
  const parent = el('div', { className: 'p' });
  const allReset = el('span', { className: 'init' });
  const widthReset = el('span', { className: 'iw' });
  append(parent, allReset);
  append(parent, widthReset);
  const { harness } = resolveAll([
    { selector: '.p', declarations: { textStroke: '2px #ff0000' } },
    { selector: '.init', declarations: { textStroke: 'initial', color: '#00ff00' } },
    { selector: '.iw', declarations: { textStrokeWidth: 'initial' } },
  ], [parent]);
  try {
    assertStroke(harness.getComputedBox(allReset).textStroke, { width: 0, color: GREEN }, 'allReset');
    assertStroke(harness.getComputedBox(widthReset).textStroke, { width: 0, color: RED }, 'widthReset');
  } finally {
    harness.dispose();
  }
});

test('text-stroke inherit keyword copies parent stroke including through a plain child', () => {
  const parent = el('div', { className: 'p' });
  const mid = el('span');
  const leaf = el('span', { className: 'inh' });
  append(parent, mid);
  append(mid, leaf);
  const noStrokeParent = el('div');
  const leaf2 = el('span', { className: 'inh' });
  append(noStrokeParent, leaf2);
  const { harness } = resolveAll([
    { selector: '.p', declarations: { textStroke: '2px #ff0000' } },
    { selector: '.inh', declarations: { textStroke: 'inherit', color: '#0000ff' } },
  ], [parent, noStrokeParent]);
  try {
    assertStroke(harness.getComputedBox(leaf).textStroke, { width: 2, color: RED }, 'leaf');
    assertStroke(harness.getComputedBox(leaf2).textStroke, { width: 0, color: BLUE }, 'leaf2');
  } finally {
    harness.dispose();
  }
});

test('text-stroke currentColor resolves against the element computed color', () => {
  const node = el('span', { className: 'cc' });
  const shorthand = el('span', { className: 'sh' });
  const { harness } = resolveAll([
    { selector: '.cc', declarations: { color: 'rgb(10, 20, 30)', textStrokeWidth: '1px', textStrokeColor: 'currentColor' } },
    { selector: '.sh', declarations: { color: '#00ff00', textStroke: '2px currentColor' } },
  ], [node, shorthand]);
  try {
    assertColor(harness.getComputedBox(node).textStroke.color, { r: 10 / 255, g: 20 / 255, b: 30 / 255, a: 1 });
    assertColor(harness.getComputedBox(shorthand).textStroke.color, GREEN);
  } finally {
    harness.dispose();
  }
});

test('text-stroke resolves var() custom properties across declaration and inheritance', () => {
  const node = el('span', { className: 'v' });
  const parent = el('div', { className: 'host', style: { '--stroke-width': '1.5px', '--stroke-color': 'rgba(0, 255, 0, .5)' } });
  const child = el('span', { className: 'c' });
  append(parent, child);
  const { harness } = resolveAll([
    { selector: '.v', declarations: { '--sw': '1.5px', '--sc': 'rgba(0, 255, 0, .5)', textStroke: 'var(--sw) var(--sc)' } },
    { selector: '.c', declarations: { textStrokeWidth: 'var(--stroke-width)', textStrokeColor: 'var(--stroke-color)' } },
  ], [node, parent]);
  try {
    const expected = { width: 1.5, color: { r: 0, g: 1, b: 0, a: 0.5 } };
    assertStroke(harness.getComputedBox(node).textStroke, expected, 'node');
    assertStroke(harness.getComputedBox(child).textStroke, expected, 'child');
  } finally {
    harness.dispose();
  }
});

test('computed box omits textStroke when undeclared and keeps the kernel field set', () => {
  const plain = el('div');
  const fit = el('div', { className: 'o' });
  const { harness } = resolveAll([
    { selector: '.o', declarations: { objectFit: 'cover' } },
  ], [plain, fit]);
  try {
    assert.equal(harness.getComputedBox(plain).relevant, false);
    const box = harness.getComputedBox(fit);
    assert.equal(box.relevant, true);
    assert.equal(box.textStroke, null);
    assert.equal('textStroke' in box, true, 'textStroke is a computed-box field, null when undeclared');
    assert.equal(box.backgroundClip ?? null, null);
    assert.equal(box.textFillColor, null);
    assert.equal(box.objectFit, 'cover');
  } finally {
    harness.dispose();
  }
});

test('text-stroke-only element receives a fully defaulted computed box', () => {
  const node = el('span', { className: 't' });
  const { harness } = resolveAll([
    { selector: '.t', declarations: { '-webkit-text-stroke': '1px white' } },
  ], [node]);
  try {
    const box = harness.getComputedBox(node);
    assert.ok(box);
    assert.equal(box.objectFit, 'fill');
    assert.equal(box.objectPosition, '50% 50%');
    assert.equal(box.clipPath, null);
    assert.deepEqual(box.filter, []);
    assert.deepEqual(box.backdropFilter, []);
    assert.deepEqual(box.fontVariantNumeric, ['normal']);
    assert.equal(box.fontStyle, 'normal');
    assert.deepEqual(box.textStroke, { width: 1, color: { r: 1, g: 1, b: 1, a: 1 } });
  } finally {
    harness.dispose();
  }
});

test('pseudo-element text-stroke resolves via getComputedBox(node, ::before)', () => {
  const q = el('div', { className: 'q' });
  const { harness } = resolveAll([
    { selector: '.q::before', declarations: { content: '""', '-webkit-text-stroke': '2px orange' } },
  ], [q]);
  try {
    assert.equal(harness.getComputedBox(q).relevant, false);
    assert.ok(harness.resolvePseudo(q, '::before', { viewport: VP }));
    const pseudo = harness.getComputedBox(q, '::before');
    assert.ok(pseudo);
    near(pseudo.textStroke.width, 2, 'pseudo stroke width');
    assertColor(pseudo.textStroke.color, { r: 1, g: 165 / 255, b: 0, a: 1 });
  } finally {
    harness.dispose();
  }
});

test('resolveDirty style-only updates text-stroke and propagates to descendants', () => {
  const harness = createKernelTestHarness([]);
  try {
    const parent = el('div', { style: { textStroke: '2px #ff0000' } });
    const child = el('span');
    append(parent, child);
    const first = harness.resolveTree(doc([parent]), { viewport: VP });
    assert.equal(first.recomputedCount, 2);
    assertStroke(harness.getComputedBox(parent).textStroke, { width: 2, color: RED }, 'parent init');
    assertStroke(harness.getComputedBox(child).textStroke, { width: 2, color: RED }, 'child init');

    parent.style = { textStroke: '5px #00ff00' };
    harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assertStroke(harness.getComputedBox(parent).textStroke, { width: 5, color: GREEN }, 'parent updated');
    assertStroke(harness.getComputedBox(child).textStroke, { width: 5, color: GREEN }, 'child updated');

    parent.style = {};
    const cleared = harness.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
    assert.equal(cleared.recomputedCount, 2);
    assert.equal(harness.getComputedBox(parent).relevant, false);
    assert.equal(harness.getComputedBox(parent).textStroke, null);
    assert.equal(harness.getComputedBox(child).relevant, false);
    assert.equal(harness.getComputedBox(child).textStroke, null);
  } finally {
    harness.dispose();
  }
});

test('expandShorthand rejects provably negative calc widths in text-stroke shorthand and kernel ignores them', () => {
  assert.equal(expandShorthand('text-stroke', 'calc(2px - 5px) red'), null);
  assert.equal(expandShorthand('text-stroke', 'calc(bogus) red'), null);
  assert.deepEqual(expandShorthand('text-stroke', 'calc(1em + 2px) red'), {
    'text-stroke-width': 'calc(1em + 2px)',
    'text-stroke-color': 'red',
  });
  const node = el('span', { className: 'x' });
  const { harness } = resolveAll([
    { selector: '.x', declarations: { textStroke: 'calc(2px - 5px) red' } },
  ], [node]);
  try {
    assert.equal(harness.getComputedBox(node).relevant, false);
    assert.equal(harness.getComputedBox(node).textStroke, null);
  } finally {
    harness.dispose();
  }
});

test('text-stroke currentColor resolves against each child own color for implicit inheritance and explicit inherit', () => {
  const parent = el('div', { className: 'p' });
  const implicit = el('span', { className: 'implicit' });
  const explicit = el('span', { className: 'explicit' });
  const longhand = el('span', { className: 'longhand' });
  append(parent, implicit);
  append(parent, explicit);
  append(parent, longhand);
  const { harness } = resolveAll([
    { selector: '.p', declarations: { color: 'red', textStroke: '2px' } },
    { selector: '.implicit', declarations: { color: 'blue' } },
    { selector: '.explicit', declarations: { color: 'blue', textStroke: 'inherit' } },
    { selector: '.longhand', declarations: { color: 'blue', textStrokeColor: 'inherit' } },
  ], [parent]);
  try {
    assertStroke(harness.getComputedBox(parent).textStroke, { width: 2, color: RED }, 'parent');
    assertStroke(harness.getComputedBox(implicit).textStroke, { width: 2, color: BLUE }, 'implicit');
    assertStroke(harness.getComputedBox(explicit).textStroke, { width: 2, color: BLUE }, 'explicit');
    assertStroke(harness.getComputedBox(longhand).textStroke, { width: 2, color: BLUE }, 'longhand');
  } finally {
    harness.dispose();
  }
});

test('explicit concrete text-stroke-color is inherited unchanged by implicit inheritance and inherit', () => {
  const parent = el('div', { className: 'p' });
  const implicit = el('span', { className: 'implicit' });
  const explicit = el('span', { className: 'explicit' });
  const longhand = el('span', { className: 'longhand' });
  append(parent, implicit);
  append(parent, explicit);
  append(parent, longhand);
  const { harness } = resolveAll([
    { selector: '.p', declarations: { color: 'red', textStroke: '2px #00ff00' } },
    { selector: '.implicit', declarations: { color: 'blue' } },
    { selector: '.explicit', declarations: { color: 'blue', textStroke: 'inherit' } },
    { selector: '.longhand', declarations: { color: 'blue', textStrokeColor: 'inherit' } },
  ], [parent]);
  try {
    assertStroke(harness.getComputedBox(implicit).textStroke, { width: 2, color: GREEN }, 'implicit');
    assertStroke(harness.getComputedBox(explicit).textStroke, { width: 2, color: GREEN }, 'explicit');
    assertStroke(harness.getComputedBox(longhand).textStroke, { width: 2, color: GREEN }, 'longhand');
  } finally {
    harness.dispose();
  }
});

test('parent width-only text-stroke keeps color as currentColor resolved by each child for implicit and inherit', () => {
  const parent = el('div', { className: 'p' });
  const implicit = el('span', { className: 'implicit' });
  const explicitWidth = el('span', { className: 'ew' });
  const explicitAll = el('span', { className: 'ea' });
  append(parent, implicit);
  append(parent, explicitWidth);
  append(parent, explicitAll);
  const { harness } = resolveAll([
    { selector: '.p', declarations: { color: 'red', textStrokeWidth: '2px' } },
    { selector: '.implicit', declarations: { color: 'blue' } },
    { selector: '.ew', declarations: { color: 'blue', textStrokeWidth: 'inherit' } },
    { selector: '.ea', declarations: { color: 'blue', textStroke: 'inherit' } },
  ], [parent]);
  try {
    assertStroke(harness.getComputedBox(parent).textStroke, { width: 2, color: RED }, 'parent');
    assertStroke(harness.getComputedBox(implicit).textStroke, { width: 2, color: BLUE }, 'implicit');
    assertStroke(harness.getComputedBox(explicitWidth).textStroke, { width: 2, color: BLUE }, 'explicitWidth');
    assertStroke(harness.getComputedBox(explicitAll).textStroke, { width: 2, color: BLUE }, 'explicitAll');
  } finally {
    harness.dispose();
  }
});

test('text-stroke-width inherit keeps parent computed px width instead of re-resolving em or calc against child font-size', () => {
  const emParent = el('div', { className: 'emp' });
  const emImplicit = el('span', { className: 'i' });
  const emExplicit = el('span', { className: 'e' });
  const emShorthand = el('span', { className: 's' });
  const emOwn = el('span', { className: 'o' });
  append(emParent, emImplicit);
  append(emParent, emExplicit);
  append(emParent, emShorthand);
  append(emParent, emOwn);
  const calcParent = el('div', { className: 'cp' });
  const calcImplicit = el('span', { className: 'i' });
  const calcExplicit = el('span', { className: 'e' });
  append(calcParent, calcImplicit);
  append(calcParent, calcExplicit);
  const { harness } = resolveAll([
    { selector: '.emp', declarations: { fontSize: '20px', textStrokeWidth: '0.1em' } },
    { selector: '.i', declarations: { fontSize: '40px' } },
    { selector: '.e', declarations: { fontSize: '40px', textStrokeWidth: 'inherit' } },
    { selector: '.s', declarations: { fontSize: '40px', textStroke: 'inherit' } },
    { selector: '.o', declarations: { fontSize: '40px', textStrokeWidth: '0.1em' } },
    { selector: '.cp', declarations: { fontSize: '20px', textStrokeWidth: 'calc(1em + 2px)' } },
  ], [emParent, calcParent]);
  try {
    assertStroke(harness.getComputedBox(emParent).textStroke, { width: 2, color: BLACK }, 'emParent');
    near(harness.getComputedBox(emImplicit).textStroke.width, 2, 'emImplicit');
    near(harness.getComputedBox(emExplicit).textStroke.width, 2, 'emExplicit');
    near(harness.getComputedBox(emShorthand).textStroke.width, 2, 'emShorthand');
    near(harness.getComputedBox(emOwn).textStroke.width, 4, 'emOwn');
    near(harness.getComputedBox(calcParent).textStroke.width, 22, 'calcParent');
    near(harness.getComputedBox(calcImplicit).textStroke.width, 22, 'calcImplicit');
    near(harness.getComputedBox(calcExplicit).textStroke.width, 22, 'calcExplicit');
  } finally {
    harness.dispose();
  }
});

test('shorthand resets omitted longhand and longhand initial keeps sibling value', () => {
  const resetByShorthand = el('span', { className: 'x' });
  const widthReset = el('span', { className: 'y' });
  const { harness } = resolveAll([
    { selector: '.x', declarations: { textStrokeColor: 'red', textStrokeWidth: '4px' } },
    { selector: '.x', declarations: { textStroke: '2px' } },
    { selector: '.y', declarations: { textStroke: '2px red' } },
    { selector: '.y', declarations: { textStrokeWidth: 'initial' } },
  ], [resetByShorthand, widthReset]);
  try {
    assertStroke(harness.getComputedBox(resetByShorthand).textStroke, { width: 2, color: BLACK }, 'resetByShorthand');
    assertStroke(harness.getComputedBox(widthReset).textStroke, { width: 0, color: RED }, 'widthReset');
  } finally {
    harness.dispose();
  }
});
