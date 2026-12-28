// M850: render-plan text paint follow-ups — `text-overflow: ellipsis` truncation of the painted
// glyph run (M740/M790 layout flags the line and clamps the box, but paint still drew the full
// untruncated run) and `text-decoration` underline/overline/line-through emission (previously
// unpainted entirely). See audit/out/m850-text-paint/report.md.
import test from 'node:test';
import assert from 'node:assert/strict';

import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/index.mjs';
import {
  RENDER_PLAN_EXPORTS,
  buildRenderPlan,
  createDrawRenderPlan,
  normalizeStyle,
  normalizeTextDecoration,
  normalizeTextOverflow,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';

const ELLIPSIS = '…';

function glyphQuad(x, w = 10, extra = {}) {
  return {
    rect: [x, 0, w, 20],
    uvs: [x / 100, 0, (x + w) / 100, 1],
    textureRef: 3,
    ...extra,
  };
}

function makeScene({
  text = 'ABCDEFGHIJ',
  containerStyle = {},
  textStyle = null,
  provider = null,
  layoutTextBox = null,
  boxExtras = null,
  glyphsPerChar = 10,
} = {}) {
  const textNode = { nodeType: 3, nodeId: 10, textContent: text };
  const box = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [box] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 80 }],
    [box, { x: 0, y: 0, width: 60, height: 20 }],
    [textNode, layoutTextBox ?? { x: 0, y: 0, width: 100, height: 20 }],
  ]);
  const styles = new Map([
    [root, {}],
    [box, { color: [1, 1, 1, 1], fontSize: 20, ...containerStyle }],
  ]);
  if (textStyle) styles.set(textNode, textStyle);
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

function decorationItems(plan) {
  return plan.items.filter((item) => item.role === 'text-decoration');
}

// --- normalize helpers -----------------------------------------------------

test('M850 normalizeTextOverflow accepts keywords, boxes and declarations', () => {
  assert.equal(normalizeTextOverflow('ellipsis'), 'ellipsis');
  assert.equal(normalizeTextOverflow(' ELLIPSIS !important '), 'ellipsis');
  assert.equal(normalizeTextOverflow('clip'), 'clip');
  assert.equal(normalizeTextOverflow({ textOverflow: 'ellipsis' }), 'ellipsis');
  assert.equal(normalizeTextOverflow({ 'text-overflow': 'clip' }), 'clip');
  assert.equal(normalizeTextOverflow('width:60px;text-overflow:ellipsis'), 'ellipsis');
  assert.equal(normalizeTextOverflow('normal'), null);
  assert.equal(normalizeTextOverflow(''), null);
  assert.equal(normalizeTextOverflow(undefined), null);
  assert.equal(normalizeTextOverflow(42), null);
});

test('M850 normalizeTextDecoration parses shorthand, longhands and preset records', () => {
  assert.deepEqual(normalizeTextDecoration('underline'), {
    lines: ['underline'], style: 'solid', color: null, thickness: null, offset: null,
  });
  assert.deepEqual(normalizeTextDecoration('underline overline wavy red 2px', { fontSize: 20 }), {
    lines: ['underline', 'overline'], style: 'wavy', color: [1, 0, 0, 1], thickness: 2, offset: null,
  });
  assert.equal(normalizeTextDecoration('none'), null);
  assert.equal(normalizeTextDecoration(undefined), null);
  assert.equal(normalizeTextDecoration('underline', { fontSize: 20 }).color, null, 'currentColor stays null');
  assert.deepEqual(
    normalizeTextDecoration({ textDecorationLine: 'line-through underline', textDecorationStyle: 'dashed' }).lines,
    ['underline', 'line-through'],
    'lines normalize into canonical order',
  );
  const longhand = normalizeTextDecoration({
    textDecorationLine: 'underline',
    textDecorationColor: '#00ff00',
    textDecorationThickness: '3px',
    textUnderlineOffset: '0.25em',
  }, { fontSize: 20 });
  assert.deepEqual(longhand.color, [0, 1, 0, 1]);
  assert.equal(longhand.thickness, 3);
  assert.equal(longhand.offset, 5, '0.25em at 20px resolves to 5px');
  const preset = normalizeTextDecoration({ lines: ['overline'], style: 'double', thickness: 2 });
  assert.deepEqual(preset.lines, ['overline']);
  assert.equal(preset.style, 'double');
  assert.equal(preset.thickness, 2);
  const current = normalizeTextDecoration('underline currentColor', { currentColor: [0.1, 0.2, 0.3, 1] });
  assert.deepEqual(current.color, [0.1, 0.2, 0.3, 1]);
});

