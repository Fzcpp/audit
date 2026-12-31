/**
 * M250 style-kernel resolver facade parity: rows + decoded UST1 side tables
 * against the JS `StyleResolver` + rev1 emitter across the documented corpora
 * (gridTracks, env safe-area, media/pseudo context, pseudo-elements, table
 * styles, shadows/backgroundLayers/transforms/animations, production VNode
 * shapes) plus the stage-1 dirty-diff / getter surface and the unified-core
 * binding path.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createStyleKernelResolver, createStyleKernelResolverAsync, isStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules, decodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { BASE_HIDE_RULES } from '../../src/air-assembly/css-text.mjs';
import {
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { STYLE_V2_ENUM, STYLE_V2_SIDE_REF, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el, textNode } from './helpers.mjs';
import { CORPUS_RULES, buildCorpus, VIEWPORT as CORPUS_VIEWPORT } from '../air-style-kernel/corpus.mjs';
import { applyGapWords } from '../air-style-kernel/gap-oracle.mjs';
import { computeCssTransformMatrix } from '../../src/air-contracts/transform-parse.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));
const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url));

// The VNode style proxy and layout-options text getters are kernel-only, so
// bind inline + value core providers from the dist-v5 unified core for this
// suite (restoring any prior providers afterwards).
const unifiedCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
);
const unifiedCoreBinding = { exports: unifiedCoreInstance.exports, memory: unifiedCoreInstance.exports.memory };
const initialInlineProvider = getInlineCoreAdapterProvider();
const initialValueProvider = getValueCoreAdapterProvider();
before(() => {
  setInlineCoreAdapterProvider(createInlineCoreAdapter(unifiedCoreBinding));
  setValueCoreAdapterProvider(createValueCoreAdapter(unifiedCoreBinding));
});
after(() => {
  setInlineCoreAdapterProvider(initialInlineProvider);
  setValueCoreAdapterProvider(initialValueProvider);
});

let cachedWasmBytes = null;
function wasmBytes() {
  if (cachedWasmBytes === null) cachedWasmBytes = new Uint8Array(readFileSync(WASM_PATH));
  return cachedWasmBytes;
}

function apr1FromRules(rules) {
  const tableRules = rules.map((rule, index) => {
    const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
    const declarations = Array.isArray(rule.declarations)
      ? rule.declarations.map((decl) => ({
        prop: decl.prop,
        value: String(decl.value),
        important: decl.important === true,
      }))
      : Object.entries(rule.declarations).map(([prop, value]) => ({ prop, value: String(value), important: false }));
    return {
      selector: ast,
      declarations,
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: rule.order === undefined ? index : rule.order,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules });
}

function makeFacade(rules, options = {}) {
  const rulesBytes = apr1FromRules(rules);
  return createStyleKernelResolver({
    wasmBytes: wasmBytes(),
    precompiledRules: rulesBytes,
    ...options,
  });
}

function jsResolverFor(rulesBytes, options = {}) {
  const decoded = decodePrecompiledRules(rulesBytes);
  const resolver = new StyleResolver({
    defaultFontSize: options.defaultFontSize === undefined ? 16 : options.defaultFontSize,
    uaDefaults: options.uaDefaults !== false,
  });
  const base = options.includeBaseHideRules === false
    ? []
    : BASE_HIDE_RULES.map((rule) => ({
      selector: rule.selector,
      declarations: rule.declarations.map((decl) => ({ ...decl })),
      media: rule.media === null ? null : rule.media,
      order: rule.order,
    }));
  resolver.setRules([...base, ...decoded.rules]);
  return resolver;
}

function resolveOptionsOf(options) {
  const out = {};
  for (const key of ['viewport', 'env', 'media', 'pseudoStates']) {
    if (options[key] !== undefined) out[key] = options[key];
  }
  return out;
}

function collectElements(root) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const isElement = node.nodeType === 1
      || (typeof node.tagName === 'string' && node.tagName.length > 0 && node.tagName[0] !== '#');
    if (isElement) out.push(node);
    for (const child of node.childNodes || []) visit(child);
  };
  visit(root);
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

function expectedSideTables(tables) {
  const interner = getStyleRecordV2Interner(tables);
  const out = {
    ...tables,
    resources: [...interner.resources.keys()],
    fontFamilies: [...interner.fontFamilies.keys()],
    keyframes: [...interner.keyframes.keys()],
    properties: [...interner.properties.keys()],
  };
  const gridLineNames = [...interner.gridLineNames.keys()];
  if (gridLineNames.length > 0) out.gridLineNames = gridLineNames;
  return f32RoundDeep(out);
}

// COREB2: the unified core carries the spec-correct skewY shear matrix
// (CSS Transforms 1: skewY(a) = matrix(1, tan(a), 0, 1, 0, 0)). The JS
// resolver's inline transform parser still emits the legacy identity matrix
// for skewY (owned outside this mission), so the JS oracle's transform rows
// are re-derived through the canonical `transform-parse.mjs` parser before
// the side-table parity comparison.
function applySpecTransformOracle(resolver, elements, tables, viewport) {
  const rows = tables.transforms || [];
  for (const node of elements) {
    const raw = resolver.getStyleRecordV2(node);
    if (!raw) continue;
    const ref = raw[STYLE_V2_SIDE_REF.transformTableId];
    if (!ref) continue;
    const effective = jsEffectiveOf(resolver, node);
    const css = effective ? effective.get('transform') : null;
    if (typeof css !== 'string') continue;
    const spec = computeCssTransformMatrix(css, { viewport, fontSize: 16, rootFontSize: 16 });
    if (!Array.isArray(spec) || spec.length !== 6) continue;
    const row = rows[ref - 1];
    const current = Array.isArray(row) ? row : (row && Array.isArray(row.matrix) ? row.matrix : null);
    if (!current || current.length !== 6) continue;
    if (current.every((value, index) => Math.fround(value) === Math.fround(spec[index]))) continue;
    rows[ref - 1] = Array.isArray(row) ? spec.slice() : { ...row, matrix: spec.slice() };
  }
}

function jsEffectiveOf(resolver, node, pseudoElement) {
  const entry = typeof resolver._lookupSideEntry === 'function'
    ? resolver._lookupSideEntry(node, pseudoElement)
    : null;
  return entry && entry.effective && typeof entry.effective.get === 'function' ? entry.effective : null;
}

// M272: the kernel fills the StyleRecord v2 gap words (order 65/66,
// align-content 70, aspect-ratio 73/74, vertical-align keyword 85) from its
// computed effective declarations while the JS emitter leaves them unset; the
// JS expected row overlays the JS layout-bridge gap oracle (gap-oracle.mjs)
// derived from the JS resolver effective map, mirroring the kernel parity
// suite. Every other word stays an exact JS-emitter parity assertion.
function jsV2Row(resolver, node, options, context, pseudoElement) {
  const words = emitStyleRecordV2ForNode(resolver, node, pseudoElement === undefined
    ? { ...options, context }
    : { ...options, pseudoElement, context });
  if (words) applyGapWords(words, jsEffectiveOf(resolver, node, pseudoElement));
  return words;
}

function jsResolvedRow(resolver, node, pseudoElement) {
  const raw = resolver.getStyleRecordV2(node, pseudoElement);
  if (!raw) return null;
  const words = Uint32Array.from(raw);
  applyGapWords(words, jsEffectiveOf(resolver, node, pseudoElement));
  return words;
}

function assertParity(facade, rulesBytes, root, options, label) {
  const resolveOptions = resolveOptionsOf(options);
  const jsResolver = jsResolverFor(rulesBytes, options);
  jsResolver.resolveTree(root, resolveOptions);
  const viewport = resolveOptions.viewport && typeof resolveOptions.viewport === 'object'
    ? resolveOptions.viewport
    : { width: 0, height: 0 };
  const context = createStyleRecordV2EmitContext({ viewport });
  const elements = collectElements(root);
  const result = facade.resolveTree(root, resolveOptions);
  assert.equal(result.stylesV2.size, elements.length, `${label}: stylesV2 covers every element`);
  for (const node of elements) {
    const jsRow = jsV2Row(jsResolver, node, resolveOptions, context);
    const facadeRow = result.stylesV2.get(node);
    assert.ok(facadeRow instanceof Uint32Array, `${label}: facade row for ${describeNode(node)}`);
    assert.ok(jsRow instanceof Uint32Array, `${label}: JS row for ${describeNode(node)}`);
    assert.deepEqual(Array.from(facadeRow), Array.from(jsRow), `${label}: 128-word rev1 row mismatch for ${describeNode(node)}`);
    assert.deepEqual(Array.from(facade.getStyleRecordV2(node)), Array.from(jsRow), `${label}: getStyleRecordV2 for ${describeNode(node)}`);
  }
  for (const node of elements) {
    for (const pseudo of facade.pseudoElementNames) {
      const jsRow = jsV2Row(jsResolver, node, resolveOptions, context, pseudo);
      const facadeRow = facade.getStyleRecordV2(node, pseudo);
      if (jsRow === null) {
        assert.equal(facadeRow, null, `${label}: unmatched pseudo ${pseudo} for ${describeNode(node)} must be null`);
      } else {
        assert.ok(facadeRow instanceof Uint32Array, `${label}: facade pseudo row ${pseudo} for ${describeNode(node)}`);
        assert.deepEqual(Array.from(facadeRow), Array.from(jsRow), `${label}: pseudo row ${pseudo} mismatch for ${describeNode(node)}`);
      }
    }
  }
  applySpecTransformOracle(jsResolver, elements, context.tables, viewport);
  assert.deepEqual(
    result.sideTablesV2,
    expectedSideTables(context.tables),
    `${label}: decoded UST1 side tables + pools`,
  );  assert.equal(result.styles, null, `${label}: v1 80-word records are not produced`);
  assert.equal(result.sideTables, null, `${label}: v1 side tables are not produced`);
  assert.equal(facade.getStyleRecordV2SideTables(), result.sideTablesV2, `${label}: side tables accessor matches result`);
  return { result, jsResolver, elements };
}

function describeNode(node) {
  const cls = node.className ? `.${String(node.className).split(/\s+/).join('.')}` : '';
  return `<${String(node.tagName || '?').toLowerCase()}${cls}${node.id ? `#${node.id}` : ''}>`;
}

// ---------------------------------------------------------------------------
// 1. Full corpus parity (rows + side tables) + dirty-diff semantics
// ---------------------------------------------------------------------------

// M272 kernel gap closure: the standalone kernel now fills the StyleRecord v2
// gap words (order 65/66, align-content 70, aspect-ratio 73/74, vertical-align
// keyword 85) from its computed effective declarations and follows the M255
// word-119 images policy. The JS emitter leaves those gap words unset, so
// assertParity overlays the JS layout-bridge gap oracle (gap-oracle.mjs) on
// the expected JS rows; the remaining words and the UST1 side tables stay
// exact-parity assertions.
test('M250 corpus parity: 128-word rev1 rows + UST1 side tables match the JS resolver/emitter', () => {
  const rulesBytes = apr1FromRules(CORPUS_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  assert.equal(isStyleKernelResolver(facade), true);
  assert.equal(facade.mode, 'standalone-kernel');
  assert.equal(facade.rules.ruleCount, CORPUS_RULES.length + 1);
  assert.equal(facade.rules.appendedRuleCount, 1);
  const { root } = buildCorpus();
  const pseudoStates = (node) => node.__pseudoStates || [];
  const { result, elements } = assertParity(
    facade,
    rulesBytes,
    root,
    { viewport: CORPUS_VIEWPORT, pseudoStates },
    'corpus',
  );
  assert.equal(result.nodeErrors.length, 0);
  assert.equal(result.recomputedCount, elements.length, 'first resolve reports every element recomputed');
  assert.equal(result.cacheHitCount, 0);
  assert.equal(result.recomputedNodes.length, result.recomputedCount);
  assert.equal(result.kernelRecomputedCount, elements.length);

  // Unchanged re-resolve: row diff yields zero recomputed nodes (all cache hits).
  const again = facade.resolveTree(root, { viewport: CORPUS_VIEWPORT, pseudoStates });
  assert.equal(again.recomputedCount, 0);
  assert.equal(again.recomputedNodes.length, 0);
  assert.equal(again.cacheHitCount, elements.length);
  assert.equal(facade.stats.recomputedCount, elements.length);
  assert.equal(facade.stats.cacheHitCount, elements.length);

  // A context change that alters no row still reports honest row-diff results;
  // a viewport change that alters rows recomputes exactly those nodes.
  const narrow = facade.resolveTree(root, { viewport: { width: 500, height: 400 }, pseudoStates });
  assert.equal(narrow.recomputedCount, narrow.recomputedNodes.length);
  assert.ok(narrow.recomputedCount > 0, 'viewport change must recompute changed rows');
  assert.ok(narrow.recomputedCount < elements.length, 'row diff must not mark every row recomputed');
});

test('M250 BASE_HIDE_RULES merge: non-rendered elements are hidden and the merge is opt-outable', () => {
  const rules = [{ selector: '.x', declarations: { color: '#112233' } }];
  const rulesBytes = apr1FromRules(rules);
  const root = doc([
    el('div', { className: 'x', children: [el('style', { textContent: 'div{}' })] }),
    el('head', { children: [el('meta')] }),
  ]);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const { jsResolver } = assertParity(facade, rulesBytes, root, { viewport: CORPUS_VIEWPORT }, 'base-hide');
  const styleNode = collectElements(root).find((node) => node.tagName === 'STYLE');
  const styleRow = facade.getStyleRecordV2(styleNode);
  const jsStyleRow = jsResolvedRow(jsResolver, styleNode);
  assert.deepEqual(Array.from(styleRow), Array.from(jsStyleRow));
  assert.equal(decodeStyleRecordV2Fields(styleRow, facade.getStyleRecordV2SideTables()).enums.display, 1, 'style element display: none');

  const withoutBase = createStyleKernelResolver({
    wasmBytes: wasmBytes(),
    precompiledRules: rulesBytes,
    includeBaseHideRules: false,
  });
  withoutBase.resolveTree(root, { viewport: CORPUS_VIEWPORT });
  const bareRow = withoutBase.getStyleRecordV2(styleNode);
  assert.notDeepEqual(Array.from(bareRow), Array.from(styleRow), 'base-hide rule must be the reason display flips to none');
  assert.equal(withoutBase.rules.appendedRuleCount, 0);
});

// ---------------------------------------------------------------------------
// 2. gridTracks + env safe-area parity
// ---------------------------------------------------------------------------

const GRID_RULES = [
  { selector: '.g-cols', declarations: { display: 'grid', 'grid-template-columns': '1fr 1fr' } },
  { selector: '.g-rows', declarations: { display: 'grid', 'grid-template-rows': '1fr 2fr' } },
  {
    selector: '.g-both',
    declarations: { display: 'grid', 'grid-template-columns': '100px 1fr', 'grid-template-rows': '50px auto' },
  },
  { selector: '.g-af', declarations: { display: 'grid', 'grid-template-columns': '1fr', 'grid-auto-flow': 'column dense' } },
  {
    selector: '.g-lines',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr',
      'grid-column-start': 'header',
      'grid-column-end': 'span 2 header',
      'grid-row-start': '2',
      'grid-row-end': 'span 3',
    },
  },
  {
    selector: '.g-names',
    declarations: {
      display: 'grid',
      'grid-template-columns': '[col-a] 1fr [col-b] 2fr [col-c]',
      'grid-template-rows': '[row-a] 10px [row-b]',
      'grid-column-start': 'main',
      'grid-row-end': 'span row-a',
    },
  },
  {
    selector: '.g-repeat',
    declarations: { display: 'grid', 'grid-template-columns': 'repeat(2, 10px 20px) repeat(auto-fill, minmax(40px, 1fr))' },
  },
  {
    selector: '.g-calc',
    declarations: { display: 'grid', 'grid-template-columns': 'calc(10% + 2px) calc(10px + 5px) 2em' },
  },
  {
    selector: '.g-env',
    declarations: { display: 'grid', 'grid-template-columns': 'calc(10px + env(safe-area-inset-left)) 1fr' },
  },
  { selector: '.env-pad', declarations: { 'padding-left': 'calc(10px + env(safe-area-inset-left))' } },
  { selector: '.env-fallback', declarations: { 'padding-left': 'env(unknown-var, 12px)' } },
  { selector: '.env-var', declarations: { '--pad': 'env(unknown-var, 12px)', 'padding-left': 'var(--pad)' } },
];

test('M250 gridTracks + env safe-area parity with live safe-area insets', () => {
  const rulesBytes = apr1FromRules(GRID_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const nodes = GRID_RULES.map((rule) => el('div', { className: rule.selector.slice(1) }));
  const root = doc(nodes);
  const insets = { top: 47, right: 5, bottom: 34, left: 2 };
  const { result } = assertParity(
    facade,
    rulesBytes,
    root,
    { viewport: { width: 1000, height: 800, safeAreaInsets: insets } },
    'grid/env',
  );
  const tables = result.sideTablesV2;
  assert.ok(tables.gridTracks.length > 0, 'gridTracks rows emitted');
  assert.ok(tables.gridLineNames.length > 0, 'fifth UST1 pool gridLineNames emitted');
  const envNode = nodes[GRID_RULES.findIndex((rule) => rule.selector === '.env-pad')];
  const envRow = facade.getStyleRecordV2(envNode);
  const envFields = decodeStyleRecordV2Fields(envRow, tables);
  assert.equal(envFields.lengths.paddingLeft.value, 12, 'env(safe-area-inset-left)=2 + 10px resolves');
  // Live insets flow from the resolver viewport: dropping them changes the row.
  const stable = facade.resolveTree(root, { viewport: { width: 1000, height: 800, safeAreaInsets: insets } });
  assert.deepEqual(Array.from(stable.stylesV2.get(envNode)), Array.from(envRow), 'same insets re-resolve is stable');
  const noInsets = facade.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  assert.notDeepEqual(Array.from(noInsets.stylesV2.get(envNode)), Array.from(envRow), 'changing safe-area insets must change the resolved row');
});

// ---------------------------------------------------------------------------
// 3. media + pseudo-state context parity
// ---------------------------------------------------------------------------

const MEDIA_STATE_RULES = [
  { selector: '.m-pointer', media: '(pointer: coarse)', declarations: { color: '#ff0000' } },
  { selector: '.m-hover-none', media: '(hover: none)', declarations: { color: '#00ff00' } },
  { selector: '.m-aspect', media: '(min-aspect-ratio: 16/9)', declarations: { color: '#0000ff' } },
  { selector: '.m-reduce', media: '(prefers-reduced-motion: reduce)', declarations: { display: 'none' } },
  { selector: '.m-width', media: { minWidth: 800 }, declarations: { opacity: '0.5' } },
  { selector: '.st:hover', declarations: { color: '#123456' } },
  { selector: '.st:focus', declarations: { opacity: '0.25' } },
  { selector: '.st:checked', declarations: { 'border-top-width': '3px' } },
  { selector: '.st:disabled', declarations: { opacity: '0.4' } },
  { selector: '.st:enabled', declarations: { 'border-left-width': '2px' } },
  { selector: 'input:disabled', declarations: { color: '#111111' } },
];

test('M250 media/pseudo-state context parity across default, mobile and duck-typed sources', () => {
  const rulesBytes = apr1FromRules(MEDIA_STATE_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const classes = ['m-pointer', 'm-hover-none', 'm-aspect', 'm-reduce', 'm-width'];
  const nodes = classes.map((cls) => el('div', { className: cls }));
  const stateNode = el('div', { className: 'st' });
  stateNode.__pseudoStates = ['hover', 'focus'];
  const checked = el('input', { className: 'st', checked: true });
  const disabled = el('button', { className: 'st', disabled: true });
  const root = doc([...nodes, stateNode, checked, disabled]);

  const helperPseudoStates = (node) => node.__pseudoStates || [];
  // Default desktop context (fine / hover / 1000x800 < 16:9).
  const desktop = assertParity(facade, rulesBytes, root, { viewport: { width: 1000, height: 800 }, pseudoStates: helperPseudoStates }, 'media desktop');
  assert.equal(decodeStyleRecordV2Fields(desktop.result.stylesV2.get(nodes[0]), desktop.result.sideTablesV2).paint.color[0], 0, 'pointer:coarse rule inactive on desktop');

  // Mobile media context through viewport fields.
  const mobileViewport = {
    width: 390,
    height: 844,
    pointer: 'coarse',
    hover: 'none',
    prefersReducedMotion: 'reduce',
    aspectRatio: '9/19.5',
  };
  const mobile = assertParity(facade, rulesBytes, root, { viewport: mobileViewport, pseudoStates: helperPseudoStates }, 'media mobile viewport');
  const pointerFields = decodeStyleRecordV2Fields(mobile.result.stylesV2.get(nodes[0]), mobile.result.sideTablesV2);
  assert.equal(pointerFields.paint.color[0], 1, 'pointer:coarse rule active on mobile');
  const reduceFields = decodeStyleRecordV2Fields(mobile.result.stylesV2.get(nodes[3]), mobile.result.sideTablesV2);
  assert.equal(reduceFields.enums.display, 1, 'prefers-reduced-motion:reduce hides .m-reduce');

  // Same media context through resolver env/media duck-types.
  const duck = assertParity(
    facade,
    rulesBytes,
    root,
    {
      viewport: { width: 390, height: 844 },
      env: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce' },
      media: { aspectRatio: '9/19.5' },
      pseudoStates: helperPseudoStates,
    },
    'media duck-types',
  );
  assert.deepEqual(
    Array.from(duck.result.stylesV2.get(nodes[0])),
    Array.from(mobile.result.stylesV2.get(nodes[0])),
    'env/media duck-types encode the same media block as viewport fields',
  );

  // Explicit pseudoStates source override (function form) matches JS.
  assertParity(
    facade,
    rulesBytes,
    root,
    { viewport: { width: 1000, height: 800 }, pseudoStates: (node) => (node.className === 'st' ? ['hover', 'disabled'] : []) },
    'media pseudoStates function',
  );
  // Global pseudoStates array applies to every node.
  assertParity(
    facade,
    rulesBytes,
    root,
    { viewport: { width: 1000, height: 800 }, pseudoStates: ['hover'] },
    'media pseudoStates global',
  );

  // Aspect-ratio feature fires on a wide viewport.
  const wide = assertParity(facade, rulesBytes, root, { viewport: { width: 1600, height: 800 }, pseudoStates: helperPseudoStates }, 'media wide');
  const aspectFields = decodeStyleRecordV2Fields(wide.result.stylesV2.get(nodes[2]), wide.result.sideTablesV2);
  assert.equal(aspectFields.paint.color[2], 1, 'min-aspect-ratio: 16/9 matches a 2:1 viewport');
});

// ---------------------------------------------------------------------------
// 4. pseudo-elements (KIND_PSEUDO rows) parity
// ---------------------------------------------------------------------------

const PSEUDO_RULES = [
  { selector: 'div::before', declarations: { content: '"x"', color: '#ff0000', display: 'block' } },
  { selector: 'div::after', declarations: { content: 'none', color: '#00ff00' } },
  { selector: '.card:hover::before', declarations: { color: '#0000ff' } },
  { selector: '.nomatch::before', declarations: { color: '#abcdef' } },
];

test('M250 pseudo-element rows: resolvePseudo/getPseudoRules match JS and unmatched pseudos return null', () => {
  const rulesBytes = apr1FromRules(PSEUDO_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  assert.deepEqual(facade.pseudoElementNames, ['::before', '::after']);
  assert.deepEqual(facade.getPseudoRules().map((rule) => rule.pseudoElement), ['::before', '::after']);
  assert.deepEqual(facade.getPseudoRules(':before').map((rule) => rule.pseudoElement), ['::before']);
  assert.deepEqual(facade.getPseudoRules('::bogus'), []);

  const card = el('div', { className: 'card' });
  card.__pseudoStates = ['hover'];
  const plain = el('div', { className: 'plain' });
  const span = el('span', { className: 'nomatch' });
  const root = doc([card, plain, span]);
  const viewport = { width: 1000, height: 800 };
  const pseudoStates = (node) => node.__pseudoStates || [];
  const options = { viewport, pseudoStates };

  const { result, jsResolver } = assertParity(facade, rulesBytes, root, options, 'pseudo');
  assert.equal(result.stylesV2.size, 3, 'pseudo rows are not in stylesV2');

  const pairs = [
    [card, '::before', true],
    [card, '::after', true],
    [card, ':before', true],
    [plain, '::before', true],
    [plain, '::after', true],
    [span, '::before', true],
    [span, '::after', false],
  ];
  for (const [node, pseudo, expectRow] of pairs) {
    const facadeRow = facade.resolvePseudo(node, pseudo, options);
    const jsRow = jsResolver.resolvePseudo(node, pseudo, options);
    if (!expectRow) {
      assert.equal(jsRow, null, `JS resolvePseudo(${pseudo}) null for ${describeNode(node)}`);
      assert.equal(facadeRow, null, `facade resolvePseudo(${pseudo}) null for ${describeNode(node)}`);
      assert.equal(facade.getStyleRecordV2(node, pseudo), null);
      assert.equal(facade.getStyleRecordV2Error(node, pseudo), null);
      continue;
    }
    const jsV2 = jsResolvedRow(jsResolver, node, pseudo);
    assert.ok(facadeRow instanceof Uint32Array, `facade pseudo row for ${describeNode(node)} ${pseudo}`);
    assert.deepEqual(Array.from(facadeRow), Array.from(jsV2), `pseudo row mismatch for ${describeNode(node)} ${pseudo}`);
    assert.deepEqual(Array.from(facade.getStyleRecordV2(node, pseudo)), Array.from(jsV2));
    assert.equal(facade.getStyleRecordV2Error(node, pseudo), null);
  }
  // Hover changes the ::before row (mutation teeth for pseudo-state bits).
  const hoverBefore = facade.resolvePseudo(card, '::before', options);
  const hoverFields = decodeStyleRecordV2Fields(hoverBefore, facade.getStyleRecordV2SideTables());
  assert.equal(hoverFields.paint.color[2], 1, '.card:hover::before color B = 1');
  const noHover = facade.resolvePseudo(card, '::before', { viewport, pseudoStates: () => [] });
  const noHoverFields = decodeStyleRecordV2Fields(noHover, facade.getStyleRecordV2SideTables());
  assert.equal(noHoverFields.paint.color[0], 1, 'without hover div::before color R = 1 wins');
  assert.notDeepEqual(Array.from(hoverBefore), Array.from(noHover), 'hover state changes the pseudo row');
  // Unknown / malformed pseudo names return null.
  assert.equal(facade.resolvePseudo(card, '::bogus', options), null);
  assert.equal(facade.resolvePseudo(card, 'not a pseudo', options), null);
});

// ---------------------------------------------------------------------------
// 5. table styles + shadows/background/transform/animation + getters
// ---------------------------------------------------------------------------

const GETTER_RULES = [
  {
    selector: '.table-a',
    declarations: {
      display: 'table',
      'table-layout': 'fixed',
      'border-collapse': 'collapse',
      'border-spacing': '2px 4px',
      'caption-side': 'bottom',
      'empty-cells': 'hide',
    },
  },
  {
    selector: '.table-b',
    declarations: {
      display: 'table',
      'table-layout': 'auto',
      'border-collapse': 'separate',
      'border-spacing': '3px',
      'caption-side': 'top',
      'empty-cells': 'show',
    },
  },
  { selector: '.flex-px', declarations: { display: 'flex', 'flex-basis': '50px' } },
  { selector: '.flex-pct', declarations: { display: 'flex', 'flex-basis': '25%' } },
  { selector: '.flex-auto', declarations: { display: 'flex', 'flex-basis': 'auto' } },
  { selector: '.flex-content', declarations: { display: 'flex', 'flex-basis': 'content' } },
  { selector: '.flex-ch', declarations: { display: 'flex', 'flex-basis': '3ch' } },
  { selector: '.flex-calc', declarations: { display: 'flex', 'flex-basis': 'calc(10% + 2px)' } },
  { selector: '.flex-em', declarations: { display: 'flex', 'flex-basis': '2em' } },
  { selector: '.overflow-ellipsis', declarations: { 'text-overflow': 'ellipsis' } },
  { selector: '.overflow-clip', declarations: { 'text-overflow': 'clip' } },
  { selector: '.valign-kw', declarations: { 'vertical-align': 'middle' } },
  { selector: '.valign-px', declarations: { 'vertical-align': '2px' } },
  { selector: '.valign-pct', declarations: { 'vertical-align': '-10%' } },
  { selector: '.root-font', declarations: { 'font-size': '20px' } },
  {
    selector: '.rich',
    declarations: {
      'box-shadow': '1px 2px 3px #112233',
      'text-shadow': '0 1px 2px #445566',
      'background-image': 'linear-gradient(90deg, #ff0000, #00ff00), url(a.png)',
      'background-size': 'cover',
      'background-position': 'left 10px top',
      'background-repeat': 'no-repeat',
      transform: 'translate(10%, 20%) rotate(45deg)',
      'transform-origin': '10px 20px',
      animation: 'spin 1s linear infinite',
      'clip-path': 'inset(1px 2px 3px 4px)',
      filter: 'blur(2px)',
      'backdrop-filter': 'grayscale(0.5)',
      'object-fit': 'cover',
      'object-position': '10% 20%',
    },
  },
];

test('M250 getter surface parity: table style, flex-basis, text-overflow, vertical-align, root font size', () => {
  const rulesBytes = apr1FromRules(GETTER_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const nodes = GETTER_RULES.map((rule) => el('div', { className: rule.selector.slice(1) }));
  const root = doc(nodes);
  const viewport = { width: 1000, height: 800 };
  const { jsResolver, result } = assertParity(facade, rulesBytes, root, { viewport }, 'getters');

  const byClass = new Map(nodes.map((node) => [node.className, node]));
  // Table styles: exact parity with the JS resolver record.
  for (const cls of ['table-a', 'table-b']) {
    const node = byClass.get(cls);
    const facadeStyle = facade.getTableStyle(node);
    const jsStyle = jsResolver.getTableStyle(node);
    assert.ok(jsStyle, `JS table style for .${cls}`);
    assert.deepEqual(facadeStyle, jsStyle, `.${cls} getTableStyle parity`);
  }
  assert.equal(facade.getTableStyle(byClass.get('flex-px')), null, 'no table declarations -> null');

  // Flex-basis: shapes match JS buildFlexBasis (px / % / auto / content / ch / em / calc).
  for (const cls of ['flex-px', 'flex-pct', 'flex-auto', 'flex-content', 'flex-ch', 'flex-calc', 'flex-em']) {
    const node = byClass.get(cls);
    const facadeValue = facade.getFlexBasis(node, { viewport });
    const jsValue = jsResolver.getFlexBasis(node, { viewport });
    assert.deepEqual(facadeValue, jsValue, `.${cls} getFlexBasis parity`);
  }
  assert.equal(facade.getFlexBasis(byClass.get('rich')), null, 'no flex-basis -> null');

  // text-overflow: rev1 word 121 matches the JS effective declaration.
  for (const [cls, expected] of [['overflow-ellipsis', 'ellipsis'], ['overflow-clip', 'clip']]) {
    const node = byClass.get(cls);
    assert.equal(facade.getTextOverflow(node), expected, `.${cls} getTextOverflow`);
    const effective = jsResolver._lookupSideEntry(node).effective;
    assert.equal(effective.get('text-overflow'), expected);
  }
  assert.equal(facade.getTextOverflow(byClass.get('rich')), undefined, 'undeclared text-overflow -> undefined');

  // vertical-align: numeric values use rev1 words 122/123, keyword values use
  // the word 85 keyword channel (M272 kernel gap closure: codes mirror
  // STYLE_V2_ENUM.verticalAlign; keyword leaves the rev1 numeric words unset).
  for (const [cls, expected] of [['valign-px', '2px'], ['valign-pct', '-10%']]) {
    const node = byClass.get(cls);
    assert.equal(facade.getVerticalAlign(node), expected, `.${cls} getVerticalAlign`);
    const effective = jsResolver._lookupSideEntry(node).effective;
    assert.equal(effective.get('vertical-align'), expected);
  }
  const valignKw = byClass.get('valign-kw');
  assert.equal(facade.getVerticalAlign(valignKw), 'middle', '.valign-kw getVerticalAlign via word 85 keyword code');
  assert.equal(jsResolver._lookupSideEntry(valignKw).effective.get('vertical-align'), 'middle');
  assert.equal(
    facade.getStyleRecordV2(valignKw)[STYLE_V2_WORD.VERTICAL_ALIGN],
    STYLE_V2_ENUM.verticalAlign.middle,
    '.valign-kw word 85 = middle keyword code',
  );
  assert.equal(facade.getVerticalAlign(valignKw, { viewport }), 'middle', '.valign-kw getVerticalAlign with explicit viewport');
  assert.equal(facade.getVerticalAlign(byClass.get('rich')), undefined, 'undeclared vertical-align -> undefined');

  // Root font size: the root element's computed font-size drives rem.
  const rootFontNode = byClass.get('root-font');
  assert.equal(facade.getRootFontSize(rootFontNode, { viewport }), 20);
  assert.equal(jsResolver.getRootFontSize(rootFontNode, { viewport }), 20);
  const richNode = byClass.get('rich');
  assert.equal(facade.getRootFontSize(richNode, { viewport }), 16, 'root element is the document root without an html wrapper');
  assert.equal(facade.getRootFontSize(richNode, { viewport }), jsResolver.getRootFontSize(richNode, { viewport }));

  // Side-table rows for shadows/backgroundLayers/transforms/animations/clip/
  // filters/images/object-fit are non-empty and exercised by .rich.
  const tables = result.sideTablesV2;
  for (const kind of ['shadows', 'backgroundLayers', 'gradients', 'images', 'transforms', 'animations', 'clipShapes', 'filters', 'backdropFilters', 'textExtras', 'tableStyles']) {
    assert.ok(Array.isArray(tables[kind]) && tables[kind].length > 0, `side table ${kind} exercised`);
  }
  const richRow = facade.getStyleRecordV2(richNode);
  const richFields = decodeStyleRecordV2Fields(richRow, tables);
  assert.ok(richFields.side.shadow, '.rich shadow side row ref resolves');
  assert.ok(richFields.side.backgroundLayers, '.rich backgroundLayers side row ref resolves');
  assert.ok(richFields.side.transform, '.rich transform side row ref resolves');
  assert.ok(richFields.side.animations, '.rich animations side row ref resolves');
  assert.ok(richFields.side.clipShape, '.rich clipShapes side row ref resolves');
});

// ---------------------------------------------------------------------------
// 6. Production VirtualDocument node shapes through the facade
// ---------------------------------------------------------------------------

test('M250 production VNode shapes (VElement/VText/VDocument, Map attrs, style proxy, _pseudo) match the JS resolver', () => {
  const rules = [
    { selector: '.card', declarations: { color: '#112233', 'font-size': '14px', display: 'block' } },
    { selector: 'div.card:hover', declarations: { color: '#ff0000' } },
    { selector: '#hero', declarations: { width: '120px' } },
    { selector: '[data-kind="row"]', declarations: { 'padding-left': '7px' } },
    { selector: 'button:disabled', declarations: { opacity: '0.3' } },
    { selector: 'input:checked', declarations: { 'border-top-width': '4px' } },
    { selector: 'fieldset[disabled] button', declarations: { color: '#00ff00' } },
    { selector: '.inline-style', declarations: { color: '#000000' } },
    { selector: '.card .child', declarations: { 'letter-spacing': '2px' } },
    { selector: '.parent > .child', declarations: { margin: '1px 2px' } },
  ];
  const rulesBytes = apr1FromRules(rules);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });

  const document = createVirtualDocument();
  const card = document.createElement('div');
  card.className = 'card';
  card.id = 'hero';
  card.setAttribute('data-kind', 'row');
  card.setPseudoState('hover', true);
  card.appendChild(document.createTextNode('hello'));
  const child = document.createElement('span');
  child.className = 'child';
  card.appendChild(child);
  const button = document.createElement('button');
  button.disabled = true;
  const fieldset = document.createElement('fieldset');
  fieldset.disabled = true;
  fieldset.appendChild(button);
  const input = document.createElement('input');
  input.checked = true;
  const inlineStyled = document.createElement('div');
  inlineStyled.className = 'inline-style';
  inlineStyled.style.fontSize = '12px';
  inlineStyled.style.setProperty('color', '#abcdef', 'important');
  inlineStyled.style.setProperty('padding-top', '3px');
  document.body.appendChild(card);
  document.body.appendChild(fieldset);
  document.body.appendChild(input);
  document.body.appendChild(inlineStyled);

  const root = document.documentElement;
  const viewport = { width: 800, height: 600 };
  const jsResolver = jsResolverFor(rulesBytes);
  jsResolver.resolveTree(root, { viewport });
  const result = facade.resolveTree(root, { viewport });
  const elements = collectElements(root);
  assert.equal(result.stylesV2.size, elements.length);
  assert.equal(result.nodeErrors.length, 0);
  for (const node of elements) {
    const facadeRow = result.stylesV2.get(node);
    const jsRow = jsResolvedRow(jsResolver, node);
    assert.ok(facadeRow instanceof Uint32Array, `row for ${describeNode(node)}`);
    assert.deepEqual(Array.from(facadeRow), Array.from(jsRow), `VNode row mismatch for ${describeNode(node)}`);
  }
  // Inline !important wins over the author rule; hover state applies.
  const cardFields = decodeStyleRecordV2Fields(facade.getStyleRecordV2(card), result.sideTablesV2);
  assert.equal(cardFields.paint.color[0], 1, 'hover color #ff0000');
  const inlineFields = decodeStyleRecordV2Fields(facade.getStyleRecordV2(inlineStyled), result.sideTablesV2);
  assert.deepEqual(inlineFields.paint.color.map((v) => Math.round(v * 255)), [171, 205, 239, 255]);
  const buttonFields = decodeStyleRecordV2Fields(facade.getStyleRecordV2(button), result.sideTablesV2);
  assert.equal(buttonFields.scalars.opacity.value, Math.fround(0.3), 'button:disabled opacity');
  const inputFields = decodeStyleRecordV2Fields(facade.getStyleRecordV2(input), result.sideTablesV2);
  assert.equal(inputFields.lengths.borderTopWidth.value, 4, 'input:checked border-top-width');
  // Side tables match too (empty pools included).
  assert.deepEqual(result.sideTablesV2, expectedSideTables(jsResolver.getStyleRecordV2SideTables()));

  // resolveNode returns the same 128-word rev1 row; non-elements return null.
  const viaNode = facade.resolveNode(card, { viewport });
  assert.deepEqual(Array.from(viaNode), Array.from(facade.getStyleRecordV2(card)));
  assert.equal(facade.resolveNode(document.createTextNode('x'), { viewport }), null);
  assert.equal(facade.resolveNode(card, { viewport, allowNodeErrors: true }) instanceof Uint32Array, true);
});

// ---------------------------------------------------------------------------
// 7. stage-1 resolveDirty / expandDirty / row diff
// ---------------------------------------------------------------------------

test('M250 resolveDirty = full-tree resolve + row diff producing recomputedNodes', () => {
  const rules = [
    { selector: '.a', declarations: { color: '#111111' } },
    { selector: '.b', declarations: { color: '#222222' } },
    { selector: '.a .child', declarations: { 'letter-spacing': '3px' } },
  ];
  const rulesBytes = apr1FromRules(rules);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const a = el('div', { className: 'a', children: [el('span', { className: 'child' })] });
  const b = el('div', { className: 'b' });
  const root = doc([a, b]);
  const viewport = { width: 1000, height: 800 };
  const first = facade.resolveTree(root, { viewport });
  assert.equal(first.recomputedCount, 3, 'doc/a/child/b elements');

  // Class mutation on `a`: only `a` and its descendant `child` change rows.
  a.className = 'b';
  const dirty = facade.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport });
  assert.equal(dirty.recomputedCount, dirty.recomputedNodes.length);
  assert.deepEqual(new Set(dirty.recomputedNodes), new Set([a, a.childNodes[0]]));
  assert.equal(dirty.cacheHitCount, 1, 'unchanged sibling is a cache hit');
  assert.deepEqual(Array.from(dirty.stylesV2.get(a)), Array.from(facade.getStyleRecordV2(a)));
  // Rows equal a fresh JS resolver full resolve of the mutated tree.
  const jsResolver = jsResolverFor(rulesBytes);
  jsResolver.resolveTree(root, { viewport });
  for (const node of [a, a.childNodes[0], b]) {
    assert.deepEqual(Array.from(facade.getStyleRecordV2(node)), Array.from(jsResolvedRow(jsResolver, node)));
  }
  // Dirty resolve returns the full coherent map (refs point into the new side tables).
  assert.equal(dirty.stylesV2.size, 3);
  assert.equal(dirty.sideTablesV2, facade.getStyleRecordV2SideTables());

  // Identical dirty batch with no mutation: zero recomputed nodes.
  const noop = facade.resolveDirty([{ node: a, mask: DIRTY.CLASS }], { viewport });
  assert.equal(noop.recomputedCount, 0);
  assert.equal(noop.cacheHitCount, 3);

  // expandDirty: stage-1 identity normalization (dedup + mask merge), no fan-out.
  const expanded = facade.expandDirty([
    { node: a, mask: DIRTY.CLASS },
    { node: a, mask: DIRTY.ATTR },
    { node: b },
  ]);
  assert.equal(expanded.length, 2);
  assert.equal(expanded[0].node, a);
  assert.equal(expanded[0].mask, DIRTY.CLASS | DIRTY.ATTR);
  assert.equal(expanded[1].node, b);
  assert.ok(typeof expanded[1].mask === 'number' && expanded[1].mask !== 0);
  assert.deepEqual(facade.expandDirty([]), []);

  // invalidateAll makes the next resolve report every element recomputed.
  facade.invalidateAll();
  const afterInvalidate = facade.resolveTree(root, { viewport });
  assert.equal(afterInvalidate.recomputedCount, 3);
});

// ---------------------------------------------------------------------------
// 8. unified core binding + async loader
// ---------------------------------------------------------------------------

test('M250 getter snapshot reuse by normalized context key', () => {
  const rules = [
    { selector: '.a', declarations: { color: '#112233', 'flex-basis': '10px' } },
    { selector: '.a:hover', declarations: { color: '#445566' } },
  ];
  const facade = makeFacade(rules);
  const node = el('div', { className: 'a' });
  const root = doc([node]);
  const viewport = { width: 1000, height: 800 };
  facade.resolveTree(root, { viewport });
  const rowBefore = facade.getStyleRecordV2(node);
  assert.ok(rowBefore instanceof Uint32Array);
  facade.getTextOverflow(node, { viewport });
  facade.getVerticalAlign(node, { viewport });
  facade.getRootFontSize(node, { viewport });
  facade.getFlexBasis(node, { viewport });
  facade.getTableStyle(node, { viewport });
  assert.equal(facade.getStyleRecordV2(node), rowBefore, 'same normalized context key reuses the resolved snapshot');

  facade.getRootFontSize(node, { viewport: { width: 500, height: 400 } });
  assert.notEqual(facade.getStyleRecordV2(node), rowBefore, 'a changed resolved viewport re-resolves the snapshot');
  const rowAfterViewport = facade.getStyleRecordV2(node);

  // Node-aware pseudo-state sources are opaque and never cache-reused.
  facade.getRootFontSize(node, { viewport: { width: 500, height: 400 }, pseudoStates: () => [] });
  assert.notEqual(facade.getStyleRecordV2(node), rowAfterViewport, 'opaque pseudoStates source re-resolves');
  const rowAfterOpaque = facade.getStyleRecordV2(node);

  // Enumerable global pseudo-state sources are part of the cache key.
  facade.getRootFontSize(node, { viewport: { width: 500, height: 400 }, pseudoStates: ['hover'] });
  const rowAfterHover = facade.getStyleRecordV2(node);
  facade.getRootFontSize(node, { viewport: { width: 500, height: 400 }, pseudoStates: ['hover'] });
  assert.equal(facade.getStyleRecordV2(node), rowAfterHover, 'identical global pseudoStates reuse the snapshot');
  assert.notEqual(rowAfterHover, rowAfterOpaque);
  facade.getRootFontSize(node, { viewport: { width: 500, height: 400 }, pseudoStates: ['focus'] });
  assert.notEqual(facade.getStyleRecordV2(node), rowAfterHover, 'changed global pseudoStates re-resolve');
});

test('M250 kernel binding paths: standalone adapter + async loader + unified core parity', async () => {  const rulesBytes = apr1FromRules([{ selector: '.card', declarations: { color: '#112233', display: 'flex' } }]);
  const root = doc([el('div', { className: 'card' })]);
  const viewport = { width: 1000, height: 800 };

  const standalone = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const standaloneResult = standalone.resolveTree(root, { viewport });
  assert.equal(standalone.report().kernelKind, 'bridge');

  // Injected style exports (adapter path over the committed unified core)
  // resolve the same rows and side tables as the wasm-bytes bridge path.
  const { instance: styleInstance } = await WebAssembly.instantiate(wasmBytes(), {});
  const viaExports = createStyleKernelResolver({
    exports: styleInstance.exports,
    memory: styleInstance.exports.memory,
    precompiledRules: rulesBytes,
  });
  assert.equal(viaExports.mode, 'unified-core');
  assert.equal(viaExports.report().kernelKind, 'adapter');
  const exportsResult = viaExports.resolveTree(root, { viewport });
  assert.deepEqual(
    Array.from(exportsResult.stylesV2.get(root.childNodes[0])),
    Array.from(standaloneResult.stylesV2.get(root.childNodes[0])),
  );
  assert.deepEqual(exportsResult.sideTablesV2, standaloneResult.sideTablesV2);

  // Module source aliases accepted by the style-kernel bridge (`module` /
  // `styleKernelWasmModule`).
  const compiledModule = await WebAssembly.compile(wasmBytes());
  for (const key of ['module', 'styleKernelWasmModule']) {
    const facade = createStyleKernelResolver({ [key]: compiledModule, precompiledRules: rulesBytes });
    assert.equal(facade.report().kernelKind, 'bridge', `${key} resolves through the bridge`);
    const res = facade.resolveTree(root, { viewport });
    assert.deepEqual(
      Array.from(res.stylesV2.get(root.childNodes[0])),
      Array.from(standaloneResult.stylesV2.get(root.childNodes[0])),
      `${key} row parity`,
    );
    assert.deepEqual(res.sideTablesV2, standaloneResult.sideTablesV2, `${key} side-table parity`);
  }

  // Async loader path.
  const asyncFacade = await createStyleKernelResolverAsync({
    loadBytes: async () => wasmBytes(),
    precompiledRules: rulesBytes,
  });
  const asyncResult = asyncFacade.resolveTree(root, { viewport });
  assert.deepEqual(
    Array.from(asyncResult.stylesV2.get(root.childNodes[0])),
    Array.from(standaloneResult.stylesV2.get(root.childNodes[0])),
  );

  // Unified core dist-v5 (ABI 5) accepts the AST1 v2/rev2 probe and resolves
  // identically to the standalone kernel; the `styleCore` alias routes
  // through the same adapter.
  const coreBytes = new Uint8Array(readFileSync(CORE_WASM_PATH));
  const { instance: coreInstance } = await WebAssembly.instantiate(coreBytes, {});
  const coreBinding = { exports: coreInstance.exports, memory: coreInstance.exports.memory };
  for (const [label, options] of [
    ['core', { core: coreBinding }],
    ['styleCore', { styleCore: coreBinding }],
  ]) {
    const coreFacade = createStyleKernelResolver({ ...options, precompiledRules: rulesBytes });
    assert.equal(coreFacade.mode, 'unified-core', `${label} adapter mode`);
    assert.equal(coreFacade.report().kernelKind, 'adapter', `${label} kernel kind`);
    const coreResult = coreFacade.resolveTree(root, { viewport });
    assert.equal(coreResult.nodeErrors.length, 0, `${label} no row errors`);
    assert.deepEqual(
      Array.from(coreResult.stylesV2.get(root.childNodes[0])),
      Array.from(standaloneResult.stylesV2.get(root.childNodes[0])),
      `${label} row parity`,
    );
    assert.deepEqual(coreResult.sideTablesV2, standaloneResult.sideTablesV2, `${label} side-table parity`);
  }
  // A stale kernel artifact whose AST1 decoder predates M248 is rejected by
  // the construction probe (covered with a fake bridge in the negative suite).

  // Unified-core capability validation (STYLE bit missing) fails closed through
  // the shared style-core-adapter before any session exists.
  const noStyleCapExports = { ...styleInstance.exports };
  noStyleCapExports.air_core_abi_version = () => 5;
  noStyleCapExports.air_core_capabilities = () => 2; // LAYOUT only, no STYLE bit
  assert.throws(
    () => createStyleKernelResolver({
      core: { exports: noStyleCapExports, memory: styleInstance.exports.memory },
      precompiledRules: rulesBytes,
    }),
    (err) => err instanceof StyleKernelResolverError
      && err.code === STYLE_KERNEL_RESOLVER_ERROR.KERNEL_REQUIRED
      && err.details.underlyingCode === 'STYLE_CORE_ADAPTER_CAPABILITY_UNSUPPORTED',
  );
});

// ---------------------------------------------------------------------------
// 6. M309 facade getters over existing M272 kernel outputs
// ---------------------------------------------------------------------------

const FACADE_GETTER_RULES = [
  { selector: '.ma', declarations: { margin: '0 auto 1px auto' } },
  {
    selector: '.shadow',
    declarations: {
      'box-shadow': '2px 3px 4px rgba(0, 0, 0, 0.5), inset -1px -2px 0 5px red',
      'text-shadow': '0 1px 2px #00ff00',
    },
  },
  { selector: '.plain', declarations: { color: '#112233' } },
  {
    selector: '.anim',
    declarations: {
      animation: 'fade 200ms ease-in 100ms 2 alternate both paused',
      transition: 'opacity 0.3s ease, transform 200ms linear 50ms',
    },
  },
  { selector: '.anim-none', declarations: { animation: 'none' } },
  { selector: '.anim-bezier', declarations: { animation: 'z 1s cubic-bezier(0.1, 0.7, 1, 0.1) 2s 3 reverse forwards running' } },
  { selector: '.anim-steps', declarations: { animation: 'blink 1s steps(4, jump-end) infinite' } },
  { selector: '.anim-dur-only', declarations: { 'animation-duration': '2s' } },
  {
    selector: '.bg',
    declarations: { 'background-image': 'linear-gradient(90deg, #ff0000 0%, #00ff00 100%), url("a.png")' },
  },
  { selector: '.bg-undeclared', declarations: { color: '#112233' } },
  {
    selector: '.text',
    declarations: {
      'font-size': '18px',
      'line-height': '1.5',
      'letter-spacing': '2px',
      'font-weight': '600',
      'text-align': 'center',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      'font-style': 'italic',
      'word-spacing': '3px',
    },
  },
  {
    selector: '.g',
    declarations: {
      display: 'grid',
      'grid-template-columns': '1fr 2fr',
      'grid-template-rows': '10px',
      'grid-auto-flow': 'column dense',
      'grid-column-start': '2',
      'grid-auto-columns': '40px',
      'row-gap': '5px',
      'column-gap': '6px',
      'justify-items': 'center',
      'align-items': 'end',
      'align-self': 'stretch',
      'justify-self': 'start',
    },
  },
  {
    selector: '.box',
    declarations: {
      'object-fit': 'cover',
      'object-position': '25% 75%',
      'clip-path': 'polygon(0 0, 100% 0, 100% 50%, 0 100%)',
      filter: 'blur(2px) brightness(120%)',
      'backdrop-filter': 'blur(4px)',
      'font-variant-numeric': 'tabular-nums',
      'font-style': 'italic',
      'white-space': 'nowrap',
      'word-break': 'break-all',
      'overflow-wrap': 'anywhere',
      '-webkit-text-stroke': '1px #ff0000',
      transform: 'translate(10px, 20px)',
      'transform-origin': '25% 75%',
    },
  },
  { selector: '.flex-all', declarations: { 'align-self': 'end', 'align-content': 'space-around', order: '5' } },
  { selector: '.flex-none', declarations: { color: '#112233' } },
  { selector: '.aspect', declarations: { 'aspect-ratio': '16 / 9' } },
  { selector: '.aspect-auto', declarations: { 'aspect-ratio': 'auto' } },
  { selector: '.p', declarations: { margin: 'auto', display: 'block' } },
  { selector: '.p::before', declarations: { content: '"x"', margin: 'inherit' } },
];

function f32Deep(value) {
  if (typeof value === 'number') {
    const rounded = Math.fround(value);
    return rounded === 0 ? 0 : rounded;
  }
  if (Array.isArray(value)) return value.map(f32Deep);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) out[key] = f32Deep(value[key]);
    return out;
  }
  return value;
}

function canonicalTimingString(value) {
  return typeof value === 'string' ? value.trim().toLowerCase().replace(/\s+/g, '') : value;
}

function normalizeAnimationForCompare(style) {
  if (style === null || style === undefined) return null;
  const list = (side) => {
    if (side === null || side === undefined) return null;
    const items = Array.isArray(side) ? side : [side];
    return items.map((rec) => ({ ...rec, timingFunction: canonicalTimingString(rec.timingFunction) }));
  };
  return { animations: list(style.animations), transitions: list(style.transitions) };
}

test('M309 facade getters over M272 kernel outputs match the JS resolver oracle', () => {
  const rulesBytes = apr1FromRules(FACADE_GETTER_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const p = el('div', { className: 'p' });
  p.__pseudoElements = ['::before'];
  const nodes = [
    el('div', { className: 'ma' }),
    el('div', { className: 'shadow' }),
    el('div', { className: 'plain' }),
    el('div', { className: 'anim' }),
    el('div', { className: 'anim-none' }),
    el('div', { className: 'anim-bezier' }),
    el('div', { className: 'anim-steps' }),
    el('div', { className: 'anim-dur-only' }),
    el('div', { className: 'bg' }),
    el('div', { className: 'bg-undeclared' }),
    el('div', { className: 'text' }),
    el('div', { className: 'g' }),
    el('div', { className: 'box' }),
    el('div', { className: 'flex-all' }),
    el('div', { className: 'flex-none' }),
    el('div', { className: 'aspect' }),
    el('div', { className: 'aspect-auto' }),
    p,
  ];
  const root = doc(nodes);
  const viewport = { width: 1000, height: 800 };
  const result = facade.resolveTree(root, { viewport });
  assert.equal(result.nodeErrors.length, 0, 'getter fixture resolves without row errors');
  const jsResolver = jsResolverFor(rulesBytes, { viewport });
  jsResolver.resolveTree(root, { viewport });
  jsResolver.resolvePseudo(p, '::before', { viewport });
  const hooks = createResolverLayoutHooks(jsResolver, { viewport });
  const byClass = new Map(nodes.map((node) => [node.className, node]));
  const node = (className) => byClass.get(className);

  // getMarginAuto (elements + pseudo inheritance).
  for (const className of ['ma', 'plain', 'flex-none']) {
    assert.deepEqual(
      facade.getMarginAuto(node(className)),
      jsResolver.getMarginAuto(node(className)),
      `${className} getMarginAuto`,
    );
  }
  assert.deepEqual(facade.getMarginAuto(p, '::before'), jsResolver.getMarginAuto(p, '::before'), 'p::before getMarginAuto');

  // getGridStyle (gridTracks row + record words).
  assert.deepEqual(
    f32Deep(facade.getGridStyle(node('g'))),
    f32Deep(jsResolver.getGridStyle(node('g'))),
    'g getGridStyle',
  );
  assert.equal(facade.getGridStyle(node('plain')), null);
  assert.equal(facade.getGridStyle(node('box')), null);

  // getBackgroundLayers (backgroundLayers row + gradients/images/resources pools).
  assert.deepEqual(
    f32Deep(facade.getBackgroundLayers(node('bg'))),
    f32Deep(jsResolver.getBackgroundLayers(node('bg'))),
    'bg getBackgroundLayers',
  );
  assert.equal(facade.getBackgroundLayers(node('bg-undeclared')), null);
  assert.equal(jsResolver.getBackgroundLayers(node('bg-undeclared')), null);

  // getStyleShadows (shadows row).
  {
    const jsShadows = jsResolver.getStyleShadows(node('shadow'));
    const kernelShadows = facade.getStyleShadows(node('shadow'));
    assert.deepEqual(f32Deep(kernelShadows.boxShadow), f32Deep(jsShadows.boxShadow), 'shadow boxShadow');
    assert.deepEqual(f32Deep(kernelShadows.textShadow), f32Deep(jsShadows.textShadow), 'shadow textShadow');
    assert.ok(Number.isInteger(kernelShadows.shadowRef) && kernelShadows.shadowRef >= 1, 'shadowRef is a 1-based v2 row ref');
    const plainShadows = facade.getStyleShadows(node('plain'));
    assert.deepEqual(plainShadows, { boxShadow: [], textShadow: [], shadowRef: 0xffffffff }, 'plain shadows sentinel');
    assert.deepEqual(jsResolver.getStyleShadows(node('plain')), plainShadows);
  }

  // getAnimationStyle (animations row).
  for (const className of ['anim', 'anim-none', 'anim-bezier', 'anim-steps', 'anim-dur-only', 'plain']) {
    const jsStyle = jsResolver.getAnimationStyle(node(className));
    const kernelStyle = facade.getAnimationStyle(node(className));
    assert.deepEqual(
      f32Deep(normalizeAnimationForCompare(kernelStyle)),
      f32Deep(normalizeAnimationForCompare(jsStyle)),
      `${className} getAnimationStyle`,
    );
    if (jsStyle !== null) {
      assert.equal(
        Array.isArray(kernelStyle.animations),
        Array.isArray(jsStyle.animations),
        `${className} animations list shape`,
      );
      assert.equal(
        Array.isArray(kernelStyle.transitions),
        Array.isArray(jsStyle.transitions),
        `${className} transitions list shape`,
      );
    }
  }
  assert.equal(facade.getAnimationStyle(node('plain')), null);

  // Flex/order/align/aspect accessors (words 65-74).
  for (const className of ['flex-all', 'flex-none', 'plain', 'g']) {
    const jsFlex = hooks.getFlexStyle(node(className));
    const kernelFlex = facade.getFlexStyle(node(className));
    assert.deepEqual(kernelFlex, jsFlex, `${className} getFlexStyle`);
    assert.equal(facade.getAlignSelf(node(className)), hooks.getAlignSelf(node(className)), `${className} getAlignSelf`);
    assert.equal(facade.getAlignContent(node(className)), hooks.getAlignContent(node(className)), `${className} getAlignContent`);
    assert.equal(facade.getFlexOrder(node(className)), hooks.getFlexOrder(node(className)), `${className} getFlexOrder`);
  }
  assert.equal(Math.fround(Number(facade.getAspectRatio(node('aspect')))), Math.fround(16 / 9), 'aspect getAspectRatio');
  assert.equal(facade.getAspectRatio(node('aspect-auto')), undefined);
  assert.equal(hooks.getAspectRatio(node('aspect-auto')), undefined);

  // getTextStyle (record/paint words + textExtras row; wordSpacing residual).
  {
    const jsText = f32Deep(hooks.getTextStyle(node('text')));
    const kernelText = f32Deep(facade.getTextStyle(node('text')));
    for (const key of [
      'fontSize', 'lineHeight', 'lineHeightPx', 'letterSpacing', 'fontWeight',
      'textAlign', 'whiteSpace', 'wordBreak', 'overflowWrap', 'fontStyle',
    ]) {
      assert.deepEqual(kernelText[key], jsText[key], `text getTextStyle ${key}`);
    }
    assert.equal('wordSpacing' in kernelText, false, 'word-spacing has no existing kernel slot');
  }

  // getComputedBox (representable subset).
  {
    const jsBox = jsResolver._lookupSideEntry(node('box')).computedBox;
    const kernelBox = facade.getComputedBox(node('box'));
    assert.equal(kernelBox.relevant, true);
    for (const key of [
      'objectFit', 'objectPosition', 'clipPath', 'filter', 'backdropFilter',
      'fontVariantNumeric', 'fontStyle', 'whiteSpace', 'wordBreak', 'overflowWrap',
      'transformOrigin', 'textStroke', 'textFillColor',
    ]) {
      assert.deepEqual(f32Deep(kernelBox[key]), f32Deep(jsBox[key]), `box getComputedBox ${key}`);
    }
    assert.deepEqual(kernelBox.boxShadow, []);
    assert.deepEqual(kernelBox.textShadow, []);
    assert.equal(kernelBox.backgroundLayers, null);
    assert.equal('animation' in kernelBox, false, 'computedBox animation shorthand has no kernel slot');
    assert.equal('backgroundClip' in kernelBox, false, 'computedBox backgroundClip has no kernel slot');
    const jsPlain = jsResolver._lookupSideEntry(node('plain')).computedBox;
    const kernelPlain = facade.getComputedBox(node('plain'));
    assert.equal(kernelPlain.relevant, false);
    assert.equal(kernelPlain.objectFit, jsPlain.objectFit);
    assert.equal(kernelPlain.objectPosition, jsPlain.objectPosition);
    assert.deepEqual(kernelPlain.filter, jsPlain.filter);
    assert.equal(kernelPlain.textStroke, null);
    assert.equal(kernelPlain.textFillColor, null);
  }

  // Invalid / unresolved arguments fail closed without throwing.
  assert.equal(facade.getMarginAuto(null), null);
  assert.equal(facade.getGridStyle(null), null);
  assert.equal(facade.getBackgroundLayers(null), null);
  assert.equal(facade.getStyleShadows(null), null);
  assert.equal(facade.getAnimationStyle(null), null);
  assert.equal(facade.getFlexStyle(null), undefined);
  assert.equal(facade.getAlignSelf(null), undefined);
  assert.equal(facade.getAlignContent(null), undefined);
  assert.equal(facade.getFlexOrder(null), undefined);
  assert.equal(facade.getAspectRatio(null), undefined);
  assert.equal(facade.getTextStyle(null), undefined);
  assert.equal(facade.getComputedBox(null), null);
});
