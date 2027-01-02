// CSB P0-2 / ADR-037: layout-options hooks must fail closed on typed style-kernel
// resolver failures (DISPOSED / kernel row errors / decode / protocol errors)
// and on plain host/non-kernel thrown errors alike — never swallowing them into
// null/undefined/'none' defaults. Typed kernel/adapter errors propagate unchanged;
// other thrown faults throw an AirAssemblyError with code and cause.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { createStyleKernelResolver, createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import { STYLE_KERNEL_RESOLVER_ERROR, StyleKernelResolverError } from '../../src/air-style/kernel-common.mjs';
import { AirAssemblyError } from '../../src/air-assembly/errors.mjs';
import { createResolverLayoutHooks } from '../../src/air-assembly/layout-options.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { doc, el } from '../air-style/helpers.mjs';

const CORE_WASM_PATH = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const VIEWPORT = { width: 800, height: 600 };
const ALT_VIEWPORT = { width: 400, height: 300 };

const HEALTHY_CSS = [
  'html { font-size: 20px; }',
  '.grid { display: grid; grid-template-columns: 40px 60px; grid-template-rows: 30px; column-gap: 6px; row-gap: 4px; margin-left: auto; }',
  '.table { display: table; table-layout: fixed; border-collapse: collapse; border-spacing: 2px 4px; caption-side: bottom; empty-cells: hide; }',
  '.overflow { text-overflow: ellipsis; }',
  '.aspect { aspect-ratio: 3 / 4; }',
  '.valign { vertical-align: middle; }',
  '.flex { display: flex; flex-basis: 50px; align-self: flex-end; align-content: space-between; order: 3; }',
  '.text { font-style: italic; letter-spacing: 2px; font-size: 18px; line-height: 24px; font-weight: 700; text-align: center; white-space: nowrap; }',
  '.pseudo-host::before { content: "x"; }',
];

const ROW_ERROR_CSS = [
  '.bad { padding-left: env(no-such-var); }',
  '.pseudo-host::before { content: "x"; }',
];

let coreBinding;
let priorValueProvider;

before(() => {
  const coreBytes = fs.readFileSync(CORE_WASM_PATH);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(coreBytes), {});
  coreBinding = { exports: instance.exports, memory: instance.exports.memory };
  priorValueProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(createValueCoreAdapter(coreBinding));
});

after(() => {
  setValueCoreAdapterProvider(priorValueProvider);
});

function makeFacade(cssTexts, options = {}) {
  const baked = bakeCssTextsToPrecompiledTable(cssTexts);
  return createStyleKernelResolver({
    core: coreBinding,
    precompiledRules: baked.bytes,
    ...options,
  });
}

function healthyTree() {
  const grid = el('div', { className: 'grid' });
  const table = el('div', { className: 'table' });
  const overflow = el('div', { className: 'overflow' });
  const aspect = el('div', { className: 'aspect' });
  const valign = el('div', { className: 'valign' });
  const flex = el('div', { className: 'flex' });
  const text = el('div', { className: 'text' });
  const pseudoHost = el('div', { className: 'pseudo-host' });
  const plain = el('div', { className: 'plain' });
  const html = el('html', {
    children: [grid, table, overflow, aspect, valign, flex, text, pseudoHost, plain],
  });
  return {
    root: doc([html]),
    grid,
    table,
    overflow,
    aspect,
    valign,
    flex,
    text,
    pseudoHost,
    plain,
  };
}

function assertResolverError(fn, code, label) {
  assert.throws(
    fn,
    (err) => {
      assert.ok(
        err instanceof StyleKernelResolverError,
        `${label}: expected StyleKernelResolverError, got ${err && err.name}: ${err && err.message}`,
      );
      assert.equal(err.code, code, `${label}: code`);
      return true;
    },
    label,
  );
}

