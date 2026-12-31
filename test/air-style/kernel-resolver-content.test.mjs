/**
 * M264/M534 style-kernel resolver facade content path: the `content-info` wasm
 * feature exposes the per-node `SCT1` content table, and the facade uses those
 * kernel rows as the only content source for `getPseudoContent` /
 * `getContentInfo`. When kernel content-info is active the JS `contentDelegate`
 * is inert (never consulted on a row miss or a typed row error — the lookup
 * fails closed). Only a kernel binding that genuinely lacks the content-info
 * surface keeps the JS `contentDelegate` path.
 *
 * Covers the unified core `dist-v5` wasm content-info behavior (strings,
 * keywords, unsupported forms, counters, cascade, viewport/state-dependent
 * content) with CSS-spec literal expectations, kernel-only preference +
 * fail-closed row-error behavior, a kernel surface without content-info
 * (`hasKernelContent === false`, `getContentInfo() === undefined`) vs the ABI 5
 * dist-v5 unified core content-info (`hasKernelContent === true`,
 * `contentSource === 'kernel'`), adapter path, fake-bridge keyed lookups and
 * malformed/present-but-missing content row negatives.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createStyleKernelResolver,
  createStyleKernelResolverView,
} from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { collectTreeEntries } from '../../src/air-style/kernel-tree-encode.mjs';
import {
  STYLE_KERNEL_ERROR,
  createStyleKernelBridge,
} from '../../src/air-kernel-bridge/style-kernel-bridge.mjs';
import { doc, el, textNode } from './helpers.mjs';

const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));

const VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const SMALL_VIEWPORT = Object.freeze({ width: 500, height: 400 });
const LARGE_VIEWPORT = Object.freeze({ width: 1000, height: 800 });

const cache = new Map();
function bytesOf(path) {
  if (!cache.has(path)) cache.set(path, new Uint8Array(readFileSync(path)));
  return cache.get(path);
}

const coreModuleCache = new Map();
function coreExportsOf() {
  if (!coreModuleCache.has(CORE_WASM_PATH)) {
    const module = new WebAssembly.Module(bytesOf(CORE_WASM_PATH));
    coreModuleCache.set(CORE_WASM_PATH, new WebAssembly.Instance(module, {}).exports);
  }
  return coreModuleCache.get(CORE_WASM_PATH);
}

/**
 * The dist-v5 style namespace without the unified-core probes, as a bridge
 * binding. `includeContent: false` drops the `air_style_content_*` exports to
 * model a kernel binding that genuinely lacks the content-info surface.
 */
function coreStyleSurface({ includeContent = true } = {}) {
  const exportsObj = coreExportsOf();
  const surface = {};
  for (const key of Object.keys(exportsObj)) {
    if (key === 'air_core_abi_version' || key === 'air_core_capabilities') continue;
    if (!includeContent && (
      key === 'air_style_content_count'
      || key === 'air_style_content_ptr'
      || key === 'air_style_content_len'
    )) continue;
    surface[key] = exportsObj[key];
  }
  return { exports: surface, memory: exportsObj.memory };
}

function coreStyleBridge(options = {}) {
  return createStyleKernelBridge(coreStyleSurface(options));
}

function coreStyleAdapterExports() {
  return { ...coreExportsOf() };
}

function apr1FromRules(rules) {
  return encodePrecompiledRules({
    version: 1,
    rules: rules.map((rule, index) => {
      const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
      const declarations = Array.isArray(rule.declarations)
        ? rule.declarations.map((decl) => ({
          prop: decl.prop,
          value: String(decl.value),
          important: decl.important === true,
        }))
        : Object.entries(rule.declarations).map(([prop, value]) => ({
          prop,
          value: String(value),
          important: false,
        }));
      return {
        selector: ast,
        declarations,
        media: rule.media === undefined ? null : rule.media,
        specificity: ast.specificity,
        order: rule.order === undefined ? index : rule.order,
      };
    }),
  });
}

function resolveOptionsOf(options) {
  const out = { viewport: options.viewport === undefined ? VIEWPORT : options.viewport };
  if (options.pseudoStates !== undefined) out.pseudoStates = options.pseudoStates;
  return out;
}

function contentFacade(rules, options = {}) {
  return createStyleKernelResolver({
    bridge: options.bridge === undefined ? coreStyleBridge() : options.bridge,
    precompiledRules: apr1FromRules(rules),
    ...options.resolverOptions,
  });
}

// Kernel self-consistency contract for a resolved content snapshot: every
// element/pseudo SCT1 row is reachable through getContentInfo and (for pseudo
// rows) getPseudoContent, and absent rows stay null. Literal CSS-spec
// expectations live in each test body.
function assertContentSurface(facade, root, options = {}) {
  const resolveOptions = resolveOptionsOf(options);
  const result = facade.resolveTree(root, resolveOptions);
  assert.equal(facade.hasKernelContent, true);
  assert.equal(facade.report().hasKernelContent, true);
  assert.equal(facade.report().contentSource, 'kernel');
  const { entries, pseudoEntries } = collectTreeEntries(root, { pseudoElements: facade.pseudoElementNames });
  assert.equal(result.contentRows.length, entries.length + pseudoEntries.length, 'one SCT1 row per AST1 node');
  for (const entry of entries) {
    if (!entry.isElement) continue;
    const expected = result.contentRows[entry.index] ?? null;
    assert.deepEqual(facade.getContentInfo(entry.node), expected, `getContentInfo element node ${entry.index}`);
  }
  for (const pseudo of pseudoEntries) {
    const wanted = pseudo.normalizedPseudo;
    const expected = result.contentRows[pseudo.index] ?? null;
    assert.deepEqual(facade.getContentInfo(pseudo.node, wanted), expected, `getContentInfo pseudo ${pseudo.index} ${wanted}`);
    assert.deepEqual(facade.getPseudoContent(pseudo.node, wanted, resolveOptions), expected, `getPseudoContent pseudo ${pseudo.index} ${wanted}`);
  }
  return { rows: result.contentRows, result, entries, pseudoEntries };
}

