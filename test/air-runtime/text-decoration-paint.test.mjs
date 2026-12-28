import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  normalizeStyle,
  normalizeTextDecoration,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';

function glyph(x, w = 10, extra = {}) {
  return {
    rect: [x, 0, w, 20],
    uvs: [x / 200, 0, (x + w) / 200, 1],
    textureRef: 3,
    ...extra,
  };
}

function makeTree({ levels, text = 'HelloWorld', rootRect, providerExtra } = {}) {
  const textNode = { nodeType: 3, nodeId: 100, textContent: text };
  const levelsList = levels || [
    { color: [1, 0, 0, 1], fontSize: 20, textDecoration: 'underline' },
    { color: [0, 0, 1, 1], fontSize: 20 },
  ];
  const elements = levelsList.map((_, i) => ({
    nodeId: 10 + i,
    tagName: i === 0 ? 'DIV' : 'SPAN',
    childNodes: [],
  }));
  for (let i = 0; i < elements.length; i += 1) {
    const child = i + 1 < elements.length ? elements[i + 1] : textNode;
    elements[i].childNodes = [child];
    child.parentNode = elements[i];
  }
  const root = elements[0];
  const rects = new Map();
  elements.forEach((node, i) => {
    rects.set(node, { x: 0, y: 0, width: 200 - i * 10, height: 40 });
  });
  rects.set(textNode, rootRect || { x: 0, y: 0, width: text.length * 10, height: 20 });
  const styles = new Map();
  elements.forEach((node, i) => styles.set(node, levelsList[i]));
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    textRunsProvider: (n) => (n.nodeType !== 3 ? null : {
      runs: [{
        text: n.textContent,
        rect: [0, 0, Array.from(n.textContent).length * 10, 20],
        glyphs: Array.from(n.textContent, (_, i) => glyph(i * 10)),
        ...(providerExtra || {}),
      }],
    }),
    viewport: { width: 400, height: 300 },
  });
  return plan;
}

function decoItems(plan) {
  return plan.items.filter((item) => item.role === 'text-decoration');
}

test('M1068 multi-keyword text-decoration-line emits distinct underline/overline/line-through bars without overlap', () => {
  const plan = makeTree({
    text: 'Hi',
    levels: [{ color: [0.2, 0.4, 0.6, 1], fontSize: 20, textDecorationLine: 'underline line-through overline' }],
  });
  const bars = decoItems(plan);
  assert.equal(bars.length, 3, 'one solid bar per declared line');
  assert.equal(plan.textDecorations.length, 3);
  const byLine = Object.fromEntries(bars.map((b) => [b.textDecoration.line, b]));
  assert.deepEqual(Object.keys(byLine).sort(), ['line-through', 'overline', 'underline']);
  // fontSize 20, glyph rect y=0 h=20 -> ascent = 16.
  // underline: baseline 16 + 0.1em (2px) = 18 (below baseline, above glyph bottom 20).
  assert.deepEqual(byLine.underline.rect, [0, 18, 20, 1]);
  assert.ok(byLine.underline.rect[1] > 16, 'underline sits below baseline');
  // line-through: x-height middle baseline 16 - 0.5em (10) = 6.
  assert.deepEqual(byLine['line-through'].rect, [0, 6, 20, 1]);
  assert.ok(byLine['line-through'].rect[1] > 0 && byLine['line-through'].rect[1] < 16);
  // overline: em-box top (0).
  assert.deepEqual(byLine.overline.rect, [0, 0, 20, 1]);
  // All three y intervals are disjoint (no over-thick merged bar).
  const ys = bars.map((b) => b.rect[1]).sort((a, b) => a - b);
  assert.equal(new Set(ys).size, 3);
  for (let i = 1; i < ys.length; i += 1) assert.ok(ys[i] >= ys[i - 1] + bars[0].rect[3]);
  // No two bars have the exact same rect.
  const keys = bars.map((b) => JSON.stringify(b.rect));
  assert.equal(new Set(keys).size, 3);
});

test('M1068 duplicate keywords collapse to one bar per line', () => {
  const plan = makeTree({
    text: 'Hi',
    levels: [{ fontSize: 20, textDecorationLine: 'underline underline' }],
  });
  assert.equal(decoItems(plan).length, 1);
});

test('M1068 propagated decoration color stays with originating parent despite child text color', () => {
  const plan = makeTree({
    text: 'Hi',
    levels: [
      { color: [0.9, 0.1, 0.2, 1], fontSize: 20, textDecoration: 'underline' },
      { color: [0.1, 0.2, 0.95, 1], fontSize: 20 },
    ],
  });
  const bars = decoItems(plan);
  assert.equal(bars.length, 1);
  assert.deepEqual(bars[0].color, [0.9, 0.1, 0.2, 1], 'underline uses originating parent red, not child blue text');
  const glyphs = plan.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.ok(glyphs.length === 2 && glyphs.every((g) => g.color[2] === 0.95), 'child glyphs still paint in child blue');
});

