import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import { OVERFLOW } from '../../src/air-contracts/style-contract.mjs';

test('M710: zero-height overflow-hidden body does not cull viewport-spanning descendants', () => {
  const inner = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const menu = { nodeId: 2, tagName: 'DIV', childNodes: [inner] };
  const body = { nodeId: 1, tagName: 'BODY', childNodes: [menu] };
  const rects = new Map([[body, { x: 0, y: 0, width: 800, height: 0 }], [menu, { x: 0, y: 0, width: 800, height: 600 }], [inner, { x: 10, y: 10, width: 100, height: 50 }]]);
  const styles = new Map([[body, { overflowX: OVERFLOW.HIDDEN, overflowY: OVERFLOW.HIDDEN, bgColor: [0, 0, 0, 1] }], [menu, { bgColor: [1, 0, 0, 1] }], [inner, { bgColor: [0, 1, 0, 1] }]]);
  const plan = buildRenderPlan({ root: body, styleOf: (n) => styles.get(n) || null, layoutOf: (n) => rects.get(n) || null, viewport: { width: 800, height: 600 } });
  assert.deepEqual(plan.items.map((i) => i.nodeId), [2, 3], 'menu and its child must paint despite the h:0 body clip');
  assert.deepEqual(plan.items[0].clipRect, [0, 0, 800, 600]);
});

test('M710: positive-area overflow clips still cull descendants outside the clip', () => {
  const out = { nodeId: 13, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [out] };
  const rects = new Map([[root, { x: 0, y: 0, width: 100, height: 100 }], [out, { x: 120, y: 10, width: 20, height: 20 }]]);
  const styles = new Map([[root, { overflowX: OVERFLOW.HIDDEN, bgColor: [0, 0, 0, 1] }], [out, { bgColor: [0, 0, 1, 1] }]]);
  const plan = buildRenderPlan({ root, styleOf: (n) => styles.get(n) || null, layoutOf: (n) => rects.get(n) || null, viewport: { width: 100, height: 100 } });
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1], 'fully-outside descendant stays culled by a real clip');
});
