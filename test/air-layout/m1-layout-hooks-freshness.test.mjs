// M1 (layout-v2-consumer) review round 1 P2-2: resolver layout hooks must
// honor subclass / prototype-patched resolver methods, must not serve stale
// or dirty cached side entries, and must keep the resolver's root font-size
// fallback for non-element roots (e.g. a document node).
//
// ADR-033 terminal state: there is no JS StyleResolver class. The
// layout-options hooks are a resolver-shaped contract: the "subclass override"
// cases are pinned with a plain resolver-like object exposing the accessors
// the hooks call, and the freshness cases use the real style-kernel resolver
// facade (`createKernelTestHarness`) where DOM mutations are re-resolved
// through `resolveTree` / `invalidateAll`.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import './helpers.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

const CORE_V5_INSTANCE = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const VALUE_CORE_ADAPTER = createValueCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const PRIOR_VALUE_CORE_PROVIDER = getValueCoreAdapterProvider();

before(() => {
  setValueCoreAdapterProvider(VALUE_CORE_ADAPTER);
});

after(() => {
  setValueCoreAdapterProvider(PRIOR_VALUE_CORE_PROVIDER ?? null);
});

const VP = { width: 300, height: 200 };

function rule(selector, declarations, order) {
  return {
    selector,
    declarations: declarations.map(([prop, value]) => ({ prop, value })),
    order,
  };
}

function boxRect(box) {
  return box ? [box.x, box.y, box.w, box.h] : null;
}

function layoutWithHooks(root, harness, hooks, viewport = VP) {
  const engine = createLayoutEngine({});
  try {
    const ctx = buildLayoutCallContext({
      viewport,
      getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
      getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    }, hooks, {}, viewport);
    return engine.layoutTree(root, ctx);
  } finally {
    engine.dispose();
  }
}

test('M1 hooks: resolver-like accessor overrides are honored over cached side entries', () => {
  const resolver = {
    resolveNode() {},
    _lookupSideEntry(node) {
      if (!node || node.className !== 'child') return null;
      return {
        effective: new Map([['margin-left', '10px']]),
        marginAuto: { top: false, right: false, bottom: false, left: false },
        contextKey: '300x200',
      };
    },
    getMarginAuto() {
      return { top: false, right: false, bottom: false, left: true };
    },
    getRootFontSize() {
      return 42;
    },
    getFlexBasis() {
      return 'auto';
    },
    getGridStyle() {
      return { templateColumns: [{ type: 'length', unit: 'px', value: 55 }], templateRows: [] };
    },
  };
  const child = el('div', { className: 'child', style: { marginLeft: '10px', width: '10px' } });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true });
  assert.equal(hooks.getRootFontSize(child, VP), 42);
  assert.equal(hooks.getFlexBasis(child, VP), 'auto');
  const grid = hooks.getGridStyle(child, VP);
  assert.ok(grid && grid.gridTemplateColumns === '55px', `override getGridStyle honored, got ${JSON.stringify(grid && grid.gridTemplateColumns)}`);
});

test('M1 hooks: runtime-patched resolver accessors are honored over cached side entries', () => {
  const resolver = {
    resolveNode() {},
    _lookupSideEntry(node) {
      if (!node || node.className !== 'child') return null;
      return {
        effective: new Map([['margin-left', '10px']]),
        marginAuto: { top: false, right: false, bottom: false, left: false },
        contextKey: '300x200',
      };
    },
    getMarginAuto() { return { top: false, right: false, bottom: false, left: false }; },
    getRootFontSize() { return 16; },
  };
  resolver.getMarginAuto = function patchedGetMarginAuto() {
    return { top: false, right: false, bottom: false, left: true };
  };
  resolver.getRootFontSize = function patchedGetRootFontSize() {
    return 42;
  };
  const child = el('div', { className: 'child', style: { marginLeft: '10px', width: '10px' } });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true });
  assert.equal(hooks.getRootFontSize(child, VP), 42);
});

