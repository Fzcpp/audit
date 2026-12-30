/**
 * M260: opt-in style kernel mode in the runtime assembly
 * (`options.styleKernelMode: 'kernel'`).
 *
 * Kernel mode builds the M250 style-kernel resolver facade
 * (`src/air-style/kernel-resolver.mjs`) from APR1 v1 `precompiledRules` bytes +
 * the injected unified core's `air_style_*` namespace (or an explicit
 * `options.styleKernel` binding) and routes `resolveTree` / `resolveDirty` /
 * `resolveNode` / `resolvePseudo` / `getStyleRecordV2` / side tables /
 * computedBox-facing getters through it. These tests compare JS mode against
 * kernel mode on assembly fixtures (plain styles, gridTracks, env safe-area,
 * media/pseudo states, pseudo-element rows, box extras / side rows, table
 * styles, counters), check the kernel-mode layout box parity, and cover the
 * fail-closed negatives (missing binding / STYLE capability / non-APR1 rules /
 * malformed kernel binding / row errors / render-frame guard).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createAir1RuntimeAssembly } from '../../src/air-assembly/assembly.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import {
  createStyleRecordV2EmitContext,
  decodeStyleRecordV2Fields,
  emitStyleRecordV2ForNode,
  getStyleRecordV2Interner,
} from '../../src/air-style/style-record-v2-emit.mjs';
import { buildDocumentFromHtml } from '../../src/air-vnode/html-builder.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { createFakePlatform, createMockGL2, decodeDrawInstances, readLayoutWasm } from './helpers.mjs';
import { applyGapWords } from './style-gap-oracle.mjs';

const CORE_WASM_PATH = new URL('../../crates/audit-core/dist-v4/audit_core.wasm', import.meta.url);
const CORE_V3_WASM_PATH = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
const STYLE_WASM_PATH = new URL('../../crates/audit-style-kernel/dist/audit_style_kernel.wasm', import.meta.url);
const DEFAULT_VIEWPORT = { width: 800, height: 600, dpr: 1 };

let coreModuleCache = null;
let coreV3ModuleCache = null;
let styleModuleCache = null;
// M422: renderPlanMode defaults to 'kernel' (M387), so runtime construction
// validates the unified core as a render-plan core binding (ABI 2/3/4). The
// default fixture core is the ABI v4 default core (dist-v4), which also carries
// the v3 style kernel rows the v1 core predates.
function coreModule() {
  if (coreModuleCache === null) coreModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_WASM_PATH));
  return coreModuleCache;
}
function coreV3Module() {
  if (coreV3ModuleCache === null) coreV3ModuleCache = new WebAssembly.Module(fs.readFileSync(CORE_V3_WASM_PATH));
  return coreV3ModuleCache;
}
function styleModule() {
  if (styleModuleCache === null) styleModuleCache = new WebAssembly.Module(fs.readFileSync(STYLE_WASM_PATH));
  return styleModuleCache;
}
function makeCoreBinding() {
  const instance = new WebAssembly.Instance(coreModule(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}
// M347/M422: the M309 extras-only fail-closed row error is asserted against
// the ABI v3 profile explicitly; the default fixture core is dist-v4 (ABI v4).
function makeCoreV3Binding() {
  const instance = new WebAssembly.Instance(coreV3Module(), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

function buildAssembly({
  mode,
  html,
  cssTexts = [],
  viewport = DEFAULT_VIEWPORT,
  precompiledRules,
  unifiedCore = makeCoreBinding(),
  extra = {},
}) {
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const gl = createMockGL2({});
  const platform = createFakePlatform({ gl, viewport });
  const doc = buildDocumentFromHtml(html);
  const options = {
    platform,
    doc,
    precompiledRules: precompiledRules !== undefined
      ? precompiledRules
      : (mode === 'js' ? baked.table : baked.bytes),
    viewport,
    // M435: the default transition registry is active (the M422 pool-field gap
    // in the host animation sampler was fixed by M419); these fixtures now
    // exercise the default-transition kernel path end to end.
    ...extra,
  };
  if (unifiedCore !== null) options.unifiedCore = unifiedCore;
  if (mode !== undefined) options.styleKernelMode = mode;
  const handle = createAir1RuntimeAssembly(options);
  return { handle, doc, baked, platform, gl };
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

function pseudoNamesOf(resolver) {
  const fromKernel = Array.isArray(resolver.pseudoElementNames) ? resolver.pseudoElementNames : [];
  const names = new Set(fromKernel);
  if (typeof resolver.getPseudoRules === 'function') {
    for (const rule of resolver.getPseudoRules()) {
      if (rule && typeof rule.pseudoElement === 'string') names.add(rule.pseudoElement);
    }
  }
  return [...names].sort();
}

function describeNode(node) {
  const cls = node.className ? `.${String(node.className).split(/\s+/).join('.')}` : '';
  return `<${String(node.tagName || '?').toLowerCase()}${cls}${node.id ? `#${node.id}` : ''}>`;
}

function jsEffectiveOf(resolver, node, pseudoElement) {
  const entry = typeof resolver._lookupSideEntry === 'function'
    ? resolver._lookupSideEntry(node, pseudoElement)
    : null;
  return entry && entry.effective && typeof entry.effective.get === 'function' ? entry.effective : null;
}

// M272/M318: the kernel fills the StyleRecord v2 gap words (order 65/66,
// align-content 70, aspect-ratio 73/74, vertical-align keyword 85) from its
// computed effective declarations while the JS emitter leaves them unset; the
// JS expected row overlays the gap oracle derived from the JS resolver
// effective map (mirrors test/air-style-kernel/parity.test.mjs). Every other
// word stays an exact JS-emitter parity assertion.
function jsExpectedRow(resolver, node, rawRow, pseudoElement) {
  const words = Array.from(rawRow);
  applyGapWords(words, jsEffectiveOf(resolver, node, pseudoElement));
  return words;
}

/**
 * Build JS-mode and kernel-mode assemblies for the same document/rules,
 * resolve the tree in both, and assert full parity of the 128-word rev1 rows,
 * pseudo rows, resolved UST1 side tables, pseudo content and computedBox-facing
 * getters. `prepare(doc)` runs on both documents before resolve (e.g. pseudo
 * state writes) so both modes see identical inputs.
 */
