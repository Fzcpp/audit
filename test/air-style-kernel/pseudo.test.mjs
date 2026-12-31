/**
 * M200 pseudo-element parity: AST1 `KIND_PSEUDO` nodes (parent = originating
 * element, trailing normalized pseudo name) resolved by the Rust style kernel
 * against pseudo-element rules, asserted against CSS pseudo-element semantics
 * (128-word StyleRecord v2 rows and typed side tables).
 *
 * Semantics pinned:
 *   - pseudo-element complexes (`::before`, `::after`, legacy `:before`,
 *     `::first-line`, `::first-letter`, `::marker`, `::placeholder`,
 *     `::selection`, `::part(foo)`, ...) are split out of element matching
 *     and matched against the originating element,
 *   - pseudo rows cascade only the matched pseudo-element declarations (no UA
 *     defaults, no inline declarations) and inherit from the origin element's
 *     computed entry,
 *   - a pseudo node whose pseudo-element rules never match stays unresolved
 *     (zeroed row, error 0),
 *   - `env()` in a pseudo declaration fails closed (error 2, zeroed row).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { normalizePseudoElement, parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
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

// Literal element/pseudo row expectations for the PSEUDO_RULES fixture tree.
// Node layout (buildPseudoTree): 0 doc, 1 card(active:hover), 2 badge,
// 3 badge text, 4 legacy, 5 widget, 6 env-origin, 7 env-parent, 8 only,
// 9..15 card pseudos (before, after, first-line, first-letter, marker,
// placeholder, selection), 16..18 badge pseudos (before, after,
// first-letter), 19 legacy::before, 20 widget::part(foo), 21 widget::before
// (tree name ::BEFORE), 22 env-origin::before, 23 env-parent::before,
// 24 only::before.
const EXPECTED_ERRORS = Object.freeze({
  7: 2, // .env-parent color: env(no-such-var) fails closed
  15: 2, // card::selection has no v2 slot (rev0/rev1 tree)
  22: 2, // .env-origin::before env() fails closed
  23: 2, // .env-parent::before inherits the failed origin
});

function rowIsZeroed(words) {
  return Array.from(words).every((w) => w === 0);
}

function assertPseudoParity(run, root) {
  assert.equal(run.nodeCount, treeNodeCount(root));
  assert.equal(run.records.length, run.nodeCount);
  for (const { index } of elementNodeIndices(root)) {
    const wantError = EXPECTED_ERRORS[index] ?? 0;
    assert.equal(run.errors[index], wantError, `element row ${index} error`);
    if (wantError === 2) {
      assert.ok(rowIsZeroed(run.records[index]), `fail-closed element row ${index} must be zeroed`);
    }
  }
  for (const { node, pseudo, index } of pseudoNodeIndices(root)) {
    const wanted = normalizePseudoElement(pseudo);
    const label = `${node.className || node.tagName || '?'}${wanted}`;
    const wantError = EXPECTED_ERRORS[index] ?? 0;
    assert.equal(run.errors[index], wantError, `pseudo ${label} error`);
    if (wantError === 2) {
      assert.ok(rowIsZeroed(run.records[index]), `pseudo ${label} row must be zeroed`);
    }
  }
}

test('M200 pseudo-element rules: AST1 KIND_PSEUDO nodes resolve with CSS pseudo-element semantics', async () => {
  const rulesBytes = rulesToApr1(PSEUDO_RULES);
  const { root } = buildPseudoTree();
  const treeBytes = encodeTree(root, { viewport: VIEWPORT });
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  assertPseudoParity(run, root);

  const pseudoNodes = pseudoNodeIndices(root);
  // 16 pseudo rows total: 13 resolve (9..14, 16..21, 24), 1 unmatched
  // (badge::first-letter, zeroed error 0), and 3 fail closed (selection,
  // env-origin::before, env-parent::before).
  const resolvedElements = elementNodeIndices(root).filter(({ index }) => (EXPECTED_ERRORS[index] ?? 0) === 0);
  const resolvedPseudos = pseudoNodes.filter(({ index }) => (EXPECTED_ERRORS[index] ?? 0) === 0);
  assert.equal(resolvedPseudos.length, 13, 'matched non-error pseudo nodes resolve');
  // The unmatched badge::first-letter pseudo row stays zeroed and is not
  // counted in recomputedCount (it emits no row).
  assert.equal(
    run.recomputedCount,
    resolvedElements.length + resolvedPseudos.length - 1,
    'resolved_nodes counts emitted element rows plus resolved pseudo rows',
  );

  // Side-table rows interleaved from pseudo rows: one gradient (card::after
  // background-image), one shadow row (card::after box-shadow), one background
  // layers row, one font family pool entry (card::placeholder), three
  // textExtras rows (placeholder / first-line / first-letter).
  assert.equal(run.sideTables.gradients.length, 1, 'pseudo gradient side row interned');
  assert.equal(run.sideTables.backgroundLayers.length, 1, 'pseudo background layers row interned');
  assert.equal(run.sideTables.shadows.length, 1, 'pseudo box-shadow side row interned');
  assert.equal(run.sideTables.fontFamilies.length, 1, 'pseudo font-family pool entry interned');
  assert.equal(run.sideTables.textExtras.length, 3, 'pseudo textExtras rows interned');
  assert.equal(run.sideTables.fontFamilies[0], '"Test Font", monospace');

  // Spot checks on semantic outcomes (literal CSS cascade results).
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
  assert.ok(rowIsZeroed(run.records[selectionIdx]), '::selection row zeroed');
  assert.equal(run.errors[envIdx], 2, 'env() in pseudo rule fails closed');
  assert.equal(run.errors[envParentIdx], 2, 'pseudo inheriting a failed origin fails closed');
  assert.ok(rowIsZeroed(run.records[envParentIdx]));
  assert.equal(run.errors[unmatchedIdx], 0, 'unmatched pseudo stays error 0');
  assert.ok(rowIsZeroed(run.records[unmatchedIdx]));
  assert.equal(run.errors[widgetBeforeIdx], 0, 'uppercase ::BEFORE tree name normalizes');
  assert.equal(
    run.records[widgetBeforeIdx][STYLE_V2_WORD.OPACITY_VALUE],
    0x3f400000,
    'widget::before opacity 0.75',
  );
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
  // Pseudo rows inherit from the origin: card::before inherits card's
  // font-size 20px (word 76) while its own `color: var(--accent)` resolves to
  // #00ff00 (green); ::marker inherits card color #112233 unless overridden.
  assert.equal(run.records[beforeIdx][STYLE_V2_WORD.FONT_SIZE_VALUE], 0x41a00000, 'card::before inherits 20px font-size');
  assert.equal(run.records[beforeIdx][STYLE_V2_PAINT_WORD.COLOR_R], 0, 'card::before color var(--accent) r=0');
  assert.equal(run.records[beforeIdx][STYLE_V2_PAINT_WORD.COLOR_G], 0x3f800000, 'card::before color var(--accent) g=1');
  // ::placeholder opacity 0.5 (word 84) and inherited card font-size.
  assert.equal(run.records[byKey.get('card active::placeholder')][STYLE_V2_WORD.OPACITY_VALUE], 0x3f000000, 'placeholder opacity 0.5');
  // ::first-letter font-size 2em @ 20px = 40px and text-transform uppercase (word 107 = 1).
  assert.equal(run.records[byKey.get('card active::first-letter')][STYLE_V2_WORD.FONT_SIZE_VALUE], 0x42200000, 'first-letter 2em @ 20px');
  assert.equal(run.records[byKey.get('card active::first-letter')][STYLE_V2_PAINT_WORD.TEXT_TRANSFORM], 1, 'first-letter text-transform uppercase');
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

test('M200 pseudo schema-rev1 tree: rev1 words 120-125 fill displayOverride on pseudo rows', async () => {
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
  const run = await runKernel(rulesBytes, treeBytes);
  assert.equal(run.status, 0);
  assert.equal(run.treeStatus, 0);
  const pseudoNodes = pseudoNodeIndices(root);
  for (const { index } of pseudoNodes) {
    assert.equal(run.errors[index], 0, `rev1 pseudo row ${index} resolves`);
    assert.equal(run.records[index][0], 1, 'rev1 word 0');
    assert.notEqual(run.records[index][120], 0, 'rev1 displayOverride set');
  }
  // Literal displayOverride codes: inline-table = 10, table-row = 14.
  assert.equal(run.records[pseudoNodes[0].index][120], 10, '::before display inline-table code');
  assert.equal(run.records[pseudoNodes[1].index][120], 14, '::after display table-row code');
  // text-overflow word 121: ellipsis = 2, clip = 1.
  assert.equal(run.records[pseudoNodes[0].index][121], 2, '::before text-overflow ellipsis');
  assert.equal(run.records[pseudoNodes[1].index][121], 1, '::after text-overflow clip');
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
