import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  BASE_HIDE_RULES, HIDDEN_SELECTOR } from '../../src/air-assembly/css-text.mjs';
import { DISPLAY, STYLE_U32, readStyleU32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { compileCssTextsToRules } from '../air-compiler/css-text-test-helper.mjs';

// Local node fixtures (same shape as test/air-style/helpers.mjs, inlined
// because air-assembly tests may only import node:, ../../src/air-* or ./).
let nextId = 1;
function el(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? nextId++ : opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  if (opts.id !== undefined) node.id = opts.id;
  for (const child of opts.children || []) append(node, child);
  return node;
}
function append(parent, child) {
  if (child.parentNode) {
    const idx = child.parentNode.childNodes.indexOf(child);
    if (idx >= 0) child.parentNode.childNodes.splice(idx, 1);
  }
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}
function doc(children) {
  const root = {
    nodeId: nextId++,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const c of children || []) append(root, c);
  return root;
}

const VP = { width: 800, height: 600 };
const disp = (res, node) => readStyleU32(res.styles.get(node), STYLE_U32.DISPLAY);

// Mirror the assembly pipeline (assembly.mjs): a StyleResolver with UA
// defaults on (assembly never passes uaDefaults:false), fed
// BASE_HIDE_RULES as ordinary author-origin rules ahead of compiled
// author CSS.
function assemble(authorCssTexts) {
  const resolver = new StyleResolver({ defaultFontSize: 16 });
  const compiled = compileCssTextsToRules(authorCssTexts);
  const cloneBase = BASE_HIDE_RULES.map((rule) => ({
    ...rule,
    declarations: rule.declarations.map((decl) => ({ ...decl })),
  }));
  resolver.setRules([...cloneBase, ...compiled.rules]);
  return resolver;
}

function resolveWith(nodes, authorCssTexts) {
  const resolver = assemble(authorCssTexts);
  return resolver.resolveTree(doc(nodes), { viewport: VP });
}

test('M811 assembly composition: BASE_HIDE_RULES carries no author-origin [hidden] rule', () => {
  assert.equal(
    BASE_HIDE_RULES.find((rule) => rule.selector === HIDDEN_SELECTOR),
    undefined,
    'an author-origin [hidden] entry would outrank low-specificity author display rules',
  );
});

test('M811 assembly composition: hidden elements stay hidden with no author display rule', () => {
  const hiddenDiv = el('div', { attributes: { hidden: '' } });
  const hiddenSpan = el('span', { attributes: { hidden: '' } });
  const script = el('script');
  const res = resolveWith([hiddenDiv, hiddenSpan, script], []);
  assert.equal(disp(res, hiddenDiv), DISPLAY.NONE, 'UA [hidden] rule hides the div');
  assert.equal(disp(res, hiddenSpan), DISPLAY.NONE, 'UA [hidden] rule hides the span');
  assert.equal(disp(res, script), DISPLAY.NONE, 'non-rendered base rule hides script');
});

test('M811 assembly composition: low-specificity author display overrides UA [hidden]', () => {
  const byElement = el('div', { attributes: { hidden: '' } });
  const byStar = el('div', { attributes: { hidden: '' } });
  const bySection = el('section', { attributes: { hidden: '' } });
  const byStarSpan = el('span', { attributes: { hidden: '' } });
  const res1 = resolveWith([byElement], ['div { display: flex; }']);
  assert.equal(disp(res1, byElement), DISPLAY.FLEX,
    'author div{display:flex} beats the UA [hidden] rule');
  const res2 = resolveWith([byStar], ['* { display: flex; }']);
  assert.equal(disp(res2, byStar), DISPLAY.FLEX,
    'author *{display:flex} beats the UA [hidden] rule');
  const res3 = resolveWith([bySection], ['section { display: block; }']);
  assert.equal(disp(res3, bySection), DISPLAY.BLOCK,
    'author section{display:block} beats the UA [hidden] rule');
  const res4 = resolveWith([byStarSpan], ['* { display: inline-block; }']);
  assert.equal(disp(res4, byStarSpan), DISPLAY.INLINE_BLOCK,
    'author *{display:inline-block} beats the UA [hidden] rule');
});

test('M811 assembly composition: non-hidden elements keep UA defaults and author rules', () => {
  const plain = el('div');
  const shown = el('div', { className: 'panel' });
  const res = resolveWith([plain, shown], ['.panel { display: flex; }']);
  assert.equal(disp(res, plain), DISPLAY.BLOCK);
  assert.equal(disp(res, shown), DISPLAY.FLEX);
});
