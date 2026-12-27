import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  expandShorthand,
  isShorthand,
  shorthandLonghands,
} from '../../src/air-style/values.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, approx, doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolveAll(rules, nodes, options = {}) {
  const resolver = new StyleResolver(options);
  resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function assertColor(actual, expected, eps = 1e-6) {
  assert.ok(actual, 'expected a color object');
  approx(actual.r, expected.r, eps);
  approx(actual.g, expected.g, eps);
  approx(actual.b, expected.b, eps);
  approx(actual.a, expected.a, eps);
}

const RED = { r: 1, g: 0, b: 0, a: 1 };
const GREEN = { r: 0, g: 1, b: 0, a: 1 };
const BLUE = { r: 0, g: 0, b: 1, a: 1 };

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

test('-webkit-text-stroke shorthand populates getBoxExtras textStroke', () => {
  const node = el('span', { className: 'title-outline' });
  const { resolver } = resolveAll([
    { selector: '.title-outline', declarations: { color: 'transparent', '-webkit-text-stroke': '1.6px rgba(237, 245, 250, .75)' } },
  ], [node]);
  const extras = resolver.getBoxExtras(node);
  assert.ok(extras);
  assert.equal(extras.textStroke.width, 1.6);
  assertColor(extras.textStroke.color, { r: 237 / 255, g: 245 / 255, b: 250 / 255, a: 0.75 });
  assert.ok(Object.prototype.hasOwnProperty.call(extras, 'textStroke'));
});

test('unprefixed text-stroke and WebkitTextStroke camelCase spellings resolve identically', () => {
  const nodes = ['a', 'b', 'c'].map((c) => el('span', { className: c }));
  const { resolver, res } = resolveAll([
    { selector: '.a', declarations: { 'text-stroke': '2px #ff0000' } },
    { selector: '.b', declarations: { WebkitTextStroke: '2px #ff0000' } },
    { selector: '.c', declarations: { webkitTextStroke: '2px #ff0000' } },
  ], nodes);
  void res;
  const a = resolver.getBoxExtras(nodes[0]).textStroke;
  const b = resolver.getBoxExtras(nodes[1]).textStroke;
  const c = resolver.getBoxExtras(nodes[2]).textStroke;
  assert.deepEqual(a, { width: 2, color: RED });
  assert.deepEqual(b, a);
  assert.deepEqual(c, a);
});

test('-webkit-text-stroke-width and -webkit-text-stroke-color combine as longhands', () => {
  const combo = el('span', { className: 'combo' });
  const widthOnly = el('span', { className: 'w' });
  const { resolver } = resolveAll([
    { selector: '.combo', declarations: { '-webkit-text-stroke-width': '3px', '-webkit-text-stroke-color': '#00ff00' } },
    { selector: '.w', declarations: { '-webkit-text-stroke-width': '2px', color: 'red' } },
  ], [combo, widthOnly]);
  assert.deepEqual(resolver.getBoxExtras(combo).textStroke, { width: 3, color: GREEN });
  assert.deepEqual(resolver.getBoxExtras(widthOnly).textStroke, { width: 2, color: RED });
});

test('color-only text-stroke defaults width to 0 and width-only defaults color to currentColor', () => {
  const colorOnly = el('span', { className: 'c' });
  const widthOnly = el('span', { className: 'w' });
  const { resolver } = resolveAll([
    { selector: '.c', declarations: { color: '#0000ff', textStrokeColor: 'red' } },
    { selector: '.w', declarations: { color: '#0000ff', textStrokeWidth: '4px' } },
  ], [colorOnly, widthOnly]);
  assert.deepEqual(resolver.getBoxExtras(colorOnly).textStroke, { width: 0, color: RED });
  assert.deepEqual(resolver.getBoxExtras(widthOnly).textStroke, { width: 4, color: BLUE });
});

test('text-stroke width units resolve em against own font-size and rem against root', () => {
  const emNode = el('span', { className: 'em' });
  const vwNode = el('span', { className: 'vw' });
  const root = el('html', { style: { fontSize: '20px' } });
  const remNode = el('span', { className: 'rem' });
  append(root, remNode);
  const { resolver } = resolveAll([
    { selector: '.em', declarations: { fontSize: '20px', textStrokeWidth: '0.1em' } },
    { selector: '.rem', declarations: { textStrokeWidth: '0.125rem' } },
    { selector: '.vw', declarations: { textStrokeWidth: '1vw' } },
  ], [emNode, root, vwNode]);
  assert.equal(resolver.getBoxExtras(emNode).textStroke.width, 2);
  assert.equal(resolver.getBoxExtras(remNode).textStroke.width, 2.5);
  assert.equal(resolver.getBoxExtras(vwNode).textStroke.width, 10);
});

