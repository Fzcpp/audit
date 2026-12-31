import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { BORDER_STYLE, STYLE_U32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { buildRenderPlan, normalizeStyle, packRenderPlan } from './oracle/render-plan-oracle.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });

function makeEl(tagName = 'div', nodeId = 1) {
  return {
    nodeType: 1,
    nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function resolveStyle(declarations) {
  const root = makeEl('div', 1);
  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'div', declarations }]);
  const resolved = resolver.resolveTree(root, {});
  const record = resolved.styles.get(root);
  assert.ok(record, 'resolver produced a StyleRecord');
  const styleOf = () => record;
  styleOf.v2RowOf = () => resolved.stylesV2.get(root);
  styleOf.v2Tables = resolved.sideTablesV2;
  return { root, record, sideTables: resolved.sideTables, styleOf, styleRecordV2Of: styleOf.v2RowOf, styleRecordV2SideTables: resolved.sideTablesV2 };
}

function planForStyle(styleOf, extra = {}) {
  return buildRenderPlan({
    root: makeEl('div', 1),
    styleOf,
    styleRecordV2Of: styleOf.v2RowOf,
    styleRecordV2SideTables: styleOf.v2Tables,
    layoutOf: () => ({ x: 10, y: 20, width: 100, height: 40 }),
    viewport: VP,
    ...extra,
  });
}