// ---------------------------------------------------------------------------
// 1. String / keyword / unsupported forms
// ---------------------------------------------------------------------------

test('M264 content-info: strings, keywords, unsupported forms and element content rows', () => {
  const raws = [
    'none',
    'normal',
    '""',
    '"LOCKED"',
    "'a' \"b\"",
    '"\\2022 LOCKED"',
    '"line1\\\nline2"',
    '"attr(data-x) counter(item)"',
    'attr(data-label)',
    'url(badge.png)',
    'counter(item)',
    'counters(item, ".")',
    'open-quote',
    'no-close-quote',
    '"PREFIX " attr(data-x)',
    '"x" attr(data-y) attr(data-z) counter(item)',
    'counters(item, ")")',
    'banana',
    '"a" / "b"',
    'none extra',
  ];
  const rules = raws.map((content, i) => ({
    selector: `.u${i}::before`,
    declarations: { content },
  }));
  rules.push({ selector: '.e0', declarations: { content: '"ELEM"' } });
  rules.push({ selector: '.e1', declarations: { content: 'attr(data-x)' } });
  rules.push({ selector: '.e2', declarations: { content: 'counter(item)' } });
  rules.push({ selector: '.nomatch::after', declarations: { color: '#112233' } });
  const nodes = raws.map((_, i) => el('div', { className: `u${i}` }));
  const nodesExtra = [
    el('div', { className: 'e0', children: [textNode('label')] }),
    el('div', { className: 'e1' }),
    el('div', { className: 'e2' }),
  ];
  const root = doc([...nodes, ...nodesExtra]);
  const facade = contentFacade(rules);
  const { rows } = assertContentSurface(facade, root, { viewport: VIEWPORT });
  const kinds = new Set(rows.filter(Boolean).map((row) => row.kind));
  for (const kind of ['string', 'none', 'normal', 'unsupported']) assert.ok(kinds.has(kind), `kind ${kind} exercised`);
  assert.ok(rows.includes(null), 'absent rows exercised');

  // CSS-spec literal expectations for the authored `content` strings.
  const expectRow = (index, expected) => {
    assert.deepEqual(facade.getPseudoContent(nodes[index], '::before', { viewport: VIEWPORT }), expected, `u${index}`);
  };
  expectRow(0, { kind: 'none', raw: 'none', text: '', unsupported: [] });
  expectRow(1, { kind: 'normal', raw: 'normal', text: '', unsupported: [] });
  expectRow(2, { kind: 'string', raw: '""', text: '', unsupported: [] });
  expectRow(3, { kind: 'string', raw: '"LOCKED"', text: 'LOCKED', unsupported: [] });
  expectRow(4, { kind: 'string', raw: "'a' \"b\"", text: 'ab', unsupported: [] });
  expectRow(5, { kind: 'string', raw: '"\\2022 LOCKED"', text: '\u2022LOCKED', unsupported: [] });
  expectRow(6, { kind: 'string', raw: '"line1\\\nline2"', text: 'line1line2', unsupported: [] });
  expectRow(7, { kind: 'string', raw: '"attr(data-x) counter(item)"', text: 'attr(data-x) counter(item)', unsupported: [] });
  expectRow(8, { kind: 'unsupported', raw: 'attr(data-label)', text: '', unsupported: ['attr'] });
  expectRow(9, { kind: 'unsupported', raw: 'url(badge.png)', text: '', unsupported: ['url'] });
  expectRow(10, { kind: 'unsupported', raw: 'counter(item)', text: '', unsupported: ['counter'] });
  expectRow(11, { kind: 'unsupported', raw: 'counters(item, ".")', text: '', unsupported: ['counters'] });
  expectRow(12, { kind: 'unsupported', raw: 'open-quote', text: '', unsupported: ['open-quote'] });
  expectRow(13, { kind: 'unsupported', raw: 'no-close-quote', text: '', unsupported: ['no-close-quote'] });
  expectRow(14, { kind: 'unsupported', raw: '"PREFIX " attr(data-x)', text: '', unsupported: ['attr'] });
  expectRow(15, { kind: 'unsupported', raw: '"x" attr(data-y) attr(data-z) counter(item)', text: '', unsupported: ['attr', 'counter'] });
  expectRow(16, { kind: 'unsupported', raw: 'counters(item, ")")', text: '', unsupported: ['counters'] });
  expectRow(17, null);
  expectRow(18, null);
  expectRow(19, null);

  const e0 = nodesExtra[0];
  assert.deepEqual(facade.getContentInfo(e0), { kind: 'string', raw: '"ELEM"', text: 'ELEM', unsupported: [] });
  assert.deepEqual(facade.getContentInfo(e0, '::before'), null, 'element with no matching pseudo rule has no pseudo content');
  const e1 = nodesExtra[1];
  assert.deepEqual(facade.getContentInfo(e1), { kind: 'unsupported', raw: 'attr(data-x)', text: '', unsupported: ['attr'] });
  const e2 = nodesExtra[2];
  assert.deepEqual(facade.getContentInfo(e2), { kind: 'unsupported', raw: 'counter(item)', text: '', unsupported: ['counter'] });
  assert.equal(facade.getPseudoContent(e2, '::before'), null, 'unmatched pseudo content is null');
});

// ---------------------------------------------------------------------------
// 2. Counters
// ---------------------------------------------------------------------------