test('M1 hooks: stale cached side entries are revalidated after DOM style mutations', () => {
  const harness = createKernelTestHarness([{ selector: '.child', declarations: { marginLeft: '10px', width: '10px' } }]);
  try {
    const child = el('div', { className: 'child', style: { marginLeft: '10px', width: '10px' } });
    const root = doc([child]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: false });

    // A DOM style mutation requires a new resolve pass (the kernel snapshots
    // the tree per resolve); after it the accessors serve the mutated style.
    child.style = { marginLeft: 'auto' };
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true }, 'mutated auto margin reflected');

    child.style = {
      display: 'grid',
      gridTemplateColumns: '100px 200px',
      flexBasis: '33px',
      aspectRatio: '2 / 1',
      textOverflow: 'ellipsis',
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
    };
    harness.resolveTree(root, { viewport: VP });
    const grid = hooks.getGridStyle(child, VP);
    assert.ok(grid && grid.gridTemplateColumns === '100px 200px', 'mutated grid columns reflected');
    assert.deepEqual(hooks.getFlexBasis(child, VP), { unit: 'px', value: 33 }, 'mutated flex-basis reflected');
    assert.equal(hooks.getAspectRatio(child, VP), '2', 'mutated aspect-ratio reflected (kernel canonical numeric ratio)');
    assert.equal(hooks.getTextOverflow(child, VP), 'ellipsis', 'mutated text-overflow reflected');
    const table = hooks.getTableStyle(child, VP);
    assert.ok(table && table.tableLayout === 'fixed' && table.borderCollapse === 'collapse', 'mutated table style reflected');
  } finally {
    harness.dispose();
  }
});

test('M1 hooks: invalidated snapshots are re-resolved instead of served stale', () => {
  const harness = createKernelTestHarness([
    { selector: '.root', declarations: { fontSize: '16px' } },
    { selector: '.child', declarations: { marginLeft: '10px', width: '10px' } },
  ]);
  try {
    const rootEl = el('div', { className: 'root', style: { fontSize: '16px' } });
    const child = el('div', { className: 'child', style: { marginLeft: '10px', width: '10px' } });
    rootEl.childNodes = [child];
    child.parentNode = rootEl;
    const root = doc([rootEl]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    child.style = { marginLeft: 'auto' };
    rootEl.style = { fontSize: '30px' };
    harness.invalidateAll();
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true });
    assert.equal(hooks.getRootFontSize(child, VP), 30);
  } finally {
    harness.dispose();
  }
});

test('M1 hooks: side-record hooks called first after re-resolve are fresh (no warm-up accessor needed)', () => {
  const harness = createKernelTestHarness([{
    selector: '.child',
    declarations: {
      width: '10px',
      aspectRatio: '2 / 1',
      textOverflow: 'clip',
      tableLayout: 'auto',
      borderCollapse: 'separate',
      display: 'grid',
      gridTemplateColumns: '100px 200px',
    },
  }]);
  try {
    const child = el('div', {
      className: 'child',
      style: {
        width: '10px',
        aspectRatio: '2 / 1',
        textOverflow: 'clip',
        tableLayout: 'auto',
        borderCollapse: 'separate',
        display: 'grid',
        gridTemplateColumns: '100px 200px',
      },
    });
    const root = doc([child]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });

    child.style = {
      width: '10px',
      aspectRatio: '3 / 1',
      textOverflow: 'ellipsis',
      tableLayout: 'fixed',
      borderCollapse: 'collapse',
      display: 'grid',
      gridTemplateColumns: '50px 60px',
    };
    harness.resolveTree(root, { viewport: VP });

    // Side-record-only hooks FIRST after the re-resolve.
    assert.equal(hooks.getTextOverflow(child, VP), 'ellipsis', 'mutated text-overflow reflected on first side-record call');
    assert.equal(hooks.getAspectRatio(child, VP), '3', 'mutated aspect-ratio reflected on first side-record call');
    const table = hooks.getTableStyle(child, VP);
    assert.ok(table && table.tableLayout === 'fixed' && table.borderCollapse === 'collapse', 'mutated table style reflected on first side-record call');
    const grid = hooks.getGridStyle(child, VP);
    assert.ok(grid && grid.gridTemplateColumns === '50px 60px', `mutated grid reflected on first grid call, got ${JSON.stringify(grid && grid.gridTemplateColumns)}`);
  } finally {
    harness.dispose();
  }
});

