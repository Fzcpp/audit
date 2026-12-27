import test from 'node:test';
import assert from 'node:assert/strict';

import { layoutTree } from '../../src/air-layout/js-layout.mjs';
import { createLayoutEngine } from '../../src/air-layout/engine.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { el, getStyleRecord, layout } from './helpers.mjs';

test('rem resolves against computed root font-size from root style record; em uses own fontSize', () => {
  const child = el({ width: { unit: 'rem', value: 2 } });
  const capped = el({ width: { unit: 'rem', value: 10 }, maxWidth: { unit: 'rem', value: 5 } });
  const emBox = el({ fontSize: 20, width: { unit: 'em', value: 2 }, height: { unit: 'em', value: 2 } });
  const root = el({ width: 400, height: 100, fontSize: 20 }, [child, capped, emBox]);
  const res = layout(root, { viewport: { width: 800, height: 600 } });
  assert.equal(res.nodes.get(child).w, 40);
  assert.equal(res.nodes.get(capped).w, 100);
  assert.equal(res.nodes.get(emBox).w, 40);
  assert.equal(res.nodes.get(emBox).h, 40);
});

test('layoutTree rootFontSize option precedence and fallbacks for rem', () => {
  const makeRoot = () => {
    const child = el({ width: { unit: 'rem', value: 2 } });
    const root = el({ width: 400, height: 100, fontSize: 20 }, [child]);
    return { root, child };
  };
  const a = makeRoot();
  let optRes = layoutTree(a.root, { getStyleRecord, viewport: { width: 400, height: 200 }, rootFontSize: 25 });
  assert.equal(optRes.nodes.get(a.child).w, 50);

  const b = makeRoot();
  let seenArg = null;
  optRes = layoutTree(b.root, {
    getStyleRecord,
    viewport: { width: 400, height: 200 },
    getRootFontSize: (node) => {
      seenArg = node;
      return 32;
    },
  });
  assert.equal(seenArg, b.root);
  assert.equal(optRes.nodes.get(b.child).w, 64);

  const c = makeRoot();
  optRes = layoutTree(c.root, {
    getStyleRecord,
    viewport: { width: 400, height: 200 },
    rootFontSize: 25,
    getRootFontSize: () => 32,
  });
  assert.equal(optRes.nodes.get(c.child).w, 64);

  const d = makeRoot();
  optRes = layoutTree(d.root, {
    getStyleRecord,
    viewport: { width: 400, height: 200 },
    rootFontSize: 0,
    getRootFontSize: () => 0,
  });
  assert.equal(optRes.nodes.get(d.child).w, 40);
});

test('createLayoutEngine forwards engine-level rootFontSize/getRootFontSize defaults', () => {
  const child = el({ width: { unit: 'rem', value: 2 } });
  const root = el({ width: 400, height: 100, fontSize: 20 }, [child]);
  const engineA = createLayoutEngine({ rootFontSize: 25 });
  const a = engineA.layoutTree(root, { getStyleRecord, viewport: { width: 400, height: 200 } });
  assert.equal(a.nodes.get(child).w, 50);
  const engineB = createLayoutEngine({ getRootFontSize: () => 32 });
  const b = engineB.layoutTree(root, { getStyleRecord, viewport: { width: 400, height: 200 } });
  assert.equal(b.nodes.get(child).w, 64);
  const c = engineB.layoutTree(root, {
    getStyleRecord,
    viewport: { width: 400, height: 200 },
    getRootFontSize: () => 10,
  });
  assert.equal(c.nodes.get(child).w, 20);
});

function vnode(tagName, className, children = []) {
  const node = {
    tagName,
    className: className || '',
    attributes: {},
    style: {},
    parentNode: null,
    childNodes: [],
  };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

test('StyleResolver calc root font-size feeds layout rem/em chain at multiple viewports', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: ':root', declarations: { '--ui-scale': '1.5', fontSize: 'calc(clamp(12px,1.6vh,36px)*var(--ui-scale))' } },
    { selector: '.app', declarations: { width: '2rem', height: '1rem' } },
    { selector: '.app .item', declarations: { display: 'block', width: '2em', height: 'calc(1rem + 5px)' } },
  ]);
  const item = vnode('SPAN', 'item');
  const app = vnode('DIV', 'app', [item]);
  const html = vnode('HTML', '', [app]);

  const wide = { width: 800, height: 600 };
  const resolvedWide = resolver.resolveTree(html, { viewport: wide });
  const stylesWide = (node) => resolvedWide.styles.get(node) || null;
  const r1 = layoutTree(html, {
    getStyleRecord: stylesWide,
    getRootFontSize: () => resolver.getRootFontSize(html, { viewport: wide }),
    viewport: wide,
  });
  assert.equal(r1.nodes.get(app).w, 36);
  assert.equal(r1.nodes.get(app).h, 18);
  assert.equal(r1.nodes.get(item).w, 36);
  assert.equal(r1.nodes.get(item).h, 23);

  const tall = { width: 800, height: 2000 };
  const resolvedTall = resolver.resolveTree(html, { viewport: tall });
  const stylesTall = (node) => resolvedTall.styles.get(node) || null;
  const r2 = layoutTree(html, {
    getStyleRecord: stylesTall,
    getRootFontSize: () => resolver.getRootFontSize(html, { viewport: tall }),
    viewport: tall,
  });
  assert.equal(r2.nodes.get(app).w, 96);
  assert.equal(r2.nodes.get(app).h, 48);
  assert.equal(r2.nodes.get(item).w, 96);
  assert.equal(r2.nodes.get(item).h, 53);
});
