/**
 * M309 extras-only fail-closed: declarations the kernel cannot represent in
 * the 128-word StyleRecord v2 or UST1 side tables raise the typed row error 2
 * (`NODE_ERR_UNSUPPORTED`) with a zeroed row instead of being silently
 * dropped, while default/no-op values and JS-invalid values stay error 0.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { encodeTree, elementNodeIndices, pseudoNodeIndices } from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

const VIEWPORT = { width: 1000, height: 800 };

function rulesToApr1(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = parseSelectorList(rule.selector);
      return {
        selector: ast,
        declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        })),
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: index,
      };
    }),
  });
}

const RULES = [
  {
    selector: '.ok-defaults',
    declarations: {
      'mix-blend-mode': 'normal',
      isolation: 'auto',
      'text-decoration': 'none',
      outline: 'none',
      'border-top-left-radius': '4px',
      'background-clip': 'content-box',
      'text-fill-color': '#ffffff',
    },
  },
  { selector: '.ok-outline-zero', declarations: { 'outline-width': '0px' } },
  { selector: '.ok-radius-calc', declarations: { 'border-radius': 'calc(4px + 2px)' } },
  { selector: '.ok-invalid-blend', declarations: { 'mix-blend-mode': 'bogus' } },
  { selector: '.ok-invalid-iso', declarations: { isolation: 'bogus' } },
  { selector: '.ok-invalid-deco', declarations: { 'text-decoration': 'wavy' } },
  { selector: '.ok-invalid-bgclip-list', declarations: { 'background-clip': 'border-box, text' } },
  { selector: '.bad-blend', declarations: { 'mix-blend-mode': 'multiply' } },
  { selector: '.bad-iso', declarations: { isolation: 'isolate' } },
  { selector: '.bad-deco-underline', declarations: { 'text-decoration': 'underline' } },
  { selector: '.bad-deco-line-through', declarations: { 'text-decoration': 'line-through' } },
  { selector: '.bad-deco-both', declarations: { 'text-decoration': 'underline line-through' } },
  { selector: '.bad-outline', declarations: { outline: '2px solid red' } },
  { selector: '.bad-outline-style', declarations: { 'outline-style': 'solid' } },
  { selector: '.bad-outline-width', declarations: { 'outline-width': '2px' } },
  { selector: '.bad-radius-pct', declarations: { 'border-top-left-radius': '50%' } },
  { selector: '.bad-radius-short-pct', declarations: { 'border-radius': '10%' } },
  { selector: '.bad-radius-calc-pct', declarations: { 'border-radius': 'calc(10% + 2px)' } },
  { selector: '.bad-bgclip-text', declarations: { 'background-clip': 'text' } },
  { selector: '.bad-text-gradient', declarations: { 'text-gradient': 'linear-gradient(red, blue)' } },
];

const OK_CLASSES = [
  'ok-defaults', 'ok-outline-zero', 'ok-radius-calc', 'ok-invalid-blend',
  'ok-invalid-iso', 'ok-invalid-deco', 'ok-invalid-bgclip-list',
];
const BAD_CLASSES = [
  'bad-blend', 'bad-iso', 'bad-deco-underline', 'bad-deco-line-through',
  'bad-deco-both', 'bad-outline', 'bad-outline-style', 'bad-outline-width',
  'bad-radius-pct', 'bad-radius-short-pct', 'bad-radius-calc-pct',
  'bad-bgclip-text', 'bad-text-gradient',
];

test('M309 extras-only declarations fail closed with row error 2 and zeroed rows', async () => {
  const root = doc([...OK_CLASSES, ...BAD_CLASSES].map((className) => el('div', { className })));
  const run = await runKernel(rulesToApr1(RULES), encodeTree(root, { viewport: VIEWPORT }));
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  const byClass = new Map();
  for (const { node, index } of elementNodeIndices(root)) byClass.set(node.className, index);
  for (const className of OK_CLASSES) {
    assert.equal(run.errors[byClass.get(className)], 0, `${className} stays error 0`);
  }
  for (const className of BAD_CLASSES) {
    const index = byClass.get(className);
    assert.equal(run.errors[index], 2, `${className} fails closed with NODE_ERR_UNSUPPORTED`);
    assert.ok(run.records[index].every((word) => word === 0), `${className} row stays zeroed`);
  }
  assert.equal(run.recomputedCount, OK_CLASSES.length);
});

test('M309 ::selection pseudo rows fail closed while ::before/::after resolve', async () => {
  const rules = [
    { selector: '.sel', declarations: { color: '#0000ff' } },
    { selector: '.sel::selection', declarations: { color: '#ff0000', 'background-color': '#ffff00' } },
    { selector: '.sel::before', declarations: { color: '#00ff00', content: '"x"' } },
  ];
  const sel = el('div', { className: 'sel' });
  sel.__pseudoElements = ['::selection', '::before'];
  const root = doc([sel]);
  const run = await runKernel(rulesToApr1(rules), encodeTree(root, { viewport: VIEWPORT }));
  assert.equal(run.status, 0);
  const pseudoByKey = new Map();
  for (const entry of pseudoNodeIndices(root)) pseudoByKey.set(entry.pseudo, entry);
  const selection = pseudoByKey.get('::selection');
  const before = pseudoByKey.get('::before');
  assert.ok(selection && before, 'pseudo nodes encoded');
  assert.equal(run.errors[selection.index], 2, '::selection fails closed');
  assert.ok(run.records[selection.index].every((word) => word === 0), '::selection row zeroed');
  assert.equal(run.errors[before.index], 0, '::before still resolves');
  assert.notEqual(run.records[before.index][94], 0, '::before color G resolved');
  const origin = elementNodeIndices(root).find(({ node }) => node.className === 'sel');
  assert.equal(run.errors[origin.index], 0, 'origin element still resolves');
});
