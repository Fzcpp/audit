/**
 * M250 style-kernel resolver facade: rows + decoded UST1 side tables across
 * the documented corpora (gridTracks, env safe-area, media/pseudo context,
 * pseudo-elements, table styles, shadows/backgroundLayers/transforms/animations,
 * production VNode shapes) plus the stage-1 dirty-diff / getter surface and
 * the unified-core binding path.
 *
 * Every expectation is a CSS-spec literal / contract word value asserted
 * against the style-kernel resolver facade (`createStyleKernelResolver`) on
 * the committed unified core `crates/audit-core/dist/audit_core.wasm`.
 */

import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createStyleKernelResolver, createStyleKernelResolverAsync, isStyleKernelResolver } from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import {
  STYLE_V2_ENUM,
  STYLE_V2_REV1_TEXT_OVERFLOW,
  STYLE_V2_REV1_WORD,
  STYLE_V2_WORD,
} from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_V2_PAINT_WORD, SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { doc, el, textNode } from './helpers.mjs';
import { CORPUS_RULES, buildCorpus, VIEWPORT as CORPUS_VIEWPORT } from '../air-style-kernel/corpus.mjs';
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

const WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_WASM_PATH = fileURLToPath(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));

// The VNode style proxy and layout-options text getters are kernel-only, so
// bind inline + value core providers from the dist unified core for this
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