test('text-stroke calc widths validate and resolve; invalid calc widths are ignored', () => {
  const ok = el('span', { className: 'ok' });
  const bad = el('span', { className: 'bad' });
  const neg = el('span', { className: 'neg' });
  const { resolver } = resolveAll([
    { selector: '.ok', declarations: { fontSize: '10px', textStrokeWidth: 'calc(1em + 2px)', textStrokeColor: 'red' } },
    { selector: '.bad', declarations: { textStroke: 'calc(bogus) red' } },
    { selector: '.neg', declarations: { textStrokeWidth: 'calc(1px - 10px)' } },
  ], [ok, bad, neg]);
  assert.deepEqual(resolver.getBoxExtras(ok).textStroke, { width: 12, color: RED });
  assert.equal(resolver.getBoxExtras(bad), null);
  assert.equal(resolver.getBoxExtras(neg), null);
  assert.equal(resolver.getBoxExtras(ok).textStroke.width, 12);
});

test('invalid text-stroke declarations fall back to valid lower-priority declarations', () => {
  const node = el('span', { className: 'x', id: 'bad', style: { textStrokeWidth: '-3px', textStrokeColor: 'bogus' } });
  const { resolver } = resolveAll([
    { selector: '.x', declarations: { textStroke: '2px red' } },
    { selector: '#bad', declarations: { textStrokeWidth: '-4px', textStrokeColor: 'not-a-color' } },
  ], [node]);
  assert.deepEqual(resolver.getBoxExtras(node).textStroke, { width: 2, color: RED });
});

test('text-stroke cascade honors specificity order !important and inline style', () => {
  const spec = el('span', { className: 'c', id: 'i' });
  const order = el('span', { className: 'order' });
  const important = el('span', { className: 'c', style: { textStroke: '2px #00ff00' } });
  const inlineImportant = el('span', { className: 'imp', style: { textStroke: '3px blue !important' } });
  const { resolver } = resolveAll([
    { selector: '.c', declarations: { textStroke: '1px red' } },
    { selector: '#i', declarations: { textStroke: '3px blue' } },
    { selector: '.order', declarations: { textStroke: '1px red' } },
    { selector: '.order', declarations: { textStroke: '2px #00ff00' } },
    { selector: '.c', declarations: { textStroke: '2px #00ff00' } },
    { selector: '.imp', declarations: { textStroke: '1px red !important' } },
  ], [spec, order, important, inlineImportant]);
  assert.deepEqual(resolver.getBoxExtras(spec).textStroke, { width: 3, color: BLUE });
  assert.deepEqual(resolver.getBoxExtras(order).textStroke, { width: 2, color: GREEN });
  assert.deepEqual(resolver.getBoxExtras(important).textStroke, { width: 2, color: GREEN });
  assert.deepEqual(resolver.getBoxExtras(inlineImportant).textStroke, { width: 3, color: BLUE });
});

test('text-stroke inherits to descendants and child overrides keep inherited sibling fields', () => {
  const parent = el('div', { className: 'p' });
  const plain = el('span');
  const widthOnly = el('span', { className: 'w' });
  const colorOnly = el('span', { className: 'c' });
  append(parent, plain);
  append(parent, widthOnly);
  append(parent, colorOnly);
  const { resolver } = resolveAll([
    { selector: '.p', declarations: { textStroke: '2px #ff0000' } },
    { selector: '.w', declarations: { textStrokeWidth: '4px' } },
    { selector: '.c', declarations: { textStrokeColor: '#00ff00' } },
  ], [parent]);
  assert.deepEqual(resolver.getBoxExtras(parent).textStroke, { width: 2, color: RED });
  assert.deepEqual(resolver.getBoxExtras(plain).textStroke, { width: 2, color: RED });
  assert.deepEqual(resolver.getBoxExtras(widthOnly).textStroke, { width: 4, color: RED });
  assert.deepEqual(resolver.getBoxExtras(colorOnly).textStroke, { width: 2, color: GREEN });
});

