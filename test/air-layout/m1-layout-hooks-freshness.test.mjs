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
  assert.equal(resolver.stats.resolveNodeCalls, 0, 'clean cached entry served without public resolveNode');
  assert.ok(
    resolver.stats.resolveNodeMemoHits + resolver.stats.resolveNodeMemoMisses >= 1,
    'margin accessor revalidates through the resolver memo path',
  );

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

test('M1 hooks: side-record hooks called first after mutation are fresh (no warm-up accessor needed)', () => {
  const child = el('div', {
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
  const resolver = new StyleResolver({});
  resolver.resolveTree(root, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  resolver.stats.resolveNodeCalls = 0;

  child.style = {
    width: '10px',
    aspectRatio: '3 / 1',
    textOverflow: 'ellipsis',
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    display: 'grid',
    gridTemplateColumns: '50px 60px',
  };

  // Side-record-only hooks FIRST after the mutation (previously they served
  // the stale pre-mutation record unless a public-accessor hook ran first).
  assert.equal(hooks.getTextOverflow(child, VP), 'ellipsis', 'mutated text-overflow reflected on first side-record call');
  assert.equal(hooks.getAspectRatio(child, VP), '3 / 1', 'mutated aspect-ratio reflected on first side-record call');
  const table = hooks.getTableStyle(child, VP);
  assert.ok(table && table.tableLayout === 'fixed' && table.borderCollapse === 'collapse', 'mutated table style reflected on first side-record call');
  const grid = hooks.getGridStyle(child, VP);
  assert.ok(grid && grid.gridTemplateColumns === '50px 60px', `mutated grid reflected on first grid call, got ${JSON.stringify(grid && grid.gridTemplateColumns)}`);
  assert.ok(resolver.stats.resolveNodeCalls >= 1, 'stale side record refreshed through public resolveNode');
});

test('M1 hooks: explicit resolver.invalidate marks side records stale and the next side-record read revalidates', () => {
  const child = el('div', {
    style: {
      width: '10px',
      textOverflow: 'clip',
      aspectRatio: '2 / 1',
      display: 'grid',
      gridTemplateColumns: '100px 200px',
    },
  });
  const root = doc([child]);
  const resolver = new StyleResolver({});
  resolver.resolveTree(root, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.equal(hooks.getTextOverflow(child, VP), 'clip', 'baseline text-overflow');
  assert.equal(hooks.getAspectRatio(child, VP), '2 / 1', 'baseline aspect-ratio');
  assert.equal(hooks.getGridStyle(child, VP).gridTemplateColumns, '100px 200px', 'baseline grid');

  child.style = {
    width: '10px',
    textOverflow: 'ellipsis',
    aspectRatio: '3 / 1',
    display: 'grid',
    gridTemplateColumns: '50px 60px',
  };
  resolver.invalidate(child);
  assert.equal(resolver._lookupSideEntry(child).dirty, true, 'entry marked dirty by invalidate');
  // Each hook is called directly (no validation token, no warm-up accessor).
  assert.equal(hooks.getTextOverflow(child, VP), 'ellipsis', 'dirty side record revalidated for text-overflow');
  resolver.invalidate(child);
  assert.equal(hooks.getAspectRatio(child, VP), '3 / 1', 'dirty side record revalidated for aspect-ratio');
  resolver.invalidate(child);
  assert.equal(hooks.getGridStyle(child, VP).gridTemplateColumns, '50px 60px', 'dirty side record revalidated for grid');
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

test('M1 hooks: sibling :hover changes revalidate relative pseudo-dependent side entries (margin-auto / flex-basis / grid)', () => {
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const wrap = el('div', { className: 'wrap', children: [a, b] });
  const root = doc([wrap]);
  const resolver = new StyleResolver({});
  resolver.setRules([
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
  resolver.resolveTree(root, { viewport: VP });
  assert.notEqual(resolver._elemPseudoDepMask, 0, 'resolver tracks relative dynamic pseudo dependencies');
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  const layoutOnce = () => {
    const engine = createLayoutEngine({});
    try {
      const ctx = buildLayoutCallContext({
        viewport: { ...VP },
        getStyleRecord: lookupRecord(resolver),
      }, hooks, {}, VP, {});
      const out = engine.layoutTree(root, ctx);
      return boxRect(out.nodes.get(b));
    } finally {
      engine.dispose();
    }
  };

  assert.deepEqual(layoutOnce(), [0, 10, 20, 10], 'baseline layout');
  assert.deepEqual(hooks.getMarginAuto(b, VP), { top: false, right: false, bottom: false, left: false });
  assert.equal(hooks.getFlexBasis(b, VP), null);
  assert.equal(hooks.getGridStyle(b, VP), null);

  // Validated per-call path (buildLayoutCallContext token): the entry is
  // revalidated through the resolver before serving the hook value.
  a._pseudo = new Set(['hover']);
  const hoverCtx = buildLayoutCallContext({
    viewport: { ...VP },
    getStyleRecord: lookupRecord(resolver),
  }, hooks, {}, VP, {});
  assert.deepEqual(hoverCtx.getMarginAuto(b), { top: false, right: false, bottom: false, left: true }, 'validated margin-auto hook reflects sibling :hover');
  assert.deepEqual(hoverCtx.getFlexBasis(b), { unit: 'px', value: 33 }, 'validated flex-basis hook reflects sibling :hover');
  const validatedGrid = hoverCtx.getGridStyle(b);
  assert.ok(validatedGrid && validatedGrid.gridTemplateColumns === '100px 200px', `validated grid hook reflects sibling :hover, got ${JSON.stringify(validatedGrid && validatedGrid.gridTemplateColumns)}`);
  assert.deepEqual(layoutOnce(), [80, 10, 20, 10], 'layout reflects sibling :hover auto margin');

  // Direct hook calls (no validation token) revalidate per call.
  a._pseudo = new Set();
  assert.deepEqual(hooks.getMarginAuto(b, VP), { top: false, right: false, bottom: false, left: false }, 'hover clear revalidates margin-auto');
  assert.equal(hooks.getFlexBasis(b, VP), null, 'hover clear revalidates flex-basis');
  assert.equal(hooks.getGridStyle(b, VP), null, 'hover clear revalidates grid');
  assert.deepEqual(layoutOnce(), [0, 10, 20, 10], 'layout restores baseline after hover clear');

  a._pseudo = new Set(['hover']);
  assert.deepEqual(hooks.getMarginAuto(b, VP), { top: false, right: false, bottom: false, left: true }, 'direct margin-auto hook reflects sibling :hover');
  assert.deepEqual(hooks.getFlexBasis(b, VP), { unit: 'px', value: 33 }, 'direct flex-basis hook reflects sibling :hover');
  const directGrid = hooks.getGridStyle(b, VP);
  assert.ok(directGrid && directGrid.gridTemplateColumns === '100px 200px', `direct grid hook reflects sibling :hover, got ${JSON.stringify(directGrid && directGrid.gridTemplateColumns)}`);
  assert.deepEqual(layoutOnce(), [80, 10, 20, 10], 'layout reflects sibling :hover after direct hook refresh');
  a._pseudo = new Set();
});

test('M1 hooks: ancestor :hover and :has() changes revalidate relative pseudo-dependent side entries', () => {
  const child = el('div', { className: 'b' });
  const parent = el('div', { className: 'a', children: [child] });
  const ancestorRoot = doc([el('div', { className: 'wrap', children: [parent] })]);
  const ancestorResolver = new StyleResolver({});
  ancestorResolver.setRules([
    rule('.wrap', [['width', '100px']], 0),
    rule('.a', [['width', '100px'], ['height', '10px']], 1),
    rule('.b', [['width', '20px'], ['height', '10px']], 2),
    rule('.a:hover .b', [['margin-left', 'auto']], 3),
  ]);
  ancestorResolver.resolveTree(ancestorRoot, { viewport: VP });
  const ancestorHooks = createResolverLayoutHooks(ancestorResolver, { viewport: VP });
  const layoutWith = (rootNode, resolver, hooks) => {
    const engine = createLayoutEngine({});
    try {
      const ctx = buildLayoutCallContext({
        viewport: { ...VP },
        getStyleRecord: lookupRecord(resolver),
      }, hooks, {}, VP, {});
      const out = engine.layoutTree(rootNode, ctx);
      return boxRect(out.nodes.get(child));
    } finally {
      engine.dispose();
    }
  };
  assert.deepEqual(ancestorHooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: false });
  parent._pseudo = new Set(['hover']);
  assert.deepEqual(ancestorHooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: true }, 'ancestor :hover reflected by descendant hook');
  assert.deepEqual(layoutWith(ancestorRoot, ancestorResolver, ancestorHooks), [80, 0, 20, 10], 'layout reflects ancestor :hover auto margin');
  parent._pseudo = new Set();
  assert.deepEqual(ancestorHooks.getMarginAuto(child, VP), { top: false, right: false, bottom: false, left: false }, 'ancestor hover clear reflected');

  const x = el('div', { className: 'x' });
  const hasTarget = el('div', { className: 'a2', children: [x] });
  const hasSibling = el('div', { className: 'b2' });
  const hasRoot = doc([el('div', { className: 'wrap', children: [hasTarget, hasSibling] })]);
  const hasResolver = new StyleResolver({});
  hasResolver.setRules([
    rule('.wrap', [['width', '100px']], 0),
    rule('.a2', [['width', '10px'], ['height', '10px']], 1),
    rule('.b2', [['width', '20px'], ['height', '10px']], 2),
    rule('.a2:has(.x:hover) + .b2', [['margin-left', 'auto']], 3),
  ]);
  hasResolver.resolveTree(hasRoot, { viewport: VP });
  const hasHooks = createResolverLayoutHooks(hasResolver, { viewport: VP });
  assert.deepEqual(hasHooks.getMarginAuto(hasSibling, VP), { top: false, right: false, bottom: false, left: false });
  x._pseudo = new Set(['hover']);
  assert.deepEqual(hasHooks.getMarginAuto(hasSibling, VP), { top: false, right: false, bottom: false, left: true }, ':has() descendant :hover reflected by sibling hook');
  const hasEngine = createLayoutEngine({});
  try {
    const ctx = buildLayoutCallContext({
      viewport: { ...VP },
      getStyleRecord: lookupRecord(hasResolver),
    }, hasHooks, {}, VP, {});
    const out = hasEngine.layoutTree(hasRoot, ctx);
    assert.deepEqual(boxRect(out.nodes.get(hasSibling)), [80, 10, 20, 10], 'layout reflects :has() sibling :hover auto margin');
  } finally {
    hasEngine.dispose();
  }
});

test('M1 hooks: ancestor chain relative pseudo dependencies revalidate descendant side entries', () => {
  const x = el('div', { className: 'x' });
  const child = el('div', { className: 'b' });
  const wrap = el('div', { className: 'wrap', children: [child] });
  const root = doc([x, wrap]);
  const resolver = new StyleResolver({});
  resolver.setRules([
    rule('.x', [['width', '10px'], ['height', '10px']], 0),
    rule('.wrap', [['width', '100px'], ['display', 'flex']], 1),
    rule('.x:hover ~ .wrap', [['flex-basis', '44px']], 2),
    rule('.b', [['flex-basis', 'inherit'], ['width', '20px'], ['height', '10px']], 3),
  ]);
  resolver.resolveTree(root, { viewport: VP });
  const hooks = createResolverLayoutHooks(resolver, { viewport: VP });
  assert.equal(hooks.getFlexBasis(child, VP), 'auto', 'baseline inherited flex-basis');
  x._pseudo = new Set(['hover']);
  // Query the descendant first: only the ancestor's relative pseudo
  // dependency changed, so the chain freshness gate must refresh it.
  assert.deepEqual(hooks.getFlexBasis(child, VP), { unit: 'px', value: 44 }, 'ancestor :hover chain dependency reflected by descendant hook');
  x._pseudo = new Set();
  assert.equal(hooks.getFlexBasis(child, VP), 'auto', 'ancestor hover clear chain dependency reflected');
});
