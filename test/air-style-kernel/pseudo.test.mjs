/**
 * M200 pseudo-element parity: AST1 `KIND_PSEUDO` nodes (parent = originating
 * element, trailing normalized pseudo name) resolved by the Rust style kernel
 * against pseudo-element rules, compared with JS `StyleResolver.resolvePseudo`
 * + `style-record-v2-emit.mjs` (128-word StyleRecord v2 rows and typed side
 * tables).
 *
 * Semantics mirrored from the JS resolver:
 *   - pseudo-element complexes (`::before`, `::after`, legacy `:before`,
 *     `::first-line`, `::first-letter`, `::marker`, `::placeholder`,
 *     `::selection`, `::part(foo)`, ...) are split out of element matching
 *     and matched against the originating element (`matchPseudoElementSelector`),
 *   - pseudo rows cascade only the matched pseudo-element declarations (no UA
 *     defaults, no inline declarations) and inherit from the origin element's
 *     computed entry,
 *   - a pseudo node whose pseudo-element rules never match stays unresolved
 *     (zeroed row, error 0), matching JS `resolvePseudo` returning null,
 *   - `env()` in a pseudo declaration fails closed (error 2, zeroed row).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { normalizePseudoElement, parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  createStyleRecordV2EmitContext,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { doc, el, textNode } from '../air-style/helpers.mjs';
import {
  encodeTree,
  elementNodeIndices,
  pseudoNodeIndices,
  treeNodeCount,
} from './tree-encode.mjs';
import { runKernel } from './wasm.mjs';

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });

export const PSEUDO_RULES = [
  {
    selector: '.card',
    declarations: {
      color: '#112233',
      'font-size': '20px',
      '--accent': '#00ff00',
      'padding-left': '3px',
      'font-weight': '500',
    },
  },
  { selector: '.card:hover', declarations: { color: '#445566' } },
  {
    selector: '.card::before',
    declarations: {
      content: '"x"',
      display: 'inline',
      color: 'var(--accent)',
      'padding-top': '2px',
      width: '10px',
    },
  },
  { selector: '.card.active::before', declarations: { width: '30px' } },
  { selector: '.card::before:hover', declarations: { 'font-weight': '700' } },
  {
    selector: '.card::after',
    declarations: {
      content: '""',
      'background-image': 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)',
      width: '2em',
      'box-shadow': '1px 2px 3px rgba(0, 0, 0, 0.5)',
    },
  },
  {
    selector: '.card::after',
    media: { maxWidth: 1200 },
    declarations: { height: '40px' },
  },
  {
    selector: '.card::after',
    media: { minWidth: 1200 },
    declarations: { height: '10px' },
  },
  {
    selector: '.card::first-line',
    declarations: { 'font-style': 'italic', 'letter-spacing': '2px' },
  },
  {
    selector: '.card::first-letter',
    declarations: { 'font-size': '2em', 'text-transform': 'uppercase' },
  },
  { selector: '.card::marker', declarations: { color: '#111111' } },
  { selector: '.card.active::marker', declarations: { color: '#000000' } },
  { selector: '.card::marker', declarations: { color: '#ff00ff !important' } },
  {
    selector: '.card::placeholder',
    declarations: { opacity: '0.5', 'font-family': '"Test Font", monospace' },
  },
  {
    selector: '.card::selection',
    declarations: { 'background-color': '#ffff00', color: '#0a0b0c' },
  },
  {
    selector: '.card::before, .badge::after',
    declarations: { 'text-align': 'center' },
  },
  { selector: '.only:empty', declarations: { opacity: '0.25' } },
  { selector: '.only::before', declarations: { display: 'inline', color: '#abcdef' } },
  {
    selector: '.card .badge::after',
    declarations: { content: '"y"', color: '#0f1e2d' },
  },
  {
    selector: '.legacy:before',
    declarations: { color: '#123456', 'background-color': '#ddeeff' },
  },
  {
    selector: '.badge::before',
    declarations: { content: 'attr(data-x)', display: 'block', 'border-left-width': '4px' },
  },
  {
    selector: '.widget::part(foo)',
    declarations: { color: '#010203', 'border-top-width': '2px' },
  },
  {
    selector: '.env-origin::before',
    declarations: { 'padding-left': 'env(no-such-var)' },
  },
  { selector: '.env-parent', declarations: { color: 'env(no-such-var)' } },
  { selector: '.env-parent::before', declarations: { display: 'inline' } },
  { selector: '.widget::before', declarations: { opacity: '0.75' } },
];

function buildPseudoTree() {
  const badge = el('span', {
    className: 'badge',
    attributes: { 'data-x': 'hi' },
    children: [textNode('label')],
  });
  badge.__pseudoElements = ['::before', '::after', '::first-letter'];
  const card = el('div', {
    className: 'card active',
    children: [badge],
  });
  card.__pseudoStates = ['hover'];
  card.__pseudoElements = [
    '::before',
    '::after',
    '::first-line',
    '::first-letter',
    '::marker',
    '::placeholder',
    '::selection',
  ];
  const legacy = el('div', { className: 'legacy' });
  legacy.__pseudoElements = [':before'];
  const widget = el('div', { className: 'widget' });
  widget.__pseudoElements = ['::part(foo)', '::BEFORE'];
  const envOrigin = el('div', { className: 'env-origin' });
  envOrigin.__pseudoElements = ['::before'];
  const envParent = el('div', { className: 'env-parent' });
  envParent.__pseudoElements = ['::before'];
  const only = el('div', { className: 'only' });
  only.__pseudoElements = ['::before'];
  return {
    root: doc([card, legacy, widget, envOrigin, envParent, only]),
    card,
    badge,
    legacy,
    widget,
    envOrigin,
    envParent,
    only,
  };
}

function rulesToApr1(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = parseSelectorList(rule.selector);
    const declarations = Object.entries(rule.declarations).map(([prop, value]) => ({
      prop,
      value: String(value),
      important: false,
    }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: index,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

function tablesWithPools(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const out = { ...tables };
  out.resources = [...interner.resources.keys()];
  out.fontFamilies = [...interner.fontFamilies.keys()];
  out.keyframes = [...interner.keyframes.keys()];
  out.properties = [...interner.properties.keys()];
  return out;
}

function f32RoundDeep(value) {
  if (typeof value === 'number') {
    const rounded = Math.fround(value);
    return rounded === 0 ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map(f32RoundDeep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = f32RoundDeep(value[key]);
    return out;
  }
  return value;
}

function rev0Projection(words) {
  const projected = new Uint32Array(words);
  projected[0] = 0;
  for (let word = 120; word < 128; word += 1) projected[word] = 0;
  return projected;
}

function buildExpected({ rulesBytes, root, schemaRev = 0 }) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver();
  resolver.setRules(decoded.rules);
  const pseudoStates = (node) => node.__pseudoStates || [];
  const tree = resolver.resolveTree(root, { viewport: VIEWPORT, pseudoStates });
  const context = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
  const records = new Map();
  const errors = new Map();
  const notes = new Map();

  for (const { node, index } of elementNodeIndices(root)) {
    if (node.className === 'env-parent') {
      // Origin element with env(): JS resolves it; the kernel fails closed
      // (error 2, zeroed row) and its pseudo node inherits that failure.
      const scratch = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
      const words = emitStyleRecordV2ForNode(resolver, node, {
        viewport: VIEWPORT,
        pseudoStates,
        context: scratch,
      });
      assert.ok(words instanceof Uint32Array);
      errors.set(index, 2);
      notes.set(index, 'fail-closed');
      continue;
    }
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: VIEWPORT,
      pseudoStates,
      context,
    });
    assert.ok(words instanceof Uint32Array, 'JS emitter must return a 128-word record for elements');
    records.set(index, schemaRev === 0 ? rev0Projection(words) : words);
  }

  for (const { node, pseudo, index } of pseudoNodeIndices(root)) {
    const wanted = normalizePseudoElement(pseudo);
    assert.ok(wanted, `test pseudo name ${pseudo} must normalize`);
    const failClosed = (node.className === 'env-origin' && wanted === '::before')
      || (node.className === 'env-parent' && wanted === '::before')
      || wanted === '::selection';
    const jsRecord = resolver.resolvePseudo(node, wanted, { viewport: VIEWPORT, pseudoStates });
    if (failClosed) {
      // JS resolves env(); emit into a throwaway context so the shared
      // side-table dump stays free of rows the kernel never interns.
      assert.ok(jsRecord, 'JS must resolve the env() pseudo for the fail-closed disclosure');
      const scratch = createStyleRecordV2EmitContext({ viewport: VIEWPORT });
      const scratchWords = emitStyleRecordV2ForNode(resolver, node, {
        viewport: VIEWPORT,
        pseudoStates,
        pseudoElement: wanted,
        context: scratch,
      });
      assert.ok(scratchWords instanceof Uint32Array);
      errors.set(index, 2);
      continue;
    }
    if (jsRecord === null) {
      // Unmatched pseudo-element: JS resolvePseudo returns null; kernel leaves
      // the row unresolved (zeroed, error 0).
      assert.equal(
        emitStyleRecordV2ForNode(resolver, node, {
          viewport: VIEWPORT,
          pseudoStates,
          pseudoElement: wanted,
          context,
        }),
        null,
        'unmatched pseudo must not emit a JS record',
      );
      errors.set(index, 0);
      notes.set(index, 'unresolved');
      continue;
    }
    const words = emitStyleRecordV2ForNode(resolver, node, {
      viewport: VIEWPORT,
      pseudoStates,
      pseudoElement: wanted,
      context,
    });
    assert.ok(words instanceof Uint32Array, `JS emitter must return a record for ${wanted}`);
    records.set(index, schemaRev === 0 ? rev0Projection(words) : words);
    errors.set(index, 0);
    notes.set(index, 'resolved');
  }

  return { root, records, errors, notes, tables: context.tables, tree };
}

function assertPseudoParity(run, root, expected) {
  assert.equal(run.nodeCount, treeNodeCount(root));
  assert.equal(run.records.length, run.nodeCount);
  for (const { index } of elementNodeIndices(root)) {
    const wantError = expected.errors.get(index) ?? 0;
    assert.equal(run.errors[index], wantError, `element row ${index} error`);
    if (wantError === 2) {
      assert.ok(run.records[index].every((w) => w === 0), `fail-closed element row ${index} must be zeroed`);
      continue;
    }
    assert.deepEqual(
      Array.from(run.records[index]),
      Array.from(expected.records.get(index)),
      `element record ${index}`,
    );
  }
  for (const { node, pseudo, index } of pseudoNodeIndices(root)) {
    const wanted = normalizePseudoElement(pseudo);
    const label = `${node.className || node.tagName || '?'}${wanted}`;
    const wantError = expected.errors.get(index) ?? 0;
    assert.equal(run.errors[index], wantError, `pseudo ${label} error`);
    if (expected.notes.get(index) === 'unresolved' || wantError === 2) {
      assert.ok(run.records[index].every((w) => w === 0), `pseudo ${label} row must be zeroed`);
      continue;
    }
    assert.deepEqual(
      Array.from(run.records[index]),
      Array.from(expected.records.get(index)),
      `pseudo record ${label}`,
    );
  }
}

test('M200 pseudo-element rules: AST1 KIND_PSEUDO nodes match JS resolvePseudo records and side tables', async () => {
  const rulesBytes = rulesToApr1(PSEUDO_RULES);
  const { root } = buildPseudoTree();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const expected = buildExpected({ rulesBytes, root });
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  assertPseudoParity(run, root, expected);

  const pseudoNodes = pseudoNodeIndices(root);
  const resolvedPseudos = pseudoNodes.filter(({ index }) => expected.notes.get(index) === 'resolved');
  const elements = elementNodeIndices(root);
  const resolvedElements = elements.filter(({ index }) => (expected.errors.get(index) ?? 0) === 0);
  assert.equal(
    run.recomputedCount,
    resolvedElements.length + resolvedPseudos.length,
    'resolved_nodes counts emitted element rows plus resolved pseudo rows',
  );
  assert.equal(resolvedPseudos.length, 12, 'all matched non-error pseudo nodes resolve');

  // Side-table rows (gradient, box-shadow, background layers, font family,
  // text extras) interleaved from pseudo rows match the JS emitter order.
  const expectedSideTables = f32RoundDeep(tablesWithPools(expected.tables));
  assert.deepEqual(run.sideTables, expectedSideTables);

  // Spot checks on semantic outcomes (independent from the deep record diff).
  const byKey = new Map();
  for (const entry of pseudoNodes) {
    byKey.set(`${entry.node.className}${normalizePseudoElement(entry.pseudo)}`, entry.index);
  }
  const beforeIdx = byKey.get('card active::before');
  const afterIdx = byKey.get('card active::after');
  const markerIdx = byKey.get('card active::marker');
  const legacyIdx = byKey.get('legacy::before');
  const partIdx = byKey.get('widget::part(foo)');
  const envIdx = byKey.get('env-origin::before');
  const envParentIdx = byKey.get('env-parent::before');
  const unmatchedIdx = byKey.get('badge::first-letter');
  const badgeAfterIdx = byKey.get('badge::after');
  const onlyIdx = byKey.get('only::before');
  const widgetBeforeIdx = byKey.get('widget::before');
  const selectionIdx = byKey.get('card active::selection');
  assert.ok(beforeIdx !== undefined && afterIdx !== undefined && markerIdx !== undefined);
  assert.ok(badgeAfterIdx !== undefined && onlyIdx !== undefined);
  assert.ok(envParentIdx !== undefined && widgetBeforeIdx !== undefined);
  assert.ok(selectionIdx !== undefined, '::selection pseudo node encoded');
  assert.equal(run.errors[selectionIdx], 2, '::selection fails closed (no v2 slot)');
  assert.ok(run.records[selectionIdx].every((w) => w === 0), '::selection row zeroed');
  assert.equal(run.errors[envIdx], 2, 'env() in pseudo rule fails closed');
  assert.equal(run.errors[envParentIdx], 2, 'pseudo inheriting a failed origin fails closed');
  assert.ok(run.records[envParentIdx].every((w) => w === 0));
  assert.equal(run.errors[unmatchedIdx], 0, 'unmatched pseudo stays error 0');
  assert.ok(run.records[unmatchedIdx].every((w) => w === 0));
  assert.equal(run.errors[widgetBeforeIdx], 0, 'uppercase ::BEFORE tree name normalizes');
  assert.equal(
    run.records[widgetBeforeIdx][84],
    0x3f400000,
    'widget::before opacity 0.75',
  );
  assert.ok(run.sideTables.gradients.length > 0, 'pseudo gradient side rows exist');
  assert.ok(run.sideTables.backgroundLayers.length > 0, 'pseudo background layers exist');
  assert.ok(run.sideTables.shadows.length > 0, 'pseudo box-shadow side rows exist');
  assert.ok(run.sideTables.fontFamilies.length > 0, 'pseudo font-family string pool entries exist');
  // Descendant-combinator pseudo rule `.card .badge::after` resolves on badge.
  assert.equal(run.errors[badgeAfterIdx], 0);
  assert.notEqual(run.records[badgeAfterIdx][93], 0, 'badge::after color #0f1e2d r');
  // `.only:empty` still matches: pseudo nodes never enter element children.
  const onlyElement = elementNodeIndices(root).find(({ node }) => node.className === 'only');
  assert.ok(onlyElement);
  assert.equal(run.records[onlyElement.index][84], 0x3e800000, '.only:empty opacity 0.25');
  assert.equal(run.errors[onlyIdx], 0);
  assert.notEqual(run.records[onlyIdx][93], 0, 'only::before color #abcdef r');
  // `.card.active::before` width 30px overrides `.card::before` width 10px.
  assert.equal(run.records[beforeIdx][8], 0x41f00000, 'width 30px');
  // `.card::before:hover` sets font-weight 700 while origin :hover sets card
  // color; the pseudo inherits text-align center from the mixed selector list.
  assert.equal(run.records[beforeIdx][106], 0x442f0000, 'font-weight 700 f32 bits');
  // `!important` marker color wins over the higher-specificity later rule.
  assert.equal(run.records[markerIdx][93], 0x3f800000, 'marker color #ff00ff r=1');
  assert.equal(run.records[markerIdx][95], 0x3f800000, 'marker color #ff00ff b=1');
  // `::after` media maxWidth matches, minWidth does not -> 2em width at 20px
  // font-size (40px) and inherited hovered card color #445566.
  assert.equal(run.records[afterIdx][8], 0x42200000, 'width 2em @ 20px = 40px');
  assert.ok(run.records[legacyIdx][93] !== 0, 'legacy :before rule applies to ::before pseudo node');
  assert.ok(run.records[partIdx][93] !== 0, '::part(foo) pseudo rule applies');
  assert.ok(run.records[beforeIdx].some((w) => w !== 0));
});

test('M200 pseudo deterministic: repeated runs and fresh sessions produce identical bytes', async () => {
  const rulesBytes = rulesToApr1(PSEUDO_RULES);
  const { root } = buildPseudoTree();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const first = await runKernel(rulesBytes, treeBytes);
  const second = await runKernel(rulesBytes, treeBytes);
  assert.deepEqual(first.records, second.records);
  assert.deepEqual(first.errors, second.errors);
  assert.deepEqual(first.sideBytes, second.sideBytes);
});

test('M200 pseudo schema-rev1 tree: rev1 words 120-125 match JS emitter for pseudo rows', async () => {
  const rules = [
    { selector: '.rv', declarations: { color: '#102030', 'font-size': '18px' } },
    {
      selector: '.rv::before',
      declarations: {
        display: 'inline-table',
        'text-overflow': 'ellipsis',
        'vertical-align': '0.5em',
        transform: 'translate(50%, 25%)',
      },
    },
    {
      selector: '.rv::after',
      declarations: {
        display: 'table-row',
        'text-overflow': 'clip',
        'vertical-align': '2px',
        transform: 'translateX(10px)',
      },
    },
  ];
  const rv = el('div', { className: 'rv' });
  rv.__pseudoElements = ['::before', '::after'];
  const root = doc([rv]);
  const rulesBytes = rulesToApr1(rules);
  const treeBytes = encodeTree(root, { viewport: VIEWPORT, schemaRev: 1 });
  const expected = buildExpected({ rulesBytes, root, schemaRev: 1 });
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  assertPseudoParity(run, root, expected);
  const pseudoNodes = pseudoNodeIndices(root);
  for (const { index } of pseudoNodes) {
    assert.equal(run.records[index][0], 1, 'rev1 word 0');
    assert.notEqual(run.records[index][120], 0, 'rev1 displayOverride set');
  }
});

test('M200 pseudo malformed name: AST1 decode fails closed with status 108 (100 + TREE_ERR_BAD_PSEUDO)', async () => {
  const rulesBytes = rulesToApr1([{ selector: '.x', declarations: { color: '#ffffff' } }]);
  const x = el('div', { className: 'x' });
  x.__pseudoElements = ['::'];
  const treeBytes = encodeTree(doc([x]), { viewport: VIEWPORT });
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.treeStatus, 108);
  assert.equal(run.rulesStatus, 0);
  assert.equal(run.status, 0, 'resolve is not called after a rejected tree');
  assert.equal(run.nodeCount, 0);
});

test('M200 tree encoder: pseudo-free trees keep the pre-existing byte layout', () => {
  const plain = doc([el('div', { className: 'a' }), el('span', { className: 'b' })]);
  const withEmptyPseudoList = doc([el('div', { className: 'a' }), el('span', { className: 'b' })]);
  withEmptyPseudoList.childNodes[0].__pseudoElements = [];
  const bytesPlain = encodeTree(plain, { viewport: VIEWPORT });
  const bytesEmpty = encodeTree(withEmptyPseudoList, { viewport: VIEWPORT });
  assert.deepEqual(Array.from(bytesPlain), Array.from(bytesEmpty));
  assert.equal(pseudoNodeIndices(plain).length, 0);
  assert.equal(treeNodeCount(plain), elementNodeIndices(plain).length + 1);
  // Pseudo nodes are appended after all normal nodes and don't shift element
  // indices.
  const withPseudo = doc([el('div', { className: 'a' })]);
  withPseudo.childNodes[0].__pseudoElements = ['::before', '::after'];
  assert.deepEqual(
    pseudoNodeIndices(withPseudo).map((p) => [p.index, p.pseudo, p.originIndex]),
    [
      [2, '::before', 1],
      [3, '::after', 1],
    ],
  );
  assert.deepEqual(
    elementNodeIndices(withPseudo).map((e) => [e.index, e.node.className]),
    [[1, 'a']],
  );
});
