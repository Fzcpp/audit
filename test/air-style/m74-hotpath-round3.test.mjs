import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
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
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { isShorthand } from '../../src/air-contracts/side-records.mjs';
import { append, doc, el, textNode } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => VALUE_CORE_ADAPTER);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});
const parseColor = (text, currentColor) => (
  currentColor === undefined || currentColor === null
    ? VALUE_CORE_ADAPTER.parseColor(text)
    : VALUE_CORE_ADAPTER.parseColor(text, { currentColor })
);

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

const VP = { width: 400, height: 300 };

function rgb255(rec, prefix = 'COLOR') {
  const base = V2_PAINT[prefix];
  return [
    Math.round(readV2F32Slot(rec, base) * 255),
    Math.round(readV2F32Slot(rec, base + 1) * 255),
    Math.round(readV2F32Slot(rec, base + 2) * 255),
  ];
}

function resolveColor(harness, node, viewport = VP) {
  return rgb255(harness.resolveNode(node, { viewport }));
}

function withRules(rules, fn) {
  const harness = createKernelTestHarness(rules);
  try {
    return fn(harness);
  } finally {
    harness.dispose();
  }
}

test('M74 cascade preserves class, id, tag, attribute and selector-list precedence', () => {
  const rules = [
    { selector: '.alpha', declarations: { color: 'rgb(10, 0, 0)' } },
    { selector: '#target', declarations: { color: 'rgb(20, 0, 0)' } },
    { selector: 'div', declarations: { color: 'rgb(30, 0, 0)' } },
    { selector: 'span.alpha', declarations: { color: 'rgb(40, 0, 0)' } },
    { selector: '.alpha.beta', declarations: { color: 'rgb(50, 0, 0)' } },
    { selector: '[data-k="v"]', declarations: { color: 'rgb(60, 0, 0)' } },
    { selector: '#target, .beta', declarations: { color: 'rgb(70, 0, 0)' } },
    { selector: '*', declarations: { 'background-color': 'rgb(1, 2, 3)' } },
    { selector: '.media', declarations: { color: 'rgb(22, 0, 0)' } },
    { selector: '.media', declarations: { color: 'rgb(11, 0, 0)' }, media: '(min-width: 500px)' },
  ];
  withRules(rules, (harness) => {
    const compound = el('div', { className: 'alpha\tbeta', id: 'target', attributes: { 'data-k': 'v' } });
    assert.deepEqual(resolveColor(harness, compound), [70, 0, 0], 'id list rule wins over earlier equal-specificity class/attr rules');
    assert.deepEqual(rgb255(harness.resolveNode(compound, { viewport: VP }), 'BG_COLOR'), [1, 2, 3], 'universal rule still applies');

    const spanAlpha = el('span', { className: 'alpha' });
    assert.deepEqual(resolveColor(harness, spanAlpha), [40, 0, 0], 'span.alpha specificity beats .alpha');

    const beta = el('section', { className: 'beta', attributes: { 'data-k': 'v' } });
    assert.deepEqual(resolveColor(harness, beta), [70, 0, 0], 'selector-list rule matched through .beta');

    const plainDiv = el('div', { className: 'alpha' });
    assert.deepEqual(resolveColor(harness, plainDiv), [10, 0, 0], '.alpha beats div');

    const lowerTag = el('div', { className: 'alpha' });
    lowerTag.tagName = 'div';
    assert.deepEqual(resolveColor(harness, lowerTag), [10, 0, 0], 'lower-case virtual tagName matches the type bucket');

    const bareDiv = el('div', { className: '' });
    bareDiv.tagName = 'div';
    assert.deepEqual(resolveColor(harness, bareDiv), [30, 0, 0], 'lower-case bare div matches the type rule');
    assert.deepEqual(resolveColor(harness, el('div', { className: '' })), [30, 0, 0], 'upper-case bare div matches the type rule');

    const media = el('div', { className: 'media' });
    assert.deepEqual(resolveColor(harness, media, { width: 400, height: 300 }), [22, 0, 0]);
    assert.deepEqual(resolveColor(harness, media, { width: 600, height: 300 }), [11, 0, 0]);
  });
});