test('text-stroke initial resets and blocks inheritance from parent', () => {
  const parent = el('div', { className: 'p' });
  const allReset = el('span', { className: 'init' });
  const widthReset = el('span', { className: 'iw' });
  append(parent, allReset);
  append(parent, widthReset);
  const { resolver } = resolveAll([
    { selector: '.p', declarations: { textStroke: '2px #ff0000' } },
    { selector: '.init', declarations: { textStroke: 'initial', color: '#00ff00' } },
    { selector: '.iw', declarations: { textStrokeWidth: 'initial' } },
  ], [parent]);
  assert.deepEqual(resolver.getBoxExtras(allReset).textStroke, { width: 0, color: GREEN });
  assert.deepEqual(resolver.getBoxExtras(widthReset).textStroke, { width: 0, color: RED });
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
  const { resolver } = resolveAll([
    { selector: '.p', declarations: { textStroke: '2px #ff0000' } },
    { selector: '.inh', declarations: { textStroke: 'inherit', color: '#0000ff' } },
  ], [parent, noStrokeParent]);
  assert.deepEqual(resolver.getBoxExtras(leaf).textStroke, { width: 2, color: RED });
  assert.deepEqual(resolver.getBoxExtras(leaf2).textStroke, { width: 0, color: BLUE });
});

test('text-stroke currentColor resolves against the element computed color', () => {
  const node = el('span', { className: 'cc' });
  const shorthand = el('span', { className: 'sh' });
  const { resolver } = resolveAll([
    { selector: '.cc', declarations: { color: 'rgb(10, 20, 30)', textStrokeWidth: '1px', textStrokeColor: 'currentColor' } },
    { selector: '.sh', declarations: { color: '#00ff00', textStroke: '2px currentColor' } },
  ], [node, shorthand]);
  const expected = { r: 10 / 255, g: 20 / 255, b: 30 / 255, a: 1 };
  assertColor(resolver.getBoxExtras(node).textStroke.color, expected);
  assertColor(resolver.getBoxExtras(shorthand).textStroke.color, GREEN);
});

test('text-stroke resolves var() custom properties across declaration and inheritance', () => {
  const node = el('span', { className: 'v' });
  const parent = el('div', { className: 'host', style: { '--stroke-width': '1.5px', '--stroke-color': 'rgba(0, 255, 0, .5)' } });
  const child = el('span', { className: 'c' });
  append(parent, child);
  const { resolver } = resolveAll([
    { selector: '.v', declarations: { '--sw': '1.5px', '--sc': 'rgba(0, 255, 0, .5)', textStroke: 'var(--sw) var(--sc)' } },
    { selector: '.c', declarations: { textStrokeWidth: 'var(--stroke-width)', textStrokeColor: 'var(--stroke-color)' } },
  ], [node, parent]);
  assert.deepEqual(resolver.getBoxExtras(node).textStroke, {
    width: 1.5,
    color: { r: 0, g: 1, b: 0, a: 0.5 },
  });
  assert.deepEqual(resolver.getBoxExtras(child).textStroke, {
    width: 1.5,
    color: { r: 0, g: 1, b: 0, a: 0.5 },
  });
});

test('getBoxExtras omits textStroke when undeclared and keeps legacy record keys', () => {
  const plain = el('div');
  const fit = el('div', { className: 'o' });
  const { resolver } = resolveAll([
    { selector: '.o', declarations: { objectFit: 'cover' } },
  ], [plain, fit]);
  assert.equal(resolver.getBoxExtras(plain), null);
  const extras = resolver.getBoxExtras(fit);
  assert.deepEqual(Object.keys(extras), [
    'objectFit',
    'objectPosition',
    'clipPath',
    'filter',
    'backdropFilter',
    'fontVariantNumeric',
    'fontStyle',
    'whiteSpace',
    'wordBreak',
    'overflowWrap',
    'animation',
    'transition',
    'backgroundClip',
    'textFillColor',
  ]);
  assert.equal('textStroke' in extras, false);
  assert.equal(extras.backgroundClip, null);
  assert.equal(extras.textFillColor, null);
  assert.equal(extras.objectFit, 'cover');
});

test('text-stroke-only element receives a fully defaulted box-extras record', () => {
  const node = el('span', { className: 't' });
  const { resolver } = resolveAll([
    { selector: '.t', declarations: { '-webkit-text-stroke': '1px white' } },
  ], [node]);
  const extras = resolver.getBoxExtras(node);
  assert.ok(extras);
  assert.equal(extras.objectFit, 'fill');
  assert.equal(extras.objectPosition, '50% 50%');
  assert.equal(extras.clipPath, null);
  assert.deepEqual(extras.filter, []);
  assert.deepEqual(extras.backdropFilter, []);
  assert.deepEqual(extras.fontVariantNumeric, ['normal']);
  assert.equal(extras.animation, null);
  assert.equal(extras.transition, null);
  assert.deepEqual(extras.textStroke, { width: 1, color: { r: 1, g: 1, b: 1, a: 1 } });
});