test('disposed kernel facade: layout hooks rethrow DISPOSED instead of returning defaults', () => {
  const facade = makeFacade(HEALTHY_CSS);
  const tree = healthyTree();
  const hooks = createResolverLayoutHooks(facade, { viewport: VIEWPORT });
  facade.resolveTree(tree.root, { viewport: VIEWPORT });
  facade.dispose();

  const nodeHooks = [
    ['getGridStyle', () => hooks.getGridStyle(tree.grid, VIEWPORT)],
    ['getMarginAuto', () => hooks.getMarginAuto(tree.grid, VIEWPORT)],
    ['getRootFontSize', () => hooks.getRootFontSize(tree.grid, VIEWPORT)],
    ['getFlexBasis', () => hooks.getFlexBasis(tree.flex, VIEWPORT)],
    ['getTextOverflow', () => hooks.getTextOverflow(tree.overflow, VIEWPORT)],
    ['getTableStyle', () => hooks.getTableStyle(tree.table, VIEWPORT)],
    ['getAspectRatio', () => hooks.getAspectRatio(tree.aspect, VIEWPORT)],
    ['getVerticalAlign', () => hooks.getVerticalAlign(tree.valign, VIEWPORT)],
    ['getFlexStyle', () => hooks.getFlexStyle(tree.flex, VIEWPORT)],
    ['getAlignSelf', () => hooks.getAlignSelf(tree.flex, VIEWPORT)],
    ['getAlignContent', () => hooks.getAlignContent(tree.flex, VIEWPORT)],
    ['getFlexOrder', () => hooks.getFlexOrder(tree.flex, VIEWPORT)],
    ['getTextStyle', () => hooks.getTextStyle(tree.text, VIEWPORT)],
    ['getPseudoStyle', () => hooks.getPseudoStyle(tree.pseudoHost, '::before', VIEWPORT)],
    ['getPseudoContent', () => hooks.getPseudoContent(tree.pseudoHost, '::before', VIEWPORT)],
  ];
  for (const [name, run] of nodeHooks) {
    assertResolverError(run, STYLE_KERNEL_RESOLVER_ERROR.DISPOSED, `disposed ${name}`);
  }
});

test('kernel row errors surface through layout hooks instead of collapsing to defaults', () => {
  const facade = makeFacade(ROW_ERROR_CSS);
  const bad = el('div', { className: 'bad' });
  const pseudoHost = el('div', { className: 'pseudo-host' });
  const root = doc([bad, pseudoHost]);
  const hooks = createResolverLayoutHooks(facade, { viewport: VIEWPORT });

  const hookRuns = [
    ['getGridStyle', () => hooks.getGridStyle(bad, VIEWPORT)],
    ['getMarginAuto', () => hooks.getMarginAuto(bad, VIEWPORT)],
    ['getRootFontSize', () => hooks.getRootFontSize(bad, VIEWPORT)],
    ['getFlexBasis', () => hooks.getFlexBasis(bad, VIEWPORT)],
    ['getTextOverflow', () => hooks.getTextOverflow(bad, VIEWPORT)],
    ['getTableStyle', () => hooks.getTableStyle(bad, VIEWPORT)],
    ['getAspectRatio', () => hooks.getAspectRatio(bad, VIEWPORT)],
    ['getVerticalAlign', () => hooks.getVerticalAlign(bad, VIEWPORT)],
    ['getFlexStyle', () => hooks.getFlexStyle(bad, VIEWPORT)],
    ['getAlignSelf', () => hooks.getAlignSelf(bad, VIEWPORT)],
    ['getAlignContent', () => hooks.getAlignContent(bad, VIEWPORT)],
    ['getFlexOrder', () => hooks.getFlexOrder(bad, VIEWPORT)],
    ['getTextStyle', () => hooks.getTextStyle(bad, VIEWPORT)],
    ['getPseudoStyle', () => hooks.getPseudoStyle(pseudoHost, '::before', VIEWPORT)],
    ['getPseudoContent', () => hooks.getPseudoContent(pseudoHost, '::before', VIEWPORT)],
  ];
  for (const [name, run] of hookRuns) {
    assertResolverError(run, STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED, `row error ${name}`);
  }

  // A soft-resolved snapshot (allowNodeErrors opt-in) still fails closed when
  // a hook re-resolves under a different context key.
  const softFacade = makeFacade(ROW_ERROR_CSS);
  const softBad = el('div', { className: 'bad' });
  const softRoot = doc([softBad]);
  const softHooks = createResolverLayoutHooks(softFacade, { viewport: VIEWPORT });
  const soft = softFacade.resolveTree(softRoot, { viewport: VIEWPORT, allowNodeErrors: true });
  assert.equal(soft.nodeErrors.length, 1, 'soft resolve reports the row error');
  assertResolverError(
    () => softHooks.getRootFontSize(softBad, ALT_VIEWPORT),
    STYLE_KERNEL_RESOLVER_ERROR.NODE_UNSUPPORTED,
    'soft snapshot re-resolve under a new viewport',
  );
  softFacade.dispose();
  facade.dispose();
});