test('M74 escaped whitespace and case-sensitive class tokens', () => {
  const rules = [
    { selector: '.alpha\\ beta', declarations: { color: 'rgb(99, 0, 0)' } },
    { selector: '.alpha', declarations: { color: 'rgb(10, 0, 0)' } },
    { selector: '.Alpha', declarations: { color: 'rgb(88, 0, 0)' } },
  ];
  withRules(rules, (harness) => {
    const split = el('div', { className: 'alpha beta' });
    assert.deepEqual(resolveColor(harness, split), [10, 0, 0], 'escaped-whitespace selector never matches split class tokens');
    const lower = el('div', { className: 'alpha' });
    assert.deepEqual(resolveColor(harness, lower), [10, 0, 0], 'class selectors are case-sensitive');
    const upper = el('div', { className: 'Alpha' });
    assert.deepEqual(resolveColor(harness, upper), [88, 0, 0]);
  });
});

test('M74 rules snapshot into APR1 bytes at setRules and setRules re-encodes replacement rules', () => {
  const liveAst = parseSelectorList('.t');
  const harness = createKernelTestHarness([
    { selector: liveAst, declarations: { color: 'rgb(7, 0, 0)' }, order: 0 },
  ]);
  try {
    const astNode = el('div', { className: 't' });
    assert.deepEqual(resolveColor(harness, astNode), [7, 0, 0]);

    // The kernel session snapshots the rule AST into APR1 bytes at setRules
    // time; mutating the caller's AST afterwards cannot affect resolution.
    liveAst.selectors[0].parts[0].simples[0].name = 'z';
    const same = el('div', { className: 't' });
    assert.deepEqual(resolveColor(harness, same), [7, 0, 0], 'snapshot still matches .t');
    const other = el('div', { className: 'z' });
    assert.deepEqual(resolveColor(harness, other), [0, 0, 0], 'post-setRules AST mutation never leaks into the session');

    // Replacing the rule set re-encodes APR1 and builds a new kernel session.
    harness.setRules([{ selector: parseSelectorList('.z'), declarations: { color: 'rgb(9, 0, 0)' }, order: 0 }]);
    const z = el('div', { className: 'z' });
    assert.deepEqual(resolveColor(harness, z), [9, 0, 0], 'replaced rule set matches .z');
    const t = el('div', { className: 't' });
    assert.deepEqual(resolveColor(harness, t), [0, 0, 0], 'replaced rule set no longer matches .t');
  } finally {
    harness.dispose();
  }
});

test('M74 class and id sources: className drives class selectors, attribute class feeds attribute selectors', () => {
  const rules = [
    { selector: '.m', declarations: { color: 'rgb(30, 0, 0)' } },
    { selector: '.x', declarations: { color: 'rgb(50, 0, 0)' } },
    { selector: '[class~="proto"]', declarations: { 'background-color': 'rgb(4, 5, 6)' } },
  ];
  withRules(rules, (harness) => {
    const classOnly = el('div', { className: 'x' });
    assert.deepEqual(resolveColor(harness, classOnly), [50, 0, 0]);

    // Attribute selectors read the attribute container (object and Map).
    const attrSelector = el('div', { className: '' });
    attrSelector.attributes = { class: 'proto' };
    assert.deepEqual(rgb255(harness.resolveNode(attrSelector, { viewport: VP }), 'BG_COLOR'), [4, 5, 6], 'object class attribute feeds [class~=]');
    const mapAttrSelector = el('div', { className: '' });
    mapAttrSelector.attributes = new Map([['class', 'proto']]);
    assert.deepEqual(rgb255(harness.resolveNode(mapAttrSelector, { viewport: VP }), 'BG_COLOR'), [4, 5, 6], 'Map class attribute feeds [class~=]');
  });

  withRules([
    { selector: '#own', declarations: { color: 'rgb(1, 0, 0)' } },
    { selector: '#attr', declarations: { color: 'rgb(2, 0, 0)' } },
  ], (harness) => {
    const idNode = el('div', { className: '', id: 'own' });
    idNode.attributes = { id: 'attr' };
    assert.equal(getId(idNode), 'own');
    assert.equal(getId({ attributes: { id: 'attr' } }), 'attr');
    assert.deepEqual(resolveColor(harness, idNode), [1, 0, 0], 'node.id wins over the id attribute for #id matching');
  });
});

