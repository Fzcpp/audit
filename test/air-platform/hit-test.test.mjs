import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildEventPath,
  hitTest,
  intersectRects,
  normalizeRect,
  rectContainsPoint,
} from '../../src/air-platform/hit-test.mjs';
import { DISPLAY, POINTER_EVENTS, VISIBILITY } from '../../src/air-contracts/style-contract.mjs';

function node(tag, children = [], extra = {}) {
  return { tagName: tag, childNodes: children, ...extra };
}

function styleMap(entries = new Map()) {
  return (n) => entries.get(n) || null;
}

test('normalizeRect accepts objects and 4-tuples and rejects malformed input', () => {
  assert.deepEqual(normalizeRect({ x: 1, y: 2, width: 3, height: 4 }), { x: 1, y: 2, width: 3, height: 4 });
  assert.deepEqual(normalizeRect([5, 6, 7, 8]), { x: 5, y: 6, width: 7, height: 8 });
  assert.equal(normalizeRect([1, 2, 3]), null);
  assert.equal(normalizeRect({ x: NaN, y: 0, width: 1, height: 1 }), null);
  assert.equal(normalizeRect(null), null);
});

test('rectContainsPoint uses half-open bounds: left/top inclusive, right/bottom exclusive', () => {
  const rect = { x: 10, y: 20, width: 100, height: 50 };
  assert.equal(rectContainsPoint(rect, 10, 20), true);
  assert.equal(rectContainsPoint(rect, 109.999, 69.999), true);
  assert.equal(rectContainsPoint(rect, 110, 20), false);
  assert.equal(rectContainsPoint(rect, 10, 70), false);
  assert.equal(rectContainsPoint(rect, 9.99, 20), false);
  assert.equal(rectContainsPoint(rect, 10, 19.99), false);
  assert.equal(rectContainsPoint({ x: 0, y: 0, width: 0, height: 10 }, 0, 5), false);
  assert.equal(rectContainsPoint(null, 0, 0), false);
});

test('intersectRects computes overlap and rejects empty intersections', () => {
  const a = { x: 0, y: 0, width: 100, height: 100 };
  const b = { x: 50, y: 25, width: 100, height: 100 };
  assert.deepEqual(intersectRects(a, b), { x: 50, y: 25, width: 50, height: 75 });
  assert.equal(intersectRects(a, { x: 200, y: 0, width: 10, height: 10 }), null);
  assert.equal(intersectRects(a, null), a);
  assert.equal(intersectRects(null, b), b);
});

test('overlapping siblings: later sibling painted on top wins', () => {
  const back = node('DIV');
  const front = node('DIV');
  const root = node('#DOCUMENT', [back, front]);
  const layout = new Map([
    [back, { x: 0, y: 0, width: 100, height: 100 }],
    [front, { x: 50, y: 50, width: 100, height: 100 }],
  ]);
  const hit = hitTest({ root, layout, styleOf: styleMap(), x: 60, y: 60 });
  assert.equal(hit.target, front);
  assert.deepEqual(hit.path, [root, front]);

  const onlyBack = hitTest({ root, layout, styleOf: styleMap(), x: 10, y: 10 });
  assert.equal(onlyBack.target, back);
  assert.deepEqual(onlyBack.path, [root, back]);
});

test('child renders above parent and wins when overlapping', () => {
  const child = node('SPAN');
  const parent = node('DIV', [child]);
  const root = node('#DOCUMENT', [parent]);
  const layout = new Map([
    [parent, { x: 0, y: 0, width: 200, height: 200 }],
    [child, { x: 20, y: 20, width: 50, height: 50 }],
  ]);
  const hit = hitTest({ root, layout, styleOf: styleMap(), x: 30, y: 30 });
  assert.equal(hit.target, child);
  assert.deepEqual(hit.path, [root, parent, child]);

  const parentOnly = hitTest({ root, layout, styleOf: styleMap(), x: 150, y: 150 });
  assert.equal(parentOnly.target, parent);
  assert.deepEqual(parentOnly.path, [root, parent]);
});

