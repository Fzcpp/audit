import test from 'node:test';
import assert from 'node:assert/strict';

import { createJsLayout, layoutTree } from '../../src/air-layout/js-layout.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { doc, el as styleEl } from '../air-style/helpers.mjs';

// M922: percentage translates resolve against the element's OWN border box
// at layout time. The style resolver interns %-bearing transform lists as
// { matrix, pctW, pctH } records behind TRANSFORM_REF; js-layout resolves
// them against the final border box and shifts pure-translation subtrees,
// publishing the resolved matrix as LayoutBox.resolvedTransform. Hosts
// that never pass side tables keep the pre-M922 behavior (no shift), and
// non-translation matrices (rotate/scale/...) never move layout boxes.

const VP = { width: 1000, height: 900 };

function near(actual, expected, eps = 1e-6) {
  assert.ok(Math.abs(actual - expected) < eps, `expected ${expected}, got ${actual}`);
}

function resolveTreeOf(root, viewport = VP) {
  return new StyleResolver().resolveTree(root, { viewport });
}

function layoutWith(root, res, viewport = VP, extra = {}) {
  return layoutTree(root, {
    viewport,
    getStyleRecord: (n) => res.styles.get(n) || null,
    sideTables: res.sideTables,
    ...extra,
  });
}

function centeredTree(transform, extraStyle = {}) {
  const child = styleEl('div', {
    style: {
      position: 'absolute',
      left: '50%',
      top: '0px',
      width: '200px',
      height: '80px',
      transform,
      ...extraStyle,
    },
  });
  const root = doc([child]);
  root.childNodes[0].parentNode = root;
  return { root, child };
}

test('m922 left:50% + translateX(-50%) centers a 200px element in a 1000px viewport', () => {
  const { root, child } = centeredTree('translateX(-50%)');
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 400);
  near(box.w, 200);
  near(box.x + box.w / 2, 500, 1e-9);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -100, 0]);
});

test('m922 translateY(-50%) shifts by half the element height', () => {
  const { root, child } = centeredTree('translateY(-50%)');
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 500);
  near(box.y, -40);
  near(box.y + box.h / 2, 0, 1e-9);
});

test('m922 mixed translate(50%, 10px) resolves each axis against its own box size', () => {
  const { root, child } = centeredTree('translate(50%, 10px)');
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 600);
  near(box.y, 10);
});

test('m922 translate3d percentages shift layout like translate', () => {
  const { root, child } = centeredTree('translate3d(-50%, -50%, 0px)');
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 400);
  near(box.y, -40);
});

test('m922 children and lines ride along with a percent-translated subtree', () => {
  const inner = styleEl('div', { style: { width: '50px', height: '20px' } });
  const child = styleEl('div', {
    style: {
      position: 'absolute', left: '50%', top: '10px', width: '200px', height: '80px',
      transform: 'translateX(-50%)',
    },
    children: [inner],
  });
  const root = doc([child]);
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  near(out.nodes.get(child).x, 400);
  near(out.nodes.get(inner).x, 400);
});

test('m922 flow boxes (no inset) also shift by the percent translation', () => {
  const child = styleEl('div', {
    style: { width: '200px', height: '80px', transform: 'translateX(25%)' },
  });
  const root = doc([child]);
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 50);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, 50, 0]);
});

test('m922 percent base is the border box, padding and border included', () => {
  // content-box sizing: width 200 + padding 10*2 + border 5*2 = 230 border
  // box; -50% must be -115, not -100 (content) or -500 (viewport).
  const child = styleEl('div', {
    style: {
      position: 'absolute', left: '0px', top: '0px', width: '200px', height: '80px',
      padding: '10px', border: '5px solid #000', transform: 'translateX(-50%)',
    },
  });
  const root = doc([child]);
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.w, 230);
  near(box.x, -115);
});

test('m922 viewport resize with a % width re-resolves against the new border box', () => {
  const child = styleEl('div', {
    style: {
      position: 'absolute', left: '50%', top: '0px', width: '20%', height: '80px',
      transform: 'translateX(-50%)',
    },
  });
  const root = doc([child]);
  const small = resolveTreeOf(root, { width: 1000, height: 900 });
  const smallBox = layoutWith(root, small).nodes.get(child);
  near(smallBox.w, 200);
  near(smallBox.x, 400);
  const big = resolveTreeOf(root, { width: 2000, height: 900 });
  const bigBox = layoutWith(root, big, { width: 2000, height: 900 }).nodes.get(child);
  near(bigBox.w, 400);
  near(bigBox.x, 800);
  near(bigBox.x + bigBox.w / 2, 1000, 1e-9);
});

