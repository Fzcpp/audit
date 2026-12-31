import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  getAttribute,
  getId,
  matchSelector,
  matchSelectorBoolean,
  matches,
  parseSelectorList,
} from '../../src/air-style/selector.mjs';
import { isShorthand, parseColor } from '../../src/air-style/values.mjs';
const V2_PAINT = {
  COLOR: 93,
  BG_COLOR: 89,
};
function readV2F32Slot(rec, word) {
  return readV2F32(rec, word);
}
function readV2I32Slot(rec, word) {
  return rec[word] | 0;
}
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

const VP = { width: 400, height: 300 };

function rgb255(rec, prefix = 'COLOR') {
  const base = V2_PAINT[prefix];
  return [
    Math.round(readV2F32Slot(rec, base) * 255),
    Math.round(readV2F32Slot(rec, base + 1) * 255),
    Math.round(readV2F32Slot(rec, base + 2) * 255),
  ];
}

function resolveColor(resolver, node, viewport = VP) {
  return rgb255(resolver.resolveNode(node, { viewport }));
}

function freshColor(rules, node, viewport = VP) {
  return resolveColor(new StyleResolver().setRules(rules), node, viewport);
}

test('M74 prefilter index preserves class, id, tag, attribute and selector-list cascade', () => {
  const rules = compileCssTextsToRules([`
    .alpha { color: rgb(10, 0, 0); }
    #target { color: rgb(20, 0, 0); }
    div { color: rgb(30, 0, 0); }
    span.alpha { color: rgb(40, 0, 0); }
    .alpha.beta { color: rgb(50, 0, 0); }
    [data-k="v"] { color: rgb(60, 0, 0); }
    #target, .beta { color: rgb(70, 0, 0); }
    * { background-color: rgb(1, 2, 3); }
    .media { color: rgb(22, 0, 0); }
    @media (min-width: 500px) { .media { color: rgb(11, 0, 0); } }
  `]).rules;
  const resolver = new StyleResolver().setRules(rules);

  const compound = el('div', { className: 'alpha\tbeta', id: 'target', attributes: { 'data-k': 'v' } });
  assert.deepEqual(resolveColor(resolver, compound), [70, 0, 0], 'id list rule wins over earlier equal-specificity class/attr rules');
  assert.deepEqual(rgb255(resolver.resolveNode(compound, { viewport: VP }), 'BG_COLOR'), [1, 2, 3], 'universal rule still applies');

  const spanAlpha = el('span', { className: 'alpha' });
  assert.deepEqual(resolveColor(resolver, spanAlpha), [40, 0, 0], 'span.alpha specificity beats .alpha');

  const beta = el('section', { className: 'beta', attributes: { 'data-k': 'v' } });
  assert.deepEqual(resolveColor(resolver, beta), [70, 0, 0], 'selector-list rule matched through .beta');

  const plainDiv = el('div', { className: 'alpha' });
  assert.deepEqual(resolveColor(resolver, plainDiv), [10, 0, 0], '.alpha beats div');

  const lowerTag = el('div', { className: 'alpha' });
  lowerTag.tagName = 'div';
  assert.deepEqual(resolveColor(resolver, lowerTag), [10, 0, 0], 'lower-case virtual tagName matches the type bucket');

  const bareDiv = el('div', { className: '' });
  bareDiv.tagName = 'div';
  assert.deepEqual(resolveColor(resolver, bareDiv), [30, 0, 0], 'lower-case bare div matches the type rule');
  assert.deepEqual(resolveColor(resolver, el('div', { className: '' })), [30, 0, 0], 'upper-case bare div matches the type rule');

  const media = el('div', { className: 'media' });
  assert.deepEqual(resolveColor(resolver, media, { width: 400, height: 300 }), [22, 0, 0]);
  assert.deepEqual(resolveColor(resolver, media, { width: 600, height: 300 }), [11, 0, 0]);
});

