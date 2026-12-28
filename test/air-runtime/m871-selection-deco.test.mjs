// M871: render-plan `::selection` highlight emission + text-decoration
// style/color refinement (builds on M850).
//
// - `::selection` background/color: selected glyphs (per-glyph flags or a
//   run/node selection range from provider metadata) paint a BOX highlight
//   before the glyphs, colored by the declared selectionStyle (style/box
//   extras) or the platform default; selected glyphs carry `selected: true`
//   and recolor when the record declares `color`. No selection metadata =
//   byte-identical legacy plans (no browser-selection assumption).
// - text-decoration: `textDecorationStyle` / `textDecorationColor` longhands
//   now resolve on the preset-record path too; `wavy` paints a basic zigzag
//   band of BOX bars instead of one flat solid bar.
import test from 'node:test';
import assert from 'node:assert/strict';

import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  RENDER_PLAN_EXPORTS,
  buildRenderPlan,
  createDrawRenderPlan,
  normalizeSelectionStyle,
  normalizeStyle,
  normalizeTextDecoration,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';

function glyphQuad(x, w = 10, extra = {}) {
  return {
    rect: [x, 0, w, 20],
    uvs: [x / 100, 0, (x + w) / 100, 1],
    textureRef: 3,
    ...extra,
  };
}

function makeScene({
  text = 'ABCD',
  containerStyle = {},
  provider = null,
  boxExtras = null,
  glyphsPerChar = 10,
  textNodeExtra = {},
} = {}) {
  const textNode = { nodeType: 3, nodeId: 10, textContent: text, ...textNodeExtra };
  const box = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [box] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 80 }],
    [box, { x: 0, y: 0, width: 60, height: 20 }],
    [textNode, { x: 0, y: 0, width: 100, height: 20 }],
  ]);
  const styles = new Map([
    [root, {}],
    [box, { color: [1, 1, 1, 1], fontSize: 20, ...containerStyle }],
  ]);
  const styleOf = (node) => styles.get(node) || null;
  const layoutOf = (node) => rects.get(node) || null;
  const textRunsProvider = provider || ((node) => {
    if (node.nodeType !== 3) return null;
    const chars = Array.from(text);
    return {
      runs: [{
        text,
        rect: [0, 0, chars.length * glyphsPerChar, 20],
        glyphs: chars.map((_, i) => glyphQuad(i * glyphsPerChar, glyphsPerChar)),
      }],
    };
  });
  const boxExtrasOf = boxExtras ? () => boxExtras : undefined;
  return { root, box, textNode, styleOf, layoutOf, textRunsProvider, boxExtrasOf };
}

function build(scene, extra = {}) {
  return buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    ...(scene.boxExtrasOf ? { boxExtrasOf: scene.boxExtrasOf } : null),
    viewport: { width: 300, height: 200 },
    ...extra,
  });
}

function glyphItems(plan) {
  return plan.items.filter((item) => item.kind === RENDER_KIND.GLYPH);
}

function selectionItems(plan) {
  return plan.items.filter((item) => item.role === 'selection');
}

function decorationItems(plan) {
  return plan.items.filter((item) => item.role === 'text-decoration');
}

const DEFAULT_BG = [0.2, 0.45, 0.85, 0.45];

// --- normalizeSelectionStyle ------------------------------------------------