function assertClamped4(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: borderWidths is a plain array`);
  assert.equal(actual.length, 4, `${label}: four entries`);
  for (const v of actual) {
    assert.equal(typeof v, 'number', `${label}: numeric entry`);
    assert.ok(Number.isFinite(v) && v >= 0, `${label}: finite >= 0 entry, got ${v}`);
  }
  assert.deepEqual(actual, expected, label);
}

test('M1069 border-top: 1px only emits borderWidths [1,0,0,0] alongside scalar borderWidth 1 from StyleRecord', () => {
  const { record, sideTables, styleOf } = resolveStyle({ borderTop: '1px solid #ff0000' });
  assert.deepEqual(
    [record.f32[STYLE_U32.BT], record.f32[STYLE_U32.BR], record.f32[STYLE_U32.BB], record.f32[STYLE_U32.BL]],
    [1, 0, 0, 0],
    'resolved StyleRecord holds per-side border widths',
  );
  assert.equal(record.u32[STYLE_U32.BORDER_STYLE], BORDER_STYLE.SOLID);

  const plan = planForStyle(styleOf, { sideTables });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.kind, RENDER_KIND.BOX);
  assert.equal(item.role, 'border');
  assert.equal(item.borderWidth, 1, 'scalar borderWidth stays the max width for back-compat');
  assertClamped4(item.borderWidths, [1, 0, 0, 0], 'top-only borderWidths');
  assert.deepEqual(item.extra, [1, 0, 0, 0], 'extra[0] scalar slot unchanged');
  assert.deepEqual(item.borderColor, [1, 0, 0, 1]);
  assert.notEqual(item.borderWidths, record.f32, 'never aliases a typed array');
});

test('M1069 border-left: 3px accent emits borderWidths [0,0,0,3] from resolved longhands', () => {
  const { sideTables, styleOf } = resolveStyle({
    borderLeftWidth: '3px',
    borderLeftStyle: 'solid',
    borderColor: '#ff8800',
  });
  const plan = planForStyle(styleOf, { sideTables });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.role, 'border');
  assert.equal(item.borderWidth, 3);
  assertClamped4(item.borderWidths, [0, 0, 0, 3], 'left-only borderWidths');
  assert.deepEqual(item.extra, [3, 0, 0, 0]);
});

test('M1069 uniform 2px all-sides keeps legacy item shape (no borderWidths field) and scalar borderWidth 2', () => {
  const { sideTables, styleOf } = resolveStyle({ border: '2px solid #00ff00' });
  const plan = planForStyle(styleOf, { sideTables });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.role, 'border');
  assert.equal(item.borderWidth, 2);
  assert.equal('borderWidths' in item, false, 'uniform borders omit borderWidths to stay snapshot-identical');
  assert.deepEqual(item.extra, [2, 0, 0, 0]);
  assert.equal('borderWidths' in plan.boxes[0], false, 'boxes mirror unchanged for uniform borders');
});

test('M1069 plain style objects: borderWidths array, borderWidth 4-tuple, longhands, and non-uniform overrides', () => {
  const viaArray = planForStyle(() => ({ borderWidths: [1, 0, 0, 0], borderStyle: 'solid', borderColor: [0, 0, 1, 1] }));
  assertClamped4(viaArray.items[0].borderWidths, [1, 0, 0, 0], 'style.borderWidths array');
  assert.equal(viaArray.items[0].borderWidth, 1);

  const viaLonghands = planForStyle(() => ({
    borderWidthTop: 0, borderWidthRight: 0, borderWidthBottom: 0, borderWidthLeft: 3,
    borderStyle: 'solid', borderColor: [1, 0.5, 0, 1],
  }));
  assertClamped4(viaLonghands.items[0].borderWidths, [0, 0, 0, 3], 'style longhands');
  assert.equal(viaLonghands.items[0].borderWidth, 3);

  const twoSided = planForStyle(() => ({ borderWidth: [1, 0, 3, 0], borderStyle: 'solid', borderColor: [0, 0, 1, 1] }));
  assertClamped4(twoSided.items[0].borderWidths, [1, 0, 3, 0], 'two-sided borderWidth array');
  assert.equal(twoSided.items[0].borderWidth, 3);

  const negativeClamped = normalizeStyle({ borderWidths: [-2, 0, 3, 0], borderStyle: 'solid' });
  assertClamped4(negativeClamped.borderWidths, [0, 0, 3, 0], 'normalizeStyle clamps negative widths');
});

test('M1069 separate border item after gradient background also carries non-uniform borderWidths', () => {
  const plan = planForStyle(
    () => ({ gradRef: 0, borderWidth: [0, 0, 0, 3], borderStyle: 'solid', borderColor: [0, 0, 1, 1] }),
    {
      sideTables: { gradient: [{ kind: 'linear', stops: [[0, [1, 0, 0, 1]], [1, [0, 1, 0, 1]]] }] },
    },
  );
  assert.deepEqual(plan.items.map((i) => i.role), ['gradient', 'border']);
  const borderItem = plan.items[1];
  assert.equal(borderItem.kind, RENDER_KIND.BOX);
  assert.equal(borderItem.borderWidth, 3);
  assertClamped4(borderItem.borderWidths, [0, 0, 0, 3], 'separate border item borderWidths');
});

test('M1069 omission guards: invisible border style/color, all-zero widths, shadow/glyph/texture items omit borderWidths', () => {
  const borderStyleNone = planForStyle(() => ({
    bgColor: [0.2, 0.2, 0.2, 1], borderWidths: [1, 0, 0, 0], borderStyle: BORDER_STYLE.NONE, borderColor: [1, 0, 0, 1],
  }));
  assert.equal(borderStyleNone.items[0].borderWidth, 0);
  assert.equal('borderWidths' in borderStyleNone.items[0], false, 'border-style none omits borderWidths');

  const alphaZero = planForStyle(() => ({
    bgColor: [0.2, 0.2, 0.2, 1], borderWidths: [1, 0, 0, 0], borderStyle: 'solid', borderColor: [1, 0, 0, 0],
  }));
  assert.equal(alphaZero.items[0].borderWidth, 0);
  assert.equal('borderWidths' in alphaZero.items[0], false, 'alpha-0 border color omits borderWidths');

  const allZero = planForStyle(() => ({
    borderWidths: [0, 0, 0, 0], borderWidthTop: 0, borderStyle: 'solid', borderColor: [1, 0, 0, 1],
  }));
  assert.equal(allZero.items.length, 0, 'all-zero border widths are not a visible border');

  const bgOnly = planForStyle(() => ({ bgColor: [0.2, 0.4, 0.6, 1] }));
  assert.equal(bgOnly.items[0].role, 'background');
  assert.equal(bgOnly.items[0].borderWidth, 0);
  assert.equal('borderWidths' in bgOnly.items[0], false, 'borderless background omits borderWidths');

  const withShadow = planForStyle(
    () => ({ borderWidths: [1, 0, 0, 0], borderStyle: 'solid', borderColor: [1, 0, 0, 1], shadowRef: 0 }),
    { sideTables: { shadows: [{ offsetX: 2, offsetY: 3, blur: 4, spread: 1, color: [0, 0, 0, 0.5], inset: false }] } },
  );
  const shadowItem = withShadow.items.find((i) => i.role === 'shadow');
  assert.ok(shadowItem, 'shadow quad emitted');
  assert.equal(shadowItem.borderWidth, 0);
  assert.equal('borderWidths' in shadowItem, false, 'shadow item never inherits borderWidths');

  const textNode = { nodeType: 3, nodeId: 2, tagName: '#TEXT', textContent: 'A', childNodes: [] };
  const textRoot = { nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
  const withText = buildRenderPlan({
    root: textRoot,
    styleOf: (n) => (n === textRoot
      ? { borderWidths: [2, 0, 0, 0], borderStyle: 'solid', borderColor: [1, 0, 0, 1], color: [1, 1, 1, 1] }
      : { color: [1, 1, 1, 1], fontSize: 12 }),
    layoutOf: (n) => (n === textRoot ? { x: 10, y: 20, width: 100, height: 40 } : { x: 10, y: 20, width: 8, height: 12 }),
    fontGlyphsOf: (n) => (n === textNode ? [{ rect: [10, 20, 8, 12], uvs: [0, 0, 1, 1], page: 0 }] : null),
    viewport: VP,
  });
  const textItems = withText.items.filter((i) => i.kind !== RENDER_KIND.BOX);
  assert.ok(textItems.length > 0, 'text items emitted');
  for (const it of textItems) {
    assert.equal('borderWidths' in it, false, `kind ${it.kind} non-box item omits borderWidths`);
  }
});

test('M1069 input immutability: borderWidths on the plan item is a fresh copy, never aliased to caller arrays', () => {
  const callerWidths = [1, 2, 3, 4];
  const style = { borderWidths: callerWidths, borderStyle: 'solid', borderColor: [1, 0, 0, 1] };
  const plan = planForStyle(() => style);
  const item = plan.items[0];
  assertClamped4(item.borderWidths, [1, 2, 3, 4], 'initial copy');
  item.borderWidths[0] = 99;
  assert.equal(style.borderWidths[0], 1, 'mutating item.borderWidths does not mutate style');
  assert.notEqual(normalizeStyle(style).borderWidths, callerWidths, 'normalizeStyle copies tuple');

  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, plan.items.length);
  assert.equal(plan.items[0].borderWidth, 4, 'scalar borderWidth stays max=4 for back-compat packing');
});