test('M850 normalizeStyle carries textOverflow/textDecoration and keeps defaults clean', () => {
  const bare = normalizeStyle({});
  assert.equal(bare.textOverflow, null);
  assert.equal(bare.textDecoration, null);
  const styled = normalizeStyle({
    color: [1, 0, 0, 1],
    fontSize: 20,
    textOverflow: 'ellipsis',
    textDecoration: 'underline 2px',
  });
  assert.equal(styled.textOverflow, 'ellipsis');
  assert.deepEqual(styled.textDecoration, {
    lines: ['underline'], style: 'solid', color: null, thickness: 2, offset: null,
  });
  assert.equal(typeof RENDER_PLAN_EXPORTS.normalizeTextDecoration, 'function');
  assert.equal(typeof RENDER_PLAN_EXPORTS.normalizeTextOverflow, 'function');
});

// --- ellipsis paint truncation ---------------------------------------------

test('M850 ellipsis layout flag truncates the painted run to prefix + ellipsis glyph', () => {
  // 10 chars x 10px; the M740-clamped text box is 60px wide at x=0.
  const scene = makeScene({
    containerStyle: { overflowX: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
    layoutTextBox: { x: 0, y: 0, width: 60, height: 20, contentW: 60, ellipsis: true },
  });
  const plan = build(scene);
  const glyphs = glyphItems(plan);
  // Widest prefix whose width + ellipsis advance fits 60px: "ABCDE" (50px) + ellipsis (10px).
  assert.equal(glyphs.length, 6, `expected 6 painted glyphs, got ${glyphs.length}`);
  assert.deepEqual(glyphs.map((g) => g.rect), [
    [0, 0, 10, 20], [10, 0, 10, 20], [20, 0, 10, 20], [30, 0, 10, 20], [40, 0, 10, 20], [50, 0, 10, 20],
  ]);
  assert.ok(glyphs.every((g) => g.ellipsis === true), 'truncated glyphs carry ellipsis:true');
  assert.equal(glyphs[5].text, `ABCDE${ELLIPSIS}`);
  // The ellipsis quad reuses the first overflowing glyph's atlas UVs + page (the G glyph).
  assert.deepEqual(glyphs[5].glyphUvs, [0.6, 0, 0.7, 1]);
  assert.equal(glyphs[5].textureRef, 3);
  assert.equal(plan.textRuns.length, 1);
  assert.equal(plan.textRuns[0].text, `ABCDE${ELLIPSIS}`);
  assert.equal(plan.textRuns[0].ellipsis, true);
  assert.equal(plan.textRuns[0].glyphCount, 6);
});

test('M850 truncation at a tight edge keeps the widest prefix whose width + ellipsis fits', () => {
  // 55px edge: "ABCD" (40px) + ellipsis (10px) = 50px fits; "ABCDE" + ellipsis would not.
  const scene = makeScene({
    containerStyle: { overflowX: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
    layoutTextBox: { x: 0, y: 0, width: 55, height: 20, contentW: 55, ellipsis: true },
  });
  const plan = build(scene);
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 5);
  assert.equal(plan.textRuns[0].text, `ABCD${ELLIPSIS}`);
  assert.equal(plan.textRuns[0].ellipsis, true);
  assert.ok(glyphs.every((g) => g.ellipsis === true));
  assert.deepEqual(glyphs.map((g) => g.rect[0]), [0, 10, 20, 30, 40]);

  // Edge narrower than the ellipsis itself: nothing paints (no prefix, no ellipsis).
  const tight = makeScene({
    containerStyle: { overflowX: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
    layoutTextBox: { x: 0, y: 0, width: 5, height: 20, contentW: 5, ellipsis: true },
  });
  const tightPlan = build(tight);
  assert.equal(glyphItems(tightPlan).length, 0);
});

// --- ellipsis guards (legacy byte-identity) --------------------------------

test('M850 no ellipsis flag paints the full run (legacy path)', () => {
  const scene = makeScene({
    containerStyle: { whiteSpace: 'nowrap', textOverflow: 'ellipsis' },
    layoutTextBox: { x: 0, y: 0, width: 100, height: 20 },
  });
  const plan = build(scene);
  const glyphs = glyphItems(plan);
  assert.equal(glyphs.length, 10);
  assert.equal(plan.textRuns[0].text, 'ABCDEFGHIJ');
  assert.equal(plan.textRuns[0].ellipsis, undefined);
  assert.ok(glyphs.every((g) => g.ellipsis === undefined));
  assert.deepEqual(plan.textDecorations, []);
});

test('M850 ellipsis flag with soft-wrap white-space does not truncate', () => {
  const scene = makeScene({
    containerStyle: { whiteSpace: 'normal', textOverflow: 'ellipsis' },
    layoutTextBox: { x: 0, y: 0, width: 60, height: 20, contentW: 60, ellipsis: true },
  });
  const plan = build(scene);
  assert.equal(glyphItems(plan).length, 10);
  assert.equal(plan.textRuns[0].ellipsis, undefined);
});

// --- text-decoration paint --------------------------------------------------

test('M850 underline paints one bar per line segment with resolved metrics', () => {
  const scene = makeScene({
    text: 'Hi',
    containerStyle: { textDecoration: 'underline' },
    layoutTextBox: { x: 0, y: 0, width: 20, height: 20 },
  });
  const plan = build(scene);
  const bars = decorationItems(plan);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].kind, RENDER_KIND.BOX);
  // fontSize 20 -> thickness max(1px, 5%) = 1; baseline 0.8*20=16; auto offset 0.1em=2.
  assert.deepEqual(bars[0].rect, [0, 18, 20, 1]);
  assert.deepEqual(bars[0].textDecoration, {
    line: 'underline', style: 'solid', color: [1, 1, 1, 1], thickness: 1, offset: null,
  });
  assert.deepEqual(plan.textDecorations, [{
    nodeId: 10, itemIndex: bars[0] && plan.items.indexOf(bars[0]),
    line: 'underline', style: 'solid', rect: [0, 18, 20, 1], color: [1, 1, 1, 1], thickness: 1,
  }]);
  // Bars paint after the glyphs.
  const glyphIdx = plan.items.findIndex((i) => i.kind === RENDER_KIND.GLYPH);
  assert.ok(plan.items.indexOf(bars[0]) > glyphIdx);
});