test('M871 normalizeSelectionStyle parses records, CSS strings and wrappers', () => {
  assert.deepEqual(
    normalizeSelectionStyle({ backgroundColor: 'rgb(255,255,0)', color: 'red' }),
    { backgroundColor: [1, 1, 0, 1], color: [1, 0, 0, 1] },
  );
  assert.deepEqual(
    normalizeSelectionStyle({ selectionBackgroundColor: [0.1, 0.2, 0.3, 0.5] }),
    { backgroundColor: [0.1, 0.2, 0.3, 0.5], color: null },
  );
  assert.deepEqual(
    normalizeSelectionStyle('background-color: #00ff00; color: rgb(0, 0, 255)'),
    { backgroundColor: [0, 1, 0, 1], color: [0, 0, 1, 1] },
  );
  assert.deepEqual(
    normalizeSelectionStyle({ '::selection': { color: [0, 0, 0, 1] } }),
    { backgroundColor: null, color: [0, 0, 0, 1] },
  );
  assert.deepEqual(
    normalizeSelectionStyle({ selectionStyle: 'color: blue' }),
    { backgroundColor: null, color: [0, 0, 1, 1] },
  );
  assert.equal(normalizeSelectionStyle({ backgroundImage: 'url(x.png)' }), null);
  assert.equal(normalizeSelectionStyle('font-weight: bold'), null);
  assert.equal(normalizeSelectionStyle(undefined), null);
  assert.equal(normalizeSelectionStyle(42), null);
  assert.equal(typeof RENDER_PLAN_EXPORTS.normalizeSelectionStyle, 'function');
});

test('M871 normalizeStyle carries selectionStyle from style/extras and keeps defaults clean', () => {
  assert.equal(normalizeStyle({}).selectionStyle, null);
  const styled = normalizeStyle({
    color: [1, 1, 1, 1],
    backgroundColor: [0, 0, 0, 1],
    selectionStyle: { backgroundColor: [1, 0, 0, 1], color: [0, 0, 1, 1] },
  });
  assert.deepEqual(styled.selectionStyle, {
    backgroundColor: [1, 0, 0, 1],
    color: [0, 0, 1, 1],
  });
  // The element's own color/backgroundColor never count as a ::selection record.
  assert.equal(normalizeStyle({ color: [1, 0, 0, 1], backgroundColor: [1, 0, 0, 1] }).selectionStyle, null);
  const viaExtras = normalizeStyle({}, null, { selectionStyle: 'background-color: yellow' });
  assert.deepEqual(viaExtras.selectionStyle, { backgroundColor: [1, 1, 0, 1], color: null });
});

// --- selection paint ----------------------------------------------------------

test('M871 run selectionRange paints one highlight box before the glyphs', () => {
  const scene = makeScene({
    containerStyle: { selectionStyle: { backgroundColor: [1, 1, 0, 1], color: [1, 0, 0, 1] } },
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selectionRange: [1, 3],
        glyphs: [glyphQuad(0), glyphQuad(10), glyphQuad(20), glyphQuad(30)],
      }],
    }),
  });
  const plan = build(scene);
  const highlights = selectionItems(plan);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0].kind, RENDER_KIND.BOX);
  assert.deepEqual(highlights[0].rect, [10, 0, 20, 20]);
  assert.deepEqual(highlights[0].color, [1, 1, 0, 1]);
  assert.deepEqual(highlights[0].selectionStyle, {
    backgroundColor: [1, 1, 0, 1],
    color: [1, 0, 0, 1],
  });
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 4);
  assert.ok(plan.items.indexOf(highlights[0]) < plan.items.indexOf(glyphs[0]), 'highlight paints before glyphs');
  assert.deepEqual(glyphs.map((g) => g.selected === true), [false, true, true, false]);
  // Declared selection color recolors only the selected glyphs.
  assert.deepEqual(glyphs[1].color, [1, 0, 0, 1]);
  assert.deepEqual(glyphs[2].color, [1, 0, 0, 1]);
  assert.deepEqual(glyphs[0].color, [1, 1, 1, 1]);
  assert.deepEqual(plan.selectionHighlights, [{
    nodeId: 10,
    itemIndex: plan.items.indexOf(highlights[0]),
    rect: [10, 0, 20, 20],
    color: [1, 1, 0, 1],
    backgroundColor: [1, 1, 0, 1],
    foregroundColor: [1, 0, 0, 1],
  }]);
});