function assertModeParity({
  html,
  cssTexts = [],
  queryViewport = { width: 800, height: 600 },
  kernelExtra = {},
  prepare,
  label,
}) {
  const js = buildAssembly({ mode: 'js', html, cssTexts, viewport: DEFAULT_VIEWPORT });
  const kernel = buildAssembly({
    mode: 'kernel',
    html,
    cssTexts,
    viewport: DEFAULT_VIEWPORT,
    extra: kernelExtra,
  });
  const dispose = () => {
    try { js.handle.dispose(); } catch (_jsDisposeError) { /* best effort */ }
    try { kernel.handle.dispose(); } catch (_kernelDisposeError) { /* best effort */ }
  };
  try {
    if (typeof prepare === 'function') {
      prepare(js.doc, kernel.doc);
    }
    const jsResolver = js.handle.styleResolver;
    const kernelResolver = kernel.handle.styleResolver;
    assert.equal(js.handle.styleKernelMode, 'js');
    assert.equal(kernel.handle.styleKernelMode, 'kernel');
    assert.equal(kernelResolver.styleKernelMode, 'kernel');
    assert.equal(typeof kernelResolver.report, 'function');

    const jsResult = jsResolver.resolveTree(js.handle.root, { viewport: queryViewport });
    const kernelResult = kernelResolver.resolveTree(kernel.handle.root, { viewport: queryViewport });
    assert.equal(kernelResult.styles, null, `${label}: kernel mode emits no v1 80-word styles map`);
    assert.equal(kernelResult.sideTables, null, `${label}: kernel mode emits no v1 side tables`);
    assert.equal(kernelResult.nodeErrors.length, 0, `${label}: no kernel row errors`);
    assert.equal(
      kernelResolver.getStyleRecordV2SideTables(),
      kernelResult.sideTablesV2,
      `${label}: side tables accessor matches the resolve result`,
    );

    const jsElements = collectElements(js.handle.root);
    const kernelElements = collectElements(kernel.handle.root);
    assert.equal(kernelElements.length, jsElements.length, `${label}: element count`);
    assert.equal(kernelResult.stylesV2.size, kernelElements.length, `${label}: stylesV2 covers every element`);

    const context = createStyleRecordV2EmitContext({ viewport: queryViewport });
    for (let i = 0; i < jsElements.length; i += 1) {
      const jsNode = jsElements[i];
      const kernelNode = kernelElements[i];
      const jsRow = emitStyleRecordV2ForNode(jsResolver, jsNode, { viewport: queryViewport, context });
      assert.ok(jsRow instanceof Uint32Array, `${label}: JS row for ${describeNode(jsNode)}`);
      const jsExpected = jsExpectedRow(jsResolver, jsNode, jsRow);
      const kernelRow = kernelResult.stylesV2.get(kernelNode);
      assert.ok(kernelRow instanceof Uint32Array, `${label}: kernel row for ${describeNode(kernelNode)}`);
      assert.deepEqual(
        Array.from(kernelRow),
        jsExpected,
        `${label}: 128-word rev1 row parity for ${describeNode(kernelNode)}`,
      );
      assert.deepEqual(
        Array.from(kernelResolver.getStyleRecordV2(kernelNode)),
        jsExpected,
        `${label}: getStyleRecordV2 parity for ${describeNode(kernelNode)}`,
      );
      assert.deepEqual(
        Array.from(jsResolver.getStyleRecordV2(jsNode)),
        Array.from(jsRow),
        `${label}: JS resolver row matches the emitter for ${describeNode(jsNode)}`,
      );
    }

    const pseudoNames = [...new Set([...pseudoNamesOf(jsResolver), ...pseudoNamesOf(kernelResolver)])].sort();
    for (let i = 0; i < jsElements.length; i += 1) {
      const jsNode = jsElements[i];
      const kernelNode = kernelElements[i];
      for (const pseudo of pseudoNames) {
        const jsPseudoRow = emitStyleRecordV2ForNode(jsResolver, jsNode, {
          viewport: queryViewport,
          pseudoElement: pseudo,
          context,
        });
        const kernelPseudoRow = kernelResolver.getStyleRecordV2(kernelNode, pseudo);
        if (jsPseudoRow === null) {
          assert.equal(kernelPseudoRow, null, `${label}: unmatched pseudo ${pseudo} on ${describeNode(kernelNode)}`);
        } else {
          assert.ok(kernelPseudoRow instanceof Uint32Array, `${label}: pseudo row ${pseudo} on ${describeNode(kernelNode)}`);
          assert.deepEqual(
            Array.from(kernelPseudoRow),
            jsExpectedRow(jsResolver, jsNode, jsPseudoRow, pseudo),
            `${label}: pseudo row ${pseudo} parity for ${describeNode(kernelNode)}`,
          );
        }
        const jsResolved = jsResolver.resolvePseudo(jsNode, pseudo, { viewport: queryViewport });
        const kernelResolved = kernelResolver.resolvePseudo(kernelNode, pseudo, { viewport: queryViewport });
        if (jsResolved === null) {
          assert.equal(kernelResolved, null, `${label}: resolvePseudo null parity ${pseudo} on ${describeNode(kernelNode)}`);
        } else {
          // JS `resolvePseudo` returns the v1 80-word record; the kernel facade
          // returns the authoritative 128-word v2 row (compare against the JS
          // resolver's v2 row, matching the M250 parity contract).
          const jsResolvedV2 = jsResolver.getStyleRecordV2(jsNode, pseudo);
          assert.ok(jsResolvedV2 instanceof Uint32Array, `${label}: JS v2 pseudo row ${pseudo} on ${describeNode(jsNode)}`);
          assert.deepEqual(
            Array.from(kernelResolved),
            jsExpectedRow(jsResolver, jsNode, jsResolvedV2, pseudo),
            `${label}: resolvePseudo parity ${pseudo} on ${describeNode(kernelNode)}`,
          );
        }
        assert.deepEqual(
          kernelResolver.getPseudoContent(kernelNode, pseudo, { viewport: queryViewport }),
          jsResolver.getPseudoContent(jsNode, pseudo, { viewport: queryViewport }),
          `${label}: getPseudoContent delegate parity ${pseudo} on ${describeNode(kernelNode)}`,
        );
      }
    }

    const kernelTables = kernelResult.sideTablesV2;
    assert.deepEqual(kernelTables, expectedSideTables(context.tables), `${label}: decoded UST1 side tables parity`);

    for (let i = 0; i < jsElements.length; i += 1) {
      const jsNode = jsElements[i];
      const kernelNode = kernelElements[i];
      assert.deepEqual(
        kernelResolver.getTableStyle(kernelNode),
        jsResolver.getTableStyle(jsNode),
        `${label}: getTableStyle parity for ${describeNode(kernelNode)}`,
      );
      assert.deepEqual(
        kernelResolver.getFlexBasis(kernelNode, { viewport: queryViewport }),
        jsResolver.getFlexBasis(jsNode, { viewport: queryViewport }),
        `${label}: getFlexBasis parity for ${describeNode(kernelNode)}`,
      );
      assert.equal(
        kernelResolver.getRootFontSize(kernelNode, { viewport: queryViewport }),
        jsResolver.getRootFontSize(jsNode, { viewport: queryViewport }),
        `${label}: getRootFontSize parity for ${describeNode(kernelNode)}`,
      );
      const jsEntry = jsResolver._lookupSideEntry(jsNode);
      const jsOverflow = jsEntry && jsEntry.effective ? jsEntry.effective.get('text-overflow') : undefined;
      assert.equal(
        kernelResolver.getTextOverflow(kernelNode),
        jsOverflow === undefined ? undefined : jsOverflow,
        `${label}: getTextOverflow parity for ${describeNode(kernelNode)}`,
      );
      const jsValign = jsEntry && jsEntry.effective ? jsEntry.effective.get('vertical-align') : undefined;
      const kernelValign = kernelResolver.getVerticalAlign(kernelNode);
      if (jsValign === undefined) {
        assert.equal(kernelValign, undefined, `${label}: undeclared vertical-align undefined for ${describeNode(kernelNode)}`);
      } else if (/^[+-]?\d/.test(String(jsValign).trim())) {
        assert.equal(kernelValign, String(jsValign).trim(), `${label}: numeric vertical-align parity for ${describeNode(kernelNode)}`);
      } else {
        // M272: the kernel fills word 85 with the keyword code
        // (STYLE_V2_ENUM.verticalAlign), so keyword vertical-align returns the
        // same keyword as the JS resolver effective map.
        const expectedKeyword = String(jsValign).trim().replace(/\s*!important\s*$/i, '').trim().toLowerCase();
        assert.equal(kernelValign, expectedKeyword, `${label}: keyword vertical-align parity for ${describeNode(kernelNode)}`);
      }
    }
    return { js, kernel, jsResult, kernelResult, jsResolver, kernelResolver, context, elements: kernelElements, dispose };
  } catch (err) {
    dispose();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 1. Mode selection: default kernel mode + explicit js opt-out
// ---------------------------------------------------------------------------

test('M260/M453 default kernel mode constructs the facade and explicit js mode keeps StyleResolver', () => {
  const defaultBuilt = buildAssembly({
    mode: undefined,
    html: '<div class="a">x</div>',
    cssTexts: ['.a { color: #112233 }'],
  });
  try {
    assert.equal(defaultBuilt.handle.styleKernelMode, 'kernel', 'unset styleKernelMode defaults to kernel (M453)');
    assert.equal(defaultBuilt.handle.styleKernelFacade !== null, true, 'default kernel mode built the facade');
    assert.equal(defaultBuilt.handle.styleResolver instanceof StyleResolver, false, 'default resolver is the kernel view');
    assert.equal(defaultBuilt.handle.styleResolver.name, 'style-kernel-resolver');
    assert.equal(defaultBuilt.handle.styleResolver.styleKernelMode, 'kernel');
  } finally {
    defaultBuilt.handle.dispose();
  }

  const jsBuilt = buildAssembly({
    mode: 'js',
    html: '<div class="a">x</div>',
    cssTexts: ['.a { color: #112233 }'],
  });
  try {
    assert.equal(jsBuilt.handle.styleKernelMode, 'js', 'explicit js opts out of the kernel default');
    assert.equal(jsBuilt.handle.styleKernelFacade, null);
    assert.equal(jsBuilt.handle.styleResolver instanceof StyleResolver, true);
    const res = jsBuilt.handle.styleResolver.resolveTree(jsBuilt.handle.root, { viewport: { width: 800, height: 600 } });
    assert.equal(res.styles instanceof Map, true, 'js mode keeps emitting the v1 80-word styles map');
    assert.equal(res.stylesV2 instanceof Map, true);
  } finally {
    jsBuilt.handle.dispose();
  }

  const kernelBuilt = buildAssembly({
    mode: 'kernel',
    html: '<div class="a">x</div>',
    cssTexts: ['.a { color: #112233 }'],
  });
  try {
    const view = kernelBuilt.handle.styleResolver;
    assert.equal(kernelBuilt.handle.styleKernelMode, 'kernel');
    assert.equal(view instanceof StyleResolver, false, 'kernel mode resolver is the facade view, not StyleResolver');
    assert.equal(view.name, 'style-kernel-resolver');
    assert.equal(view.styleKernelMode, 'kernel');
    assert.equal(view.kernelFacade, kernelBuilt.handle.styleKernelFacade);
    assert.equal(view.kernelFacade.styleResolver, undefined, 'the underlying facade is not the resolver');
    const report = view.report();
    assert.equal(report.mode, 'unified-core');
    assert.equal(report.kernelKind, 'adapter');
    assert.equal(report.schemaRev, 2);
    assert.equal(report.includeBaseHideRules, true);
    assert.equal(report.hasContentDelegate, true);
    // M309 facade getters are forwarded as functions; the remaining unsupported
    // members and JS-private internals stay omitted so consumers gate on `typeof`.
    for (const name of [
      'getMarginAuto', 'getGridStyle', 'getBackgroundLayers', 'getStyleShadows',
      'getAnimationStyle', 'getFlexStyle', 'getAlignSelf', 'getAlignContent',
      'getFlexOrder', 'getAspectRatio', 'getTextStyle', 'getComputedBox',
    ]) {
      assert.equal(typeof view[name], 'function', `kernel resolver view exposes ${name}`);
    }
    for (const name of [
      'getBoxExtras', 'getTableSpan', 'getCalcLengths', 'getMathLengthDecomps',
      'getSideTables', 'setRules', '_lookupSideEntry', '_tables', '_cache',
    ]) {
      assert.equal(typeof view[name], 'undefined', `kernel resolver view omits ${name}`);
    }
    for (const name of [
      'resolveTree', 'resolveDirty', 'expandDirty', 'resolveNode', 'resolvePseudo',
      'getStyleRecordV2', 'getStyleRecordV2Error', 'getStyleRecordV2SideTables',
      'getRootFontSize', 'getTextOverflow', 'getVerticalAlign', 'getFlexBasis',
      'getTableStyle', 'getPseudoRules', 'getPseudoContent', 'invalidateAll',
    ]) {
      assert.equal(typeof view[name], 'function', `kernel resolver view exposes ${name}`);
    }
  } finally {
    kernelBuilt.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 2. Parity fixtures: plain styles, gridTracks, env, media/pseudo states,
//    pseudo-element rows, box extras / side rows, table styles
// ---------------------------------------------------------------------------

test('M260 parity: plain styles + inherited layout rows (JS vs kernel)', () => {
  const parity = assertModeParity({
    html: '<div id="box" class="box"><span id="child" class="child">hi</span></div><p id="plain">p</p>',
    cssTexts: [
      '.box { display: flex; flex-direction: column; width: 120px; height: 40px; color: #112233; background-color: #ff0000; }',
      '.box .child { margin: 2px 3px; font-size: 14px; }',
      'p { opacity: 0.5; }',
    ],
    label: 'plain',
  });
  try {
    assert.equal(parity.kernelResult.stylesV2.size, parity.elements.length, 'rows cover every element');
    assert.equal(parity.kernelResolver.pseudoElementNames.length, 0, 'no pseudo rules captured');
    assert.deepEqual(parity.kernelResolver.getPseudoRules(), []);
  } finally {
    parity.dispose();
  }
});

test('M260 parity: gridTracks + env safe-area insets (JS vs kernel)', () => {
  const cssTexts = [
    '.g-cols { display: grid; grid-template-columns: 1fr 1fr; }',
    '.g-rows { display: grid; grid-template-rows: 1fr 2fr; }',
    '.g-both { display: grid; grid-template-columns: 100px 1fr; grid-template-rows: 50px auto; }',
    '.g-af { display: grid; grid-template-columns: 1fr; grid-auto-flow: column dense; }',
    '.g-lines { display: grid; grid-template-columns: 1fr; grid-column-start: header; grid-column-end: span 2 header; grid-row-start: 2; grid-row-end: span 3; }',
    '.g-names { display: grid; grid-template-columns: [col-a] 1fr [col-b] 2fr [col-c]; grid-template-rows: [row-a] 10px [row-b]; grid-column-start: main; grid-row-end: span row-a; }',
    '.g-repeat { display: grid; grid-template-columns: repeat(2, 10px 20px) repeat(auto-fill, minmax(40px, 1fr)); }',
    '.g-calc { display: grid; grid-template-columns: calc(10% + 2px) calc(10px + 5px) 2em; }',
    '.g-env { display: grid; grid-template-columns: calc(10px + env(safe-area-inset-left)) 1fr; }',
    '.env-pad { padding-left: calc(10px + env(safe-area-inset-left)); }',
    '.env-fallback { padding-left: env(unknown-var, 12px); }',
    '.env-var { --pad: env(unknown-var, 12px); padding-left: var(--pad); }',
  ];
  const classes = cssTexts.map((text) => text.slice(1, text.indexOf(' ')));
  const html = classes.map((cls) => `<div class="${cls}"></div>`).join('');
  const insets = { top: 47, right: 5, bottom: 34, left: 2 };
  const parity = assertModeParity({
    html,
    cssTexts,
    queryViewport: { width: 1000, height: 800, safeAreaInsets: insets },
    label: 'grid/env',
  });
  try {
    const { kernelResolver, kernelResult, kernel, js } = parity;
    const tables = kernelResult.sideTablesV2;
    assert.ok(Array.isArray(tables.gridTracks) && tables.gridTracks.length > 0, 'kernel gridTracks rows emitted');
    assert.ok(tables.gridLineNames.length > 0, 'gridLineNames pool emitted');
    const envNode = kernel.doc.querySelector('.env-pad');
    const envFields = decodeStyleRecordV2Fields(kernelResolver.getStyleRecordV2(envNode), tables);
    assert.equal(envFields.lengths.paddingLeft.value, 12, 'env(safe-area-inset-left)=2 + 10px');
    const envFallback = decodeStyleRecordV2Fields(
      kernelResolver.getStyleRecordV2(kernel.doc.querySelector('.env-fallback')),
      tables,
    );
    assert.equal(envFallback.lengths.paddingLeft.value, 12, 'env() fallback applies');
    // Live insets flow through the kernel resolver viewport.
    const noInsets = kernelResolver.resolveTree(kernel.handle.root, { viewport: { width: 1000, height: 800 } });
    assert.notEqual(
      Array.from(noInsets.stylesV2.get(envNode)).join(','),
      Array.from(kernelResult.stylesV2.get(envNode)).join(','),
      'dropping safe-area insets changes the resolved row',
    );
    const jsNoInsets = js.handle.styleResolver.resolveTree(js.handle.root, { viewport: { width: 1000, height: 800 } });
    assert.deepEqual(
      Array.from(noInsets.stylesV2.get(envNode)),
      Array.from(jsNoInsets.stylesV2.get(js.handle.doc.querySelector('.env-pad'))),
      'no-insets rows stay in parity',
    );
  } finally {
    parity.dispose();
  }
});

test('M260 parity: media + pseudo-state context across viewports (JS vs kernel)', () => {
  const cssTexts = [
    '@media (pointer: coarse) { .m-pointer { color: #ff0000; } }',
    '@media (hover: none) { .m-hover-none { color: #00ff00; } }',
    '@media (min-aspect-ratio: 16/9) { .m-aspect { color: #0000ff; } }',
    '@media (prefers-reduced-motion: reduce) { .m-reduce { display: none; } }',
    '@media (min-width: 800px) { .m-width { opacity: 0.5; } }',
    '.st:hover { color: #123456; }',
    '.st:focus { opacity: 0.25; }',
    '.st:checked { border-top-width: 3px; }',
    '.st:disabled { opacity: 0.4; }',
    '.st:enabled { border-left-width: 2px; }',
    'input:disabled { color: #111111; }',
  ];
  const html = [
    '<div class="m-pointer"></div>',
    '<div class="m-hover-none"></div>',
    '<div class="m-aspect"></div>',
    '<div class="m-reduce"></div>',
    '<div class="m-width"></div>',
    '<div id="st" class="st"></div>',
    '<input id="checked" class="st" checked>',
    '<button id="disabled" class="st" disabled></button>',
  ].join('');
  const prepare = (jsDoc, kernelDoc) => {
    jsDoc.getElementById('st').setPseudoState('hover', true);
    jsDoc.getElementById('st').setPseudoState('focus', true);
    kernelDoc.getElementById('st').setPseudoState('hover', true);
    kernelDoc.getElementById('st').setPseudoState('focus', true);
  };

  // Desktop default context.
  const desktop = assertModeParity({
    html,
    cssTexts,
    prepare,
    queryViewport: { width: 1000, height: 800 },
    label: 'media desktop',
  });
  let mobile = null;
  let duck = null;
  let wide = null;
  try {
    const desktopPointer = decodeStyleRecordV2Fields(
      desktop.kernelResolver.getStyleRecordV2(desktop.kernel.doc.querySelector('.m-pointer')),
      desktop.kernelResult.sideTablesV2,
    );
    assert.equal(desktopPointer.paint.color[0], 0, 'pointer:coarse inactive on desktop');
    const desktopHover = decodeStyleRecordV2Fields(
      desktop.kernelResolver.getStyleRecordV2(desktop.kernel.doc.getElementById('st')),
      desktop.kernelResult.sideTablesV2,
    );
    assert.equal(desktopHover.paint.color[0] > 0 && desktopHover.paint.color[1] > 0, true, 'hover state color applied');

    // Mobile context through viewport fields.
    mobile = assertModeParity({
      html,
      cssTexts,
      prepare,
      queryViewport: {
        width: 390,
        height: 844,
        pointer: 'coarse',
        hover: 'none',
        prefersReducedMotion: 'reduce',
        aspectRatio: '9/19.5',
      },
      label: 'media mobile',
    });
    const mobilePointer = decodeStyleRecordV2Fields(
      mobile.kernelResolver.getStyleRecordV2(mobile.kernel.doc.querySelector('.m-pointer')),
      mobile.kernelResult.sideTablesV2,
    );
    assert.equal(mobilePointer.paint.color[0], 1, 'pointer:coarse active on mobile');
    const mobileReduce = decodeStyleRecordV2Fields(
      mobile.kernelResolver.getStyleRecordV2(mobile.kernel.doc.querySelector('.m-reduce')),
      mobile.kernelResult.sideTablesV2,
    );
    assert.equal(mobileReduce.enums.display, 1, 'prefers-reduced-motion: reduce hides .m-reduce');

    // Duck-typed env/media sources encode the same media block.
    duck = assertModeParity({
      html,
      cssTexts,
      prepare,
      queryViewport: {
        width: 390,
        height: 844,
        env: { pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce' },
        media: { aspectRatio: '9/19.5' },
      },
      label: 'media duck-types',
    });
    assert.deepEqual(
      Array.from(duck.kernelResult.stylesV2.get(duck.kernel.doc.querySelector('.m-pointer'))),
      Array.from(mobile.kernelResult.stylesV2.get(mobile.kernel.doc.querySelector('.m-pointer'))),
      'duck-typed env/media match mobile viewport rows',
    );

    // Wide aspect ratio activates min-aspect-ratio: 16/9.
    wide = assertModeParity({
      html,
      cssTexts,
      prepare,
      queryViewport: { width: 1600, height: 800 },
      label: 'media wide',
    });
    const wideAspect = decodeStyleRecordV2Fields(
      wide.kernelResolver.getStyleRecordV2(wide.kernel.doc.querySelector('.m-aspect')),
      wide.kernelResult.sideTablesV2,
    );
    assert.equal(wideAspect.paint.color[2], 1, 'min-aspect-ratio: 16/9 matches a 2:1 viewport');
  } finally {
    desktop.dispose();
    if (mobile) mobile.dispose();
    if (duck) duck.dispose();
    if (wide) wide.dispose();
  }
});

test('M260 parity: pseudo-element rows + content delegate (JS vs kernel)', () => {
  const cssTexts = [
    'div::before { content: "x"; color: #ff0000; display: block; }',
    'div::after { content: none; color: #00ff00; }',
    '.card:hover::before { color: #0000ff; }',
    '.nomatch::before { color: #abcdef; }',
  ];
  const html = '<div id="card" class="card"></div><div id="plain" class="plain"></div><span id="span" class="nomatch"></span>';
  const prepare = (jsDoc, kernelDoc) => {
    jsDoc.getElementById('card').setPseudoState('hover', true);
    kernelDoc.getElementById('card').setPseudoState('hover', true);
  };
  const parity = assertModeParity({
    html,
    cssTexts,
    prepare,
    label: 'pseudo',
  });
  try {
    const { kernelResolver, jsResolver, kernel, kernelResult } = parity;
    assert.deepEqual(jsResolver.pseudoElementNames, undefined, 'JS resolver has no pseudoElementNames field');
    assert.deepEqual(kernelResolver.pseudoElementNames, ['::before', '::after']);
    assert.deepEqual(
      kernelResolver.getPseudoRules().map((rule) => rule.pseudoElement),
      ['::before', '::after'],
    );
    assert.deepEqual(kernelResolver.getPseudoRules(':before').map((rule) => rule.pseudoElement), ['::before']);
    assert.deepEqual(kernelResolver.getPseudoRules('::bogus'), []);

    const card = kernel.doc.getElementById('card');
    const before = kernelResolver.resolvePseudo(card, '::before', { viewport: { width: 800, height: 600 } });
    const beforeFields = decodeStyleRecordV2Fields(before, kernelResult.sideTablesV2);
    assert.equal(beforeFields.paint.color[2], 1, '.card:hover::before color B = 1');
    assert.equal(beforeFields.enums.display, 2, '::before display: block (kernel row enum)');
    const noHover = kernelResolver.resolvePseudo(card, '::before', {
      viewport: { width: 800, height: 600 },
      pseudoStates: () => [],
    });
    assert.notDeepEqual(Array.from(noHover), Array.from(before), 'hover state changes the pseudo row');
    assert.equal(kernelResolver.resolvePseudo(card, '::bogus', { viewport: { width: 800, height: 600 } }), null);
    assert.equal(kernelResolver.resolvePseudo(card, 'not a pseudo', { viewport: { width: 800, height: 600 } }), null);
    assert.equal(
      kernelResolver.getPseudoContent(card, '::before', { viewport: { width: 800, height: 600 } }).text,
      'x',
      'content delegates to the JS getPseudoContent path',
    );
    // Direct content lookup without options resolves against the assembly viewport.
    assert.equal(kernelResolver.getPseudoContent(card, '::before').text, 'x');
    assert.deepEqual(
      kernelResolver.getPseudoContent(kernel.doc.getElementById('span'), '::after', { viewport: { width: 800, height: 600 } }),
      jsResolver.getPseudoContent(kernel.doc.getElementById('span'), '::after', { viewport: { width: 800, height: 600 } }),
      'unmatched pseudo content parity',
    );
  } finally {
    parity.dispose();
  }
});

test('M260 parity: counters delegate to the JS content path (kernel gap)', () => {
  const cssTexts = [
    '.list { counter-reset: item; }',
    '.list > li::before { content: counter(item); counter-increment: item; display: inline; }',
  ];
  const html = '<ul class="list"><li id="a">a</li><li id="b">b</li></ul>';
  const parity = assertModeParity({
    html,
    cssTexts,
    label: 'counters',
  });
  try {
    const { kernelResolver, jsResolver, kernel } = parity;
    const li = kernel.doc.getElementById('a');
    const info = kernelResolver.getPseudoContent(li, '::before', { viewport: { width: 800, height: 600 } });
    const jsInfo = jsResolver.getPseudoContent(kernel.doc.getElementById('a'), '::before', { viewport: { width: 800, height: 600 } });
    assert.deepEqual(info, jsInfo, 'counter() content resolves through the JS delegate identically');
    assert.equal(info.kind, 'string');
    assert.equal(info.raw, 'counter(item)');
    assert.equal(typeof info.text, 'string');
  } finally {
    parity.dispose();
  }
});

test('M260 parity: table styles, box extras side rows and computedBox-facing getters (JS vs kernel)', () => {
  const classRules = [
    '.table-a { display: table; table-layout: fixed; border-collapse: collapse; border-spacing: 2px 4px; caption-side: bottom; empty-cells: hide; }',
    '.table-b { display: table; table-layout: auto; border-collapse: separate; border-spacing: 3px; caption-side: top; empty-cells: show; }',
    '.flex-px { display: flex; flex-basis: 50px; }',
    '.flex-pct { display: flex; flex-basis: 25%; }',
    '.flex-auto { display: flex; flex-basis: auto; }',
    '.flex-content { display: flex; flex-basis: content; }',
    '.flex-ch { display: flex; flex-basis: 3ch; }',
    '.flex-calc { display: flex; flex-basis: calc(10% + 2px); }',
    '.flex-em { display: flex; flex-basis: 2em; }',
    '.overflow-ellipsis { text-overflow: ellipsis; }',
    '.overflow-clip { text-overflow: clip; }',
    '.valign-kw { vertical-align: middle; }',
    '.valign-px { vertical-align: 2px; }',
    '.valign-pct { vertical-align: -10%; }',
    '.root-font { font-size: 12px; }',
    '.rich { box-shadow: 1px 2px 3px #112233; text-shadow: 0 1px 2px #445566; background-image: linear-gradient(90deg, #ff0000, #00ff00), url(a.png); background-size: cover; background-position: left 10px top; background-repeat: no-repeat; transform: translate(10%, 20%) rotate(45deg); transform-origin: 10px 20px; animation: spin 1s linear infinite; clip-path: inset(1px 2px 3px 4px); filter: blur(2px); backdrop-filter: grayscale(0.5); object-fit: cover; object-position: 10% 20%; }',
  ];
  // Root font size lives on the document root element (`<html>`), so the rem
  // base comes from the html rule while `.root-font` exercises a per-node
  // font-size.
  const cssTexts = [...classRules, 'html { font-size: 20px; }'];
  const classes = classRules.map((text) => text.slice(1, text.indexOf(' ')));
  const html = classes.map((cls) => `<div id="${cls}" class="${cls}"></div>`).join('');
  const parity = assertModeParity({
    html,
    cssTexts,
    label: 'getters+side rows',
  });
  try {
    const { kernelResolver, kernelResult, kernel } = parity;
    const tables = kernelResult.sideTablesV2;
    for (const kind of [
      'shadows', 'backgroundLayers', 'gradients', 'images', 'transforms', 'animations',
      'clipShapes', 'filters', 'backdropFilters', 'textExtras', 'tableStyles', 'gridTracks',
    ]) {
      assert.ok(Array.isArray(tables[kind]), `side table ${kind} present`);
    }
    for (const kind of [
      'shadows', 'backgroundLayers', 'gradients', 'images', 'transforms', 'animations',
      'clipShapes', 'filters', 'backdropFilters', 'textExtras', 'tableStyles',
    ]) {
      assert.ok(tables[kind].length > 0, `side table ${kind} exercised by the fixture`);
    }
    const byId = (id) => kernel.doc.getElementById(id);
    assert.equal(kernelResolver.getTableStyle(byId('table-a')).tableLayout, 'fixed');
    assert.equal(kernelResolver.getTableStyle(byId('table-b')).borderCollapse, 'separate');
    assert.equal(kernelResolver.getTableStyle(byId('flex-px')), null);
    assert.deepEqual(kernelResolver.getFlexBasis(byId('flex-content'), { viewport: { width: 800, height: 600 } }), 'content');
    assert.equal(kernelResolver.getTextOverflow(byId('overflow-ellipsis')), 'ellipsis');
    assert.equal(kernelResolver.getTextOverflow(byId('overflow-clip')), 'clip');
    assert.equal(kernelResolver.getVerticalAlign(byId('valign-px')), '2px');
    assert.equal(kernelResolver.getVerticalAlign(byId('valign-pct')), '-10%');
    // M272: keyword vertical-align reads word 85 (STYLE_V2_ENUM.verticalAlign.middle = 2).
    assert.equal(kernelResolver.getVerticalAlign(byId('valign-kw')), 'middle');
    assert.equal(kernelResolver.getRootFontSize(byId('root-font'), { viewport: { width: 800, height: 600 } }), 20);
    const richFields = decodeStyleRecordV2Fields(kernelResolver.getStyleRecordV2(byId('rich')), tables);
    for (const side of ['shadow', 'backgroundLayers', 'transform', 'animations', 'clipShape']) {
      assert.ok(richFields.side[side], `.rich side row ref ${side} resolves`);
    }
    // M309 getters are exposed on the view as functions; the remaining
    // unsupported members stay omitted so consumers gate on `typeof`.
    for (const name of [
      'getMarginAuto', 'getGridStyle', 'getBackgroundLayers', 'getStyleShadows',
      'getAnimationStyle', 'getFlexStyle', 'getAlignSelf', 'getAlignContent',
      'getFlexOrder', 'getAspectRatio', 'getTextStyle', 'getComputedBox',
    ]) {
      assert.equal(typeof kernelResolver[name], 'function', `kernel resolver view exposes ${name}`);
    }
    for (const name of [
      'getBoxExtras', 'getTableSpan', 'getCalcLengths', 'getMathLengthDecomps',
      'getSideTables', 'setRules',
    ]) {
      assert.equal(name in kernelResolver, false, `kernel resolver view omits ${name}`);
    }
  } finally {
    parity.dispose();
  }
});

// ---------------------------------------------------------------------------
// 3. resolveDirty / resolveNode / expandDirty / invalidate semantics
// ---------------------------------------------------------------------------

test('M260 kernel mode: resolveDirty row-diff, resolveNode, expandDirty and invalidation', () => {
  const cssTexts = [
    '.a { color: #111111; }',
    '.b { color: #222222; }',
    '.a .child { letter-spacing: 3px; }',
  ];
  const html = '<div id="a" class="a"><span id="child" class="child"></span></div><div id="b" class="b"></div>';
  const js = buildAssembly({ mode: 'js', html, cssTexts });
  const kernel = buildAssembly({ mode: 'kernel', html, cssTexts });
  try {
    const jsResolver = js.handle.styleResolver;
    const kernelResolver = kernel.handle.styleResolver;
    const viewport = { width: 1000, height: 800 };
    jsResolver.resolveTree(js.handle.root, { viewport });
    const first = kernelResolver.resolveTree(kernel.handle.root, { viewport });
    const elements = collectElements(kernel.handle.root);
    assert.equal(first.recomputedCount, elements.length, 'first resolve reports every element recomputed');
    assert.equal(first.cacheHitCount, 0);
    const again = kernelResolver.resolveTree(kernel.handle.root, { viewport });
    assert.equal(again.recomputedCount, 0, 'unchanged re-resolve is a cache hit');
    assert.equal(again.cacheHitCount, elements.length);

    // Class mutation on `a`: only `a` and its descendant `child` change rows.
    js.doc.getElementById('a').className = 'b';
    kernel.doc.getElementById('a').className = 'b';
    const jsDirty = jsResolver.resolveDirty([{ node: js.doc.getElementById('a'), mask: DIRTY.CLASS }], { viewport });
    const kernelDirty = kernelResolver.resolveDirty(
      [{ node: kernel.doc.getElementById('a'), mask: DIRTY.CLASS }],
      { viewport },
    );
    assert.equal(kernelDirty.recomputedCount, kernelDirty.recomputedNodes.length);
    assert.deepEqual(
      new Set(kernelDirty.recomputedNodes),
      new Set([kernel.doc.getElementById('a'), kernel.doc.getElementById('child')]),
      'row diff reports only the mutated element and its dependent descendant',
    );
    assert.equal(kernelDirty.cacheHitCount, elements.length - kernelDirty.recomputedCount, 'unchanged siblings are cache hits');
    assert.equal(jsDirty.recomputedNodes.length, kernelDirty.recomputedNodes.length, 'recomputed set size matches JS');
    for (const id of ['a', 'child', 'b']) {
      assert.deepEqual(
        Array.from(kernelResolver.getStyleRecordV2(kernel.doc.getElementById(id))),
        Array.from(jsResolver.getStyleRecordV2(js.doc.getElementById(id))),
        `post-mutation row parity for #${id}`,
      );
    }

    // Identical dirty batch with no mutation: zero recomputed nodes.
    const noop = kernelResolver.resolveDirty(
      [{ node: kernel.doc.getElementById('a'), mask: DIRTY.CLASS }],
      { viewport },
    );
    assert.equal(noop.recomputedCount, 0);
    assert.equal(noop.cacheHitCount, elements.length);

    // expandDirty stage-1 normalization: dedup + mask merge, no JS fan-out.
    const nodeA = kernel.doc.getElementById('a');
    const nodeB = kernel.doc.getElementById('b');
    const expanded = kernelResolver.expandDirty([
      { node: nodeA, mask: DIRTY.CLASS },
      { node: nodeA, mask: DIRTY.ATTR },
      { node: nodeB },
    ]);
    assert.equal(expanded.length, 2);
    assert.equal(expanded[0].node, nodeA);
    assert.equal(expanded[0].mask, DIRTY.CLASS | DIRTY.ATTR);
    assert.equal(expanded[1].node, nodeB);
    assert.deepEqual(kernelResolver.expandDirty([]), []);

    // resolveNode returns the same row; non-elements return null.
    assert.deepEqual(
      Array.from(kernelResolver.resolveNode(nodeA, { viewport })),
      Array.from(kernelResolver.getStyleRecordV2(nodeA)),
    );
    assert.equal(kernelResolver.resolveNode({ nodeType: 3, tagName: '#TEXT', childNodes: [] }, { viewport }), null);

    // invalidateAll makes the next resolve report every element recomputed.
    const generationBefore = kernelResolver.generation;
    kernelResolver.invalidateAll();
    assert.ok(kernelResolver.generation > generationBefore, 'invalidateAll bumps generation');
    const afterInvalidate = kernelResolver.resolveTree(kernel.handle.root, { viewport });
    assert.equal(afterInvalidate.recomputedCount, elements.length);
    assert.equal(typeof kernelResolver._pseudoEpoch, 'number');
    assert.equal(kernelResolver._pseudoEpoch, 0);
    assert.equal(kernelResolver.invalidatePseudoState(), 0);
    assert.equal(kernelResolver.invalidate(), 0);
  } finally {
    js.handle.dispose();
    kernel.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Kernel-mode layout parity + render-frame rendering (M347 W3.5 S3 unlock)
// ---------------------------------------------------------------------------

test('M260 kernel mode: layout boxes match JS mode; renderFrame renders', () => {
  const cssTexts = [
    '.box { width: 120px; height: 40px; }',
    '.row { display: flex; gap: 4px; }',
    '.item { width: 50px; height: 20px; }',
    '.g { display: grid; grid-template-columns: 1fr 2fr; width: 150px; }',
    '.gi { height: 20px; }',
  ];
  const html = [
    '<div id="box" class="box"></div>',
    '<div id="row" class="row"><div id="i1" class="item"></div><div id="i2" class="item"></div></div>',
    '<div id="g" class="g"><div id="g1" class="gi"></div><div id="g2" class="gi"></div></div>',
  ].join('');
  const js = buildAssembly({ mode: 'js', html, cssTexts });
  const kernel = buildAssembly({ mode: 'kernel', html, cssTexts });
  try {
    js.handle.runtime.handleDirty([{ node: js.handle.root, mask: null }]);
    kernel.handle.runtime.handleDirty([{ node: kernel.handle.root, mask: null }]);
    const jsSync = js.handle.runtime.ensureLayoutCurrent();
    const kernelSync = kernel.handle.runtime.ensureLayoutCurrent();
    assert.equal(jsSync.updated, true);
    assert.equal(kernelSync.updated, true);
    assert.equal(kernelSync.layoutRan, true, 'kernel mode lays out from v2 rows + side tables');
    for (const id of ['box', 'row', 'i1', 'i2', 'g', 'g1', 'g2']) {
      const jsBox = js.handle.runtime.getLayoutBox(js.doc.getElementById(id));
      const kernelBox = kernel.handle.runtime.getLayoutBox(kernel.doc.getElementById(id));
      assert.ok(jsBox && kernelBox, `layout box for #${id}`);
      assert.deepEqual(
        { x: kernelBox.x, y: kernelBox.y, w: kernelBox.w, h: kernelBox.h },
        { x: jsBox.x, y: jsBox.y, w: jsBox.w, h: jsBox.h },
        `kernel layout box parity for #${id}`,
      );
    }
    // Grid tracks resolve through the kernel side rows: 1fr/2fr of 150px.
    assert.equal(kernel.handle.runtime.getLayoutBox(kernel.doc.getElementById('g1')).w, 50);
    assert.equal(kernel.handle.runtime.getLayoutBox(kernel.doc.getElementById('g2')).w, 100);

    // M347 (W3.5 S3): the fail-closed render gate is gone — kernel mode renders
    // from the v2 rows + UST1 side tables with the same frame counters as JS.
    const jsFrame = js.handle.renderFrame(16);
    const kernelFrame = kernel.handle.renderFrame(16);
    assert.equal(jsFrame.rendered, true);
    assert.equal(kernelFrame.rendered, true, 'handle.renderFrame renders in kernel mode');
    assert.equal(kernelFrame.instanceCount, jsFrame.instanceCount, 'kernel instance count parity');
    assert.equal(kernelFrame.drawCalls, jsFrame.drawCalls, 'kernel draw call parity');
    assert.equal(kernelFrame.drawnBoxes, jsFrame.drawnBoxes, 'kernel drawn box parity');
    assert.equal(kernelFrame.drawnTextRuns, jsFrame.drawnTextRuns);
    assert.equal(kernelFrame.drawnGlyphs, jsFrame.drawnGlyphs);
    // Direct `handle.runtime.renderFrame()` is no longer wrapped with a throwing
    // guard: the frame succeeds (clean reuse or rebuild) instead of throwing.
    const directKernelFrame = kernel.handle.runtime.renderFrame(16);
    assert.notEqual(directKernelFrame.rendered, undefined);
    assert.equal(directKernelFrame.error, undefined);
  } finally {
    js.handle.dispose();
    kernel.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4b. M347 (W3.5 S3) render-plan parity: kernel style mode vs JS style mode
// ---------------------------------------------------------------------------

const M347_PARITY_CSS = [
  '.box { width: 120px; height: 40px; background: #ff0000; border: 2px solid #00ff00; border-radius: 6px; }',
  '.auto { width: 60px; height: 20px; margin: 0 auto; background: #010203; }',
  '.row { display: flex; gap: 4px; align-items: flex-start; }',
  '.item { width: 50px; height: 20px; background: #0000ff; }',
  '.item2 { width: 50px; height: 20px; align-self: flex-end; background: #00ffff; }',
  '.ar { width: 40px; aspect-ratio: 2 / 1; background: #ff00ff; }',
  '.badge::before { content: ""; display: inline-block; width: 12px; height: 12px; background: #123456; }',
  '.badge::after { content: ""; width: 8px; height: 8px; background: #654321; }',
  '.g { display: grid; grid-template-columns: 1fr 2fr; width: 150px; }',
  '.gi { height: 20px; background: #abcdef; }',
];
const M347_PARITY_HTML = [
  '<div id="box" class="box"></div>',
  '<div id="auto" class="auto"></div>',
  '<div id="row" class="row"><div id="i1" class="item"></div><div id="i2" class="item2"></div></div>',
  '<div id="ar" class="ar"></div>',
  '<div id="badge" class="badge"></div>',
  '<div id="g" class="g"><div id="g1" class="gi"></div><div id="g2" class="gi"></div></div>',
].join('');
const M347_PARITY_IDS = ['box', 'auto', 'row', 'i1', 'i2', 'ar', 'badge', 'g', 'g1', 'g2'];

function f32InstanceFields(instances) {
  return instances.map((entry) => {
    const out = {};
    for (const key of Object.keys(entry)) {
      const value = entry[key];
      out[key] = Array.isArray(value)
        ? value.map((v) => Math.round(Math.fround(v) * 1e4) / 1e4)
        : value;
    }
    return out;
  });
}

test('M347 style kernel mode: render plan parity vs JS mode (pseudo/flex/grid/margin-auto/aspect-ratio/radius)', () => {
  const js = buildAssembly({ mode: 'js', html: M347_PARITY_HTML, cssTexts: M347_PARITY_CSS });
  const kernel = buildAssembly({ mode: 'kernel', html: M347_PARITY_HTML, cssTexts: M347_PARITY_CSS });
  try {
    for (const built of [js, kernel]) {
      built.handle.runtime.handleDirty([{ node: built.handle.root, mask: null }]);
      assert.equal(built.handle.runtime.ensureLayoutCurrent().updated, true);
    }
    // Layout box parity across every fixture node (margin auto, flex
    // align-self, aspect-ratio, grid tracks, pseudo-expanded badge height).
    for (const id of M347_PARITY_IDS) {
      const jsBox = js.handle.runtime.getLayoutBox(js.doc.getElementById(id));
      const kernelBox = kernel.handle.runtime.getLayoutBox(kernel.doc.getElementById(id));
      assert.ok(jsBox && kernelBox, `layout box for #${id}`);
      assert.deepEqual(
        { x: kernelBox.x, y: kernelBox.y, w: kernelBox.w, h: kernelBox.h },
        { x: jsBox.x, y: jsBox.y, w: jsBox.w, h: jsBox.h },
        `M347 layout box parity for #${id}`,
      );
    }
    const jsFrame = js.handle.renderFrame(16);
    const kernelFrame = kernel.handle.renderFrame(16);
    assert.equal(jsFrame.rendered, true);
    assert.equal(kernelFrame.rendered, true, 'kernel mode renders the fixture');
    for (const key of ['instanceCount', 'drawCalls', 'drawnBoxes', 'drawnTextRuns', 'drawnGlyphs']) {
      assert.equal(kernelFrame[key], jsFrame[key], `M347 frame ${key} parity`);
    }
    // 8 element boxes + ::before (inline-block 12x12) + ::after (inline 8x8
    // without background at zero-height line box): 9 drawn instances, the
    // same set JS mode draws.
    assert.equal(jsFrame.instanceCount, 9, 'fixture draws 8 elements + ::before');
    assert.equal(kernelFrame.instanceCount, 9);
    // Drawn instance attributes (geometry, colors, radii, border, clip, uv)
    // are identical to the JS-mode plan instance-for-instance.
    const jsInstances = f32InstanceFields(decodeDrawInstances(js.gl));
    const kernelInstances = f32InstanceFields(decodeDrawInstances(kernel.gl));
    assert.equal(kernelInstances.length, jsInstances.length, 'instance count parity');
    for (let i = 0; i < jsInstances.length; i += 1) {
      assert.deepEqual(kernelInstances[i], jsInstances[i], `instance ${i} attribute parity`);
    }
  } finally {
    js.handle.dispose();
    kernel.handle.dispose();
  }
});

test('M435 style kernel mode: extras-only declaration resolves via rev2 extras on the v3 core', () => {
  // M369 rev2 words 126/127 carry extras-only paint state (mix-blend-mode,
  // isolation, text-decoration, outline*, percentage radii, text-gradient).
  // The v3 core's style kernel emits a rev2 row (word 0 = 2, word 126
  // mixBlendMode multiply code 1) and the M435 anim-kernel rev2 acceptance
  // lets the default-transition kernel path sample it: the declaration
  // resolves and renders instead of the pre-rev2 fail-closed
  // STYLE_KERNEL_RESOLVER_NODE_UNSUPPORTED error.
  const cssTexts = ['.bad { width: 10px; height: 10px; background: #ff0000; mix-blend-mode: multiply; }'];
  const kernel = buildAssembly({
    mode: 'kernel',
    html: '<div class="bad"></div>',
    cssTexts,
    unifiedCore: makeCoreV3Binding(),
  });
  try {
    const resolved = kernel.handle.styleResolver.resolveTree(kernel.handle.root, { viewport: DEFAULT_VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'no kernel row errors');
    const badRow = resolved.stylesV2.get(kernel.doc.querySelector('.bad'));
    assert.ok(badRow instanceof Uint32Array, 'rev2 style row resolved for .bad');
    assert.equal(badRow[0], 2, 'schema rev 2');
    assert.equal(badRow[126], 1, 'rev2 extras word 126: mixBlendMode multiply code 1');
    assert.equal(badRow[127], 0, 'rev2 extras word 127: no text gradient');
    kernel.handle.runtime.handleDirty([{ node: kernel.handle.root, mask: null }]);
    const layout = kernel.handle.runtime.ensureLayoutCurrent();
    assert.equal(layout.updated, true);
    const frame = kernel.handle.renderFrame(16);
    assert.equal(frame.rendered, true);
    assert.equal(frame.instanceCount, 1);
  } finally {
    kernel.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 5. Explicit styleKernel bindings + BASE_HIDE_RULES merge opt-out
// ---------------------------------------------------------------------------

test('M260 kernel mode: explicit styleKernel wasm/exports bindings and includeBaseHideRules opt-out', () => {
  const html = '<style>.x { color: red }</style><div id="x" class="x"></div>';
  const cssTexts = ['.x { color: #112233; width: 10px; }'];

  // Explicit standalone style-kernel wasm (bridge path) over the unified-core layout binding.
  const styleWasmBytes = new Uint8Array(fs.readFileSync(STYLE_WASM_PATH));
  const viaBridge = assertModeParity({
    html,
    cssTexts,
    kernelExtra: { styleKernel: { wasmBytes: styleWasmBytes } },
    label: 'explicit wasm bridge',
  });
  try {
    assert.equal(viaBridge.kernelResolver.report().kernelKind, 'bridge');
    assert.equal(viaBridge.kernelResolver.report().mode, 'standalone-kernel');
  } finally {
    viaBridge.dispose();
  }

  // Explicit standalone style-kernel exports (adapter standalone path).
  const styleInstance = new WebAssembly.Instance(styleModule(), {});
  const viaExports = assertModeParity({
    html,
    cssTexts,
    kernelExtra: {
      styleKernel: { exports: styleInstance.exports, memory: styleInstance.exports.memory },
    },
    label: 'explicit standalone exports',
  });
  try {
    assert.equal(viaExports.kernelResolver.report().kernelKind, 'adapter');
  } finally {
    viaExports.dispose();
  }

  // Default: BASE_HIDE_RULES merged into the kernel rule table (style -> display: none).
  const defaultKernel = buildAssembly({ mode: 'kernel', html, cssTexts });
  try {
    const resolver = defaultKernel.handle.styleResolver;
    const result = resolver.resolveTree(defaultKernel.handle.root, { viewport: { width: 800, height: 600 } });
    const styleFields = decodeStyleRecordV2Fields(
      result.stylesV2.get(defaultKernel.doc.querySelector('style')),
      result.sideTablesV2,
    );
    assert.equal(styleFields.enums.display, 1, 'BASE_HIDE_RULES merged: style element is display: none');
    assert.equal(resolver.report().appendedRuleCount, 1);
  } finally {
    defaultKernel.handle.dispose();
  }

  // Opt-out through styleKernel options (no explicit binding -> layout core binding).
  const withoutBase = buildAssembly({
    mode: 'kernel',
    html,
    cssTexts,
    extra: { styleKernel: { includeBaseHideRules: false } },
  });
  try {
    const resolver = withoutBase.handle.styleResolver;
    const result = resolver.resolveTree(withoutBase.handle.root, { viewport: { width: 800, height: 600 } });
    const styleFields = decodeStyleRecordV2Fields(
      result.stylesV2.get(withoutBase.doc.querySelector('style')),
      result.sideTablesV2,
    );
    assert.notEqual(styleFields.enums.display, 1, 'includeBaseHideRules: false keeps the style element rendered');
    assert.equal(resolver.report().appendedRuleCount, 0);
  } finally {
    withoutBase.handle.dispose();
  }
});

// ---------------------------------------------------------------------------
// 6. Fail-closed negatives (no silent JS fallback in kernel mode)
// ---------------------------------------------------------------------------

test('M260 kernel mode negatives: missing binding / capability / rules fail closed', () => {
  const cssTexts = ['.a { color: #112233 }'];
  const html = '<div class="a"></div>';
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  const basePlatform = () => createFakePlatform({ gl: createMockGL2({}) });

  // No style kernel binding at all: kernel mode never falls back to the JS resolver.
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /requires a style kernel binding/.test(err.message)
      && /no JS fallback is provided/.test(err.message),
    'kernel mode without a binding fails closed',
  );

  // Unified core without the STYLE capability bit.
  const layoutInstance = new WebAssembly.Instance(new WebAssembly.Module(readLayoutWasm()), {});
  const noStyleExports = {
    ...layoutInstance.exports,
    air_core_abi_version: () => 1,
    air_core_capabilities: () => 0x02,
  };
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: { exports: noStyleExports, memory: layoutInstance.exports.memory, capabilities: 0x02 },
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /STYLE capability bit/.test(err.message),
    'core without STYLE capability fails closed',
  );

  // Explicit styleKernel binding whose kernel core advertises a capability
  // mask without the STYLE bit (layout-only core).
  const styleInstance = new WebAssembly.Instance(styleModule(), {});
  const noStyleCoreExports = {
    ...styleInstance.exports,
    air_core_abi_version: () => 1,
    air_core_capabilities: () => 0x02,
  };
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: { core: { exports: noStyleCoreExports, memory: styleInstance.exports.memory } },
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /kernel style mode failed to start the style kernel resolver/.test(err.message)
      && err.cause instanceof StyleKernelResolverError
      && err.details.kernelCode === 'STYLE_KERNEL_RESOLVER_KERNEL_REQUIRED'
      && err.cause.details.underlyingCode === 'STYLE_CORE_ADAPTER_CAPABILITY_UNSUPPORTED',
    'explicit kernel core without the STYLE capability fails closed',
  );
  // Explicit kernel core missing the air_style_* exports entirely.
  const layoutExportsOnly = layoutInstance.exports;
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: { core: { exports: { ...layoutExportsOnly }, memory: layoutExportsOnly.memory } },
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /kernel style mode failed to start the style kernel resolver/.test(err.message)
      && err.cause instanceof StyleKernelResolverError
      && /air_style_/.test(err.message),
    'explicit kernel core without air_style exports fails closed',
  );

  // Decoded rule tables have no runtime encoder: kernel mode requires APR1 bytes.
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.table,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID
      && /requires options\.precompiledRules as APR1 v1 bytes/.test(err.message),
    'decoded table fails closed in kernel mode',
  );

  // Malformed APR1 bytes fail closed before any kernel session exists.
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: new Uint8Array([0x41, 0x50, 0x52, 0x31, 0, 0]),
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.CSS_TEXT_INVALID
      && /invalid precompiled rules/.test(err.message),
    'malformed APR1 bytes fail closed',
  );

  // Invalid styleKernelMode / styleKernel shapes.
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.table,
      styleKernelMode: 'wasm',
      unifiedCore: makeCoreBinding(),
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /styleKernelMode must be 'js' or 'kernel'/.test(err.message),
    'invalid styleKernelMode fails closed',
  );
  assert.throws(
    () => createAir1RuntimeAssembly({
      platform: basePlatform(),
      doc: buildDocumentFromHtml(html),
      precompiledRules: baked.bytes,
      styleKernelMode: 'kernel',
      unifiedCore: makeCoreBinding(),
      styleKernel: 'kernel',
      viewport: DEFAULT_VIEWPORT,
    }),
    (err) => err && err.name === 'AirAssemblyError'
      && err.code === AIR_ASSEMBLY_ERROR.INVALID_OPTIONS
      && /options\.styleKernel must be a plain object/.test(err.message),
    'non-object styleKernel fails closed',
  );
});

test('M260 kernel mode negatives: typed kernel row errors fail closed (allowNodeErrors opt-in)', () => {
  const badCss = ['.bad { padding-left: env(no-such-var) }'];
  const html = '<div class="bad"></div>';
  const viewport = { width: 800, height: 600 };

  const strict = buildAssembly({ mode: 'kernel', html, cssTexts: badCss });
  try {
    assert.throws(
      () => strict.handle.styleResolver.resolveTree(strict.handle.root, { viewport }),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED
        && Array.isArray(err.details.nodeErrors)
        && err.details.nodeErrors.length === 1,
      'kernel row errors throw by default (no silent zero row)',
    );
  } finally {
    strict.handle.dispose();
  }

  // allowNodeErrors opt-in surfaces the typed error and a null row.
  const soft = buildAssembly({
    mode: 'kernel',
    html,
    cssTexts: badCss,
    extra: { styleKernel: { allowNodeErrors: true } },
  });
  try {
    const resolver = soft.handle.styleResolver;
    const result = resolver.resolveTree(soft.handle.root, { viewport });
    const bad = soft.doc.querySelector('.bad');
    assert.equal(result.nodeErrors.length, 1);
    assert.equal(result.stylesV2.get(bad), null, 'errored node maps to null');
    assert.equal(resolver.getStyleRecordV2(bad), null);
    const recordError = resolver.getStyleRecordV2Error(bad);
    assert.ok(recordError);
    assert.equal(recordError.errorCode, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED);
    assert.equal(recordError.kind, 'element');
    assert.equal(resolver.resolveNode(bad, { viewport }), null);
  } finally {
    soft.handle.dispose();
  }
});

test('M260 kernel mode: dispose tears down the kernel session', () => {
  const built = buildAssembly({
    mode: 'kernel',
    html: '<div class="a"></div>',
    cssTexts: ['.a { color: #112233 }'],
  });
  const facade = built.handle.styleKernelFacade;
  assert.ok(facade);
  assert.equal(facade.disposed, false);
  built.handle.dispose();
  assert.equal(facade.disposed, true, 'kernel facade session disposed with the assembly');
  assert.equal(built.handle.styleResolver.disposed, true);
});