test('M74 class attribute overrides className for class selectors', {
  todo: 'kernel AST1 class source is className-only; attributes.class does not feed class selectors',
}, () => {
  const rules = [
    { selector: '.a', declarations: { color: 'rgb(10, 0, 0)' } },
    { selector: '.m', declarations: { color: 'rgb(30, 0, 0)' } },
  ];
  withRules(rules, (harness) => {
    const attrEmpty = el('div', { className: 'a' });
    attrEmpty.attributes = { class: '' };
    assert.deepEqual(resolveColor(harness, attrEmpty), [0, 0, 0], 'empty class attribute beats non-empty className');

    const attrClass = el('div', { className: '' });
    attrClass.attributes = { class: 'm' };
    assert.deepEqual(resolveColor(harness, attrClass), [30, 0, 0], 'class attribute feeds class selectors');

    const attrMap = el('div', { className: '' });
    attrMap.attributes = new Map([['class', 'm n']]);
    assert.deepEqual(resolveColor(harness, attrMap), [30, 0, 0], 'Map class attribute feeds class selectors');
  });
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

test('M74 kernel re-resolves sibling/descendant state on every pass (no stale snapshot)', () => {
  const rules = [
    { selector: '.item', declarations: { color: 'rgb(1, 1, 1)' } },
    { selector: '.hot + .item', declarations: { color: 'rgb(2, 2, 2)' } },
    { selector: '.hot2 ~ .item', declarations: { 'background-color': 'rgb(3, 3, 3)' } },
    { selector: '[data-flag] + .item', declarations: { opacity: '0.4' } },
    { selector: 'section + .item', declarations: { 'z-index': '7' } },
    { selector: '.wrap:has(.deep)', declarations: { color: 'rgb(4, 4, 4)' } },
    { selector: '.box:empty', declarations: { color: 'rgb(5, 5, 5)' } },
    { selector: '.cell:nth-child(2)', declarations: { 'margin-left': '14px' } },
    { selector: '.cell:first-child', declarations: { 'margin-left': '9px' } },
  ];
  withRules(rules, (harness) => {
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

    harness.resolveTree(doc([host, wrap, box, listHost]), { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(item, { viewport: VP })), [1, 1, 1]);

    // The kernel facade serves the last resolved snapshot; a DOM mutation is
    // observed after the next resolveTree pass (no per-call incremental cache).
    const root = doc([host, wrap, box, listHost]);
    harness.resolveTree(root, { viewport: VP });
    prev.className = 'hot';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(item, { viewport: VP })), [2, 2, 2], 'adjacent sibling class change seen after resolveTree');

    prev.className = 'other';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(item, { viewport: VP })), [1, 1, 1], 'resolveTree sibling snapshot validation sees the revert');
    prev.className = 'hot';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(item, { viewport: VP })), [2, 2, 2], 'resolveTree sibling snapshot validation sees the class change');

    prev.className = 'hot2';
    harness.resolveTree(root, { viewport: VP });
    const general = harness.resolveNode(item, { viewport: VP });
    assert.deepEqual(rgb255(general), [1, 1, 1]);
    assert.deepEqual(rgb255(general, 'BG_COLOR'), [3, 3, 3], 'general sibling class change seen');

    prev.className = 'hot';
    prev.attributes = { 'data-flag': '1' };
    harness.resolveTree(root, { viewport: VP });
    assert.equal(readV2F32Slot(harness.resolveNode(item, { viewport: VP }), STYLE_V2_WORD.OPACITY_VALUE), Math.fround(0.4), 'sibling attribute change seen');
    prev.attributes = {};
    harness.resolveTree(root, { viewport: VP });
    assert.equal(readV2F32Slot(harness.resolveNode(item, { viewport: VP }), STYLE_V2_WORD.OPACITY_VALUE), 1, 'sibling attribute removal seen');

    prev.tagName = 'SECTION';
    harness.resolveTree(root, { viewport: VP });
    assert.equal(readV2I32Slot(harness.resolveNode(item, { viewport: VP }), STYLE_V2_WORD.Z_INDEX_VALUE), 7, 'sibling tag change seen');

    leaf.className = 'deep';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(wrap, { viewport: VP })), [4, 4, 4], ':has() descendant class change seen');
    leaf.className = 'leaf';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(wrap, { viewport: VP })), [0, 0, 0], ':has() reverts');

    append(box, textNode('x'));
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(box, { viewport: VP })), [0, 0, 0], ':empty text child change seen');
    box.childNodes.shift();
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(box, { viewport: VP })), [5, 5, 5], ':empty reverts');

    listHost.childNodes.shift();
    c1.parentNode = null;
    harness.resolveTree(root, { viewport: VP });
    assert.equal(readV2F32Slot(harness.resolveNode(c2, { viewport: VP }), STYLE_V2_WORD.MARGIN_LEFT_VALUE), 9, 'structural sibling removal seen');
  });
});