test('pseudo-element text-stroke resolves via getBoxExtras(node, ::before)', () => {
  const q = el('div', { className: 'q' });
  const { resolver } = resolveAll([
    { selector: '.q::before', declarations: { content: '""', '-webkit-text-stroke': '2px orange' } },
  ], [q]);
  assert.equal(resolver.getBoxExtras(q), null);
  assert.ok(resolver.resolvePseudo(q, '::before', { viewport: VP }));
  const pseudo = resolver.getBoxExtras(q, '::before');
  assert.ok(pseudo);
  assert.equal(pseudo.textStroke.width, 2);
  assertColor(pseudo.textStroke.color, { r: 1, g: 165 / 255, b: 0, a: 1 });
});

test('resolveDirty style-only updates text-stroke and propagates to descendants', () => {
  const r = new StyleResolver();
  r.setRules([]);
  const parent = el('div', { style: { textStroke: '2px #ff0000' } });
  const child = el('span');
  append(parent, child);
  const first = r.resolveTree(doc([parent]), { viewport: VP });
  assert.equal(first.recomputedCount, 2);
  assert.deepEqual(r.getBoxExtras(parent).textStroke, { width: 2, color: RED });
  assert.deepEqual(r.getBoxExtras(child).textStroke, { width: 2, color: RED });

  parent.style = { textStroke: '5px #00ff00' };
  const dirty = r.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(dirty.recomputedCount, 2);
  assert.deepEqual(r.getBoxExtras(parent).textStroke, { width: 5, color: GREEN });
  assert.deepEqual(r.getBoxExtras(child).textStroke, { width: 5, color: GREEN });

  parent.style = {};
  const cleared = r.resolveDirty([{ node: parent, mask: DIRTY.STYLE }], { viewport: VP });
  assert.equal(cleared.recomputedCount, 2);
  assert.equal(r.getBoxExtras(parent), null);
  assert.equal(r.getBoxExtras(child), null);
});

test('expandShorthand rejects provably negative calc widths in text-stroke shorthand and resolver ignores them', () => {
  assert.equal(expandShorthand('text-stroke', 'calc(2px - 5px) red'), null);
  assert.equal(expandShorthand('text-stroke', 'calc(bogus) red'), null);
  assert.deepEqual(expandShorthand('text-stroke', 'calc(1em + 2px) red'), {
    'text-stroke-width': 'calc(1em + 2px)',
    'text-stroke-color': 'red',
  });
  const node = el('span', { className: 'x' });
  const { resolver } = resolveAll([
    { selector: '.x', declarations: { textStroke: 'calc(2px - 5px) red' } },
  ], [node]);
  assert.equal(resolver.getBoxExtras(node), null);
});

test('text-stroke currentColor resolves against each child own color for implicit inheritance and explicit inherit', () => {
  const parent = el('div', { className: 'p' });
  const implicit = el('span', { className: 'implicit' });
  const explicit = el('span', { className: 'explicit' });
  const longhand = el('span', { className: 'longhand' });
  append(parent, implicit);
  append(parent, explicit);
  append(parent, longhand);
  const { resolver } = resolveAll([
    { selector: '.p', declarations: { color: 'red', textStroke: '2px' } },
    { selector: '.implicit', declarations: { color: 'blue' } },
    { selector: '.explicit', declarations: { color: 'blue', textStroke: 'inherit' } },
    { selector: '.longhand', declarations: { color: 'blue', textStrokeColor: 'inherit' } },
  ], [parent]);
  assert.deepEqual(resolver.getBoxExtras(parent).textStroke, { width: 2, color: RED });
  assert.deepEqual(resolver.getBoxExtras(implicit).textStroke, { width: 2, color: BLUE });
  assert.deepEqual(resolver.getBoxExtras(explicit).textStroke, { width: 2, color: BLUE });
  assert.deepEqual(resolver.getBoxExtras(longhand).textStroke, { width: 2, color: BLUE });
});