test('M264 content-info: counters (siblings, styles, counter-set, nested, pseudo ops, missing)', () => {
  const cases = [];
  // Ancestor reset + sibling increments.
  {
    const rules = [
      { selector: '.score-list', declarations: { 'counter-reset': 'rank' } },
      { selector: '.score-list li', declarations: { 'counter-increment': 'rank' } },
      { selector: '.score-list li::before', declarations: { content: 'counter(rank)' } },
    ];
    const lis = Array.from({ length: 3 }, () => el('li'));
    cases.push({ rules, root: doc([el('ul', { className: 'score-list', children: lis })]) });
  }
  // Reset value + counter style + mixed string.
  {
    const rules = [
      { selector: '.score-list', declarations: { 'counter-reset': 'rank 5' } },
      { selector: '.score-list li', declarations: { 'counter-increment': 'rank' } },
      { selector: '.score-list li::before', declarations: { content: '"[" counter(rank, decimal-leading-zero) "]"' } },
    ];
    const lis = Array.from({ length: 2 }, () => el('li'));
    cases.push({ rules, root: doc([el('ul', { className: 'score-list', children: lis })]) });
  }
  // counter-set + negative increment.
  {
    const rules = [
      { selector: '.score-list', declarations: { 'counter-reset': 'rank', 'counter-set': 'rank 10' } },
      { selector: '.score-list li', declarations: { 'counter-increment': 'rank -3' } },
      { selector: '.score-list li::before', declarations: { content: 'counter(rank)' } },
    ];
    const lis = Array.from({ length: 2 }, () => el('li'));
    cases.push({ rules, root: doc([el('ul', { className: 'score-list', children: lis })]) });
  }
  // Nested counters() with separator and upper-roman style.
  {
    const rules = [
      { selector: '.list', declarations: { 'counter-reset': 'item' } },
      { selector: '.item', declarations: { 'counter-increment': 'item' } },
      { selector: '.item::before', declarations: { content: 'counters(item, ".", upper-roman)' } },
    ];
    const item = (cls) => el('li', { className: cls });
    cases.push({
      rules,
      root: doc([
        el('ul', {
          className: 'list',
          children: [
            item('item'),
            el('ul', { className: 'list', children: [item('item'), item('item')] }),
          ],
        }),
      ]),
    });
  }
  // Pseudo ops of previous siblings apply; origin pseudo ops are skipped.
  {
    const rules = [
      { selector: '.list', declarations: { 'counter-reset': 'x' } },
      { selector: '.item::after', declarations: { 'counter-increment': 'x' } },
      { selector: '.item::after', declarations: { content: 'counter(x)' } },
    ];
    const items = Array.from({ length: 3 }, () => el('li', { className: 'item' }));
    cases.push({ rules, root: doc([el('ul', { className: 'list', children: items })]) });
  }
  // Missing counter stays unsupported; increment without reset starts at 2.
  {
    const rules = [
      { selector: '.x::before', declarations: { content: 'counter(missing)' } },
      { selector: '.y::before', declarations: { content: 'counter(rank)' } },
      { selector: '.y', declarations: { 'counter-increment': 'rank' } },
    ];
    cases.push({ rules, root: doc([el('div', { className: 'x' }), el('div', { className: 'y' })]) });
  }

  for (let i = 0; i < cases.length; i += 1) {
    const { rules, root } = cases[i];
    const facade = contentFacade(rules);
    const { rows } = assertContentSurface(facade, root, { viewport: VIEWPORT });
    if (i === 0) {
      const texts = rows.filter(Boolean).map((row) => row.text);
      assert.deepEqual(texts, ['1', '2', '3']);
    }
    if (i === 1) {
      const texts = rows.filter(Boolean).map((row) => row.text);
      assert.deepEqual(texts, ['[06]', '[07]']);
    }
    if (i === 2) {
      const texts = rows.filter(Boolean).map((row) => row.text);
      assert.deepEqual(texts, ['7', '4']);
    }
    if (i === 3) {
      const texts = rows.filter(Boolean).map((row) => row.text);
      assert.deepEqual(texts, ['I', 'I.I', 'I.II']);
    }
    if (i === 4) {
      const texts = rows.filter(Boolean).map((row) => row.text);
      assert.deepEqual(texts, ['0', '1', '2']);
    }
    if (i === 5) {
      const rowsPresent = rows.filter(Boolean);
      assert.equal(rowsPresent[0].kind, 'unsupported');
      assert.deepEqual(rowsPresent[0].unsupported, ['counter']);
      assert.equal(rowsPresent[1].kind, 'string');
      assert.equal(rowsPresent[1].text, '2');
    }
  }
});

// ---------------------------------------------------------------------------
// 3. Cascade (inherit/initial/unset/revert, var(), invalid drops)
// ---------------------------------------------------------------------------