test('M850 overline + line-through + explicit color/thickness/offset', () => {
  const scene = makeScene({
    text: 'Hi',
    containerStyle: {
      textDecorationLine: 'overline line-through',
      textDecorationColor: 'rgb(255,0,0)',
      textDecorationThickness: '2px',
      textUnderlineOffset: '4px',
    },
    layoutTextBox: { x: 0, y: 0, width: 20, height: 20 },
  });
  const plan = build(scene);
  const bars = decorationItems(plan);
  assert.equal(bars.length, 2);
  const byLine = Object.fromEntries(bars.map((b) => [b.textDecoration.line, b]));
  // overline: text box top (0) - explicit offset clamped at the glyph top.
  assert.deepEqual(byLine.overline.rect, [0, 0, 20, 2]);
  // line-through: y = max(top, baseline 16 - 10 + explicit offset 4) = 10.
  assert.deepEqual(byLine['line-through'].rect, [0, 10, 20, 2]);
  assert.deepEqual(byLine.overline.color, [1, 0, 0, 1]);
  assert.equal(plan.textDecorations.length, 2);
});

test('M850 double/dashed/dotted styles and blink', () => {
  const doublePlan = build(makeScene({
    text: 'ABCD',
    containerStyle: { textDecoration: 'underline double 2px' },
    layoutTextBox: { x: 0, y: 0, width: 40, height: 20 },
  }));
  const doubleBars = decorationItems(doublePlan);
  assert.equal(doubleBars.length, 2, 'double paints two bars');
  assert.deepEqual(doubleBars.map((b) => b.rect), [[0, 18, 40, 2], [0, 22, 40, 2]]);

  const dashedPlan = build(makeScene({
    text: 'ABCDEFGHIJ',
    containerStyle: { textDecoration: 'underline dashed' },
    layoutTextBox: { x: 0, y: 0, width: 100, height: 20 },
  }));
  const dashedBars = decorationItems(dashedPlan);
  assert.ok(dashedBars.length >= 2, `dashed segments: ${dashedBars.length}`);
  assert.ok(dashedBars.every((b) => b.rect[2] <= 7 + 1e-9), `dash width ${dashedBars.map((b) => b.rect[2])}`);
  assert.equal(dashedBars[0].rect[0], 0);
  // Gaps between dashes (no bar covers the gap start of the second dash).
  assert.ok(dashedBars[1].rect[0] > dashedBars[0].rect[0] + dashedBars[0].rect[2]);

  const dottedPlan = build(makeScene({
    text: 'ABCD',
    containerStyle: { textDecoration: 'underline dotted 2px' },
    layoutTextBox: { x: 0, y: 0, width: 40, height: 20 },
  }));
  const dottedBars = decorationItems(dottedPlan);
  assert.ok(dottedBars.length >= 4, `dotted dots: ${dottedBars.length}`);
  assert.ok(dottedBars.every((b) => b.rect[3] === 2));

  const blinkPlan = build(makeScene({
    text: 'Hi',
    containerStyle: { textDecorationLine: 'blink' },
  }));
  assert.equal(decorationItems(blinkPlan).length, 0, 'blink paints nothing');
  assert.deepEqual(blinkPlan.textDecorations, []);
});