test('M871 per-glyph selected flags win over a run range; default highlight when undeclared', () => {
  const scene = makeScene({
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selectionRange: [0, 4],
        glyphs: [
          glyphQuad(0, 10, { selected: true }),
          glyphQuad(10),
          glyphQuad(20, 10, { selected: false }),
          glyphQuad(30, 10, { isSelected: true }),
        ],
      }],
    }),
  });
  const plan = build(scene);
  const highlights = selectionItems(plan);
  assert.equal(highlights.length, 2, 'two disjoint selected glyphs paint two boxes');
  assert.deepEqual(highlights.map((h) => h.rect), [[0, 0, 10, 20], [30, 0, 10, 20]]);
  assert.ok(highlights.every((h) => {
    const c = h.color;
    return Math.abs(c[0] - DEFAULT_BG[0]) < 1e-9 && Math.abs(c[3] - DEFAULT_BG[3]) < 1e-9;
  }), 'platform default highlight background');
  assert.deepEqual(glyphItems(plan).map((g) => g.selected === true), [true, false, false, true]);
  assert.equal(plan.selectionHighlights.length, 2);
});

test('M871 node-level selectionRange and run selection:true select glyphs', () => {
  const nodeRange = makeScene({ textNodeExtra: { selectionRange: { start: 2, end: 4 } } });
  const nodePlan = build(nodeRange);
  assert.deepEqual(selectionItems(nodePlan).map((h) => h.rect), [[20, 0, 20, 20]]);
  assert.deepEqual(glyphItems(nodePlan).map((g) => g.selected === true), [false, false, true, true]);

  const wholeRun = makeScene({
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selection: true,
        glyphs: [glyphQuad(0), glyphQuad(10), glyphQuad(20), glyphQuad(30)],
      }],
    }),
  });
  const wholePlan = build(wholeRun);
  assert.deepEqual(selectionItems(wholePlan).map((h) => h.rect), [[0, 0, 40, 20]]);
});

test('M871 no selection metadata paints no highlight and keeps glyph items clean', () => {
  const plan = build(makeScene({}));
  assert.equal(selectionItems(plan).length, 0);
  assert.deepEqual(plan.selectionHighlights, []);
  assert.ok(glyphItems(plan).every((g) => g.selected === undefined));
  assert.ok(plan.items.every((item) => item.selectionStyle === undefined));
});

test('M871 selectionStyle via box extras drives the highlight color', () => {
  const scene = makeScene({
    boxExtras: { selectionStyle: { backgroundColor: [0, 1, 0, 0.5] } },
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selectionRange: [0, 2],
        glyphs: [glyphQuad(0), glyphQuad(10), glyphQuad(20), glyphQuad(30)],
      }],
    }),
  });
  const plan = build(scene);
  const highlights = selectionItems(plan);
  assert.equal(highlights.length, 1);
  assert.deepEqual(highlights[0].color, [0, 1, 0, 0.5]);
  assert.deepEqual(plan.selectionHighlights[0].backgroundColor, [0, 1, 0, 0.5]);
});

test('M871 selection highlight items pack as BOX instances and remap in the draw view', () => {
  const scene = makeScene({
    containerStyle: { backdropBlur: 4 },
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selectionRange: [1, 3],
        glyphs: [glyphQuad(0), glyphQuad(10), glyphQuad(20), glyphQuad(30)],
      }],
    }),
  });
  const plan = build(scene);
  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, plan.items.length);
  const highlightIndex = plan.items.findIndex((i) => i.role === 'selection');
  assert.ok(highlightIndex >= 0);
  const fields = packed.buffer.slice(highlightIndex * INSTANCE_STRIDE_FLOATS, (highlightIndex + 1) * INSTANCE_STRIDE_FLOATS);
  assert.deepEqual([fields[0], fields[1], fields[2], fields[3]], [10, 0, 20, 20]);

  const draw = createDrawRenderPlan(plan);
  const moved = plan.selectionHighlights[0];
  const remapped = draw.selectionHighlights[0];
  assert.equal(remapped.itemIndex, moved.itemIndex - 1, 'backdrop-blur item dropped before it');
  assert.equal(draw.items[remapped.itemIndex].role, 'selection');
});