test('M1 hooks: invalidateAll marks the snapshot stale and the next side-record read revalidates', () => {
  const harness = createKernelTestHarness([{
    selector: '.child',
    declarations: {
      width: '10px',
      textOverflow: 'clip',
      aspectRatio: '2 / 1',
      display: 'grid',
      gridTemplateColumns: '100px 200px',
    },
  }]);
  try {
    const child = el('div', {
      className: 'child',
      style: {
        width: '10px',
        textOverflow: 'clip',
        aspectRatio: '2 / 1',
        display: 'grid',
        gridTemplateColumns: '100px 200px',
      },
    });
    const root = doc([child]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    assert.equal(hooks.getTextOverflow(child, VP), 'clip', 'baseline text-overflow');
    assert.equal(hooks.getAspectRatio(child, VP), '2', 'baseline aspect-ratio');
    assert.equal(hooks.getGridStyle(child, VP).gridTemplateColumns, '100px 200px', 'baseline grid');

    child.style = {
      width: '10px',
      textOverflow: 'ellipsis',
      aspectRatio: '3 / 1',
      display: 'grid',
      gridTemplateColumns: '50px 60px',
    };
    harness.invalidateAll();
    assert.equal(hooks.getTextOverflow(child, VP), 'ellipsis', 'invalidated snapshot revalidated for text-overflow');
    harness.invalidateAll();
    assert.equal(hooks.getAspectRatio(child, VP), '3', 'invalidated snapshot revalidated for aspect-ratio');
    harness.invalidateAll();
    assert.equal(hooks.getGridStyle(child, VP).gridTemplateColumns, '50px 60px', 'invalidated snapshot revalidated for grid');
  } finally {
    harness.dispose();
  }
});

test('M1 hooks: document-root root font size falls back to the resolver defaultFontSize', () => {
  const harness = createKernelTestHarness([], { defaultFontSize: 20 });
  try {
    const child = el('div', { style: { width: '2rem', height: '10px' } });
    const document = doc([child]);
    harness.resolveTree(document, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    assert.equal(hooks.getRootFontSize(document, VP), 20, 'non-element document root reaches resolver defaultFontSize');
    assert.equal(hooks.getRootFontSize(child, VP), 20);

    const out = layoutWithHooks(document, harness, hooks);
    assert.equal(out.nodes.get(child).w, 40, '2rem resolves against the resolver defaultFontSize (20)');
  } finally {
    harness.dispose();
  }
});

test('M1 hooks: sibling :hover changes revalidate relative pseudo-dependent side entries (margin-auto / flex-basis / grid)', () => {
  const harness = createKernelTestHarness([
    rule('.wrap', [['width', '100px']], 0),
    rule('.a', [['width', '10px'], ['height', '10px']], 1),
    rule('.b', [['width', '20px'], ['height', '10px']], 2),
    rule('.a:hover + .b', [
      ['margin-left', 'auto'],
      ['flex-basis', '33px'],
      ['display', 'grid'],
      ['grid-template-columns', '100px 200px'],
    ], 3),
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const wrap = el('div', { className: 'wrap', children: [a, b] });
    const root = doc([wrap]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });

    assert.deepEqual(boxRect(layoutWithHooks(root, harness, hooks).nodes.get(b)), [0, 10, 20, 10], 'baseline layout');
    assert.deepEqual(hooks.getMarginAuto(b, VP), { top: false, right: false, bottom: false, left: false });
    assert.equal(hooks.getFlexBasis(b, VP), null);
    assert.equal(hooks.getGridStyle(b, VP), null);

    a._pseudo = new Set(['hover']);
    harness.resolveTree(root, { viewport: VP });
    const hoverCtx = buildLayoutCallContext({
      viewport: VP,
      getStyleRecordV2: (node) => harness.getStyleRecordV2(node),
      getStyleRecordV2SideTables: () => harness.getStyleRecordV2SideTables(),
    }, hooks, {}, VP);
    assert.deepEqual(hoverCtx.getMarginAuto(b), { top: false, right: false, bottom: false, left: true }, 'validated margin-auto hook reflects sibling :hover');
    assert.deepEqual(hoverCtx.getFlexBasis(b), { unit: 'px', value: 33 }, 'validated flex-basis hook reflects sibling :hover');
    const validatedGrid = hoverCtx.getGridStyle(b);
    assert.ok(validatedGrid && validatedGrid.gridTemplateColumns === '100px 200px', `validated grid hook reflects sibling :hover, got ${JSON.stringify(validatedGrid && validatedGrid.gridTemplateColumns)}`);
    assert.deepEqual(boxRect(layoutWithHooks(root, harness, hooks).nodes.get(b)), [80, 10, 20, 10], 'layout reflects sibling :hover auto margin');

    a._pseudo = new Set();
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(b, VP), { top: false, right: false, bottom: false, left: false }, 'hover clear revalidates margin-auto');
    assert.equal(hooks.getFlexBasis(b, VP), null, 'hover clear revalidates flex-basis');
    assert.equal(hooks.getGridStyle(b, VP), null, 'hover clear revalidates grid');
    assert.deepEqual(boxRect(layoutWithHooks(root, harness, hooks).nodes.get(b)), [0, 10, 20, 10], 'layout restores baseline after hover clear');

    a._pseudo = new Set(['hover']);
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(b, VP), { top: false, right: false, bottom: false, left: true }, 'direct margin-auto hook reflects sibling :hover');
    assert.deepEqual(hooks.getFlexBasis(b, VP), { unit: 'px', value: 33 }, 'direct flex-basis hook reflects sibling :hover');
    const directGrid = hooks.getGridStyle(b, VP);
    assert.ok(directGrid && directGrid.gridTemplateColumns === '100px 200px', `direct grid hook reflects sibling :hover, got ${JSON.stringify(directGrid && directGrid.gridTemplateColumns)}`);
    assert.deepEqual(boxRect(layoutWithHooks(root, harness, hooks).nodes.get(b)), [80, 10, 20, 10], 'layout reflects sibling :hover after direct hook refresh');
  } finally {
    harness.dispose();
  }
});