test('M264 content-info: cascade inherit/initial/unset/revert, var() and invalid drops', () => {
  const rules = [
    { selector: '.p', declarations: { content: '"PARENT"' } },
    { selector: '.p::before', declarations: { content: 'inherit' } },
    { selector: '.empty::before', declarations: { content: 'inherit' } },
    { selector: '.init::before', declarations: { content: '"x"' } },
    { selector: '.init::before', declarations: { content: 'initial' } },
    { selector: '.unset::before', declarations: { content: '"x"' } },
    { selector: '.unset::before', declarations: { content: 'unset' } },
    { selector: '.revert::before', declarations: { content: '"x"' } },
    { selector: '.revert::before', declarations: { content: 'revert' } },
    { selector: '.inh2', declarations: { content: 'none' } },
    { selector: '.inh2::before', declarations: { content: 'inherit' } },
    { selector: '.h', declarations: { '--label': '"LOCKED"', '--icon': '"\\2022"' } },
    { selector: '.h::before', declarations: { content: 'var(--icon) " " var(--label)' } },
    { selector: '.fb::before', declarations: { content: 'var(--missing, "FALLBACK")' } },
    { selector: '.miss::before', declarations: { content: 'var(--missing)' } },
    { selector: '.own', declarations: { '--label': 'ORIGIN' } },
    { selector: '.own::before', declarations: { '--label': '"PSEUDO"', content: 'var(--label)' } },
    { selector: '.bad::before', declarations: { content: '"good"' } },
    { selector: '.bad::before', declarations: { content: 'banana' } },
    { selector: '.bad2::before', declarations: { content: '"good"' } },
    { selector: '.bad2::before', declarations: { content: 'attr(' } },
    { selector: '.bad3::before', declarations: { content: '"good"' } },
    { selector: '.bad3::before', declarations: { content: 'attr(data-x)' } },
  ];
  const classes = ['p', 'empty', 'init', 'unset', 'revert', 'inh2', 'h', 'fb', 'miss', 'own', 'bad', 'bad2', 'bad3'];
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const root = doc(nodes);
  const facade = contentFacade(rules);
  const { rows } = assertContentSurface(facade, root, { viewport: VIEWPORT });

  // Look up the ::before pseudo rows per element node in tree order.
  const { pseudoEntries } = collectTreeEntries(root, { pseudoElements: facade.pseudoElementNames });
  const byNode = new Map();
  for (const pseudo of pseudoEntries) {
    if (pseudo.normalizedPseudo === '::before') byNode.set(pseudo.node, rows[pseudo.index]);
  }
  const byClass = new Map(classes.map((cls, i) => [cls, byNode.get(nodes[i])]));
  assert.equal(byClass.get('p').text, 'PARENT');
  assert.equal(byClass.get('empty'), null);
  assert.equal(byClass.get('init'), null);
  assert.equal(byClass.get('unset'), null);
  assert.equal(byClass.get('revert'), null);
  assert.equal(byClass.get('inh2').kind, 'none');
  assert.equal(byClass.get('h').text, '\u2022 LOCKED');
  assert.equal(byClass.get('fb').text, 'FALLBACK');
  assert.equal(byClass.get('miss'), null);
  assert.equal(byClass.get('own').text, 'PSEUDO');
  assert.equal(byClass.get('bad').text, 'good');
  assert.equal(byClass.get('bad2').text, 'good');
  assert.equal(byClass.get('bad3').kind, 'unsupported');
  assert.deepEqual(byClass.get('bad3').unsupported, ['attr']);
});

// ---------------------------------------------------------------------------
// 4. Viewport / pseudo-state dependent content + live lookups
// ---------------------------------------------------------------------------

test('M264 content-info: viewport/media and pseudo-state dependent content uses live SCT1 rows', () => {
  const rules = [
    { selector: '.x::before', declarations: { content: '"SMALL"' }, media: '(max-width: 600px)' },
    { selector: '.x::before', declarations: { content: '"LARGE"' }, media: '(min-width: 601px)' },
    { selector: '.hcard::before', declarations: { content: '"BASE"' } },
    { selector: '.hcard:hover::before', declarations: { content: '"HOVER"' } },
  ];
  const x = el('div', { className: 'x' });
  const card = el('div', { className: 'hcard' });
  card.__pseudoStates = ['hover'];
  const root = doc([x, card]);
  const facade = contentFacade(rules);
  const pseudoStates = (node) => node.__pseudoStates || [];

  assertContentSurface(facade, root, { viewport: SMALL_VIEWPORT, pseudoStates });
  assertContentSurface(facade, root, { viewport: LARGE_VIEWPORT, pseudoStates });

  // Cached snapshot lookups (no options) after an explicit resolve, then a
  // viewport switch re-resolves and the subsequent cached lookup follows.
  facade.resolveTree(root, { viewport: SMALL_VIEWPORT, pseudoStates });
  assert.equal(facade.getPseudoContent(x, '::before').text, 'SMALL');
  assert.equal(facade.getPseudoContent(card, '::before').text, 'HOVER');
  assert.equal(facade.getPseudoContent(x, '::before', { viewport: LARGE_VIEWPORT, pseudoStates }).text, 'LARGE');
  assert.equal(facade.getPseudoContent(x, '::before').text, 'LARGE');
  assert.equal(facade.getPseudoContent(x, ':before', { viewport: SMALL_VIEWPORT, pseudoStates }).text, 'SMALL');
  assert.equal(facade.getPseudoContent(card, '::before', { viewport: SMALL_VIEWPORT, pseudoStates: () => [] }).text, 'BASE');
  assert.equal(facade.getContentInfo(x, '::before', { viewport: LARGE_VIEWPORT, pseudoStates }).text, 'LARGE');
  assert.equal(facade.getPseudoContent(x, '::after', { viewport: SMALL_VIEWPORT }), null, 'unknown pseudo name');
  assert.equal(facade.getPseudoContent(x, 'not-a-pseudo', { viewport: SMALL_VIEWPORT }), null);
});

test('M264 unified core dist-v5 bridge path also resolves content rows', () => {
  const rules = [
    { selector: '.a::before', declarations: { content: '"V3"' } },
    { selector: '.b', declarations: { content: 'none' } },
  ];
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const root = doc([a, b]);
  const facade = contentFacade(rules, { bridge: coreStyleBridge() });
  assertContentSurface(facade, root, { viewport: VIEWPORT });
  assert.equal(facade.getPseudoContent(a, '::before', { viewport: VIEWPORT }).text, 'V3');
  assert.equal(facade.getContentInfo(b).kind, 'none');
});