test('typed kernel decode/protocol errors from wrapped facade propagate through hooks', () => {
  const facade = makeFacade(HEALTHY_CSS);
  const tree = healthyTree();
  facade.resolveTree(tree.root, { viewport: VIEWPORT });
  const view = createStyleKernelResolverView(facade, { omit: ['resolveNode'] });

  const faulty = {
    ...view,
    getGridStyle() {
      throw new StyleKernelResolverError(
        'injected protocol failure',
        STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
        { operation: 'getGridStyle' },
      );
    },
    getTableStyle() {
      throw new StyleKernelResolverError(
        'injected decode failure',
        STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID,
        { operation: 'getTableStyle' },
      );
    },
    getPseudoContent() {
      throw new StyleKernelResolverError(
        'injected content failure',
        STYLE_KERNEL_RESOLVER_ERROR.CONTENT_UNSUPPORTED,
        { method: 'getPseudoContent' },
      );
    },
    getRootFontSize() {
      throw Object.assign(new Error('injected typed kernel failure'), { code: 'STYLE_KERNEL_RESOLVE_FAILED' });
    },
    getTextOverflow() {
      throw Object.assign(new Error('injected adapter failure'), { code: 'STYLE_CORE_ADAPTER_RESOLVE_FAILED' });
    },
    getStyleRecordV2() {
      throw new StyleKernelResolverError(
        'injected record failure',
        STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
        { operation: 'getStyleRecordV2' },
      );
    },
    getStyleRecordV2SideTables() {
      throw new StyleKernelResolverError(
        'injected side-table failure',
        STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID,
        { operation: 'getStyleRecordV2SideTables' },
      );
    },
  };
  const hooks = createResolverLayoutHooks(faulty, { viewport: VIEWPORT });

  assertResolverError(
    () => hooks.getGridStyle(tree.grid, VIEWPORT),
    STYLE_KERNEL_RESOLVER_ERROR.KERNEL_ABI_UNSUPPORTED,
    'getGridStyle protocol error',
  );
  assertResolverError(
    () => hooks.getTableStyle(tree.table, VIEWPORT),
    STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID,
    'getTableStyle decode error',
  );
  assertResolverError(
    () => hooks.getPseudoContent(tree.pseudoHost, '::before', VIEWPORT),
    STYLE_KERNEL_RESOLVER_ERROR.CONTENT_UNSUPPORTED,
    'getPseudoContent content error',
  );
  assert.throws(
    () => hooks.getRootFontSize(tree.grid, VIEWPORT),
    (err) => err instanceof Error && err.code === 'STYLE_KERNEL_RESOLVE_FAILED',
    'getRootFontSize typed kernel code error',
  );
  assert.throws(
    () => hooks.getTextOverflow(tree.overflow, VIEWPORT),
    (err) => err instanceof Error && err.code === 'STYLE_CORE_ADAPTER_RESOLVE_FAILED',
    'getTextOverflow typed adapter code error',
  );
  assertResolverError(
    () => hooks.getStyleRecordV2(tree.grid),
    STYLE_KERNEL_RESOLVER_ERROR.RESOLVE_FAILED,
    'getStyleRecordV2 record error',
  );
  assertResolverError(
    () => hooks.getStyleRecordV2SideTables(),
    STYLE_KERNEL_RESOLVER_ERROR.SIDE_TABLES_INVALID,
    'getStyleRecordV2SideTables side-table error',
  );

  facade.dispose();
});