test('M871 pseudo-content selection paints with the pseudo field', () => {
  const textNode = { nodeType: 3, nodeId: 10, textContent: 'x' };
  const box = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [box] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 80 }],
    [box, { x: 0, y: 0, width: 60, height: 20 }],
    [textNode, { x: 0, y: 0, width: 10, height: 20 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => (node === box ? { color: [1, 1, 1, 1], fontSize: 20 } : {}),
    layoutOf: (node) => rects.get(node) || null,
    textRunsProvider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: node.textContent,
        rect: [0, 0, 10, 20],
        glyphs: [glyphQuad(0)],
      }],
    }),
    pseudoElements: [{
      originNode: box,
      pseudo: '::after',
      style: { color: [1, 1, 1, 1], fontSize: 20, selectionStyle: { backgroundColor: [1, 0, 1, 1] } },
      content: '"»»"',
      runs: [{
        text: '»»',
        rect: [0, 0, 20, 20],
        selectionRange: [0, 1],
        glyphs: [glyphQuad(0), glyphQuad(10)],
      }],
    }],
    viewport: { width: 300, height: 200 },
  });
  const highlights = selectionItems(plan);
  assert.equal(highlights.length, 1);
  assert.equal(highlights[0].pseudo, '::after');
  assert.deepEqual(highlights[0].color, [1, 0, 1, 1]);
  assert.deepEqual(highlights[0].rect, [0, 0, 10, 20]);
  assert.equal(plan.selectionHighlights.length, 1);
  assert.equal(plan.selectionHighlights[0].pseudo, '::after');
  assert.equal(plan.selectionHighlights[0].nodeId, 2);
});

// --- text-decoration style/color refinement -----------------------------------

test('M871 textDecorationStyle/Color longhands resolve on the preset-record path', () => {
  const record = normalizeTextDecoration({
    lines: ['underline'],
    textDecorationStyle: 'dotted',
    textDecorationColor: 'rgb(0,255,0)',
    textDecorationThickness: '3px',
  });
  assert.deepEqual(record, {
    lines: ['underline'], style: 'dotted', color: [0, 1, 0, 1], thickness: 3, offset: null,
  });
  const kebab = normalizeTextDecoration({
    lines: ['overline'],
    'text-decoration-style': 'wavy',
    'text-decoration-color': [0, 0, 1, 1],
  });
  assert.equal(kebab.style, 'wavy');
  assert.deepEqual(kebab.color, [0, 0, 1, 1]);
  const bareLonghand = normalizeTextDecoration({
    textDecorationLine: 'underline',
    style: 'dashed',
  });
  assert.equal(bareLonghand.style, 'dashed');
});

test('M871 wavy paints a zigzag band of BOX bars with the declared style/color', () => {
  const scene = makeScene({
    text: 'ABCDEFGHIJ',
    containerStyle: {
      textDecorationLine: 'underline',
      textDecorationStyle: 'wavy',
      textDecorationColor: 'rgb(255,0,0)',
    },
  });
  const plan = build(scene);
  const bars = decorationItems(plan);
  assert.ok(bars.length >= 2, `wavy segments: ${bars.length}`);
  assert.ok(bars.every((b) => b.textDecoration.style === 'wavy'));
  assert.ok(bars.every((b) => b.textDecoration.line === 'underline'));
  assert.deepEqual(bars[0].color, [1, 0, 0, 1], 'text-decoration-color paints the bars');
  // Zigzag: consecutive bars alternate between two rows (thickness apart).
  const rows = [...new Set(bars.map((b) => b.rect[1]))].sort((a, b) => a - b);
  assert.equal(rows.length, 2, `distinct bar rows: ${rows}`);
  assert.ok(Math.abs((rows[1] - rows[0]) - bars[0].rect[3]) < 1e-9, 'rows offset by one thickness');
  // Coverage: bars tile the full run width without gaps.
  assert.equal(bars[0].rect[0], 0);
  const last = bars[bars.length - 1];
  assert.equal(last.rect[0] + last.rect[2], 100);
  assert.equal(plan.textDecorations.length, bars.length);
  assert.ok(plan.textDecorations.every((entry) => entry.style === 'wavy'));
});

