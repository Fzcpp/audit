/**
 * M773 kernel-resolver hot-path allocation regression: the resolver view
 * forwarder, the flex field getters, getTextStyle, and the root walk must keep
 * identical results while avoiding per-call rest arrays / scratch objects.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
  isStyleKernelResolver,
} from '../../src/air-style/kernel-resolver.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { doc, el, append } from './helpers.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
let cachedCoreModule = null;
function coreBinding() {
  if (cachedCoreModule === null) cachedCoreModule = new WebAssembly.Module(new Uint8Array(readFileSync(WASM_PATH)));
  const instance = new WebAssembly.Instance(cachedCoreModule, {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function apr1FromRules(rules) {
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

function makeFacade() {
  return createStyleKernelResolver({
    core: coreBinding(),
    precompiledRules: apr1FromRules([
      { selector: '.a', declarations: { color: '#112233', display: 'flex' } },
      { selector: '.a::before', declarations: { content: '"x"' } },
      { selector: '.flex-all', declarations: { 'align-self': 'end', 'align-content': 'space-around', order: '5' } },
      { selector: '.g-cols', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
    ]),
  });
}

test('M773 resolver view forwarder preserves argument arity and `this` for 0..5 args', () => {
  const calls = [];
  const fakeFacade = {
    name: 'style-kernel-resolver',
    resolveTree() { return 'tree'; },
    probe: function probe() {
      calls.push({ self: this, args: Array.from(arguments) });
      return arguments.length;
    },
  };
  assert.equal(isStyleKernelResolver(fakeFacade), true);
  const view = createStyleKernelResolverView(fakeFacade);
  assert.equal(typeof view.probe, 'function');
  assert.equal(view.probe(), 0);
  assert.equal(view.probe('a'), 1);
  assert.equal(view.probe('a', 'b'), 2);
  assert.equal(view.probe('a', 'b', 'c'), 3);
  assert.equal(view.probe('a', 'b', 'c', 'd'), 4);
  assert.equal(view.probe('a', 'b', 'c', 'd', 'e'), 5);
  assert.deepEqual(calls[0].args, []);
  assert.deepEqual(calls[3].args, ['a', 'b', 'c']);
  assert.deepEqual(calls[5].args, ['a', 'b', 'c', 'd', 'e']);
  for (const call of calls) assert.equal(call.self, fakeFacade, 'forwarded call binds the facade as `this`');
});

test('M773 resolver view forwards real getters with identical results', () => {
  const facade = makeFacade();
  const view = createStyleKernelResolverView(facade, { omit: ['resolveNode'] });
  const root = doc([
    el('div', { className: 'a flex-all' }),
    el('div', { className: 'g-cols' }),
  ]);
  const viewport = { width: 1000, height: 800 };
  view.resolveTree(root, { viewport });
  const flexNode = root.childNodes[0];
  const gridNode = root.childNodes[1];

  // Shared read-only v2 rows: view returns the facade row itself (no copy).
  const row = view.getStyleRecordV2(flexNode);
  assert.ok(row instanceof Uint32Array);
  assert.equal(row, facade.getStyleRecordV2(flexNode));
  assert.equal(view.getStyleRecordV2(flexNode, '::before'), facade.getStyleRecordV2(flexNode, '::before'));
  assert.equal(view.getStyleRecordV2(null), null);
  assert.equal(view.getStyleRecordV2(flexNode, '::not-a-pseudo'), null);

  // Flex field getters answer single fields without changing the structured result.
  const flexStyle = view.getFlexStyle(flexNode, { viewport });
  assert.deepEqual(flexStyle, { alignSelf: 'end', alignContent: 'space-around', order: 5 });
  assert.equal(view.getAlignSelf(flexNode, { viewport }), flexStyle.alignSelf);
  assert.equal(view.getAlignContent(flexNode, { viewport }), flexStyle.alignContent);
  assert.equal(view.getFlexOrder(flexNode, { viewport }), flexStyle.order);
  assert.equal(view.getAlignSelf(flexNode, { viewport }), facade.getAlignSelf(flexNode, { viewport }));
  assert.equal(view.getAlignContent(flexNode, { viewport }), facade.getAlignContent(flexNode, { viewport }));
  assert.equal(view.getFlexOrder(flexNode, { viewport }), facade.getFlexOrder(flexNode, { viewport }));
  // Non-flex nodes stay undefined for both the structured getter and single fields.
  assert.equal(view.getFlexStyle(gridNode, { viewport }), undefined);
  assert.equal(view.getAlignSelf(gridNode, { viewport }), undefined);
  assert.equal(view.getAlignContent(gridNode, { viewport }), undefined);
  assert.equal(view.getFlexOrder(gridNode, { viewport }), undefined);
  assert.equal(view.getAlignSelf(null), undefined);

  // getTextStyle always answers a structured record (wordBreak/overflowWrap defaults).
  const textStyle = view.getTextStyle(flexNode, { viewport });
  assert.equal(typeof textStyle, 'object');
  assert.equal(textStyle.wordBreak, 'normal');
  assert.equal(textStyle.overflowWrap, 'normal');
  assert.deepEqual(textStyle, facade.getTextStyle(flexNode, { viewport }));
  assert.equal(view.getTextStyle(null), undefined);

  // Grid getter keeps the reconstructed side-row shape.
  const gridStyle = view.getGridStyle(gridNode, { viewport });
  assert.equal(gridStyle.templateColumns.length, 2);
  assert.deepEqual(gridStyle, facade.getGridStyle(gridNode, { viewport }));
  assert.equal(view.getGridStyle(flexNode, { viewport }), null);
});

test('M773 root walk keeps results on deep (>256) and cyclic parent chains', () => {
  const facade = makeFacade();
  const root = doc([el('div', { className: 'a' })]);
  const viewport = { width: 1000, height: 800 };
  const view = createStyleKernelResolverView(facade);
  view.resolveTree(root, { viewport });
  const leaf = root.childNodes[0];
  const expectedRow = facade.getStyleRecordV2(leaf);

  // Deep chain below the fast-walk depth bound resolves to the same root row.
  let deepLeaf = el('div', { className: 'a' });
  let cursor = deepLeaf;
  for (let i = 0; i < 300; i += 1) {
    const parent = el('div');
    append(parent, cursor);
    cursor = parent;
  }
  const deepRoot = cursor;
  assert.equal(deepRoot.parentNode, null);
  facade.resolveTree(deepRoot, { viewport });
  const deepRow = facade.getStyleRecordV2(deepLeaf);
  assert.ok(deepRow instanceof Uint32Array);
  assert.equal(view.getStyleRecordV2(deepLeaf), deepRow);
  assert.deepEqual(Array.from(deepRow), Array.from(expectedRow));

  // A cyclic parent chain must terminate (seen-set fallback) and not hang.
  const cycA = el('div', { className: 'a' });
  const cycB = el('div');
  cycA.parentNode = cycB;
  cycB.parentNode = cycA;
  const started = Date.now();
  const cycRow = facade.getStyleRecordV2(cycA);
  assert.ok(Date.now() - started < 2000, 'cyclic parent chain terminates');
  assert.ok(cycRow === null || cycRow instanceof Uint32Array);
});