test('M74 prefilter handles escaped whitespace and case-sensitive class tokens', () => {
  const rules = compileCssTextsToRules([
    '.alpha\\ beta { color: rgb(99, 0, 0); }',
    '.alpha { color: rgb(10, 0, 0); }',
    '.Alpha { color: rgb(88, 0, 0); }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const split = el('div', { className: 'alpha beta' });
  assert.deepEqual(resolveColor(resolver, split), [10, 0, 0], 'escaped-whitespace selector never matches split class tokens');
  const lower = el('div', { className: 'alpha' });
  assert.deepEqual(resolveColor(resolver, lower), [10, 0, 0], 'class selectors are case-sensitive');
  const upper = el('div', { className: 'Alpha' });
  assert.deepEqual(resolveColor(resolver, upper), [88, 0, 0]);
});

test('M74 prefilter reflects live rule.ast replacement and AST-object mutation', () => {
  const rules = compileCssTextsToRules([
    '.a { color: rgb(10, 0, 0); }',
    '.b { color: rgb(20, 0, 0); }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const node = el('div', { className: 'a' });
  assert.deepEqual(resolveColor(resolver, node), [10, 0, 0]);

  resolver._rules[0].ast = parseSelectorList('.b');
  resolver.invalidateAll();
  assert.deepEqual(resolveColor(resolver, node), [0, 0, 0], 'replaced ast is honored and no longer matches .a');
  node.className = 'b';
  assert.deepEqual(resolveColor(resolver, node), [20, 0, 0], 'later .b rule still wins over the replaced earlier rule');

  const liveAst = parseSelectorList('.t');
  const astResolver = new StyleResolver().setRules([
    { selector: liveAst, declarations: { color: 'rgb(7, 0, 0)' }, order: 0 },
  ]);
  const astNode = el('div', { className: 't' });
  assert.deepEqual(resolveColor(astResolver, astNode), [7, 0, 0]);
  liveAst.selectors[0].parts[0].simples[0].name = 'z';
  astResolver.invalidateAll();
  assert.deepEqual(resolveColor(astResolver, astNode), [0, 0, 0], 'in-place AST mutation rejects the old class');
  astNode.className = 'z';
  assert.deepEqual(resolveColor(astResolver, astNode), [7, 0, 0], 'in-place AST mutation matches the new class');
});

test('M74 class source precedence and classList fallback survive the prefilter', () => {
  const rules = compileCssTextsToRules([
    '.a { color: rgb(10, 0, 0); }',
    '.y { color: rgb(20, 0, 0); }',
    '.m { color: rgb(30, 0, 0); }',
    '.p { color: rgb(40, 0, 0); }',
    '.x { color: rgb(50, 0, 0); }',
    '.p\\ q { color: rgb(99, 0, 0); }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);

  const attrEmpty = el('div', { className: 'a' });
  attrEmpty.attributes = { class: '' };
  assert.deepEqual(resolveColor(resolver, attrEmpty), [0, 0, 0], 'empty class attribute beats non-empty className');

  const listOnly = el('div', { className: '' });
  listOnly.classList = { contains: (t) => t === 'y' };
  assert.deepEqual(resolveColor(resolver, listOnly), [20, 0, 0], 'contains-only classList falls back to full matching');

  const classNameWins = el('div', { className: 'x' });
  classNameWins.classList = { contains: (t) => t === 'y' };
  assert.deepEqual(resolveColor(resolver, classNameWins), [50, 0, 0], 'non-empty className is authoritative over classList');

  const attrMap = el('div', { className: 'x' });
  attrMap.attributes = new Map([['class', 'm n']]);
  assert.deepEqual(resolveColor(resolver, attrMap), [30, 0, 0], 'Map class attribute overrides className');

  const attrArray = el('div', { className: '' });
  attrArray.attributes = [{ name: 'class', value: 'p q' }];
  assert.deepEqual(resolveColor(resolver, attrArray), [40, 0, 0], 'array attribute container resolves class');

  const split = el('div', { className: 'p q' });
  assert.deepEqual(resolveColor(resolver, split), [40, 0, 0], 'escaped whitespace selector stays rejected');

  const upperAttr = el('div', { className: 'q' });
  upperAttr.attributes = { CLASS: 'm n' };
  assert.deepEqual(resolveColor(resolver, upperAttr), [30, 0, 0], 'case-folded attribute-name match feeds the prefilter');

  const enumerableList = el('div', { className: '' });
  enumerableList.classList = { forEach: (cb) => cb('y') };
  assert.deepEqual(resolveColor(resolver, enumerableList), [20, 0, 0], 'enumerable classList tokens feed the prefilter');

  const idPrecedence = new StyleResolver().setRules(compileCssTextsToRules([
    '#own { color: rgb(1, 0, 0); }',
    '#attr { color: rgb(2, 0, 0); }',
  ]).rules);
  const idNode = el('div', { className: '', id: 'own' });
  idNode.attributes = { id: 'attr' };
  assert.equal(getId(idNode), 'own');
  assert.equal(getId({ attributes: { id: 'attr' } }), 'attr');
  assert.deepEqual(resolveColor(idPrecedence, idNode), [1, 0, 0], 'node.id wins over the id attribute for #id matching');
});

test('M74 matchSelectorBoolean matches matchSelector across selector features', () => {
  const selectors = [
    '.a', '.b', '.a.b', '#x', '#x.a', 'div', 'div.a', '*', '[data-k]', '[data-k="v"]',
    '[data-k="v" i]', '[class~="a"]', '.cell:first-child', '.cell:last-child',
    '.cell:nth-child(2)', '.cell:nth-of-type(2 of .cell)', '.a:hover', '.a:focus',
    '.a:not(.b)', ':is(.a, .c)', ':where(.b) .a', '.a + .b', '.a ~ .b', '.wrap .a',
    '.wrap > .a', '.a\\ b', '.a, #x', 'div[data-k="v"].a', ':has(.deep)',
    '.a:has(+ .b)', '.a::before',
  ];
  const wrap = el('div', { className: 'wrap deep' });
  const a = el('div', { className: 'a cell', id: 'x', attributes: { 'data-k': 'V' } });
  const b = el('span', { className: 'b cell', attributes: { 'data-k': 'v' } });
  const c = el('button', { className: 'c' });
  const text = textNode('hello');
  const empty = el('div', { className: 'cell' });
  append(wrap, a);
  append(wrap, b);
  append(a, text);
  append(wrap, c);
  append(wrap, empty);
  const split = el('div', { className: 'a b' });
  const plain = el('div', { className: '' });
  const nodes = [wrap, a, b, c, empty, split, plain];
  const stateSources = [undefined, null, new Set(['hover']), ['FOCUS'], { hover: true }];
  for (const sel of selectors) {
    const ast = parseSelectorList(sel);
    for (const node of nodes) {
      for (const ps of stateSources) {
        const expected = matchSelector(ast, node, ps).matched;
        assert.equal(matchSelectorBoolean(ast, node, ps), expected, `${sel} on ${node.tagName}.${node.className} states=${String(ps)}`);
        assert.equal(matchSelectorBoolean(sel, node, ps), expected, `string selector ${sel}`);
        assert.equal(matches(node, sel, ps), expected, `matches(${sel})`);
      }
    }
  }
  assert.equal(matchSelectorBoolean(null, a), false);
  assert.equal(matchSelectorBoolean({ kind: 'list', selectors: null }, a), false);
  assert.equal(matchSelectorBoolean({ kind: 'complex', parts: [], combinators: [], specificity: [0, 0, 0] }, a), false);
  assert.equal(matchSelectorBoolean('.a::before', a), false, 'pseudo-element complexes are skipped like matchSelector');
});

test('M74 per-call snapshot caches never serve stale sibling/descendant state inside a held resolve pass', () => {
  const rules = compileCssTextsToRules([
    '.item { color: rgb(1, 1, 1); }',
    '.hot + .item { color: rgb(2, 2, 2); }',
    '.hot2 ~ .item { background-color: rgb(3, 3, 3); }',
    '[data-flag] + .item { opacity: 0.4; }',
    'section + .item { z-index: 7; }',
    '.wrap:has(.deep) { color: rgb(4, 4, 4); }',
    '.box:empty { color: rgb(5, 5, 5); }',
    '.cell:nth-child(2) { margin-left: 14px; }',
    '.cell:first-child { margin-left: 9px; }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const host = el('div', { className: 'host' });
  const prev = el('div', { className: 'other' });
  const item = el('div', { className: 'item' });
  append(host, prev);
  append(host, item);

  const wrap = el('div', { className: 'wrap' });
  const mid = el('div', { className: 'mid' });
  const leaf = el('div', { className: 'leaf' });
  append(wrap, mid);
  append(mid, leaf);

  const box = el('div', { className: 'box' });
  const c1 = el('div', { className: 'cell' });
  const c2 = el('div', { className: 'cell' });
  const listHost = el('div', { className: 'list-host' });
  append(listHost, c1);
  append(listHost, c2);

  resolver.resolveTree(doc([host, wrap, box, listHost]), { viewport: VP });
  assert.deepEqual(rgb255(resolver.resolveNode(item, { viewport: VP })), [1, 1, 1]);

  resolver.beginResolvePass();
  try {
    prev.className = 'hot';
    assert.deepEqual(rgb255(resolver.resolveNode(item, { viewport: VP })), [2, 2, 2], 'adjacent sibling class change seen in-pass');

    prev.className = 'other';
    resolver.resolveTree(host, { viewport: VP });
    assert.deepEqual(rgb255(resolver.resolveNode(item, { viewport: VP })), [1, 1, 1], 'resolveTree sibling snapshot validation sees the revert');
    prev.className = 'hot';
    resolver.resolveTree(host, { viewport: VP });
    assert.deepEqual(rgb255(resolver.resolveNode(item, { viewport: VP })), [2, 2, 2], 'resolveTree sibling snapshot validation sees the class change');

    prev.className = 'hot2';
    const general = resolver.resolveNode(item, { viewport: VP });
    assert.deepEqual(rgb255(general), [1, 1, 1]);
    assert.deepEqual(rgb255(general, 'BG_COLOR'), [3, 3, 3], 'general sibling class change seen in-pass');

    prev.className = 'hot';
    prev.attributes = { 'data-flag': '1' };
    assert.equal(readV2F32Slot(resolver.resolveNode(item, { viewport: VP }), STYLE_V2_WORD.OPACITY_VALUE), Math.fround(0.4), 'sibling attribute change seen in-pass');
    prev.attributes = {};
    assert.equal(readV2F32Slot(resolver.resolveNode(item, { viewport: VP }), STYLE_V2_WORD.OPACITY_VALUE), 1, 'sibling attribute removal seen in-pass');

    prev.tagName = 'SECTION';
    assert.equal(readV2I32Slot(resolver.resolveNode(item, { viewport: VP }), STYLE_V2_WORD.Z_INDEX_VALUE), 7, 'sibling tag change seen in-pass');

    leaf.className = 'deep';
    assert.deepEqual(rgb255(resolver.resolveNode(wrap, { viewport: VP })), [4, 4, 4], ':has() descendant class change seen in-pass');
    leaf.className = 'leaf';
    assert.deepEqual(rgb255(resolver.resolveNode(wrap, { viewport: VP })), [0, 0, 0], ':has() reverts in-pass');

    append(box, textNode('x'));
    assert.deepEqual(rgb255(resolver.resolveNode(box, { viewport: VP })), [0, 0, 0], ':empty text child change seen in-pass');
    box.childNodes.shift();
    assert.deepEqual(rgb255(resolver.resolveNode(box, { viewport: VP })), [5, 5, 5], ':empty reverts in-pass');

    listHost.childNodes.shift();
    c1.parentNode = null;
    assert.equal(readV2F32Slot(resolver.resolveNode(c2, { viewport: VP }), STYLE_V2_WORD.MARGIN_LEFT_VALUE), 9, 'structural sibling removal seen in-pass');
  } finally {
    resolver.endResolvePass();
  }
});

test('M74 font shorthand and font-size cascade keep targeted resolution parity', () => {
  const rules = compileCssTextsToRules([
    '.parent { font-size: 20px; }',
    '.f1 { font: italic bold 20px/1.5 Arial; }',
    '.f2 { font-size: 30px; }',
    '.f3 { font: 12px serif; font-size: 18px; }',
    '.f4 { font-size: 18px; font: 12px serif; }',
    '.f5 { font: 12px serif; }',
    '.f5 { font-size: initial; }',
    '.f6 { font-size: 24px; }',
    '.f6 { font-size: inherit; }',
    '.f7 { font-size: 24px; }',
    '.f7 { font-size: unset; }',
    '.f8 { font: not-a-shorthand; font-size: 22px; }',
    '.f8b { font-size: 22px; font: not-a-shorthand; }',
    '.f9 { font-size: 24px; }',
    '.f9 { font-size: revert; }',
    '.f10 { font-size: unset; }',
    '.f11 { font-size: 24px; }',
    '.f11 { font-size: REVERT-LAYER; }',
    '.f12 { font: initial; }',
    '.f13 { font: bold 18px sans-serif; }',
    '.f13 { font-size: inherit; }',
    '.f14 { font-size: 15px; }',
    '.f14 { font: invalid; }',
    '.f15 { font-size: 24px; }',
    '.f15 { font-size: UNSET; }',
    '.f16 { font: 11px serif; }',
    '.f16 { font: inherit; }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const parent = el('div', { className: 'parent' });
  const classes = ['f1', 'f2', 'f3', 'f4', 'f5', 'f6', 'f7', 'f8', 'f8b', 'f9', 'f10', 'f11', 'f12', 'f13', 'f14', 'f15', 'f16'];
  const children = classes.map((cls) => el('div', { className: cls }));
  for (const child of children) append(parent, child);
  resolver.resolveTree(parent, { viewport: VP });
  const sizes = Object.fromEntries(classes.map((cls, i) => [
    cls,
    readV2F32Slot(resolver.resolveNode(children[i], { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
  ]));
  assert.equal(sizes.f1, 20);
  assert.equal(sizes.f2, 30);
  assert.equal(sizes.f3, 18);
  assert.equal(sizes.f4, 12);
  assert.equal(sizes.f5, 16, 'font-size: initial resets to default font size');
  assert.equal(sizes.f6, 20, 'font-size: inherit takes parent font size');
  assert.equal(sizes.f7, 20, 'font-size: unset behaves as inherit (inherited property)');
  assert.equal(sizes.f8, 22, 'invalid font shorthand after font-size leaves font-size in place');
  assert.equal(sizes.f8b, 22, 'invalid font shorthand ignored while font-size survives');
  assert.equal(sizes.f9, 20, 'font-size: revert behaves as inherit (inherited property)');
  assert.equal(sizes.f10, 20);
  assert.equal(sizes.f11, 20, 'font-size: REVERT-LAYER behaves as inherit');
  assert.equal(sizes.f12, 16, 'font: initial resets font-size to initial');
  assert.equal(sizes.f13, 20, 'font-size: inherit after font shorthand takes parent size');
  assert.equal(sizes.f14, 15, 'invalid font shorthand does not erase prior font-size');
  assert.equal(sizes.f15, 20, 'font-size: UNSET behaves as inherit');
  assert.equal(sizes.f16, 20, 'font: inherit copies parent font size');
});

test('M74 custom-property var cache stays isolated per inherited map', () => {
  const rules = compileCssTextsToRules([
    '.root { --c: red; color: var(--c); }',
    '.child { --c: blue; color: var(--c); }',
    '.plain { color: var(--c, black); }',
    '.reset { --c: initial; color: var(--c, black); }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const root = el('div', { className: 'root' });
  const child = el('div', { className: 'child' });
  const plain = el('div', { className: 'plain' });
  const reset = el('div', { className: 'reset' });
  append(root, child);
  append(root, plain);
  append(root, reset);
  resolver.resolveTree(root, { viewport: VP });
  assert.deepEqual(rgb255(resolver.resolveNode(root, { viewport: VP })), [255, 0, 0]);
  assert.deepEqual(rgb255(resolver.resolveNode(child, { viewport: VP })), [0, 0, 255]);
  assert.deepEqual(rgb255(resolver.resolveNode(plain, { viewport: VP })), [255, 0, 0]);
  assert.deepEqual(rgb255(resolver.resolveNode(reset, { viewport: VP })), [0, 0, 0]);

  root.style = { '--c': 'lime' };
  resolver.invalidateAll();
  resolver.resolveTree(root, { viewport: VP });
  assert.deepEqual(rgb255(resolver.resolveNode(root, { viewport: VP })), [0, 255, 0]);
  assert.deepEqual(rgb255(resolver.resolveNode(child, { viewport: VP })), [0, 0, 255], 'child own custom property wins over updated parent map');
  assert.deepEqual(rgb255(resolver.resolveNode(plain, { viewport: VP })), [0, 255, 0]);
  assert.deepEqual(rgb255(resolver.resolveNode(reset, { viewport: VP })), [0, 0, 0]);
});

test('M74 value caches and row key fast paths preserve public semantics', () => {
  assert.equal(isShorthand('margin'), true);
  assert.equal(isShorthand('MARGIN'), true);
  assert.equal(isShorthand('border-top'), true);
  assert.equal(isShorthand('color'), false);
  assert.equal(isShorthand('unknown'), false);
  assert.equal(isShorthand(null), false);

  const a = parseColor('#123456');
  const b = parseColor('#123456');
  assert.deepEqual(a, b);
  assert.notEqual(a, b);
  a.r = 9;
  assert.notEqual(parseColor('#123456').r, 9);

  const mix = parseColor('color-mix(in srgb, currentColor 50%, white)', { r: 1, g: 0, b: 0, a: 1 });
  const mixBlue = parseColor('color-mix(in srgb, currentColor 50%, white)', { r: 0, g: 0, b: 1, a: 1 });
  assert.notDeepEqual(mix, mixBlue, 'currentColor mixes stay context-dependent after other colors cache');

  assert.equal(getAttribute({ attributes: {} }, 'class'), null);

  const rules = compileCssTextsToRules([
    '.dup { font-family: "Quote\\"Name"; background-image: linear-gradient(red, blue), linear-gradient(red, blue); }',
    '.dup2 { font-family: "Quote\\"Name"; background-image: linear-gradient(red, blue), linear-gradient(red, blue); }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const n1 = el('div', { className: 'dup' });
  const n2 = el('div', { className: 'dup2' });
  const root = el('div', {});
  append(root, n1);
  append(root, n2);
  const out = resolver.resolveTree(root, { viewport: VP });
  const words1 = resolver.getStyleRecordV2(n1);
  const words2 = resolver.getStyleRecordV2(n2);
  assert.deepEqual(Array.from(words1), Array.from(words2), 'identical emitter rows reuse ids');
  assert.equal(out.sideTablesV2.backgroundLayers.length, 1, 'duplicate background layer rows dedupe');
  const fresh = new StyleResolver().setRules(rules);
  const freshNode = el('div', { className: 'dup' });
  fresh.resolveNode(freshNode, { viewport: VP });
  assert.equal(fresh.getStyleRecordV2SideTables().backgroundLayers.length, 1);
  assert.deepEqual(
    Array.from(fresh.getStyleRecordV2(freshNode)),
    Array.from(words1),
    'repeated emission through the row-key memo matches a fresh resolver',
  );
});

test('M74 equal-order font/font-size ties follow baseline filteredWinners order', () => {
  const tie1 = new StyleResolver().setRules([
    { selector: '.t', declarations: { 'font-size': '20px' }, order: 5 },
    { selector: '.t', declarations: { font: '12px serif' }, order: 5 },
    { selector: '.t', declarations: { 'font-size': '30px' }, order: 5 },
  ]);
  const tieNode1 = el('div', { className: 't' });
  assert.equal(
    readV2F32Slot(tie1.resolveNode(tieNode1, { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
    12,
    'equal-order tie applies the font shorthand in filteredWinners key order',
  );

  const tie2 = new StyleResolver().setRules([
    { selector: '.t', declarations: { font: '12px serif' }, order: 5 },
    { selector: '.t', declarations: { 'font-size': '24px' }, order: 5 },
    { selector: '.t', declarations: { font: 'inherit' }, order: 5 },
  ]);
  const tieNode2 = el('div', { className: 't' });
  assert.equal(
    readV2F32Slot(tie2.resolveNode(tieNode2, { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
    24,
    'font: inherit tie resolves the final font-size winner to 24px',
  );
});

test('M74 plain attribute container fast path ignores inherited prototype keys', () => {
  const protoAttrs = Object.create({
    class: 'proto',
    id: 'proto-id',
    'data-k': 'v',
    'data-flag': '1',
  });
  const node = el('div', { className: '' });
  node.attributes = protoAttrs;
  assert.equal(getAttribute(node, 'class'), null);
  assert.equal(getAttribute(node, 'id'), null);
  assert.equal(getAttribute(node, 'data-k'), null);
  assert.equal(getId(node), '');

  const rules = compileCssTextsToRules([
    '.proto { color: rgb(1, 2, 3); }',
    '#proto-id { background-color: rgb(4, 5, 6); }',
    '[data-k="v"] { opacity: 0.4; }',
    'div.proto { z-index: 9; }',
  ]).rules;
  const resolver = new StyleResolver().setRules(rules);
  const protoRec = resolver.resolveNode(node, { viewport: VP });
  assert.deepEqual(rgb255(protoRec), [0, 0, 0], 'inherited class key matches no class rule');
  assert.deepEqual(rgb255(protoRec, 'BG_COLOR'), [0, 0, 0], 'inherited id key matches no id rule');
  assert.equal(readV2F32Slot(protoRec, STYLE_V2_WORD.OPACITY_VALUE), 1, 'inherited data-* key matches no attribute rule');
  assert.equal(readV2I32Slot(protoRec, STYLE_V2_WORD.Z_INDEX_VALUE), 0);

  const ownAttrs = { class: 'proto', id: 'proto-id', 'data-k': 'v' };
  const ownNode = el('div', { className: '' });
  ownNode.attributes = ownAttrs;
  assert.equal(getId(ownNode), 'proto-id');
  const ownRec = resolver.resolveNode(ownNode, { viewport: VP });
  assert.deepEqual(rgb255(ownRec), [1, 2, 3]);
  assert.deepEqual(rgb255(ownRec, 'BG_COLOR'), [4, 5, 6]);
  assert.equal(readV2F32Slot(ownRec, STYLE_V2_WORD.OPACITY_VALUE), Math.fround(0.4));
  assert.equal(readV2I32Slot(ownRec, STYLE_V2_WORD.Z_INDEX_VALUE), 9);

  const nullProto = Object.create(null);
  nullProto.class = 'proto';
  assert.equal(getAttribute({ attributes: nullProto }, 'class'), 'proto');
});

test('M74 non-uppercase AST type names never match case-identical tagName (base parity)', () => {
  const node = { tagName: 'div', nodeType: 1, className: '', attributes: {} };

  // Hand-built / un-normalized AST: parser-produced lists always uppercase
  // type names, but caller-supplied AST objects may not. Base matching only
  // accepts a type name that equals the upper-cased tag, so a lower-case
  // (or mixed-case) name never matched even against a lower-case tagName.
  for (const name of ['div', 'Div', 'dIv']) {
    const ast = parseSelectorList('DIV');
    ast.selectors[0].parts[0].simples[0].name = name;
    assert.equal(matchSelector(ast, node).matched, false, `AST type name '${name}' must not match tagName 'div'`);
    const resolver = new StyleResolver().setRules([
      { selector: ast, declarations: { color: 'rgb(7, 8, 9)' }, order: 0 },
    ]);
    const rec = resolver.resolveNode(el('div', { className: '' }), { viewport: VP });
    assert.deepEqual(rgb255(rec), [0, 0, 0], `AST type name '${name}' contributes no color via the resolver`);
    const bare = el('div', { className: '' });
    bare.tagName = 'div';
    assert.deepEqual(rgb255(resolver.resolveNode(bare, { viewport: VP })), [0, 0, 0], `AST type name '${name}' contributes no color for a lower-case tagName node`);
  }

  // Canonical uppercase AST names keep matching both tagName casings.
  for (const tagName of ['div', 'DIV', 'Div']) {
    const canonical = el('div', { className: '' });
    canonical.tagName = tagName;
    const resolver = new StyleResolver().setRules([
      { selector: parseSelectorList('DIV'), declarations: { color: 'rgb(7, 8, 9)' }, order: 0 },
    ]);
    assert.equal(matchSelector(parseSelectorList('DIV'), canonical).matched, true);
    assert.deepEqual(rgb255(resolver.resolveNode(canonical, { viewport: VP })), [7, 8, 9]);
  }
});

test('M74 string-parsed rule selector ASTs are frozen so the prefilter cannot go stale', () => {
  const resolver = new StyleResolver().setRules([
    { selector: '.a', declarations: { color: 'rgb(10, 20, 30)' }, order: 0 },
  ]);
  const entry = resolver._rules[0];
  const node = el('div', { className: 'a' });
  assert.deepEqual(resolveColor(resolver, node), [10, 20, 30]);

  assert.throws(() => {
    entry.ast.selectors[0].parts[0].simples[0].name = 'b';
  }, TypeError, 'nested selector simple is frozen');
  assert.throws(() => {
    entry.ast.selectors[0] = parseSelectorList('.b').selectors[0];
  }, TypeError, 'selector list is frozen');
  assert.throws(() => {
    entry.ast.selectors.push(parseSelectorList('.b').selectors[0]);
  }, TypeError, 'wrapper selector array does not accept new entries');

  resolver.invalidateAll();
  assert.deepEqual(resolveColor(resolver, node), [10, 20, 30], 'frozen selector still matches .a');
  node.className = 'b';
  assert.deepEqual(resolveColor(resolver, node), [0, 0, 0], 'frozen selector does not match .b');

  resolver._rules[0].ast = parseSelectorList('.b');
  resolver.invalidateAll();
  assert.deepEqual(resolveColor(resolver, node), [10, 20, 30], 'replaced ast still matches .b');
  node.className = 'a';
  assert.deepEqual(resolveColor(resolver, node), [0, 0, 0], 'replaced ast no longer matches .a');
});