test('explicit concrete text-stroke-color is inherited unchanged by implicit inheritance and inherit', () => {
  const parent = el('div', { className: 'p' });
  const implicit = el('span', { className: 'implicit' });
  const explicit = el('span', { className: 'explicit' });
  const longhand = el('span', { className: 'longhand' });
  append(parent, implicit);
  append(parent, explicit);
  append(parent, longhand);
  const { resolver } = resolveAll([
    { selector: '.p', declarations: { color: 'red', textStroke: '2px #00ff00' } },
    { selector: '.implicit', declarations: { color: 'blue' } },
    { selector: '.explicit', declarations: { color: 'blue', textStroke: 'inherit' } },
    { selector: '.longhand', declarations: { color: 'blue', textStrokeColor: 'inherit' } },
  ], [parent]);
  assert.deepEqual(resolver.getBoxExtras(implicit).textStroke, { width: 2, color: GREEN });
  assert.deepEqual(resolver.getBoxExtras(explicit).textStroke, { width: 2, color: GREEN });
  assert.deepEqual(resolver.getBoxExtras(longhand).textStroke, { width: 2, color: GREEN });
});

test('parent width-only text-stroke keeps color as currentColor resolved by each child for implicit and inherit', () => {
  const parent = el('div', { className: 'p' });
  const implicit = el('span', { className: 'implicit' });
  const explicitWidth = el('span', { className: 'ew' });
  const explicitAll = el('span', { className: 'ea' });
  append(parent, implicit);
  append(parent, explicitWidth);
  append(parent, explicitAll);
  const { resolver } = resolveAll([
    { selector: '.p', declarations: { color: 'red', textStrokeWidth: '2px' } },
    { selector: '.implicit', declarations: { color: 'blue' } },
    { selector: '.ew', declarations: { color: 'blue', textStrokeWidth: 'inherit' } },
    { selector: '.ea', declarations: { color: 'blue', textStroke: 'inherit' } },
  ], [parent]);
  assert.deepEqual(resolver.getBoxExtras(parent).textStroke, { width: 2, color: RED });
  assert.deepEqual(resolver.getBoxExtras(implicit).textStroke, { width: 2, color: BLUE });
  assert.deepEqual(resolver.getBoxExtras(explicitWidth).textStroke, { width: 2, color: BLUE });
  assert.deepEqual(resolver.getBoxExtras(explicitAll).textStroke, { width: 2, color: BLUE });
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
  const { resolver } = resolveAll([
    { selector: '.emp', declarations: { fontSize: '20px', textStrokeWidth: '0.1em' } },
    { selector: '.i', declarations: { fontSize: '40px' } },
    { selector: '.e', declarations: { fontSize: '40px', textStrokeWidth: 'inherit' } },
    { selector: '.s', declarations: { fontSize: '40px', textStroke: 'inherit' } },
    { selector: '.o', declarations: { fontSize: '40px', textStrokeWidth: '0.1em' } },
    { selector: '.cp', declarations: { fontSize: '20px', textStrokeWidth: 'calc(1em + 2px)' } },
  ], [emParent, calcParent]);
  assert.deepEqual(resolver.getBoxExtras(emParent).textStroke, { width: 2, color: { r: 0, g: 0, b: 0, a: 1 } });
  assert.equal(resolver.getBoxExtras(emImplicit).textStroke.width, 2);
  assert.equal(resolver.getBoxExtras(emExplicit).textStroke.width, 2);
  assert.equal(resolver.getBoxExtras(emShorthand).textStroke.width, 2);
  assert.equal(resolver.getBoxExtras(emOwn).textStroke.width, 4);
  assert.equal(resolver.getBoxExtras(calcParent).textStroke.width, 22);
  assert.equal(resolver.getBoxExtras(calcImplicit).textStroke.width, 22);
  assert.equal(resolver.getBoxExtras(calcExplicit).textStroke.width, 22);
});

test('shorthand resets omitted longhand and longhand initial keeps sibling value', () => {
  const resetByShorthand = el('span', { className: 'x' });
  const widthReset = el('span', { className: 'y' });
  const { resolver } = resolveAll([
    { selector: '.x', declarations: { textStrokeColor: 'red', textStrokeWidth: '4px' } },
    { selector: '.x', declarations: { textStroke: '2px' } },
    { selector: '.y', declarations: { textStroke: '2px red' } },
    { selector: '.y', declarations: { textStrokeWidth: 'initial' } },
  ], [resetByShorthand, widthReset]);
  assert.deepEqual(resolver.getBoxExtras(resetByShorthand).textStroke, {
    width: 2,
    color: { r: 0, g: 0, b: 0, a: 1 },
  });
  assert.deepEqual(resolver.getBoxExtras(widthReset).textStroke, { width: 0, color: RED });
});