test('M871 run/node selection given as a range array selects only that range (round-1 P1-1)', () => {
  // A range-valued `selection` is a range, never a whole-run selection.
  const runRange = makeScene({
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selection: [1, 3],
        glyphs: [glyphQuad(0), glyphQuad(10), glyphQuad(20), glyphQuad(30)],
      }],
    }),
  });
  const runPlan = build(runRange);
  assert.deepEqual(selectionItems(runPlan).map((h) => h.rect), [[10, 0, 20, 20]]);
  assert.deepEqual(glyphItems(runPlan).map((g) => g.selected === true), [false, true, true, false]);
  assert.deepEqual(runPlan.selectionHighlights.map((h) => h.rect), [[10, 0, 20, 20]]);

  // Same shape at the node level.
  const nodePlan = build(makeScene({ textNodeExtra: { selection: [1, 3] } }));
  assert.deepEqual(selectionItems(nodePlan).map((h) => h.rect), [[10, 0, 20, 20]]);
  assert.deepEqual(glyphItems(nodePlan).map((g) => g.selected === true), [false, true, true, false]);

  // Object form { start, end } is a range too; scalar `selection: true` stays whole-run.
  const objectRange = makeScene({
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        selection: { start: 1, end: 3 },
        glyphs: [glyphQuad(0), glyphQuad(10), glyphQuad(20), glyphQuad(30)],
      }],
    }),
  });
  assert.deepEqual(selectionItems(build(objectRange)).map((h) => h.rect), [[10, 0, 20, 20]]);

  const glyphRange = makeScene({
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCD',
        rect: [0, 0, 40, 20],
        glyphs: [
          glyphQuad(0, 10, { selection: [0, 1] }),
          glyphQuad(10),
          glyphQuad(20),
          glyphQuad(30),
        ],
      }],
    }),
  });
  const glyphPlan = build(glyphRange);
  assert.equal(selectionItems(glyphPlan).length, 0, 'a glyph-level range must not flag the glyph');
  assert.ok(glyphItems(glyphPlan).every((g) => g.selected === undefined));
});

function makeLinesScene({ lines, resultExtra = {}, text = 'ABCD', textRect = { x: 0, y: 0, width: 100, height: 20 } }) {
  const textNode = { nodeType: 3, nodeId: 10, textContent: text };
  const box = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [box] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 80 }],
    [box, { x: 0, y: 0, width: 60, height: 40 }],
    [textNode, textRect],
  ]);
  return buildRenderPlan({
    root,
    styleOf: (node) => (node === box ? { color: [1, 1, 1, 1], fontSize: 20 } : {}),
    layoutOf: (node) => rects.get(node) || null,
    textRunsProvider: (node) => (node.nodeType !== 3 ? null : { lines, rect: { width: 40, height: 20 }, ...resultExtra }),
    viewport: { width: 300, height: 200 },
  });
}

function lineGlyph(x, i, extra = {}) {
  return {
    x,
    advancePx: 10,
    codePoint: 65 + i,
    uvs: [x / 100, 0, (x + 10) / 100, 1],
    textureRef: 3,
    ...extra,
  };
}