test('M850 decoration inherits from an ancestor and a closer declaration wins', () => {
  const inherited = build(makeScene({
    text: 'Hi',
    containerStyle: { textDecoration: 'underline' },
  }));
  assert.equal(decorationItems(inherited).length, 1, 'ancestor decoration paints');

  const closer = build(makeScene({
    text: 'Hi',
    containerStyle: { textDecoration: 'underline' },
    textStyle: { textDecoration: 'overline' },
  }));
  const bars = decorationItems(closer);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].textDecoration.line, 'overline', 'text node style wins over ancestor');
});

test('M850 run-level decoration overrides the style record', () => {
  const scene = makeScene({
    text: 'Hi',
    containerStyle: { textDecoration: 'underline' },
    provider: (node) => (node.nodeType !== 3 ? null : {
      runs: [{
        text: 'Hi',
        rect: [0, 0, 20, 20],
        textDecoration: 'line-through',
        glyphs: [glyphQuad(0), glyphQuad(10)],
      }],
    }),
  });
  const plan = build(scene);
  const bars = decorationItems(plan);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].textDecoration.line, 'line-through');
});

test('M850 decoration bars clip to the active clip rect', () => {
  const scene = makeScene({
    text: 'ABCDEFGHIJ',
    containerStyle: { textDecoration: 'underline', overflowX: 'hidden', overflowY: 'hidden' },
    layoutTextBox: { x: 0, y: 0, width: 100, height: 20 },
  });
  // The container box is 60px wide with overflow hidden, so the child clip ends at x=60;
  // the run paints fully (no ellipsis flag) but the underline bar starting past 60 culls.
  const plan = build(scene);
  const bars = decorationItems(plan);
  assert.ok(bars.length >= 1);
  assert.ok(bars.every((b) => b.rect[0] < 60), 'bars entirely past the clip are culled');
});

test('M850 pseudo-content decoration paints with the pseudo field', () => {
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
      pseudo: '::before',
      style: { color: [1, 1, 1, 1], fontSize: 20, textDecoration: 'underline' },
      content: '"»"',
      runs: [{
        text: '»',
        rect: [0, 0, 10, 20],
        glyphs: [glyphQuad(0)],
      }],
    }],
    viewport: { width: 300, height: 200 },
  });
  const bars = decorationItems(plan);
  assert.equal(bars.length, 1);
  assert.equal(bars[0].pseudo, '::before');
  assert.equal(plan.textDecorations.length, 1);
  assert.equal(plan.textDecorations[0].pseudo, '::before');
  assert.equal(plan.textDecorations[0].nodeId, 2);
});

test('M850 decoration items pack as BOX instances and remap in the draw view', () => {
  const scene = makeScene({
    text: 'Hi',
    containerStyle: { textDecoration: 'underline' },
  });
  const plan = build(scene);
  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, plan.items.length);
  const barIndex = plan.items.findIndex((i) => i.role === 'text-decoration');
  assert.ok(barIndex >= 0);
  const fields = packed.buffer.slice(barIndex * INSTANCE_STRIDE_FLOATS, (barIndex + 1) * INSTANCE_STRIDE_FLOATS);
  // aPosSize = [x, y, w, h] of the bar; kind slot lives in aParams.
  assert.deepEqual([fields[0], fields[1], fields[2], fields[3]], [0, 18, 20, 1]);

  const withBackdrop = build(makeScene({
    text: 'Hi',
    containerStyle: { textDecoration: 'underline', backdropBlur: 4 },
  }));
  const draw = createDrawRenderPlan(withBackdrop);
  const moved = withBackdrop.textDecorations[0];
  const remapped = draw.textDecorations[0];
  assert.equal(moved.itemIndex > 0, true);
  assert.equal(remapped.itemIndex, moved.itemIndex - 1);
  assert.equal(draw.items[remapped.itemIndex].role, 'text-decoration');
});

test('M850 box-extras text-decoration feeds the style record', () => {
  const style = normalizeStyle({}, null, { textDecoration: 'overline dashed' });
  assert.deepEqual(style.textDecoration.lines, ['overline']);
  assert.equal(style.textDecoration.style, 'dashed');
  const overflow = normalizeStyle({}, null, { textOverflow: 'ellipsis' });
  assert.equal(overflow.textOverflow, 'ellipsis');
});