test('M1 hooks: ancestor :hover and :has() changes revalidate relative pseudo-dependent side entries', () => {
  const harness = createKernelTestHarness([
    rule('.wrap', [['width', '100px']], 0),
    rule('.a', [['width', '100px'], ['height', '10px']], 1),
    rule('.b', [['width', '20px'], ['height', '10px']], 2),
    rule('.a:hover .b', [['margin-left', 'auto']], 3),
  ]);
  try {
    const child = el('div', { className: 'b' });
    const parent = el('div', { className: 'a', children: [child] });
    const root = doc([el('div', { className: 'wrap', children: [parent] })]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: false });
    parent._pseudo = new Set(['hover']);
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true }, 'ancestor :hover reflected by descendant hook');
    assert.deepEqual(boxRect(layoutWithHooks(root, harness, hooks).nodes.get(child)), [80, 0, 20, 10], 'layout reflects ancestor :hover auto margin');
    parent._pseudo = new Set();
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: false }, 'ancestor hover clear reflected');
  } finally {
    harness.dispose();
  }

  const hasHarness = createKernelTestHarness([
    rule('.wrap', [['width', '100px']], 0),
    rule('.a2', [['width', '10px'], ['height', '10px']], 1),
    rule('.b2', [['width', '20px'], ['height', '10px']], 2),
    rule('.a2:has(.x:hover) + .b2', [['margin-left', 'auto']], 3),
  ]);
  try {
    const x = el('div', { className: 'x' });
    const hasTarget = el('div', { className: 'a2', children: [x] });
    const hasSibling = el('div', { className: 'b2' });
    const hasRoot = doc([el('div', { className: 'wrap', children: [hasTarget, hasSibling] })]);
    hasHarness.resolveTree(hasRoot, { viewport: VP });
    const hasHooks = createResolverLayoutHooks(createStyleKernelResolverView(hasHarness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    assert.deepEqual(hasHooks.getMarginAuto(hasSibling, VP), { top: false, right: false, bottom: false, left: false });
    x._pseudo = new Set(['hover']);
    hasHarness.resolveTree(hasRoot, { viewport: VP });
    assert.deepEqual(hasHooks.getMarginAuto(hasSibling, VP), { top: false, right: false, bottom: false, left: true }, ':has() descendant :hover reflected by sibling hook');
    const out = layoutWithHooks(hasRoot, hasHarness, hasHooks);
    assert.deepEqual(boxRect(out.nodes.get(hasSibling)), [80, 10, 20, 10], 'layout reflects :has() sibling :hover auto margin');
  } finally {
    hasHarness.dispose();
  }
});

test('M1 hooks: ancestor chain relative pseudo dependencies revalidate descendant side entries', () => {
  const harness = createKernelTestHarness([
    rule('.x', [['width', '10px'], ['height', '10px']], 0),
    rule('.wrap', [['width', '100px'], ['display', 'flex']], 1),
    rule('.x:hover ~ .wrap', [['flex-basis', '44px']], 2),
    rule('.b', [['flex-basis', 'inherit'], ['width', '20px'], ['height', '10px']], 3),
  ]);
  try {
    const x = el('div', { className: 'x' });
    const child = el('div', { className: 'b' });
    const wrap = el('div', { className: 'wrap', children: [child] });
    const root = doc([x, wrap]);
    harness.resolveTree(root, { viewport: VP });
    const hooks = createResolverLayoutHooks(createStyleKernelResolverView(harness.kernel, { omit: ['resolveNode'] }), { viewport: VP });
    assert.equal(hooks.getFlexBasis(child, VP), 'auto', 'baseline inherited flex-basis');
    x._pseudo = new Set(['hover']);
    harness.resolveTree(root, { viewport: VP });
    assert.deepEqual(hooks.getFlexBasis(child, VP), { unit: 'px', value: 44 }, 'ancestor :hover chain dependency reflected by descendant hook');
    x._pseudo = new Set();
    harness.resolveTree(root, { viewport: VP });
    assert.equal(hooks.getFlexBasis(child, VP), 'auto', 'ancestor hover clear chain dependency reflected');
  } finally {
    harness.dispose();
  }
});