test('pointerEvents none on top node passes through to lower sibling', () => {
  const bottom = node('DIV');
  const overlay = node('DIV');
  const root = node('#DOCUMENT', [bottom, overlay]);
  const layout = new Map([
    [bottom, { x: 0, y: 0, width: 100, height: 100 }],
    [overlay, { x: 0, y: 0, width: 100, height: 100 }],
  ]);
  const styles = new Map([[overlay, { pointerEvents: POINTER_EVENTS.NONE }]]);
  const hit = hitTest({ root, layout, styleOf: styleMap(styles), x: 5, y: 5 });
  assert.equal(hit.target, bottom);
  assert.deepEqual(hit.path, [root, bottom]);
});

test('pointerEvents none node is never target when nothing lies underneath', () => {
  const overlay = node('DIV');
  const root = node('#DOCUMENT', [overlay]);
  const layout = new Map([[overlay, { x: 0, y: 0, width: 100, height: 100 }]]);
  const styles = new Map([[overlay, { pointerEvents: 'none' }]]);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(styles), x: 5, y: 5 }), null);
});

test('pointerEvents none parent lets event through to underlying sibling', () => {
  const under = node('DIV');
  const child = node('SPAN');
  const overlay = node('DIV', [child]);
  const root = node('#DOCUMENT', [under, overlay]);
  const layout = new Map([
    [under, { x: 0, y: 0, width: 100, height: 100 }],
    [overlay, { x: 0, y: 0, width: 100, height: 100 }],
    [child, { x: 0, y: 0, width: 100, height: 100 }],
  ]);
  const styles = new Map([
    [overlay, { pointerEvents: POINTER_EVENTS.NONE }],
    [child, { pointerEvents: POINTER_EVENTS.NONE }],
  ]);
  const hit = hitTest({ root, layout, styleOf: styleMap(styles), x: 5, y: 5 });
  assert.equal(hit.target, under);
});

test('display none skips the whole subtree', () => {
  const leaf = node('SPAN');
  const hidden = node('DIV', [leaf]);
  const sibling = node('DIV');
  const root = node('#DOCUMENT', [sibling, hidden]);
  const layout = new Map([
    [sibling, { x: 0, y: 0, width: 50, height: 50 }],
    [hidden, { x: 0, y: 0, width: 100, height: 100 }],
    [leaf, { x: 0, y: 0, width: 100, height: 100 }],
  ]);
  const styles = new Map([[hidden, { display: DISPLAY.NONE }]]);
  const hit = hitTest({ root, layout, styleOf: styleMap(styles), x: 10, y: 10 });
  assert.equal(hit.target, sibling);

  const stylesStr = new Map([[hidden, { display: 'none' }]]);
  const hitStr = hitTest({ root, layout, styleOf: styleMap(stylesStr), x: 60, y: 60 });
  assert.equal(hitStr, null);
});

test('visibility hidden skips the node itself but visible child can still hit', () => {
  const hiddenLeaf = node('SPAN');
  const visibleChild = node('SPAN');
  const parent = node('DIV', [hiddenLeaf, visibleChild]);
  const root = node('#DOCUMENT', [parent]);
  const layout = new Map([
    [parent, { x: 0, y: 0, width: 200, height: 200 }],
    [hiddenLeaf, { x: 0, y: 0, width: 50, height: 50 }],
    [visibleChild, { x: 60, y: 0, width: 50, height: 50 }],
  ]);
  const styles = new Map([
    [parent, { visibility: VISIBILITY.HIDDEN }],
    [hiddenLeaf, { visibility: 'hidden' }],
    [visibleChild, { visibility: VISIBILITY.VISIBLE }],
  ]);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(styles), x: 10, y: 10 }), null);
  const hit = hitTest({ root, layout, styleOf: styleMap(styles), x: 70, y: 10 });
  assert.equal(hit.target, visibleChild);
  assert.deepEqual(hit.path, [root, parent, visibleChild]);
});

test('clipRect: point outside clip does not hit node or its subtree', () => {
  const child = node('SPAN');
  const clipped = node('DIV', [child]);
  const root = node('#DOCUMENT', [clipped]);
  const layout = new Map([
    [clipped, { x: 0, y: 0, width: 200, height: 200, clipRect: { x: 0, y: 0, width: 100, height: 100 } }],
    [child, { x: 0, y: 0, width: 200, height: 200 }],
  ]);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 150, y: 150 }), null);
  const inside = hitTest({ root, layout, styleOf: styleMap(), x: 50, y: 50 });
  assert.equal(inside.target, child);
  assert.deepEqual(inside.path, [root, clipped, child]);
});