test('healthy kernel facade: legal style values resolve and plain thrown faults fail closed (ADR-037)', () => {
  const facade = makeFacade(HEALTHY_CSS);
  const tree = healthyTree();
  const hooks = createResolverLayoutHooks(facade, { viewport: VIEWPORT });
  try {
    const resolved = facade.resolveTree(tree.root, { viewport: VIEWPORT });
    assert.equal(resolved.nodeErrors.length, 0, 'healthy fixture has no kernel row errors');

    const grid = hooks.getGridStyle(tree.grid, VIEWPORT);
    assert.equal(grid.gridTemplateColumns, '40px 60px');
    assert.equal(grid.gridTemplateRows, '30px');
    assert.equal(grid.columnGap, 6);
    assert.equal(grid.rowGap, 4);

    assert.deepEqual(hooks.getMarginAuto(tree.grid, VIEWPORT), {
      top: false, right: false, bottom: false, left: true,
    });
    assert.equal(hooks.getRootFontSize(tree.grid, VIEWPORT), 20);
    assert.deepEqual(hooks.getFlexBasis(tree.flex, VIEWPORT), { unit: 'px', value: 50 });
    assert.equal(hooks.getTextOverflow(tree.overflow, VIEWPORT), 'ellipsis');
    assert.deepEqual(hooks.getTableStyle(tree.table, VIEWPORT), {
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      borderSpacing: '2px 4px',
      captionSide: 'bottom',
      emptyCells: 'hide',
    });
    assert.equal(hooks.getAspectRatio(tree.aspect, VIEWPORT), '0.75');
    assert.equal(hooks.getVerticalAlign(tree.valign, VIEWPORT), 'middle');
    assert.deepEqual(hooks.getFlexStyle(tree.flex, VIEWPORT), {
      alignSelf: 'flex-end',
      alignContent: 'space-between',
      order: 3,
    });
    assert.equal(hooks.getAlignSelf(tree.flex, VIEWPORT), 'flex-end');
    assert.equal(hooks.getAlignContent(tree.flex, VIEWPORT), 'space-between');
    assert.equal(hooks.getFlexOrder(tree.flex, VIEWPORT), 3);

    const textStyle = hooks.getTextStyle(tree.text, VIEWPORT);
    assert.equal(textStyle.fontSize, 18);
    assert.equal(textStyle.letterSpacing, 2);
    assert.equal(textStyle.lineHeightPx, 24);
    assert.equal(textStyle.fontStyle, 'italic');
    assert.equal(textStyle.fontWeight, 700);
    assert.equal(textStyle.textAlign, 'center');
    assert.equal(textStyle.whiteSpace, 'nowrap');

    const pseudoStyle = hooks.getPseudoStyle(tree.pseudoHost, '::before', VIEWPORT);
    assert.ok(pseudoStyle instanceof Uint32Array, 'pseudo style row resolves');
    assert.equal(pseudoStyle.length, 128);
    assert.equal(hooks.getPseudoContent(tree.pseudoHost, '::before', VIEWPORT), '"x"');

    const record = hooks.getStyleRecordV2(tree.grid);
    assert.ok(record instanceof Uint32Array, 'v2 record resolves');
    assert.equal(record.length, 128);
    const sideTables = hooks.getStyleRecordV2SideTables();
    assert.ok(sideTables && typeof sideTables === 'object', 'v2 side tables resolve');
    assert.ok(Array.isArray(sideTables.tableStyles), 'side table shape intact');

    // Normal absence stays a default value, never an error.
    assert.equal(hooks.getGridStyle(tree.plain, VIEWPORT), null);
    assert.equal(hooks.getTableStyle(tree.plain, VIEWPORT), undefined);
    assert.equal(hooks.getAspectRatio(tree.plain, VIEWPORT), undefined);
    assert.equal(hooks.getTextOverflow(tree.plain, VIEWPORT), undefined);
    assert.equal(hooks.getFlexBasis(tree.plain, VIEWPORT), null);
  } finally {
    facade.dispose();
  }

  // ADR-037: plain non-kernel thrown errors are never swallowed into defaults.
  const boom = new Error('boom');
  let sideLookups = 0;
  const throwing = createResolverLayoutHooks({
    _lookupSideEntry() { sideLookups += 1; return { effective: new Map([['aspect-ratio', '4 / 3']]) }; },
    getGridStyle() { throw boom; },
    getMarginAuto() { throw boom; },
    getRootFontSize() { throw boom; },
    getFlexBasis() { throw boom; },
    getTextOverflow() { throw boom; },
    getTableStyle() { throw boom; },
    getAspectRatio() { throw boom; },
    getVerticalAlign() { throw boom; },
    getFlexStyle() { throw boom; },
    getAlignSelf() { throw boom; },
    getAlignContent() { throw boom; },
    getFlexOrder() { throw boom; },
    resolvePseudo() { throw boom; },
    getPseudoContent() { throw boom; },
  }, { viewport: VIEWPORT });
  const node = el('div');
  const runs = [
    ['getGridStyle', () => throwing.getGridStyle(node, VIEWPORT)],
    ['getMarginAuto', () => throwing.getMarginAuto(node, VIEWPORT)],
    ['getRootFontSize', () => throwing.getRootFontSize(node, VIEWPORT)],
    ['getFlexBasis', () => throwing.getFlexBasis(node, VIEWPORT)],
    ['getTextOverflow', () => throwing.getTextOverflow(node, VIEWPORT)],
    ['getTableStyle', () => throwing.getTableStyle(node, VIEWPORT)],
    ['getPseudoStyle', () => throwing.getPseudoStyle(node, '::before', VIEWPORT)],
    ['getPseudoContent', () => throwing.getPseudoContent(node, '::before', VIEWPORT)],
  ];
  for (const [name, run] of runs) {
    assert.throws(
      run,
      (err) => {
        assert.ok(err instanceof AirAssemblyError, `${name}: expected AirAssemblyError, got ${err && err.name}`);
        assert.equal(err.code, 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED', `${name}: code`);
        assert.equal(err.cause, boom, `${name}: cause identity`);
        return true;
      },
      `${name} must fail closed with typed error and cause`,
    );
  }
  const sideBefore = sideLookups;
  for (const fn of ['getAspectRatio', 'getVerticalAlign', 'getFlexStyle', 'getAlignSelf', 'getAlignContent', 'getFlexOrder']) {
    assert.throws(
      () => throwing[fn](node, VIEWPORT),
      (err) => err instanceof AirAssemblyError && err.code === 'AIR_ASSEMBLY_LAYOUT_WASM_FAILED' && err.cause === boom,
      `${fn} fails closed`,
    );
  }
  assert.equal(sideLookups, sideBefore, 'throwing accessor never triggers side-record fallback lookup');
});
