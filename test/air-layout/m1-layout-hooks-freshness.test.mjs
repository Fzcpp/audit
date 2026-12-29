// M1 (layout-v2-consumer) review round 1 P2-2: resolver layout hooks must
// honor subclass / prototype-patched resolver methods, must not serve stale
// or dirty cached side entries, and must keep the resolver's root font-size
// fallback for non-element roots (e.g. a document node).
import test from 'node:test';
import assert from 'node:assert/strict';
import './helpers.mjs';
import { doc, el } from '../air-style/helpers.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  buildLayoutCallContext,
  createResolverLayoutHooks,
} from '../../src/air-assembly/layout-options.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';

const VP = { width: 300, height: 200 };

function lookupRecord(resolver) {
  return (node) => {
    let cur = node;
    let guard = 0;
    while (cur && typeof cur === 'object' && guard < 128) {
      guard += 1;
      const entry = resolver._lookupSideEntry(cur);
      if (entry && entry.record) return entry.record;
      cur = cur.parentNode || null;
    }
    return null;
  };
}

test('M1 hooks: subclass overrides of resolver accessors are honored over cached side entries', () => {
  class SubResolver extends StyleResolver {
    getMarginAuto() {
      return { top: false, right: false, bottom: false, left: true };
    }

    getRootFontSize() {
      return 42;
    }

    getFlexBasis() {
      return 'auto';
    }

    getGridStyle() {
      return { templateColumns: [{ type: 'length', unit: 'px', value: 55 }], templateRows: [] };
    }
  }
  const child = el('div', { style: { marginLeft: '10px', width: '10px' } });
  const root = doc([child]);
  const resolver = new SubResolver({});
  resolver.resolveTree(root, { viewport: VP });
  const entry = resolver._lookupSideEntry(child);
  assert.ok(entry, 'subclass resolver cached a side entry');
  assert.equal(entry.marginAuto.left, false, 'cached entry predates the subclass override');
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true });
  assert.equal(hooks.getRootFontSize(child, VP), 42);
  assert.equal(hooks.getFlexBasis(child, VP), 'auto');
  const grid = hooks.getGridStyle(child, VP);
  assert.ok(grid && grid.gridTemplateColumns === '55px', `subclass getGridStyle honored, got ${JSON.stringify(grid && grid.gridTemplateColumns)}`);
});

test('M1 hooks: prototype-patched resolver accessors are honored over cached side entries', () => {
  const originalGetMarginAuto = StyleResolver.prototype.getMarginAuto;
  const originalGetRootFontSize = StyleResolver.prototype.getRootFontSize;
  StyleResolver.prototype.getMarginAuto = function patchedGetMarginAuto() {
    return { top: false, right: false, bottom: false, left: true };
  };
  StyleResolver.prototype.getRootFontSize = function patchedGetRootFontSize() {
    return 42;
  };
  try {
    const child = el('div', { style: { marginLeft: '10px', width: '10px' } });
    const root = doc([child]);
    const resolver = new StyleResolver({});
    resolver.resolveTree(root, { viewport: VP });
    const entry = resolver._lookupSideEntry(child);
    assert.ok(entry && entry.marginAuto.left === false, 'cached entry predates the prototype patch');
    const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
    assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true });
    assert.equal(hooks.getRootFontSize(child, VP), 42);
  } finally {
    StyleResolver.prototype.getMarginAuto = originalGetMarginAuto;
    StyleResolver.prototype.getRootFontSize = originalGetRootFontSize;
  }
});

test('M1 hooks: stale cached side entries are revalidated after DOM style mutations', () => {
  const child = el('div', { style: { marginLeft: '10px', width: '10px' } });
  const root = doc([child]);
  const resolver = new StyleResolver({});
  resolver.resolveTree(root, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  resolver.stats.resolveNodeCalls = 0;
  resolver.stats.resolveNodeMemoHits = 0;
  resolver.stats.resolveNodeMemoMisses = 0;
  assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: false });
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'clean cached entry served without resolveNode');
  assert.equal(resolver.stats.resolveNodeMemoHits, 0, 'clean cached entry skips resolver memo validation');
  assert.equal(resolver.stats.resolveNodeMemoMisses, 0, 'clean cached entry skips resolver memo validation');

  child.style = { marginLeft: 'auto' };
  assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true }, 'mutated auto margin reflected');
  assert.ok(resolver.stats.resolveNodeMemoMisses >= 1, 'stale entry went through resolver revalidation');
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'margin accessor revalidates without public resolveNode');

  child.style = {
    display: 'grid',
    gridTemplateColumns: '100px 200px',
    flexBasis: '33px',
    aspectRatio: '2 / 1',
    textOverflow: 'ellipsis',
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
  };
  const grid = hooks.getGridStyle(child, VP);
  assert.ok(grid && grid.gridTemplateColumns === '100px 200px', 'mutated grid columns reflected');
  assert.ok(resolver.stats.resolveNodeCalls >= 1, 'stale grid entry refreshed via resolveNode');
  assert.deepEqual(hooks.getFlexBasis(child, VP), { unit: 'px', value: 33 }, 'mutated flex-basis reflected');
  assert.equal(hooks.getAspectRatio(child, VP), '2 / 1', 'mutated aspect-ratio reflected');
  assert.equal(hooks.getTextOverflow(child, VP), 'ellipsis', 'mutated text-overflow reflected');
  const table = hooks.getTableStyle(child, VP);
  assert.ok(table && table.tableLayout === 'fixed' && table.borderCollapse === 'collapse', 'mutated table style reflected');
});

test('M1 hooks: dirty cached entries are revalidated instead of served stale', () => {
  const rootEl = el('div', { style: { fontSize: '16px' } });
  const child = el('div', { style: { marginLeft: '10px', width: '10px' } });
  rootEl.childNodes = [child];
  child.parentNode = rootEl;
  const root = doc([rootEl]);
  const resolver = new StyleResolver({});
  resolver.resolveTree(root, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  child.style = { marginLeft: 'auto' };
  rootEl.style = { fontSize: '30px' };
  resolver.invalidate(child);
  assert.equal(resolver._lookupSideEntry(child).dirty, true, 'entry marked dirty');
  assert.deepEqual(hooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true });
  assert.equal(hooks.getRootFontSize(child, VP), 30);
});

test('M1 hooks: document-root root font size falls back to the resolver defaultFontSize', () => {
  const resolver = new StyleResolver({ defaultFontSize: 20 });
  const child = el('div', { style: { width: '2rem', height: '10px' } });
  const document = doc([child]);
  resolver.resolveTree(document, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.equal(hooks.getRootFontSize(document, VP), 20, 'non-element document root reaches resolver defaultFontSize');
  assert.equal(hooks.getRootFontSize(child, VP), 20);

  const engine = createLayoutEngine({});
  try {
    const ctx = buildLayoutCallContext({
      viewport: { ...VP },
      getStyleRecord: lookupRecord(resolver),
    }, hooks, {}, VP, {});
    const out = engine.layoutTree(document, ctx);
    assert.equal(out.nodes.get(child).w, 40, '2rem resolves against the resolver defaultFontSize (20)');
  } finally {
    engine.dispose();
  }
});