test('clipRect: point inside clip can hit the clipped node itself', () => {
  const clipped = node('DIV');
  const root = node('#DOCUMENT', [clipped]);
  const layout = new Map([
    [clipped, { x: 0, y: 0, width: 200, height: 200, clipRect: [10, 10, 50, 50] }],
  ]);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 5, y: 5 }), null);
  const hit = hitTest({ root, layout, styleOf: styleMap(), x: 10, y: 10 });
  assert.equal(hit.target, clipped);
});

test('nested clipRects intersect; outer clip bounds inner content', () => {
  const leaf = node('SPAN');
  const inner = node('DIV', [leaf]);
  const outer = node('DIV', [inner]);
  const root = node('#DOCUMENT', [outer]);
  const layout = new Map([
    [outer, { x: 0, y: 0, width: 300, height: 300, clipRect: { x: 0, y: 0, width: 100, height: 100 } }],
    [inner, { x: 0, y: 0, width: 300, height: 300, clipRect: { x: 50, y: 50, width: 100, height: 100 } }],
    [leaf, { x: 0, y: 0, width: 300, height: 300 }],
  ]);
  // (25,25): inner clip excludes the leaf, but outer itself is still inside its own clip.
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 25, y: 25 }).target, outer);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 120, y: 120 }), null);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 50, y: 50 }).target, leaf);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 99.5, y: 99.5 }).target, leaf);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 100, y: 100 }), null);
});

test('children overflowing parent without clip are still hit; boxes without layout never hit', () => {
  const overflowing = node('SPAN');
  const wrapper = node('DIV', [overflowing]);
  const noLayout = node('DIV');
  const root = node('#DOCUMENT', [wrapper, noLayout]);
  const layout = new Map([
    [wrapper, { x: 0, y: 0, width: 10, height: 10 }],
    [overflowing, { x: 100, y: 100, width: 50, height: 50 }],
  ]);
  const hit = hitTest({ root, layout, styleOf: styleMap(), x: 120, y: 120 });
  assert.equal(hit.target, overflowing);
  assert.equal(hit.path[0], root);
  assert.equal(hitTest({ root, layout, styleOf: styleMap(), x: 500, y: 500 }), null);
});

test('hitTest returns null on invalid arguments and outside every box', () => {
  const root = node('#DOCUMENT', []);
  assert.equal(hitTest({ root, layout: new Map(), styleOf: styleMap(), x: 1, y: 1 }), null);
  assert.equal(hitTest({ root: null, layout: new Map(), styleOf: styleMap(), x: 1, y: 1 }), null);
  assert.equal(hitTest({ root, layout: new Map(), styleOf: styleMap(), x: NaN, y: 1 }), null);
  assert.equal(hitTest(undefined), null);
  const leaf = node('DIV');
  const root2 = node('#DOCUMENT', [leaf]);
  const layout = new Map([[leaf, { x: 0, y: 0, width: 10, height: 10 }]]);
  assert.equal(hitTest({ root: root2, layout, styleOf: styleMap(), x: 10, y: 5 }), null);
  assert.equal(hitTest({ root: root2, layout, styleOf: styleMap(), x: 9.99, y: 5 }).target, leaf);
});

test('buildEventPath walks parentNode to the virtual document root', () => {
  const root = node('#DOCUMENT', []);
  const parent = node('DIV', [], { parentNode: root });
  const child = node('SPAN', [], { parentNode: parent });
  assert.deepEqual(buildEventPath(child), [child, parent, root]);
  assert.deepEqual(buildEventPath(root), [root]);
  assert.deepEqual(buildEventPath(null), []);
  assert.deepEqual(buildEventPath(undefined), []);
});

test('buildEventPath appends explicit rootDocument when missing and tolerates cycles', () => {
  const doc = node('#DOCUMENT', []);
  const a = node('DIV');
  const b = node('DIV', [], { parentNode: a });
  a.parentNode = b;
  assert.deepEqual(buildEventPath(b, doc), [b, a, doc]);
  // cycle a -> b -> a stops before revisiting `a`, and rootDocument `a` is not duplicated
  assert.deepEqual(buildEventPath(a, a), [a, b]);
  const leaf = node('SPAN', [], { parentNode: doc });
  assert.deepEqual(buildEventPath(leaf, doc), [leaf, doc]);
});