test('M74 font shorthand and font-size cascade keep targeted resolution parity', () => {
  const rules = [
    { selector: '.parent', declarations: { 'font-size': '20px' } },
    { selector: '.f1', declarations: { font: 'italic bold 20px/1.5 Arial' } },
    { selector: '.f2', declarations: { 'font-size': '30px' } },
    { selector: '.f3', declarations: { font: '12px serif', 'font-size': '18px' } },
    { selector: '.f5', declarations: { font: '12px serif' } },
    { selector: '.f5', declarations: { 'font-size': 'initial' } },
    { selector: '.f6', declarations: { 'font-size': '24px' } },
    { selector: '.f6', declarations: { 'font-size': 'inherit' } },
    { selector: '.f7', declarations: { 'font-size': '24px' } },
    { selector: '.f7', declarations: { 'font-size': 'unset' } },
    { selector: '.f8', declarations: { font: 'not-a-shorthand', 'font-size': '22px' } },
    { selector: '.f8b', declarations: { 'font-size': '22px', font: 'not-a-shorthand' } },
    { selector: '.f9', declarations: { 'font-size': '24px' } },
    { selector: '.f9', declarations: { 'font-size': 'revert' } },
    { selector: '.f10', declarations: { 'font-size': 'unset' } },
    { selector: '.f11', declarations: { 'font-size': '24px' } },
    { selector: '.f11', declarations: { 'font-size': 'REVERT-LAYER' } },
    { selector: '.f13', declarations: { font: 'bold 18px sans-serif' } },
    { selector: '.f13', declarations: { 'font-size': 'inherit' } },
    { selector: '.f14', declarations: { 'font-size': '15px' } },
    { selector: '.f14', declarations: { font: 'invalid' } },
    { selector: '.f15', declarations: { 'font-size': '24px' } },
    { selector: '.f15', declarations: { 'font-size': 'UNSET' } },
    { selector: '.f16', declarations: { font: '11px serif' } },
    { selector: '.f16', declarations: { font: 'inherit' } },
  ];
  withRules(rules, (harness) => {
    const parent = el('div', { className: 'parent' });
    const classes = ['f1', 'f2', 'f3', 'f5', 'f6', 'f7', 'f8', 'f8b', 'f9', 'f10', 'f11', 'f13', 'f14', 'f15', 'f16'];
    const children = classes.map((cls) => el('div', { className: cls }));
    for (const child of children) append(parent, child);
    harness.resolveTree(parent, { viewport: VP });
    const sizes = Object.fromEntries(classes.map((cls, i) => [
      cls,
      readV2F32Slot(harness.resolveNode(children[i], { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
    ]));
    assert.equal(sizes.f1, 20);
    assert.equal(sizes.f2, 30);
    assert.equal(sizes.f3, 18);
    assert.equal(sizes.f5, 16, 'font-size: initial resets to default font size');
    assert.equal(sizes.f6, 20, 'font-size: inherit takes parent font size');
    assert.equal(sizes.f7, 20, 'font-size: unset behaves as inherit (inherited property)');
    assert.equal(sizes.f8, 22, 'invalid font shorthand after font-size leaves font-size in place');
    assert.equal(sizes.f8b, 22, 'invalid font shorthand ignored while font-size survives');
    assert.equal(sizes.f9, 20, 'font-size: revert behaves as inherit (inherited property)');
    assert.equal(sizes.f10, 20);
    assert.equal(sizes.f11, 20, 'font-size: REVERT-LAYER behaves as inherit');
    assert.equal(sizes.f13, 20, 'font-size: inherit after font shorthand takes parent size');
    assert.equal(sizes.f14, 15, 'invalid font shorthand does not erase prior font-size');
    assert.equal(sizes.f15, 20, 'font-size: UNSET behaves as inherit');
    assert.equal(sizes.f16, 20, 'font: inherit copies parent font size');
  });
});

test('M74 font shorthand declaration order and font: initial reset follow CSS semantics', {
  todo: 'kernel font shorthand expansion ignores declaration order within a rule and font: initial keeps the inherited font size',
}, () => {
  const rules = [
    { selector: '.parent', declarations: { 'font-size': '20px' } },
    { selector: '.f4', declarations: { 'font-size': '18px', font: '12px serif' } },
    { selector: '.f12', declarations: { font: 'initial' } },
  ];
  withRules(rules, (harness) => {
    const parent = el('div', { className: 'parent' });
    const classes = ['f4', 'f12'];
    const children = classes.map((cls) => el('div', { className: cls }));
    for (const child of children) append(parent, child);
    harness.resolveTree(parent, { viewport: VP });
    const sizes = Object.fromEntries(classes.map((cls, i) => [
      cls,
      readV2F32Slot(harness.resolveNode(children[i], { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
    ]));
    assert.equal(sizes.f4, 12, 'later font shorthand in the same rule beats the earlier font-size longhand');
    assert.equal(sizes.f12, 16, 'font: initial resets font-size to initial');
  });
});

test('M74 custom-property var() inheritance stays isolated per inherited map', () => {
  const rules = [
    { selector: '.root', declarations: { '--c': 'red', color: 'var(--c)' } },
    { selector: '.child', declarations: { '--c': 'blue', color: 'var(--c)' } },
    { selector: '.plain', declarations: { color: 'var(--c, black)' } },
    { selector: '.reset', declarations: { '--c': 'initial', color: 'var(--c, black)' } },
  ];
  withRules(rules, (harness) => {
    const root = el('div', { className: 'root' });
    const child = el('div', { className: 'child' });
    const plain = el('div', { className: 'plain' });
    const reset = el('div', { className: 'reset' });
    append(root, child);
    append(root, plain);
    append(root, reset);
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(root, { viewport: VP })), [255, 0, 0]);
    assert.deepEqual(rgb255(harness.resolveNode(child, { viewport: VP })), [0, 0, 255]);
    assert.deepEqual(rgb255(harness.resolveNode(plain, { viewport: VP })), [255, 0, 0]);
    assert.deepEqual(rgb255(harness.resolveNode(reset, { viewport: VP })), [0, 0, 0]);

    root.style = { '--c': 'lime' };
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(rgb255(harness.resolveNode(root, { viewport: VP })), [0, 255, 0]);
    assert.deepEqual(rgb255(harness.resolveNode(child, { viewport: VP })), [0, 0, 255], 'child own custom property wins over updated parent map');
    assert.deepEqual(rgb255(harness.resolveNode(plain, { viewport: VP })), [0, 255, 0]);
    assert.deepEqual(rgb255(harness.resolveNode(reset, { viewport: VP })), [0, 0, 0]);
  });
});

test('M74 color parser returns fresh objects and duplicate side rows keep public semantics', () => {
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

  withRules([
    { selector: '.dup', declarations: { 'font-family': '"Quote\\"Name"', 'background-image': 'linear-gradient(red, blue), linear-gradient(red, blue)' } },
    { selector: '.dup2', declarations: { 'font-family': '"Quote\\"Name"', 'background-image': 'linear-gradient(red, blue), linear-gradient(red, blue)' } },
  ], (harness) => {
    const n1 = el('div', { className: 'dup' });
    const n2 = el('div', { className: 'dup2' });
    const out = harness.resolveTree(doc([n1, n2]), { viewport: VP });
    const words1 = harness.getStyleRecordV2(n1);
    const words2 = harness.getStyleRecordV2(n2);
    assert.deepEqual(Array.from(words1), Array.from(words2), 'identical emitter rows reuse ids');
    assert.equal(out.sideTablesV2.backgroundLayers.length, 1, 'duplicate background layer rows dedupe');
  });
});

test('M74 equal-order ties follow CSS source order (last declaration wins)', () => {
  withRules([
    { selector: '.t', declarations: { 'font-size': '20px' }, order: 5 },
    { selector: '.t', declarations: { font: '12px serif' }, order: 5 },
    { selector: '.t', declarations: { 'font-size': '30px' }, order: 5 },
  ], (harness) => {
    const node = el('div', { className: 't' });
    assert.equal(
      readV2F32Slot(harness.resolveNode(node, { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
      30,
      'equal-order tie resolves the final font-size winner (30px)',
    );
  });

  withRules([
    { selector: '.t', declarations: { font: '12px serif' }, order: 5 },
    { selector: '.t', declarations: { 'font-size': '24px' }, order: 5 },
    { selector: '.t', declarations: { font: 'inherit' }, order: 5 },
  ], (harness) => {
    const node = el('div', { className: 't' });
    assert.equal(
      readV2F32Slot(harness.resolveNode(node, { viewport: VP }), STYLE_V2_WORD.FONT_SIZE_VALUE),
      16,
      'font: inherit tie resolves the final font-size winner to the inherited parent size (16px)',
    );
  });
});

test('M74 plain attribute container ignores inherited prototype keys', () => {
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

  const rules = [
    { selector: '.proto', declarations: { color: 'rgb(1, 2, 3)' } },
    { selector: '#proto-id', declarations: { 'background-color': 'rgb(4, 5, 6)' } },
    { selector: '[data-k="v"]', declarations: { opacity: '0.4' } },
    { selector: 'div.proto', declarations: { 'z-index': '9' } },
  ];
  withRules(rules, (harness) => {
    const protoRec = harness.resolveNode(node, { viewport: VP });
    assert.deepEqual(rgb255(protoRec), [0, 0, 0], 'inherited class key matches no class rule');
    assert.deepEqual(rgb255(protoRec, 'BG_COLOR'), [0, 0, 0], 'inherited id key matches no id rule');
    assert.equal(readV2F32Slot(protoRec, STYLE_V2_WORD.OPACITY_VALUE), 1, 'inherited data-* key matches no attribute rule');
    assert.equal(readV2I32Slot(protoRec, STYLE_V2_WORD.Z_INDEX_VALUE), 0);

    const ownAttrs = { class: 'proto', id: 'proto-id', 'data-k': 'v' };
    const ownNode = el('div', { className: 'proto' });
    ownNode.attributes = ownAttrs;
    assert.equal(getId(ownNode), 'proto-id');
    const ownRec = harness.resolveNode(ownNode, { viewport: VP });
    assert.deepEqual(rgb255(ownRec), [1, 2, 3]);
    assert.deepEqual(rgb255(ownRec, 'BG_COLOR'), [4, 5, 6]);
    assert.equal(readV2F32Slot(ownRec, STYLE_V2_WORD.OPACITY_VALUE), Math.fround(0.4));
    assert.equal(readV2I32Slot(ownRec, STYLE_V2_WORD.Z_INDEX_VALUE), 9);

    const nullProto = Object.create(null);
    nullProto.class = 'proto';
    assert.equal(getAttribute({ attributes: nullProto }, 'class'), 'proto');
  });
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
    withRules([
      { selector: ast, declarations: { color: 'rgb(7, 8, 9)' }, order: 0 },
    ], (harness) => {
      const rec = harness.resolveNode(el('div', { className: '' }), { viewport: VP });
      assert.deepEqual(rgb255(rec), [0, 0, 0], `AST type name '${name}' contributes no color via the kernel`);
      const bare = el('div', { className: '' });
      bare.tagName = 'div';
      assert.deepEqual(rgb255(harness.resolveNode(bare, { viewport: VP })), [0, 0, 0], `AST type name '${name}' contributes no color for a lower-case tagName node`);
    });
  }

  // Canonical uppercase AST names keep matching both tagName casings.
  for (const tagName of ['div', 'DIV', 'Div']) {
    const canonical = el('div', { className: '' });
    canonical.tagName = tagName;
    withRules([
      { selector: parseSelectorList('DIV'), declarations: { color: 'rgb(7, 8, 9)' }, order: 0 },
    ], (harness) => {
      assert.equal(matchSelector(parseSelectorList('DIV'), canonical).matched, true);
      assert.deepEqual(rgb255(harness.resolveNode(canonical, { viewport: VP })), [7, 8, 9]);
    });
  }
});

test('M74 string-parsed rule selector ASTs snapshot into the kernel session', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { color: 'rgb(10, 20, 30)' }, order: 0 },
  ]);
  try {
    const node = el('div', { className: 'a' });
    const root = doc([node]);
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(resolveColor(harness, node), [10, 20, 30]);
    harness.invalidateAll();
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(resolveColor(harness, node), [10, 20, 30], 'string selector still matches .a');
    node.className = 'b';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(resolveColor(harness, node), [0, 0, 0], 'string selector does not match .b');

    harness.setRules([{ selector: parseSelectorList('.b'), declarations: { color: 'rgb(10, 20, 30)' }, order: 0 }]);
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(resolveColor(harness, node), [10, 20, 30], 'replaced ast still matches .b');
    node.className = 'a';
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(resolveColor(harness, node), [0, 0, 0], 'replaced ast no longer matches .a');
  } finally {
    harness.dispose();
  }
});

test('M74 kernel side-table dedupe is stable across fresh harnesses', () => {
  const rules = [
    { selector: '.dup', declarations: { 'font-family': '"Quote\\"Name"', 'background-image': 'linear-gradient(red, blue), linear-gradient(red, blue)' } },
  ];
  const n1 = el('div', { className: 'dup' });
  const words1 = withRules(rules, (harness) => {
    harness.resolveTree(doc([n1]), { viewport: VP });
    return Array.from(harness.getStyleRecordV2(n1));
  });
  withRules(rules, (harness) => {
    const freshNode = el('div', { className: 'dup' });
    harness.resolveNode(freshNode, { viewport: VP });
    assert.equal(harness.getStyleRecordV2SideTables().backgroundLayers.length, 1);
    assert.deepEqual(
      Array.from(harness.getStyleRecordV2(freshNode)),
      words1,
      'repeated emission through the row-key memo matches a fresh kernel session',
    );
  });
});