// ---------------------------------------------------------------------------
// 5. Kernel preference over contentDelegate + error fallback
// ---------------------------------------------------------------------------

test('M264/M534 kernel content is the only source: contentDelegate is inert on row miss and row error', () => {
  const rules = [
    { selector: '.a::before', declarations: { content: '"KERNEL"' } },
    { selector: '.b::before', declarations: { content: 'none' } },
    { selector: '.c::before', declarations: { content: 'attr(x)' } },
  ];
  const calls = [];
  const delegate = (node, pseudo, options) => {
    calls.push([node, pseudo, options]);
    return { kind: 'string', raw: '"DELEGATE"', text: 'DELEGATE', unsupported: [] };
  };
  const facade = contentFacade(rules, { resolverOptions: { contentDelegate: delegate } });
  assert.equal(facade.hasContentDelegate, true);
  assert.equal(facade.hasKernelContent, true);
  assert.equal(facade.report().contentSource, 'kernel');
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const z = el('div', { className: 'z' });
  const root = doc([a, b, c, z]);
  const viewport = { width: 1000, height: 800 };
  facade.resolveTree(root, { viewport });
  assert.equal(facade.getPseudoContent(a, '::before', { viewport }).text, 'KERNEL');
  assert.equal(facade.getPseudoContent(b, '::before', { viewport }).kind, 'none');
  assert.equal(facade.getPseudoContent(c, '::before', { viewport }).kind, 'unsupported');
  assert.equal(facade.getPseudoContent(z, '::before', { viewport }), null, 'unmatched pseudo -> null without delegate');
  assert.equal(calls.length, 0, 'delegate is not consulted when kernel rows exist');

  // M534: a pseudo row that fails with a typed node error has no SCT1 row;
  // kernel content-info is active, so the JS contentDelegate is inert and the
  // lookup fails closed (null under allowNodeErrors; the strict resolve throws
  // the typed error before any lookup). The delegate spy is never invoked.
  const erringRules = [
    { selector: '.err::before', declarations: { content: '"ERR"', 'padding-left': 'env(no-such-var)' } },
  ];
  const errNode = el('div', { className: 'err' });
  const errRoot = doc([errNode]);
  const errFacade = contentFacade(erringRules, { resolverOptions: { contentDelegate: delegate } });
  assert.equal(errFacade.hasKernelContent, true);
  assert.throws(
    () => errFacade.resolveTree(errRoot, { viewport }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
  );
  const soft = errFacade.resolveTree(errRoot, { viewport, allowNodeErrors: true });
  assert.equal(soft.nodeErrors.length, 1);
  assert.equal(soft.contentRows.length, soft.nodeCount);
  const beforeCalls = calls.length;
  const failedClosed = errFacade.getPseudoContent(errNode, '::before', { viewport, allowNodeErrors: true });
  assert.equal(failedClosed, null, 'errored pseudo row fails closed instead of reaching the delegate');
  assert.equal(calls.length, beforeCalls, 'delegate spy is never invoked on a kernel row error');
  assert.equal(errFacade.getContentInfo(errNode, '::before', { viewport, allowNodeErrors: true }), null);
  // A lookup reusing the soft snapshot still fails closed (null) and never
  // reaches the delegate; the typed error is surfaced by the strict resolve.
  assert.equal(errFacade.getPseudoContent(errNode, '::before', { viewport }), null);
  assert.equal(calls.length, beforeCalls, 'typed kernel error is not swallowed into the delegate');

  // Without a delegate an errored pseudo row returns null (kernel row absent).
  const noDelegate = contentFacade(erringRules);
  noDelegate.resolveTree(errRoot, { viewport, allowNodeErrors: true });
  assert.equal(noDelegate.getPseudoContent(errNode, '::before', { viewport, allowNodeErrors: true }), null);
  assert.equal(noDelegate.getContentInfo(errNode, '::before', { viewport, allowNodeErrors: true }), null);

  // The non-erring fixture's rows stay literal.
  const res = facade.resolveTree(root, { viewport });
  const { pseudoEntries } = collectTreeEntries(root, { pseudoElements: facade.pseudoElementNames });
  const beforeByNode = new Map();
  for (const pseudo of pseudoEntries) {
    if (pseudo.normalizedPseudo === '::before') beforeByNode.set(pseudo.node, res.contentRows[pseudo.index]);
  }
  assert.equal(beforeByNode.get(a).text, 'KERNEL');
  assert.equal(beforeByNode.get(b).kind, 'none');
  assert.equal(beforeByNode.get(c).kind, 'unsupported');
  assert.equal(beforeByNode.get(z), null, 'unmatched pseudo content row is null');
});

// ---------------------------------------------------------------------------
// 6. Default kernel limitation / ABI 5 unified core content-info + view + adapter path
// ---------------------------------------------------------------------------

test('M264/M606 kernel surface without content-info keeps delegate fallback; dist-v5 unified core exposes it', async () => {
  const rules = [{ selector: '.a::before', declarations: { content: '"X"', color: '#112233' } }];
  const rulesBytes = apr1FromRules(rules);
  const node = el('div', { className: 'a' });
  const root = doc([node]);
  const viewport = { width: 1000, height: 800 };

  const defaultFacade = createStyleKernelResolver({
    bridge: coreStyleBridge({ includeContent: false }),
    precompiledRules: rulesBytes,
  });
  assert.equal(defaultFacade.hasKernelContent, false);
  assert.equal(defaultFacade.hasContentDelegate, false);
  assert.equal(defaultFacade.report().hasKernelContent, false);
  assert.equal(defaultFacade.report().contentSource, 'none');
  const out = defaultFacade.resolveTree(root, { viewport });
  assert.equal(out.contentRows, undefined, 'kernel surface without content-info exports');
  assert.equal(defaultFacade.getContentInfo(node), undefined);
  assert.equal(defaultFacade.getContentInfo(node, '::before'), undefined);
  assert.throws(
    () => defaultFacade.getPseudoContent(node, '::before', { viewport }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.CONTENT_UNSUPPORTED
      && err.details.hasKernelContent === false,
  );

  // Content delegate path remains available when the kernel has no content
  // surface.
  const calls = [];
  const defaultWithDelegate = createStyleKernelResolver({
    bridge: coreStyleBridge({ includeContent: false }),
    precompiledRules: rulesBytes,
    contentDelegate: (n, pseudo, opts) => {
      calls.push([n, pseudo, opts]);
      return { kind: 'string', raw: '"X"', text: 'X', unsupported: [] };
    },
  });
  assert.equal(defaultWithDelegate.report().contentSource, 'delegate');
  assert.deepEqual(defaultWithDelegate.getPseudoContent(node, '::before', { viewport }), {
    kind: 'string', raw: '"X"', text: 'X', unsupported: [],
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], node);
  assert.equal(calls[0][1], '::before');
  assert.deepEqual(calls[0][2], { viewport });

  // Unified core dist-v5 (ABI 5) carries the air_style_content_* exports
  // (M289/M386), so the facade prefers kernel content rows.
  const coreExports = coreExportsOf();
  const coreFacade = createStyleKernelResolver({
    core: { exports: coreExports, memory: coreExports.memory },
    precompiledRules: rulesBytes,
  });
  assert.equal(coreFacade.report().kernelKind, 'adapter');
  assert.equal(coreFacade.report().mode, 'unified-core');
  assert.equal(coreFacade.hasKernelContent, true);
  assert.equal(coreFacade.report().hasKernelContent, true);
  assert.equal(coreFacade.report().contentSource, 'kernel');
  const coreOut = coreFacade.resolveTree(root, { viewport });
  assert.equal(Array.isArray(coreOut.contentRows), true, 'unified core profile exposes air_style_content_*');
  assert.equal(coreFacade.getContentInfo(node), null);
  assert.deepEqual(coreFacade.getContentInfo(node, '::before'), {
    kind: 'string', raw: '"X"', text: 'X', unsupported: [],
  });
  assert.equal(coreFacade.getPseudoContent(node, '::before', { viewport }).text, 'X');

  // Resolver view forwards the new members.
  const view = createStyleKernelResolverView(contentFacade(rules));
  assert.equal(view.hasKernelContent, true);
  assert.equal(typeof view.getContentInfo, 'function');
  const viewOut = view.resolveTree(root, { viewport });
  assert.equal(Array.isArray(viewOut.contentRows), true);
  assert.deepEqual(view.getContentInfo(node, '::before'), {
    kind: 'string', raw: '"X"', text: 'X', unsupported: [],
  });
  assert.equal(view.getPseudoContent(node, '::before', { viewport }).text, 'X');
  assert.equal(view.dispose(), true);
});

test('M264 content-info adapter path (injected dist-v5 exports) matches the bridge path', async () => {
  const rules = [
    { selector: '.card::before', declarations: { content: '"CARD"' } },
    { selector: '.list', declarations: { 'counter-reset': 'item' } },
    { selector: '.list li', declarations: { 'counter-increment': 'item' } },
    { selector: '.list li::before', declarations: { content: 'counter(item)' } },
    { selector: '.e', declarations: { content: 'attr(data-x)' } },
  ];
  const rulesBytes = apr1FromRules(rules);
  const lis = Array.from({ length: 2 }, () => el('li'));
  const card = el('div', { className: 'card' });
  const eNode = el('div', { className: 'e' });
  const root = doc([card, el('ul', { className: 'list', children: lis }), eNode]);
  const viewport = { width: 1000, height: 800 };

  const viaBridge = contentFacade(rules);
  const bridgeResult = viaBridge.resolveTree(root, { viewport });
  assert.equal(viaBridge.report().kernelKind, 'bridge');

  const adapterExports = coreStyleAdapterExports();
  const viaAdapter = createStyleKernelResolver({
    exports: adapterExports,
    memory: adapterExports.memory,
    precompiledRules: rulesBytes,
  });
  assert.equal(viaAdapter.report().kernelKind, 'adapter');
  assert.equal(viaAdapter.hasKernelContent, true);
  assert.equal(viaAdapter.report().contentSource, 'kernel');
  const adapterResult = viaAdapter.resolveTree(root, { viewport });
  assert.deepEqual(adapterResult.contentRows, bridgeResult.contentRows);
  assert.deepEqual(viaAdapter.getContentInfo(eNode), { kind: 'unsupported', raw: 'attr(data-x)', text: '', unsupported: ['attr'] });
  assert.deepEqual(viaAdapter.getContentInfo(card, '::before'), viaBridge.getContentInfo(card, '::before'));
  assert.deepEqual(
    viaAdapter.getPseudoContent(lis[1], '::before', { viewport }),
    viaBridge.getPseudoContent(lis[1], '::before', { viewport }),
  );
  assert.equal(viaAdapter.getPseudoContent(lis[1], '::before', { viewport }).text, '2');

  // Partial content-info export surface on an injected binding fails closed
  // at construction with KERNEL_ABI_UNSUPPORTED.
  const partialExports = coreStyleAdapterExports();
  partialExports.air_style_content_count = () => 0;
  delete partialExports.air_style_content_ptr;
  delete partialExports.air_style_content_len;
  assert.throws(
    () => createStyleKernelResolver({
      exports: partialExports,
      memory: partialExports.memory,
      precompiledRules: rulesBytes,
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED
      && err.details.underlyingCode === STYLE_KERNEL_ERROR.MISSING_EXPORT,
  );
});

// ---------------------------------------------------------------------------
// 7. Synthetic fake-bridge keyed lookups + malformed content row negatives
// ---------------------------------------------------------------------------

function fakeBridge(overrides = {}) {
  const nodeCount = overrides.nodeCount === undefined ? 3 : overrides.nodeCount;
  const bridge = {
    abiVersion: 1,
    resolve() {},
    createSession() {
      let disposed = false;
      return {
        registerRules() {},
        setTree() {},
        resolve() {},
        readOutputs() {
          if (overrides.readOutputs) return overrides.readOutputs();
          const records = [];
          for (let i = 0; i < nodeCount; i += 1) {
            const row = new Uint32Array(128);
            row[0] = 1;
            records.push(row);
          }
          return {
            status: 0,
            rulesStatus: 0,
            treeStatus: 0,
            abiVersion: 1,
            nodeCount,
            recomputedCount: 1,
            records,
            errors: new Array(nodeCount).fill(0),
            nodeErrors: [],
            errorCount: 0,
            ok: true,
            sideBytes: new Uint8Array(0),
            sideTables: emptySideTables(),
            sideRowCounts: new Array(12).fill(0),
            contentRows: overrides.contentRows,
            contentTable: overrides.contentTable,
          };
        },
        dispose() { disposed = true; },
        get disposed() { return disposed; },
        get handle() { return disposed ? 0 : 1; },
      };
    },
  };
  if (overrides.contentInfoAvailable !== undefined) {
    Object.defineProperty(bridge, 'contentInfoAvailable', {
      enumerable: true,
      get: () => overrides.contentInfoAvailable,
    });
  }
  return bridge;
}

function emptySideTables() {
  const tables = {};
  for (const kind of [
    'gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters',
    'backgroundLayers', 'gridTracks', 'animations', 'textExtras', 'tableStyles', 'images',
  ]) tables[kind] = [];
  tables.resources = [];
  tables.fontFamilies = [];
  tables.keyframes = [];
  tables.properties = [];
  return tables;
}

test('M264 synthetic content rows are keyed by node and pseudo; malformed rows fail closed', () => {
  const rules = [{ selector: '.a::before', declarations: { content: '"K"', color: '#112233' } }];
  const rulesBytes = apr1FromRules(rules);
  const node = el('div', { className: 'a' });
  const root = doc([node]);
  const viewport = { width: 100, height: 100 };
  const elementRows = [
    null,
    { kind: 'string', raw: '"A"', text: 'A', unsupported: [] },
    { kind: 'string', raw: '"P"', text: 'P', unsupported: [] },
  ];

  const keyed = createStyleKernelResolver({
    bridge: fakeBridge({ contentInfoAvailable: true, contentRows: elementRows }),
    precompiledRules: rulesBytes,
  });
  const out = keyed.resolveTree(root, { viewport });
  assert.deepEqual(out.contentRows, elementRows);
  assert.deepEqual(keyed.getContentInfo(node), elementRows[1], 'element row keyed by node');
  assert.deepEqual(keyed.getContentInfo(node, '::before'), elementRows[2], 'pseudo row keyed by node + pseudo');
  assert.deepEqual(keyed.getPseudoContent(node, '::before', { viewport }), elementRows[2]);
  assert.equal(keyed.getContentInfo(node, '::after'), null, 'unknown pseudo -> null');
  assert.equal(keyed.getPseudoContent(node, '::after', { viewport }), null);
  assert.equal(keyed.getContentInfo({ tagName: '#TEXT' }), null, 'non-element node -> null');
  // contentTable-only bridge output is accepted too.
  const viaTable = createStyleKernelResolver({
    bridge: fakeBridge({ contentInfoAvailable: true, contentTable: { rows: elementRows } }),
    precompiledRules: rulesBytes,
  });
  assert.deepEqual(viaTable.resolveTree(root, { viewport }).contentRows, elementRows);

  // Unknown availability (no getter): rows discovered from the snapshot; a
  // bridge without content rows keeps the delegate path.
  const calls = [];
  const delegate = (n, pseudo) => {
    calls.push([n, pseudo]);
    return { kind: 'string', raw: '"D"', text: 'D', unsupported: [] };
  };
  const unknownWithRows = createStyleKernelResolver({
    bridge: fakeBridge({ contentRows: elementRows }),
    precompiledRules: rulesBytes,
    contentDelegate: delegate,
  });
  assert.deepEqual(unknownWithRows.getPseudoContent(node, '::before', { viewport }), elementRows[2]);
  assert.equal(calls.length, 0);
  const unknownWithoutRows = createStyleKernelResolver({
    bridge: fakeBridge(),
    precompiledRules: rulesBytes,
    contentDelegate: delegate,
  });
  assert.deepEqual(unknownWithoutRows.getPseudoContent(node, '::before', { viewport }), {
    kind: 'string', raw: '"D"', text: 'D', unsupported: [],
  });
  assert.equal(calls.length, 1);
  assert.equal(unknownWithoutRows.getContentInfo(node), undefined);

  const expectResolveFailed = (bridge, label) => {
    const facade = createStyleKernelResolver({ bridge, precompiledRules: rulesBytes });
    assert.throws(
      () => facade.resolveTree(root, { viewport }),
      (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
      label,
    );
  };
  expectResolveFailed(
    fakeBridge({ contentInfoAvailable: true, contentRows: elementRows.slice(0, 2) }),
    'content row count mismatch',
  );
  expectResolveFailed(
    fakeBridge({ contentInfoAvailable: true, contentRows: [null, { kind: 'string' }, elementRows[2]] }),
    'malformed content row shape',
  );
  expectResolveFailed(
    fakeBridge({ contentInfoAvailable: true }),
    'advertised content-info but no SCT1 rows',
  );
  expectResolveFailed(
    fakeBridge({ contentInfoAvailable: false, contentRows: elementRows }),
    'content rows returned without advertised exports',
  );
  expectResolveFailed(
    fakeBridge({ contentInfoAvailable: true, contentTable: { rows: 'nope' } }),
    'malformed content table',
  );
});

// ---------------------------------------------------------------------------
// 8. Malformed SCT1 through the adapter path fails closed with typed errors
// ---------------------------------------------------------------------------

function makeContentExportsWrapper(baseExports, spec) {
  const wrapper = {};
  for (const key of Object.keys(baseExports)) wrapper[key] = baseExports[key];
  const memory = baseExports.memory;
  const bytes = spec.bytes || new Uint8Array(0);
  let stagedPtr = 0;
  const stage = () => {
    if (stagedPtr === 0) {
      memory.grow(1);
      const buffer = memory.buffer;
      stagedPtr = buffer.byteLength - bytes.length - 8;
      if (bytes.length > 0) new Uint8Array(buffer, stagedPtr, bytes.length).set(bytes);
    }
    return stagedPtr;
  };
  const valueOr = (value, fallback) => (value === undefined ? fallback() : (typeof value === 'function' ? value(stage) : value));
  wrapper.air_style_content_count = () => valueOr(spec.count, () => 0);
  wrapper.air_style_content_ptr = () => valueOr(spec.ptr, stage);
  wrapper.air_style_content_len = () => valueOr(spec.len, () => bytes.length);
  return wrapper;
}

function makeSct1Rows(rows) {
  // Minimal SCT1 encoder for the rows used below (kind 0 absent, kind 1 string).
  const pool = [];
  const intern = (value) => {
    if (value === '') return 0;
    const at = pool.indexOf(value);
    if (at >= 0) return at + 1;
    pool.push(value);
    return pool.length;
  };
  const records = rows.map((row) => {
    if (row === null) return [0, 0, 0, 0];
    return [1, intern(row.raw), intern(row.text), 0];
  });
  const enc = pool.map((value) => new TextEncoder().encode(value));
  const poolBytes = enc.reduce((sum, b) => sum + 4 + b.length, 0);
  const out = new Uint8Array(24 + poolBytes + records.length * 16);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 4; i += 1) out[i] = 'SCT1'.charCodeAt(i);
  dv.setUint32(4, 1, true);
  dv.setUint32(8, records.length, true);
  dv.setUint32(12, pool.length, true);
  dv.setUint32(16, poolBytes, true);
  dv.setUint32(20, 0, true);
  let offset = 24;
  for (const bytes of enc) {
    dv.setUint32(offset, bytes.length, true);
    offset += 4;
    out.set(bytes, offset);
    offset += bytes.length;
  }
  for (const rec of records) {
    for (const word of rec) {
      dv.setUint32(offset, word, true);
      offset += 4;
    }
  }
  return out;
}

test('M264 malformed SCT1 through an injected content-info binding fails closed', async () => {
  const rules = [{ selector: '.a::before', declarations: { content: '"X"' } }];
  const rulesBytes = apr1FromRules(rules);
  const node = el('div', { className: 'a' });
  const root = doc([node]);
  const viewport = { width: 100, height: 100 };
  const baseExports = coreStyleAdapterExports();

  const facades = () => {
    const good = makeSct1Rows([null, null, { raw: '"X"', text: 'X' }]);
    return {
      good,
      badBytes: makeContentExportsWrapper(baseExports, { bytes: new Uint8Array([1, 2, 3, 4]), count: 0 }),
      countMismatch: makeContentExportsWrapper(baseExports, { bytes: good, count: 2 }),
      ptrZero: makeContentExportsWrapper(baseExports, { bytes: good, count: 3, ptr: 0 }),
      rowCountMismatch: makeContentExportsWrapper(baseExports, {
        bytes: makeSct1Rows([null, { raw: '"X"', text: 'X' }]),
        count: 2,
      }),
    };
  };
  const { good, badBytes, countMismatch, ptrZero, rowCountMismatch } = facades();
  const make = (wrapper) => createStyleKernelResolver({
    exports: wrapper,
    memory: wrapper.memory,
    precompiledRules: rulesBytes,
  });
  const expectFailed = (wrapper, check, label) => {
    const facade = make(wrapper);
    assert.throws(
      () => facade.resolveTree(root, { viewport }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED
        && check(err),
      label,
    );
  };
  expectFailed(
    badBytes,
    (err) => err.details.underlyingCode === STYLE_KERNEL_ERROR.SCT1_INVALID,
    'malformed SCT1 bytes',
  );
  expectFailed(
    countMismatch,
    (err) => err.details.underlyingCode === STYLE_KERNEL_ERROR.ABI_VIOLATION,
    'content_count vs SCT1 header mismatch',
  );
  expectFailed(
    ptrZero,
    (err) => err.details.underlyingCode === STYLE_KERNEL_ERROR.ABI_VIOLATION,
    'content_ptr 0 with non-empty bytes',
  );
  expectFailed(
    rowCountMismatch,
    (err) => err.details.underlyingCode === undefined && err.details.contentRows === 2,
    'SCT1 rows vs air_style_node_count mismatch',
  );

  // Sanity: the good wrapper resolves with matching content rows.
  const ok = make(makeContentExportsWrapper(baseExports, { bytes: good, count: 3 }));
  const out = ok.resolveTree(root, { viewport });
  assert.equal(out.contentRows.length, 3);
  assert.deepEqual(out.contentRows[2], { kind: 'string', raw: '"X"', text: 'X', unsupported: [] });
});