test('M1068 child with its own text-decoration uses its own color and replaces propagated line list', () => {
  const plan = makeTree({
    text: 'Hi',
    levels: [
      { color: [1, 0, 0, 1], fontSize: 20, textDecoration: 'underline' },
      { color: [0, 0.5, 1, 1], fontSize: 20, textDecorationLine: 'line-through', textDecorationColor: '#00ff00' },
    ],
  });
  const bars = decoItems(plan);
  assert.equal(bars.length, 1, 'child declaration replaces propagated underline rather than stacking duplicate bars');
  assert.equal(bars[0].textDecoration.line, 'line-through');
  assert.deepEqual(bars[0].color, [0, 1, 0, 1]);
});

test('M1068 child explicit text-decoration-color currentColor uses child text color on own decoration', () => {
  const plan = makeTree({
    text: 'Hi',
    levels: [
      { color: [1, 0, 0, 1], fontSize: 20, textDecoration: 'underline' },
      { color: [0, 0.25, 0.75, 1], fontSize: 20, textDecorationLine: 'underline', textDecorationColor: 'currentColor' },
    ],
  });
  const bars = decoItems(plan);
  assert.equal(bars.length, 1);
  assert.deepEqual(bars[0].color, [0, 0.25, 0.75, 1]);
});

test('M1068 text-decoration-thickness px, percentage, auto and from-font parse cleanly without NaN or invisible 2px', () => {
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: '2px' }, { fontSize: 20 }).thickness, 2);
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: '15%' }, { fontSize: 20 }).thickness, 3);
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: '0.1em' }, { fontSize: 30 }).thickness, 3);
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: 'auto' }).thickness, null);
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: 'from-font' }).thickness, 'from-font');
  assert.equal(normalizeTextDecoration('underline from-font', { fontSize: 20 }).thickness, 'from-font');
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: 'banana' }).thickness, null);
  assert.equal(normalizeTextDecoration({ textDecorationLine: 'underline', textDecorationThickness: NaN }).thickness, null);

  const plan2px = makeTree({
    text: 'Hi',
    levels: [{ fontSize: 20, textDecorationLine: 'underline', textDecorationThickness: '2px' }],
  });
  const bars = decoItems(plan2px);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].rect[3], 2);
  assert.equal(bars[0].textDecoration.thickness, 2);
  assert.ok(bars[0].rect.every(Number.isFinite));

  const fromFontPlan = makeTree({
    text: 'Hi',
    levels: [{ fontSize: 20, textDecorationLine: 'underline', textDecorationThickness: 'from-font' }],
  });
  const fromFontBars = decoItems(fromFontPlan);
  assert.equal(fromFontBars.length, 1);
  assert.ok(fromFontBars[0].rect[3] > 0 && Number.isFinite(fromFontBars[0].rect[3]));

  // Box extras text-decoration-thickness resolves % against style fontSize, not default 16.
  const styled = normalizeStyle({ fontSize: 40, color: [0, 0, 0, 1] }, null, { textDecoration: 'underline 10%' });
  assert.equal(styled.textDecoration.thickness, 4);
});

test('M1068 text-decoration-style solid/dashed/dotted/wavy emit non-zero finite BOX items without crashing', () => {
  for (const style of ['solid', 'dashed', 'dotted', 'wavy']) {
    const plan = makeTree({
      text: 'ABCDEFGH',
      levels: [{ fontSize: 20, color: [1, 0, 0, 1], textDecoration: `underline ${style} red 2px` }],
    });
    const bars = decoItems(plan);
    assert.ok(bars.length >= 1, `${style} emits bars`);
    assert.ok(bars.every((b) => b.kind === RENDER_KIND.BOX && b.textDecoration.style === style));
    assert.ok(bars.every((b) => b.rect[2] > 0 && b.rect[3] === 2 && b.rect.every(Number.isFinite)));
    assert.ok(bars.every((b) => b.flags === 0), `${style} packs as solid BOX quads (no glyph-only style flag bits)`);
    const packed = packRenderPlan(plan);
    const packedIdx = plan.items.indexOf(bars[0]);
    const inst = renderPlanItemToInstanceFields(bars[0]);
    assert.deepEqual(inst.aPosSize.map((v) => Math.round(v * 1e6) / 1e6), bars[0].rect.map((v) => Math.round(v * 1e6) / 1e6));
    assert.deepEqual(inst.aColor, [1, 0, 0, 1]);
    assert.ok(Number.isFinite(packed.buffer[packedIdx * packed.strideFloats]));
  }
});