test('M871 {lines} layout-result path carries per-glyph flags and line ranges (round-1 P1-2)', () => {
  // Per-glyph `selected: true` flags (undeclared on the other glyphs) survive
  // the lines flattening and paint exactly those glyphs.
  const flagged = makeLinesScene({
    lines: [{
      y: 0,
      height: 20,
      glyphs: [
        lineGlyph(0, 0),
        lineGlyph(10, 1, { selected: true }),
        lineGlyph(20, 2, { selected: true }),
        lineGlyph(30, 3),
      ],
    }],
  });
  assert.deepEqual(selectionItems(flagged).map((h) => h.rect), [[10, 0, 20, 20]]);
  assert.deepEqual(glyphItems(flagged).map((g) => g.selected === true), [false, true, true, false]);

  // Explicit true/false flags behave the same.
  const explicit = makeLinesScene({
    lines: [{
      y: 0,
      height: 20,
      glyphs: [0, 1, 2, 3].map((i) => lineGlyph(i * 10, i, { selected: i >= 1 && i <= 2 })),
    }],
  });
  assert.deepEqual(selectionItems(explicit).map((h) => h.rect), [[10, 0, 20, 20]]);

  // A line-level range is re-based onto the flattened glyph list.
  const lineRange = makeLinesScene({
    lines: [{
      y: 0,
      height: 20,
      selectionRange: [1, 3],
      glyphs: [0, 1, 2, 3].map((i) => lineGlyph(i * 10, i)),
    }],
  });
  assert.deepEqual(selectionItems(lineRange).map((h) => h.rect), [[10, 0, 20, 20]]);
  assert.deepEqual(glyphItems(lineRange).map((g) => g.selected === true), [false, true, true, false]);

  // Two lines, each with its own range: the second range shifts forward by
  // the surviving glyphs flattened from the first line.
  const twoLines = makeLinesScene({
    text: 'ABAB',
    textRect: { x: 0, y: 0, width: 20, height: 40 },
    lines: [
      { y: 0, height: 20, selectionRange: [0, 1], glyphs: [lineGlyph(0, 0), lineGlyph(10, 1)] },
      { y: 20, height: 20, selectionRange: [1, 2], glyphs: [lineGlyph(0, 0), lineGlyph(10, 1)] },
    ],
  });
  assert.deepEqual(selectionItems(twoLines).map((h) => h.rect), [[0, 0, 10, 20], [10, 20, 10, 20]]);
  assert.deepEqual(glyphItems(twoLines).map((g) => g.selected === true), [true, false, false, true]);

  // The top-level whole-result range still applies as before.
  const wholeResult = makeLinesScene({
    resultExtra: { selectionRange: [1, 3] },
    lines: [{ y: 0, height: 20, glyphs: [0, 1, 2, 3].map((i) => lineGlyph(i * 10, i)) }],
  });
  assert.deepEqual(selectionItems(wholeResult).map((h) => h.rect), [[10, 0, 20, 20]]);
});

test('M871 ellipsis-truncated run paints only the in-bounds part of a selection range (round-1 P2)', () => {
  // M850 ellipsis scene (10 glyphs x 10px, 60px clamped box: prefix ABCDE +
  // ellipsis) with a run range reaching past the surviving prefix: only the
  // in-bounds selected prefix glyphs paint a highlight; the ellipsis quad and
  // the dropped tail never do.
  const scene = makeScene({
    text: 'ABCDEFGHIJ',
    containerStyle: { overflowX: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'ABCDEFGHIJ',
        rect: [0, 0, 100, 20],
        selectionRange: [3, 9],
        glyphs: Array.from({ length: 10 }, (_, i) => glyphQuad(i * 10)),
      }],
    }),
  });
  // The clamped (ellipsized) text box, mirroring the M850 scene layout.
  const { root, textNode } = scene;
  const plan = buildRenderPlan({
    root,
    styleOf: scene.styleOf,
    layoutOf: (node) => (node === textNode
      ? { x: 0, y: 0, width: 60, height: 20, contentW: 60, ellipsis: true }
      : scene.layoutOf(node)),
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 300, height: 200 },
  });
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 6, 'ABCDE + ellipsis quad');
  assert.ok(glyphs.every((g) => g.ellipsis === true));
  // Selected indices 3-8 pre-truncation; surviving prefix glyphs 3-4 paint.
  assert.deepEqual(selectionItems(plan).map((h) => h.rect), [[30, 0, 20, 20]]);
  assert.deepEqual(glyphs.map((g) => g.selected === true), [false, false, false, true, true, false]);
  assert.equal(plan.selectionHighlights.length, 1);
});

test('M871 preset-record style/color paint through the plan (dotted + explicit color)', () => {
  const scene = makeScene({
    text: 'ABCD',
    containerStyle: {
      textDecoration: { lines: ['underline'], textDecorationStyle: 'dotted', textDecorationColor: [0, 0, 1, 1], thickness: 2 },
    },
  });
  const plan = build(scene);
  const bars = decorationItems(plan);
  assert.ok(bars.length >= 4, `dotted dots: ${bars.length}`);
  assert.ok(bars.every((b) => b.textDecoration.style === 'dotted'));
  assert.deepEqual(bars[0].color, [0, 0, 1, 1]);
});