test('m922 without side tables the layout keeps the pre-M922 position', () => {
  const { root, child } = centeredTree('translateX(-50%)');
  const res = resolveTreeOf(root);
  const out = layoutTree(root, {
    viewport: VP,
    getStyleRecord: (n) => res.styles.get(n) || null,
  });
  const box = out.nodes.get(child);
  near(box.x, 500);
  assert.equal(box.resolvedTransform, undefined);
});

test('m922 non-translation matrices publish resolvedTransform but never shift boxes', () => {
  const { root, child } = centeredTree('rotate(10deg) translateX(50%)');
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 500);
  near(box.y, 0);
  assert.ok(Array.isArray(box.resolvedTransform));
  // rotate(10deg) maps +100px of x onto (cos10, sin10) * 100.
  near(box.resolvedTransform[4], 98.4807753012208, 1e-6);
  near(box.resolvedTransform[5], 17.364817766693033, 1e-6);
  // scale(2) translateX(50%): translation doubles through the prefix.
  const scaled = centeredTree('scale(2) translateX(50%)');
  const scaledRes = resolveTreeOf(scaled.root);
  const scaledBox = layoutWith(scaled.root, scaledRes).nodes.get(scaled.child);
  near(scaledBox.x, 500);
  assert.deepEqual(scaledBox.resolvedTransform, [2, 0, 0, 2, 200, 0]);
});

test('m922 plain px transforms never shift layout boxes (paint-side surface unchanged)', () => {
  const { root, child } = centeredTree('translateX(30px)');
  const res = resolveTreeOf(root);
  const out = layoutWith(root, res);
  const box = out.nodes.get(child);
  near(box.x, 500);
  assert.equal(box.resolvedTransform, undefined);
});

test('m922 engine-level sideTables channel resolves percent translate', () => {
  const { root, child } = centeredTree('translateX(-50%)');
  const res = resolveTreeOf(root);
  const engine = createJsLayout({
    getStyleRecord: (n) => res.styles.get(n) || null,
    sideTables: res.sideTables,
  });
  const out = engine.layoutTree(root, { viewport: VP });
  const box = out.nodes.get(child);
  near(box.x, 400);
  near(box.w, 200);
  near(box.x + box.w / 2, 500, 1e-9);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -100, 0]);
});

test('m922 engine-level getSideTables channel resolves percent translate', () => {
  const { root, child } = centeredTree('translateX(-50%)');
  const res = resolveTreeOf(root);
  const engine = createJsLayout({
    getStyleRecord: (n) => res.styles.get(n) || null,
    getSideTables: () => res.sideTables,
  });
  const out = engine.layoutTree(root, { viewport: VP });
  const box = out.nodes.get(child);
  near(box.x, 400);
  near(box.w, 200);
  near(box.x + box.w / 2, 500, 1e-9);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -100, 0]);
});

test('m922 engine-level sideTables alone without throw centers box', () => {
  const { root, child } = centeredTree('translateX(-50%)');
  const res = resolveTreeOf(root);
  const engine = createJsLayout({ sideTables: res.sideTables });
  const out = engine.layoutTree(root, {
    viewport: VP,
    getStyleRecord: (n) => res.styles.get(n) || null,
  });
  const box = out.nodes.get(child);
  near(box.x, 400);
  assert.deepEqual(box.resolvedTransform, [1, 0, 0, 1, -100, 0]);
});

test('m922 hostile side tables fail soft instead of breaking layout', () => {
  const { root, child } = centeredTree('translateX(-50%)');
  const res = resolveTreeOf(root);
  const throwing = {};
  Object.defineProperty(throwing, 'transforms', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  const out = layoutTree(root, {
    viewport: VP,
    getStyleRecord: (n) => res.styles.get(n) || null,
    sideTables: throwing,
  });
  near(out.nodes.get(child).x, 500);
  const garbage = layoutTree(root, {
    viewport: VP,
    getStyleRecord: (n) => res.styles.get(n) || null,
    getSideTables() { throw new Error('boom'); },
  });
  near(garbage.nodes.get(child).x, 500);
});