test('M1068 none, blink-only, transparent decoration color and alpha-0 opacity emit zero invisible bars', () => {
  for (const textDecoration of ['none', 'blink', { textDecorationLine: 'underline', textDecorationColor: 'transparent' }, { textDecorationLine: 'underline', textDecorationColor: 'rgba(255, 0, 0, 0)' }]) {
    const plan = makeTree({
      text: 'Hi',
      levels: [{ fontSize: 20, textDecoration }],
    });
    assert.equal(decoItems(plan).length, 0, `${JSON.stringify(textDecoration)} emits no bars`);
    assert.deepEqual(plan.textDecorations, []);
  }

  // Run-level `textDecoration: 'none'` must not fall back to an ancestor underline.
  const runNone = makeTree({
    text: 'Hi',
    levels: [{ fontSize: 20, textDecoration: 'underline' }],
    providerExtra: { textDecoration: 'none' },
  });
  assert.equal(decoItems(runNone).length, 0);

  // Fully transparent text color with currentColor decoration emits no bar.
  const transparentText = makeTree({
    text: 'Hi',
    levels: [{ fontSize: 20, color: [1, 0, 0, 0], textDecoration: 'underline' }],
  });
  assert.equal(decoItems(transparentText).length, 0);
});

test('M1068 decoration bars respect opacity and clipRect (bars and partial intersections)', () => {
  const halfOpacity = makeTree({
    text: 'Hi',
    levels: [
      { color: [1, 0, 0, 1], fontSize: 20, textDecoration: 'underline', opacity: 0.5 },
      { color: [1, 0, 0, 1], fontSize: 20 },
    ],
  });
  // Root carries opacity 0.5 -> bars accumulate 0.5 alpha exactly once.
  assert.equal(halfOpacity.textDecorations.length, 1);
  assert.equal(halfOpacity.textDecorations[0].color[3], 0.5);
  const halfBarItem = decoItems(halfOpacity)[0];
  assert.equal(halfBarItem.opacity, 0.5);
  assert.equal(halfBarItem.color[3], 0.5);

  // Partial clip: container is 15px wide with overflow hidden while run is 100px wide.
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [] };
  const box = { nodeId: 2, tagName: 'DIV', parentNode: root, childNodes: [] };
  const textNode = { nodeType: 3, nodeId: 3, textContent: 'ABCDEFGHIJ', parentNode: box };
  root.childNodes = [box];
  box.childNodes = [textNode];
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 80 }],
    [box, { x: 0, y: 0, width: 25, height: 20 }],
    [textNode, { x: 0, y: 0, width: 100, height: 20 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => (n === box ? { color: [0, 0, 0, 1], fontSize: 20, textDecoration: 'underline solid 2px', overflowX: 'hidden', overflowY: 'hidden' } : null),
    layoutOf: (n) => rects.get(n) || null,
    textRunsProvider: (n) => (n.nodeType !== 3 ? null : {
      runs: [{ text: n.textContent, rect: [0, 0, 100, 20], glyphs: Array.from({ length: 10 }, (_, i) => glyph(i * 10)) }],
    }),
    viewport: { width: 300, height: 200 },
  });
  const bars = decoItems(plan);
  assert.ok(bars.length >= 1);
  for (const bar of bars) {
    assert.ok(bar.rect[0] >= 0 && bar.rect[0] + bar.rect[2] <= 25 + 1e-6, `bar clipped to 25px container: ${bar.rect}`);
    assert.ok(bar.clipRect && bar.clipRect[2] === 25, 'item carries clipRect');
  }

  const withBlur = buildRenderPlan({
    root,
    styleOf: (n) => (n === box ? { color: [0, 0, 0, 1], fontSize: 20, textDecoration: 'underline' } : (n === root ? { backdropBlur: 4 } : null)),
    layoutOf: (n) => rects.get(n) || null,
    textRunsProvider: (n) => (n.nodeType !== 3 ? null : {
      runs: [{ text: n.textContent, rect: [0, 0, 20, 20], glyphs: [glyph(0), glyph(10)] }],
    }),
    viewport: { width: 300, height: 200 },
  });
  const draw = createDrawRenderPlan(withBlur);
  assert.equal(draw.textDecorations.length, withBlur.textDecorations.length);
  assert.equal(draw.items[draw.textDecorations[0].itemIndex].role, 'text-decoration');
});

test('M1068 non-positive declared thickness falls back to a finite positive bar height, never 0 or NaN', () => {
  for (const thickness of ['0px', '-2px', '0%', 'banana']) {
    const plan = makeTree({
      text: 'Hi',
      levels: [{ fontSize: 20, textDecorationLine: 'underline', textDecorationThickness: thickness }],
    });
    const bars = decoItems(plan);
    assert.equal(bars.length, 1, `${thickness} still emits the declared underline`);
    assert.ok(bars[0].rect[3] > 0 && Number.isFinite(bars[0].rect[3]), `${thickness} bar height finite positive: ${bars[0].rect[3]}`);
    assert.ok(bars[0].rect.every(Number.isFinite), `${thickness} rect never NaN`);
  }
});