function decodeFields(words, sideTablesDecoded) {
  const w = (name) => words[STYLE_V2_WORD[name]];
  const f = (word) => readV2F32(words, word);
  const lengths = {};
  for (const [field, prefix] of Object.entries({
    width: 'WIDTH', height: 'HEIGHT', minWidth: 'MIN_WIDTH', maxWidth: 'MAX_WIDTH',
    minHeight: 'MIN_HEIGHT', maxHeight: 'MAX_HEIGHT', marginTop: 'MARGIN_TOP',
    marginRight: 'MARGIN_RIGHT', marginBottom: 'MARGIN_BOTTOM', marginLeft: 'MARGIN_LEFT',
    paddingTop: 'PADDING_TOP', paddingRight: 'PADDING_RIGHT', paddingBottom: 'PADDING_BOTTOM',
    paddingLeft: 'PADDING_LEFT', borderTopWidth: 'BORDER_TOP_WIDTH',
    borderRightWidth: 'BORDER_RIGHT_WIDTH', borderBottomWidth: 'BORDER_BOTTOM_WIDTH',
    borderLeftWidth: 'BORDER_LEFT_WIDTH', top: 'TOP', right: 'RIGHT', bottom: 'BOTTOM',
    left: 'LEFT', rowGap: 'ROW_GAP', columnGap: 'COLUMN_GAP', gap: 'GAP', flexBasis: 'FLEX_BASIS',
  })) {
    lengths[field] = {
      unit: words[STYLE_V2_WORD[`${prefix}_UNIT`]],
      value: f(STYLE_V2_WORD[`${prefix}_VALUE`]),
    };
  }
  const enums = {};
  for (const [field, wordName] of Object.entries({
    display: 'DISPLAY', position: 'POSITION', boxSizing: 'BOX_SIZING', overflow: 'OVERFLOW',
    overflowX: 'OVERFLOW_X', overflowY: 'OVERFLOW_Y', flexDirection: 'FLEX_DIRECTION',
    flexWrap: 'FLEX_WRAP', justifyContent: 'JUSTIFY_CONTENT', alignItems: 'ALIGN_ITEMS',
    alignSelf: 'ALIGN_SELF', alignContent: 'ALIGN_CONTENT', justifyItems: 'JUSTIFY_ITEMS',
    justifySelf: 'JUSTIFY_SELF', textAlign: 'TEXT_ALIGN', whiteSpace: 'WHITE_SPACE',
    verticalAlign: 'VERTICAL_ALIGN',
  })) {
    enums[field] = w(wordName);
  }
  const scalars = {};
  for (const [field, prefix] of Object.entries({
    flexGrow: 'FLEX_GROW', flexShrink: 'FLEX_SHRINK', fontSize: 'FONT_SIZE', opacity: 'OPACITY',
  })) {
    scalars[field] = {
      kind: words[STYLE_V2_WORD[`${prefix}_KIND`]],
      value: f(STYLE_V2_WORD[`${prefix}_VALUE`]),
    };
  }
  const lineHeight = {
    kind: words[STYLE_V2_WORD.LINE_HEIGHT_KIND],
    value: f(STYLE_V2_WORD.LINE_HEIGHT_VALUE),
  };
  const zIndex = {
    kind: words[STYLE_V2_WORD.Z_INDEX_KIND],
    value: (words[STYLE_V2_WORD.Z_INDEX_VALUE] | 0),
  };
  const paint = {
    background: [f(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R), f(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G),
      f(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B), f(STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A)],
    color: [f(STYLE_V2_PAINT_WORD.COLOR_R), f(STYLE_V2_PAINT_WORD.COLOR_G),
      f(STYLE_V2_PAINT_WORD.COLOR_B), f(STYLE_V2_PAINT_WORD.COLOR_A)],
    letterSpacing: f(STYLE_V2_PAINT_WORD.LETTER_SPACING),
  };
  const side = {};
  for (const [kind, field] of Object.entries({
    shadows: 'shadow', backgroundLayers: 'backgroundLayers', transforms: 'transform',
    animations: 'animations', clipShapes: 'clipShape',
  })) {
    const id = words[SIDE_TABLE_REF_WORD[kind]] >>> 0;
    const table = sideTablesDecoded && typeof sideTablesDecoded === 'object' ? sideTablesDecoded[kind] : null;
    side[field] = id !== 0 && Array.isArray(table) && id <= table.length ? table[id - 1] : null;
  }
  return { lengths, enums, scalars, lineHeight, zIndex, paint, side };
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

function describeNode(node) {
  const cls = node.className ? `.${String(node.className).split(/\s+/).join('.')}` : '';
  return `<${String(node.tagName || '?').toLowerCase()}${cls}${node.id ? `#${node.id}` : ''}>`;
}

// Kernel surface contract: resolveTree covers every element with a 128-word
// v2 row, produces no v1 records, and the side-table accessor returns the
// same container as the resolve result.
function assertResolveSurface(facade, root, resolveOptions, label) {
  const elements = collectElements(root);
  const result = facade.resolveTree(root, resolveOptions);
  assert.equal(result.nodeErrors.length, 0, `${label}: no typed node errors`);
  assert.equal(result.stylesV2.size, elements.length, `${label}: stylesV2 covers every element`);
  for (const node of elements) {
    const facadeRow = result.stylesV2.get(node);
    assert.ok(facadeRow instanceof Uint32Array && facadeRow.length === 128, `${label}: 128-word row for ${describeNode(node)}`);
    assert.deepEqual(Array.from(facade.getStyleRecordV2(node)), Array.from(facadeRow), `${label}: getStyleRecordV2 for ${describeNode(node)}`);
  }
  assert.equal(result.styles, null, `${label}: v1 80-word records are not produced`);
  assert.equal(result.sideTables, null, `${label}: v1 side tables are not produced`);
  assert.equal(facade.getStyleRecordV2SideTables(), result.sideTablesV2, `${label}: side tables accessor matches result`);
  return { result, elements };
}

// ---------------------------------------------------------------------------
// 1. Full corpus resolve + dirty-diff semantics
// ---------------------------------------------------------------------------

test('M250 corpus resolve: 128-word rev1 rows + UST1 side tables over the documented corpus', () => {
  const rulesBytes = apr1FromRules(CORPUS_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  assert.equal(isStyleKernelResolver(facade), true);
  assert.equal(facade.mode, 'standalone-kernel');
  assert.equal(facade.rules.ruleCount, CORPUS_RULES.length + 1);
  assert.equal(facade.rules.appendedRuleCount, 1);
  const { root } = buildCorpus();
  const pseudoStates = (node) => node.__pseudoStates || [];
  const { result, elements } = assertResolveSurface(facade, root, { viewport: CORPUS_VIEWPORT, pseudoStates }, 'corpus');
  assert.equal(result.recomputedCount, elements.length, 'first resolve reports every element recomputed');
  assert.equal(result.cacheHitCount, 0);
  assert.equal(result.recomputedNodes.length, result.recomputedCount);
  assert.equal(result.kernelRecomputedCount, elements.length);

  // Side tables cover the documented typed tables and interned pools.
  const tables = result.sideTablesV2;
  for (const kind of ['gradients', 'shadows', 'transforms', 'clipShapes', 'filters', 'backdropFilters', 'backgroundLayers', 'animations', 'textExtras', 'tableStyles', 'images']) {
    assert.ok(Array.isArray(tables[kind]) && tables[kind].length > 0, `side table ${kind} populated by the corpus`);
  }
  assert.ok(Array.isArray(tables.resources) && tables.resources.length > 0, 'resources pool populated');

  // Corpus CSS literals: .card resolves flex, 240px width (div#main width
  // override wins over .card's 250px), #112233 color, 18px/1.5 font, 0.75
  // opacity, z-index 5 ([data-tags~="hot"] wins over .card's 7), 1.5px
  // letter-spacing, centered text, 4px border-left, 10px margin-top. The
  // cascade folds padding: 1em against the inherited parent font-size (16px),
  // the same folding the legacy JS resolver applied.
  const card = elements.find((node) => String(node.className || '').includes('card'));
  const cardFields = decodeFields(result.stylesV2.get(card), tables);
  assert.equal(cardFields.enums.display, STYLE_V2_ENUM.display.flex, '.card display flex');
  assert.deepEqual(cardFields.lengths.width, { unit: 1, value: 240 }, '.card width 240px via div#main');
  assert.equal(Math.round(cardFields.paint.color[0] * 255), 0x11, '.card color R');
  assert.equal(Math.round(cardFields.paint.color[1] * 255), 0x22, '.card color G');
  assert.equal(Math.round(cardFields.paint.color[2] * 255), 0x33, '.card color B');
  assert.equal(cardFields.scalars.fontSize.value, 18, '.card font-size 18px');
  assert.equal(cardFields.lineHeight.value, 27, '.card line-height 1.5 * 18 = 27');
  assert.equal(cardFields.scalars.opacity.value, 0.75, '.card opacity 0.75');
  assert.equal(cardFields.zIndex.value, 5, '.card z-index 5 via [data-tags~="hot"]');
  assert.equal(cardFields.paint.letterSpacing, 1.5, '.card letter-spacing 1.5px');
  assert.equal(cardFields.enums.textAlign, STYLE_V2_ENUM.textAlign.center, '.card text-align center');
  assert.equal(cardFields.lengths.paddingTop.value, 16, '.card padding-top 1em folds against parent 16px font-size');
  assert.equal(cardFields.lengths.marginTop.value, 10, '.card margin-top 10px');
  assert.equal(cardFields.lengths.borderLeftWidth.value, 4, '.card border-left-width 4px');

  // Unchanged re-resolve: row diff yields zero recomputed nodes (all cache hits).
  const again = facade.resolveTree(root, { viewport: CORPUS_VIEWPORT, pseudoStates });
  assert.equal(again.recomputedCount, 0);
  assert.equal(again.recomputedNodes.length, 0);
  assert.equal(again.cacheHitCount, elements.length);
  assert.equal(facade.stats.recomputedCount, elements.length);
  assert.equal(facade.stats.cacheHitCount, elements.length);

  // A viewport change that alters rows recomputes exactly those nodes.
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
  const { result } = assertResolveSurface(facade, root, { viewport: CORPUS_VIEWPORT }, 'base-hide');
  const styleNode = collectElements(root).find((node) => node.tagName === 'STYLE');
  const headNode = collectElements(root).find((node) => node.tagName === 'HEAD');
  const styleRow = facade.getStyleRecordV2(styleNode);
  assert.equal(decodeFields(styleRow, facade.getStyleRecordV2SideTables()).enums.display, 1, 'style element display: none');
  assert.equal(decodeFields(result.stylesV2.get(headNode), result.sideTablesV2).enums.display, 1, 'head element display: none');

  const withoutBase = createStyleKernelResolver({
    wasmBytes: wasmBytes(),
    precompiledRules: rulesBytes,
    includeBaseHideRules: false,
  });
  const bare = withoutBase.resolveTree(root, { viewport: CORPUS_VIEWPORT });
  const bareRow = withoutBase.getStyleRecordV2(styleNode);
  assert.notDeepEqual(Array.from(bareRow), Array.from(styleRow), 'base-hide rule must be the reason display flips to none');
  assert.equal(decodeFields(bareRow, bare.sideTablesV2).enums.display, 2, 'without base-hide the style element keeps display: block');
  assert.equal(withoutBase.rules.appendedRuleCount, 0);
});

// ---------------------------------------------------------------------------
// 2. gridTracks + env safe-area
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

test('M250 gridTracks + env safe-area with live safe-area insets', () => {
  const rulesBytes = apr1FromRules(GRID_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const nodes = GRID_RULES.map((rule) => el('div', { className: rule.selector.slice(1) }));
  const root = doc(nodes);
  const insets = { top: 47, right: 5, bottom: 34, left: 2 };
  const { result } = assertResolveSurface(
    facade,
    root,
    { viewport: { width: 1000, height: 800, safeAreaInsets: insets } },
    'grid/env',
  );
  const tables = result.sideTablesV2;
  assert.equal(tables.gridTracks.length, 9, 'gridTracks rows emitted for the nine grid containers');
  assert.ok(tables.gridLineNames.length > 0, 'fifth UST1 pool gridLineNames emitted');
  assert.deepEqual(
    [...tables.gridLineNames].sort(),
    ['col-a', 'col-b', 'col-c', 'header', 'main', 'row-a', 'row-b'],
    'grid line names interned in the UST1 pool',
  );
  const envNode = nodes[GRID_RULES.findIndex((rule) => rule.selector === '.env-pad')];
  const envRow = facade.getStyleRecordV2(envNode);
  const envFields = decodeFields(envRow, tables);
  assert.equal(envFields.lengths.paddingLeft.value, 12, 'env(safe-area-inset-left)=2 + 10px resolves');
  const fallbackNode = nodes[GRID_RULES.findIndex((rule) => rule.selector === '.env-fallback')];
  assert.equal(decodeFields(facade.getStyleRecordV2(fallbackNode), tables).lengths.paddingLeft.value, 12, 'env(unknown-var, 12px) fallback');
  const varNode = nodes[GRID_RULES.findIndex((rule) => rule.selector === '.env-var')];
  assert.equal(decodeFields(facade.getStyleRecordV2(varNode), tables).lengths.paddingLeft.value, 12, 'var(--pad) resolves the env() fallback');

  // Live insets flow from the resolver viewport: dropping them changes the row.
  const stable = facade.resolveTree(root, { viewport: { width: 1000, height: 800, safeAreaInsets: insets } });
  assert.deepEqual(Array.from(stable.stylesV2.get(envNode)), Array.from(envRow), 'same insets re-resolve is stable');
  const noInsets = facade.resolveTree(root, { viewport: { width: 1000, height: 800 } });
  assert.notDeepEqual(Array.from(noInsets.stylesV2.get(envNode)), Array.from(envRow), 'changing safe-area insets must change the resolved row');
  assert.equal(
    decodeFields(noInsets.stylesV2.get(envNode), noInsets.sideTablesV2).lengths.paddingLeft.value,
    10,
    'without insets env(safe-area-inset-left) is 0 + 10px',
  );
});

// ---------------------------------------------------------------------------
// 3. media + pseudo-state context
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

test('M250 media/pseudo-state context across default, mobile and duck-typed sources', () => {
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
  const desktop = assertResolveSurface(facade, root, { viewport: { width: 1000, height: 800 }, pseudoStates: helperPseudoStates }, 'media desktop');
  const desktopFields = decodeFields(desktop.result.stylesV2.get(nodes[0]), desktop.result.sideTablesV2);
  assert.equal(desktopFields.paint.color[0], 0, 'pointer:coarse rule inactive on desktop');
  const stateFields = decodeFields(desktop.result.stylesV2.get(stateNode), desktop.result.sideTablesV2);
  assert.equal(Math.round(stateFields.paint.color[0] * 255), 0x12, '.st:hover color R');
  assert.equal(Math.round(stateFields.paint.color[1] * 255), 0x34, '.st:hover color G');
  assert.equal(Math.round(stateFields.paint.color[2] * 255), 0x56, '.st:hover color B');
  assert.equal(stateFields.scalars.opacity.value, Math.fround(0.25), '.st:focus opacity 0.25');
  assert.equal(decodeFields(desktop.result.stylesV2.get(checked), desktop.result.sideTablesV2).lengths.borderTopWidth.value, 3, '.st:checked border-top-width 3px');
  assert.equal(decodeFields(desktop.result.stylesV2.get(disabled), desktop.result.sideTablesV2).scalars.opacity.value, Math.fround(0.4), '.st:disabled opacity 0.4');

  // Mobile media context through viewport fields.
  const mobileViewport = {
    width: 390,
    height: 844,
    pointer: 'coarse',
    hover: 'none',
    prefersReducedMotion: 'reduce',
    aspectRatio: '9/19.5',
  };
  const mobile = assertResolveSurface(facade, root, { viewport: mobileViewport, pseudoStates: helperPseudoStates }, 'media mobile viewport');
  const pointerFields = decodeFields(mobile.result.stylesV2.get(nodes[0]), mobile.result.sideTablesV2);
  assert.equal(pointerFields.paint.color[0], 1, 'pointer:coarse rule active on mobile');
  const reduceFields = decodeFields(mobile.result.stylesV2.get(nodes[3]), mobile.result.sideTablesV2);
  assert.equal(reduceFields.enums.display, 1, 'prefers-reduced-motion:reduce hides .m-reduce');

  // Same media context through resolver env/media duck-types.
  const duck = assertResolveSurface(
    facade,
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

  // Explicit pseudoStates source override (function form).
  const psFn = assertResolveSurface(
    facade,
    root,
    { viewport: { width: 1000, height: 800 }, pseudoStates: (node) => (node.className === 'st' ? ['hover', 'disabled'] : []) },
    'media pseudoStates function',
  );
  assert.equal(
    decodeFields(psFn.result.stylesV2.get(stateNode), psFn.result.sideTablesV2).scalars.opacity.value,
    1,
    'function pseudoStates replaces the per-node default store (no focus state)',
  );
  // Global pseudoStates array applies to every node.
  const psGlobal = assertResolveSurface(
    facade,
    root,
    { viewport: { width: 1000, height: 800 }, pseudoStates: ['hover'] },
    'media pseudoStates global',
  );
  assert.equal(
    Math.round(decodeFields(psGlobal.result.stylesV2.get(stateNode), psGlobal.result.sideTablesV2).paint.color[0] * 255),
    0x12,
    'global hover state applies to .st',
  );

  // Aspect-ratio feature fires on a wide viewport; min-width media rule fires too.
  const wide = assertResolveSurface(facade, root, { viewport: { width: 1600, height: 800 }, pseudoStates: helperPseudoStates }, 'media wide');
  const aspectFields = decodeFields(wide.result.stylesV2.get(nodes[2]), wide.result.sideTablesV2);
  assert.equal(aspectFields.paint.color[2], 1, 'min-aspect-ratio: 16/9 matches a 2:1 viewport');
  const widthFields = decodeFields(wide.result.stylesV2.get(nodes[4]), wide.result.sideTablesV2);
  assert.equal(widthFields.scalars.opacity.value, Math.fround(0.5), 'media (min-width: 800) fires at a 1600px viewport');
});

// ---------------------------------------------------------------------------
// 4. pseudo-elements (KIND_PSEUDO rows)
// ---------------------------------------------------------------------------

const PSEUDO_RULES = [
  { selector: 'div::before', declarations: { content: '"x"', color: '#ff0000', display: 'block' } },
  { selector: 'div::after', declarations: { content: 'none', color: '#00ff00' } },
  { selector: '.card:hover::before', declarations: { color: '#0000ff' } },
  { selector: '.nomatch::before', declarations: { color: '#abcdef' } },
];

test('M250 pseudo-element rows: resolvePseudo/getPseudoRules and unmatched pseudos return null', () => {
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

  const { result } = assertResolveSurface(facade, root, options, 'pseudo');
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
    if (!expectRow) {
      assert.equal(facadeRow, null, `resolvePseudo(${pseudo}) null for ${describeNode(node)}`);
      assert.equal(facade.getStyleRecordV2(node, pseudo), null);
      assert.equal(facade.getStyleRecordV2Error(node, pseudo), null);
      continue;
    }
    assert.ok(facadeRow instanceof Uint32Array, `pseudo row for ${describeNode(node)} ${pseudo}`);
    assert.deepEqual(Array.from(facade.getStyleRecordV2(node, pseudo)), Array.from(facadeRow));
    assert.equal(facade.getStyleRecordV2Error(node, pseudo), null);
  }
  // CSS literals: div::before is display:block with red text; .card:hover::before
  // overrides the color to blue; without hover the div::before red wins.
  const hoverBefore = facade.resolvePseudo(card, '::before', options);
  const hoverFields = decodeFields(hoverBefore, facade.getStyleRecordV2SideTables());
  assert.equal(hoverFields.enums.display, STYLE_V2_ENUM.display.block, 'div::before display block');
  assert.equal(hoverFields.paint.color[2], 1, '.card:hover::before color B = 1');
  assert.equal(hoverFields.paint.color[0], 0, '.card:hover::before color R = 0');
  const noHover = facade.resolvePseudo(card, '::before', { viewport, pseudoStates: () => [] });
  const noHoverFields = decodeFields(noHover, facade.getStyleRecordV2SideTables());
  assert.equal(noHoverFields.paint.color[0], 1, 'without hover div::before color R = 1 wins');
  assert.equal(noHoverFields.paint.color[2], 0, 'without hover div::before color B = 0');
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

test('M250 getter surface: table style, flex-basis, text-overflow, vertical-align, root font size', () => {
  const rulesBytes = apr1FromRules(GETTER_RULES);
  const facade = createStyleKernelResolver({ wasmBytes: wasmBytes(), precompiledRules: rulesBytes });
  const nodes = GETTER_RULES.map((rule) => el('div', { className: rule.selector.slice(1) }));
  const root = doc(nodes);
  const viewport = { width: 1000, height: 800 };
  const { result } = assertResolveSurface(facade, root, { viewport }, 'getters');

  const byClass = new Map(nodes.map((node) => [node.className, node]));
  // Table styles: CSS-spec literal shapes.
  assert.deepEqual(facade.getTableStyle(byClass.get('table-a')), {
    tableLayout: 'fixed', borderCollapse: 'collapse', borderSpacing: '2px 4px', captionSide: 'bottom', emptyCells: 'hide',
  });
  assert.deepEqual(facade.getTableStyle(byClass.get('table-b')), {
    tableLayout: 'auto', borderCollapse: 'separate', borderSpacing: '3px', captionSide: 'top', emptyCells: 'show',
  });
  assert.equal(facade.getTableStyle(byClass.get('flex-px')), null, 'no table declarations -> null');

  // Flex-basis shapes (px / % / auto / content / ch / em / calc folded against the viewport).
  assert.deepEqual(facade.getFlexBasis(byClass.get('flex-px'), { viewport }), { unit: 'px', value: 50 });
  assert.deepEqual(facade.getFlexBasis(byClass.get('flex-pct'), { viewport }), { unit: '%', value: 25 });
  assert.equal(facade.getFlexBasis(byClass.get('flex-auto'), { viewport }), 'auto');
  assert.equal(facade.getFlexBasis(byClass.get('flex-content'), { viewport }), 'content');
  assert.deepEqual(facade.getFlexBasis(byClass.get('flex-ch'), { viewport }), { unit: 'ch', value: 3 });
  assert.deepEqual(facade.getFlexBasis(byClass.get('flex-em'), { viewport }), { unit: 'em', value: 2 });
  assert.deepEqual(facade.getFlexBasis(byClass.get('flex-calc'), { viewport }), { unit: 'px', value: 102 }, 'calc(10% + 2px) of 1000 = 102');
  assert.equal(facade.getFlexBasis(byClass.get('rich')), null, 'no flex-basis -> null');

  // text-overflow: rev1 word 121 enum (clip 1 / ellipsis 2); getter mirrors it.
  for (const [cls, expected] of [['overflow-ellipsis', 'ellipsis'], ['overflow-clip', 'clip']]) {
    const node = byClass.get(cls);
    assert.equal(facade.getTextOverflow(node), expected, `.${cls} getTextOverflow`);
    const row = facade.getStyleRecordV2(node);
    assert.equal(
      row[STYLE_V2_REV1_WORD.TEXT_OVERFLOW],
      STYLE_V2_REV1_TEXT_OVERFLOW[expected],
      `.${cls} rev1 textOverflow word 121`,
    );
  }
  assert.equal(facade.getTextOverflow(byClass.get('rich')), undefined, 'undeclared text-overflow -> undefined');
  assert.equal(
    facade.getStyleRecordV2(byClass.get('rich'))[STYLE_V2_REV1_WORD.TEXT_OVERFLOW],
    0,
    'undeclared text-overflow leaves word 121 at the unset sentinel',
  );

  // vertical-align: numeric values use rev1 words 122/123, keyword values use
  // the word 85 keyword channel (keyword leaves the rev1 numeric words unset).
  for (const [cls, expected] of [['valign-px', '2px'], ['valign-pct', '-10%']]) {
    const node = byClass.get(cls);
    assert.equal(facade.getVerticalAlign(node), expected, `.${cls} getVerticalAlign`);
  }
  const valignKw = byClass.get('valign-kw');
  assert.equal(facade.getVerticalAlign(valignKw), 'middle', '.valign-kw getVerticalAlign via word 85 keyword code');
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
  const richNode = byClass.get('rich');
  assert.equal(facade.getRootFontSize(richNode, { viewport }), 16, 'root element is the document root without an html wrapper');

  // Side-table rows for shadows/backgroundLayers/transforms/animations/clip/
  // filters/images/object-fit are non-empty and exercised by .rich.
  const tables = result.sideTablesV2;
  for (const kind of ['shadows', 'backgroundLayers', 'gradients', 'images', 'transforms', 'animations', 'clipShapes', 'filters', 'backdropFilters', 'textExtras', 'tableStyles']) {
    assert.ok(Array.isArray(tables[kind]) && tables[kind].length > 0, `side table ${kind} exercised`);
  }
  const richRow = facade.getStyleRecordV2(richNode);
  const richFields = decodeFields(richRow, tables);
  assert.ok(richFields.side.shadow, '.rich shadow side row ref resolves');
  assert.ok(richFields.side.backgroundLayers, '.rich backgroundLayers side row ref resolves');
  assert.ok(richFields.side.transform, '.rich transform side row ref resolves');
  assert.ok(richFields.side.animations, '.rich animations side row ref resolves');
  assert.ok(richFields.side.clipShape, '.rich clipShapes side row ref resolves');
});

// ---------------------------------------------------------------------------
// 6. Production VirtualDocument node shapes through the facade
// ---------------------------------------------------------------------------

test('M250 production VNode shapes (VElement/VText/VDocument, Map attrs, style proxy, _pseudo)', () => {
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
  const { result, elements } = assertResolveSurface(facade, root, { viewport }, 'vnode');
  assert.equal(elements.length, 9, 'document + html/head/body + card/child/fieldset/button/input/inline-style');

  // Inline !important wins over the author rule; hover state applies.
  const cardFields = decodeFields(facade.getStyleRecordV2(card), result.sideTablesV2);
  assert.equal(cardFields.paint.color[0], 1, 'hover color #ff0000');
  assert.equal(cardFields.paint.color[1], 0, 'hover color G = 0');
  assert.deepEqual(cardFields.lengths.width, { unit: 1, value: 120 }, '#hero width 120px');
  assert.equal(cardFields.lengths.paddingLeft.value, 7, '[data-kind="row"] padding-left 7px');
  const inlineFields = decodeFields(facade.getStyleRecordV2(inlineStyled), result.sideTablesV2);
  assert.deepEqual(inlineFields.paint.color.map((v) => Math.round(v * 255)), [171, 205, 239, 255]);
  assert.equal(inlineFields.scalars.fontSize.value, 12, 'inline font-size 12px');
  assert.equal(inlineFields.lengths.paddingTop.value, 3, 'inline padding-top 3px');
  const buttonFields = decodeFields(facade.getStyleRecordV2(button), result.sideTablesV2);
  assert.equal(buttonFields.scalars.opacity.value, Math.fround(0.3), 'button:disabled opacity');
  assert.deepEqual(
    buttonFields.paint.color.map((v) => Math.round(v * 255)),
    [0, 255, 0, 255],
    'fieldset[disabled] button color #00ff00 via the disabled attribute',
  );
  const inputFields = decodeFields(facade.getStyleRecordV2(input), result.sideTablesV2);
  assert.equal(inputFields.lengths.borderTopWidth.value, 4, 'input:checked border-top-width');
  const childFields = decodeFields(facade.getStyleRecordV2(child), result.sideTablesV2);
  assert.equal(childFields.paint.letterSpacing, 2, '.card .child letter-spacing 2px');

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
  // Literal row checks: `a` now matches `.b` (#222222), the child lost its
  // `.a .child` letter-spacing, and the unchanged sibling stays #222222.
  assert.deepEqual(
    decodeFields(facade.getStyleRecordV2(a), dirty.sideTablesV2).paint.color.map((v) => Math.round(v * 255)),
    [0x22, 0x22, 0x22, 255],
    'mutated node takes the .b color',
  );
  assert.equal(decodeFields(facade.getStyleRecordV2(a.childNodes[0]), dirty.sideTablesV2).paint.letterSpacing, 0, 'child no longer matches .a .child');
  assert.deepEqual(
    decodeFields(facade.getStyleRecordV2(b), dirty.sideTablesV2).paint.color.map((v) => Math.round(v * 255)),
    [0x22, 0x22, 0x22, 255],
    'unchanged sibling keeps .b color',
  );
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

test('M250 kernel binding paths: standalone adapter + async loader + unified core parity', async () => {
  const rulesBytes = apr1FromRules([{ selector: '.card', declarations: { color: '#112233', display: 'flex' } }]);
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

  // Unified core dist (ABI 5) resolves identically to the standalone
  // kernel; the `styleCore` alias routes through the same adapter.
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
// 9. M309 facade getters over existing M272 kernel outputs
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

test('M309 facade getters over M272 kernel outputs', () => {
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
  const byClass = new Map(nodes.map((node) => [node.className, node]));
  const node = (className) => byClass.get(className);

  // getMarginAuto (elements + pseudo inheritance).
  assert.deepEqual(facade.getMarginAuto(node('ma')), { top: false, right: true, bottom: false, left: true });
  assert.deepEqual(facade.getMarginAuto(node('plain')), { top: false, right: false, bottom: false, left: false });
  assert.deepEqual(facade.getMarginAuto(node('flex-none')), { top: false, right: false, bottom: false, left: false });
  assert.deepEqual(facade.getMarginAuto(p, '::before'), { top: true, right: true, bottom: true, left: true }, 'p::before margin: inherit copies all auto sides');

  // getGridStyle (gridTracks row + record words).
  assert.deepEqual(facade.getGridStyle(node('g')), {
    templateColumns: [{ type: 'fr', value: 1 }, { type: 'fr', value: 2 }],
    templateRows: [{ type: 'length', unit: 'px', value: 10 }],
    autoRows: [{ type: 'auto' }],
    autoColumns: [{ type: 'length', unit: 'px', value: 40 }],
    autoFlow: 'column dense',
    columnGap: 6,
    rowGap: 5,
    justifyItems: 'center',
    alignItems: 'end',
    alignSelf: 'stretch',
    justifySelf: 'start',
    columnStart: '2',
    columnEnd: 'auto',
    rowStart: 'auto',
    rowEnd: 'auto',
  });
  assert.equal(facade.getGridStyle(node('plain')), null);
  assert.equal(facade.getGridStyle(node('box')), null);

  // getBackgroundLayers (backgroundLayers row + gradients/images/resources pools).
  assert.deepEqual(facade.getBackgroundLayers(node('bg')), [
    {
      type: 'gradient',
      gradient: {
        type: 'linear',
        angle: 90,
        stops: [
          { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
          { color: { r: 0, g: 1, b: 0, a: 1 }, position: 1 },
        ],
      },
    },
    { type: 'url', url: 'a.png' },
  ]);
  assert.equal(facade.getBackgroundLayers(node('bg-undeclared')), null);

  // getStyleShadows (shadows row).
  {
    const kernelShadows = facade.getStyleShadows(node('shadow'));
    assert.deepEqual(kernelShadows.boxShadow, [
      { offsetX: 2, offsetY: 3, blur: 4, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false },
      { offsetX: -1, offsetY: -2, blur: 0, spread: 5, color: { r: 1, g: 0, b: 0, a: 1 }, inset: true },
    ]);
    assert.deepEqual(kernelShadows.textShadow, [
      { offsetX: 0, offsetY: 1, blur: 2, spread: 0, color: { r: 0, g: 1, b: 0, a: 1 }, inset: false },
    ]);
    assert.ok(Number.isInteger(kernelShadows.shadowRef) && kernelShadows.shadowRef >= 1, 'shadowRef is a 1-based v2 row ref');
    const plainShadows = facade.getStyleShadows(node('plain'));
    assert.deepEqual(plainShadows, { boxShadow: [], textShadow: [], shadowRef: 0xffffffff }, 'plain shadows sentinel');
  }

  // getAnimationStyle (animations row) — CSS literals for the authored shorthands.
  {
    const anim = facade.getAnimationStyle(node('anim'));
    assert.equal(anim.animations.name, 'fade');
    assert.ok(Math.abs(anim.animations.duration - 0.2) <= 1e-6, '200ms = 0.2s');
    assert.ok(Math.abs(anim.animations.delay - 0.1) <= 1e-6, '100ms = 0.1s');
    assert.equal(anim.animations.timingFunction, 'ease-in');
    assert.equal(anim.animations.iterationCount, 2);
    assert.equal(anim.animations.direction, 'alternate');
    assert.equal(anim.animations.fillMode, 'both');
    assert.equal(anim.animations.playState, 'paused');
    assert.equal(anim.transitions.length, 2);
    assert.equal(anim.transitions[0].property, 'opacity');
    assert.ok(Math.abs(anim.transitions[0].duration - 0.3) <= 1e-6, '300ms = 0.3s');
    assert.equal(anim.transitions[0].timingFunction, 'ease');
    assert.equal(anim.transitions[1].property, 'transform');
    assert.ok(Math.abs(anim.transitions[1].duration - 0.2) <= 1e-6, '200ms = 0.2s');
    assert.ok(Math.abs(anim.transitions[1].delay - 0.05) <= 1e-6, '50ms = 0.05s');
    assert.equal(anim.transitions[1].timingFunction, 'linear');

    const none = facade.getAnimationStyle(node('anim-none'));
    assert.equal(none.animations.name, null, 'animation: none yields a null keyframes name');
    assert.equal(none.animations.duration, 0);
    assert.equal(none.animations.iterationCount, 1);
    assert.equal(none.transitions, null);

    const bezier = facade.getAnimationStyle(node('anim-bezier'));
    assert.equal(bezier.animations.name, 'z');
    assert.equal(bezier.animations.timingFunction, 'cubic-bezier(0.1, 0.7, 1, 0.1)');
    assert.equal(bezier.animations.delay, 2);
    assert.equal(bezier.animations.iterationCount, 3);
    assert.equal(bezier.animations.direction, 'reverse');
    assert.equal(bezier.animations.fillMode, 'forwards');
    assert.equal(bezier.animations.playState, 'running');

    const steps = facade.getAnimationStyle(node('anim-steps'));
    assert.equal(steps.animations.name, 'blink');
    assert.equal(steps.animations.timingFunction, 'steps(4, jump-end)');
    assert.equal(steps.animations.iterationCount, 'infinite');

    const durOnly = facade.getAnimationStyle(node('anim-dur-only'));
    assert.equal(durOnly.animations.name, null);
    assert.equal(durOnly.animations.duration, 2, 'animation-duration: 2s');
    assert.equal(durOnly.transitions, null);

    assert.equal(facade.getAnimationStyle(node('plain')), null, 'no animation declarations -> null');
  }

  // Flex/order/align/aspect accessors (words 65-74).
  assert.deepEqual(facade.getFlexStyle(node('flex-all')), { alignSelf: 'end', alignContent: 'space-around', order: 5 });
  assert.equal(facade.getFlexStyle(node('flex-none')), undefined);
  assert.equal(facade.getFlexStyle(node('plain')), undefined);
  assert.deepEqual(facade.getFlexStyle(node('g')), { alignSelf: 'stretch' });
  assert.equal(facade.getAlignSelf(node('flex-all')), 'end');
  assert.equal(facade.getAlignContent(node('flex-all')), 'space-around');
  assert.equal(facade.getFlexOrder(node('flex-all')), 5);
  assert.equal(facade.getAlignSelf(node('flex-none')), undefined);
  assert.equal(facade.getAlignContent(node('flex-none')), undefined);
  assert.equal(facade.getFlexOrder(node('flex-none')), undefined);
  assert.equal(facade.getAlignSelf(node('g')), 'stretch');
  assert.equal(facade.getAlignContent(node('g')), undefined);
  assert.equal(facade.getFlexOrder(node('g')), undefined);
  assert.equal(Math.fround(Number(facade.getAspectRatio(node('aspect')))), Math.fround(16 / 9), 'aspect getAspectRatio');
  assert.equal(facade.getAspectRatio(node('aspect-auto')), undefined);

  // getTextStyle (record/paint words + textExtras row; wordSpacing residual).
  {
    const text = facade.getTextStyle(node('text'));
    assert.equal(text.fontSize, 18);
    assert.equal(text.lineHeight, 27, 'line-height 1.5 * 18 = 27');
    assert.equal(text.lineHeightPx, 27);
    assert.equal(text.letterSpacing, 2);
    assert.equal(text.fontWeight, 600);
    assert.equal(text.textAlign, 'center');
    assert.equal(text.whiteSpace, 'nowrap');
    assert.equal(text.wordBreak, 'break-all');
    assert.equal(text.overflowWrap, 'anywhere');
    assert.equal(text.fontStyle, 'italic');
    assert.equal('wordSpacing' in text, false, 'word-spacing has no existing kernel slot');
  }

  // getComputedBox (representable subset).
  {
    const kernelBox = facade.getComputedBox(node('box'));
    assert.equal(kernelBox.relevant, true);
    assert.equal(kernelBox.objectFit, 'cover');
    assert.equal(kernelBox.objectPosition, '25% 75%');
    assert.deepEqual(kernelBox.clipPath, {
      type: 'polygon',
      fillRule: 'nonzero',
      points: [
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 0, unit: 'px' } },
        { x: { type: 'length', value: 100, unit: '%' }, y: { type: 'length', value: 50, unit: '%' } },
        { x: { type: 'length', value: 0, unit: 'px' }, y: { type: 'length', value: 100, unit: '%' } },
      ],
    });
    assert.equal(kernelBox.filter.length, 2);
    assert.deepEqual(kernelBox.filter[0], { type: 'blur', value: 2 });
    assert.equal(kernelBox.filter[1].type, 'brightness');
    assert.ok(Math.abs(kernelBox.filter[1].value - 1.2) <= 1e-6, 'brightness(120%) = 1.2');
    assert.deepEqual(kernelBox.backdropFilter, [{ type: 'blur', value: 4 }]);
    assert.deepEqual(kernelBox.fontVariantNumeric, ['tabular-nums']);
    assert.equal(kernelBox.fontStyle, 'italic');
    assert.equal(kernelBox.whiteSpace, 'nowrap');
    assert.equal(kernelBox.wordBreak, 'break-all');
    assert.equal(kernelBox.overflowWrap, 'anywhere');
    assert.deepEqual(kernelBox.transformOrigin, { x: '25%', y: '75%', z: null });
    assert.deepEqual(kernelBox.textStroke, { width: 1, color: { r: 1, g: 0, b: 0, a: 1 } });
    assert.equal(kernelBox.textFillColor, null);
    assert.deepEqual(kernelBox.boxShadow, []);
    assert.deepEqual(kernelBox.textShadow, []);
    assert.equal(kernelBox.backgroundLayers, null);
    assert.equal('animation' in kernelBox, false, 'computedBox animation shorthand has no kernel slot');
    assert.equal('backgroundClip' in kernelBox, false, 'computedBox backgroundClip has no kernel slot');
    const kernelPlain = facade.getComputedBox(node('plain'));
    assert.equal(kernelPlain.relevant, false);
    assert.equal(kernelPlain.objectFit, 'fill');
    assert.equal(kernelPlain.objectPosition, '50% 50%');
    assert.deepEqual(kernelPlain.filter, []);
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
