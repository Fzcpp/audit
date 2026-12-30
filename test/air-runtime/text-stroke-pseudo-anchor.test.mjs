import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  createStyleRecord,
  writeStyleF32,
  STYLE_U32,
} from '../../src/air-contracts/index.mjs';
import {
  INSTANCE_FLAGS,
  buildRenderPlan,
  normalizeBoxExtras,
  normalizeStyle,
  normalizeTextStrokeRecord,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';

// M625: textStroke carry (normalizeBoxExtras -> normalizeStyle -> GLYPH item -> packed
// instance) plus pseudo content-box anchoring (M573 review repro numbers).

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
  }
}

function el(tagName, nodeId, children = []) {
  const node = { nodeId, tagName, nodeType: 1, parentNode: null, childNodes: [], textContent: '', style: {}, flags: 0 };
  for (const child of children) { child.parentNode = node; node.childNodes.push(child); }
  return node;
}

function textEl(text, nodeId, parent) {
  return { nodeId, tagName: '#TEXT', nodeType: 3, parentNode: parent, childNodes: [], textContent: text, style: {}, flags: 0 };
}

const VP = { width: 300, height: 160 };

function glyphItem({ styleStroke, runStroke, glyphStroke, parentOpacity = 1, textOpacity } = {}) {
  const text = textEl('A', 99);
  const root = el('DIV', 1, [text]);
  const styles = new Map([
    [root, { color: [1, 1, 1, 1], fontSize: 16, opacity: parentOpacity, ...(styleStroke ? { textStroke: styleStroke } : null) }],
    [text, textOpacity !== undefined ? { color: [1, 1, 1, 1], opacity: textOpacity } : { color: [1, 1, 1, 1] }],
  ]);
  const rects = new Map([[root, { x: 0, y: 0, w: 120, h: 60 }], [text, { x: 10, y: 10, w: 40, h: 20 }]]);
  const glyph = { rect: [10, 10, 12, 20], uvs: [0, 0, 0.1, 0.2], textureRef: 2, ...(glyphStroke ? { textStroke: glyphStroke } : null) };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    viewport: VP,
    textRunsProvider: () => ({ runs: [{ text: 'A', rect: [10, 10, 40, 20], ...(runStroke ? { textStroke: runStroke } : null), glyphs: [glyph] }] }),
  });
  return plan.items.find((i) => i.role === 'glyph');
}

function slot(buf, index, name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  const base = index * INSTANCE_STRIDE_FLOATS + attrib.offsetFloats;
  return Array.from(buf.slice(base, base + 4));
}

test('M625 normalizeTextStrokeRecord: resolver/runtime shapes accepted, hostile/invalid rejected', () => {
  assert.deepEqual(normalizeTextStrokeRecord({ width: 2, color: { r: 1, g: 0, b: 0, a: 0.5 } }), { width: 2, color: [1, 0, 0, 0.5] });
  assert.deepEqual(normalizeTextStrokeRecord({ widthPx: 3, color: [0, 1, 0] }), { width: 3, color: [0, 1, 0, 1] });
  assert.deepEqual(normalizeTextStrokeRecord({ width: '2', color: { r: 2, g: -1, b: 0.5, a: 9 } }), { width: 2, color: [1, 0, 0.5, 1] });
  for (const bad of [
    null, undefined, 42, '2px', [], { width: 0, color: [1, 0, 0, 1] }, { width: -1, color: [1, 0, 0, 1] },
    { width: NaN, color: [1, 0, 0, 1] }, { width: Infinity, color: [1, 0, 0, 1] },
    { width: 2 }, { width: 2, color: null }, { width: 2, color: [1, 0] },
    { width: 2, color: { r: 1, g: 0, b: 0, a: 0 } }, { width: 2, color: 'red' },
  ]) {
    assert.equal(normalizeTextStrokeRecord(bad), null, `bad stroke ${JSON.stringify(bad)} must normalize to null`);
  }
  const hostile = {};
  Object.defineProperty(hostile, 'width', { get() { throw new Error('boom'); } });
  assert.equal(normalizeTextStrokeRecord(hostile), null, 'throwing width getter must not throw');
  const hostileColor = { width: 2 };
  Object.defineProperty(hostileColor, 'color', { get() { throw new Error('boom'); } });
  assert.equal(normalizeTextStrokeRecord(hostileColor), null, 'throwing color getter must not throw');
});

test('M625 normalizeBoxExtras/normalizeStyle carry textStroke with explicit-over-extras precedence', () => {
  assert.deepEqual(
    normalizeBoxExtras({ textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 1 } } }).textStroke,
    { width: 2, color: [1, 0, 0, 1] },
  );
  assert.equal(normalizeBoxExtras({}).textStroke, null);
  assert.equal(normalizeBoxExtras({ textStroke: { width: 0, color: [1, 0, 0, 1] } }).textStroke, null);
  const fromExtras = normalizeStyle({ color: [1, 1, 1, 1] }, null, { textStroke: { width: 4, color: { r: 0, g: 0, b: 1, a: 0.8 } } });
  assert.deepEqual(fromExtras.textStroke, { width: 4, color: [0, 0, 1, 0.8] });
  const explicitWins = normalizeStyle(
    { color: [1, 1, 1, 1], textStroke: { width: 1, color: [1, 1, 0, 1] } },
    null,
    { textStroke: { width: 4, color: { r: 0, g: 0, b: 1, a: 1 } } },
  );
  assert.deepEqual(explicitWins.textStroke, { width: 1, color: [1, 1, 0, 1] });
  const plainOnly = normalizeStyle({ color: [1, 1, 1, 1], textStroke: { widthPx: 2.5, color: [0.1, 0.2, 0.3, 0.4] } });
  assert.deepEqual(plainOnly.textStroke, { width: 2.5, color: [0.1, 0.2, 0.3, 0.4] });
  assert.equal(normalizeStyle({ color: [1, 1, 1, 1] }).textStroke, null);
  // StyleRecord path: record has no stroke slot, extras still feed through.
  const record = createStyleRecord();
  writeStyleF32(record, STYLE_U32.FONT_SIZE, 20);
  assert.equal(normalizeStyle(record).textStroke, null);
  assert.deepEqual(
    normalizeStyle(record, null, { textStroke: { width: 3, color: [1, 0, 0, 1] } }).textStroke,
    { width: 3, color: [1, 0, 0, 1] },
  );
});

test('M625 GLYPH items carry textStroke: glyph > run > style, opacity-premultiplied, cloned', () => {
  const styleStroke = { width: 2, color: { r: 1, g: 0, b: 0, a: 0.8 } };
  const runStroke = { width: 5, color: [0, 1, 0, 0.6] };
  const glyphStroke = { width: 7, color: [0, 0, 1, 0.4] };
  assert.deepEqual(glyphItem({ styleStroke, runStroke, glyphStroke, parentOpacity: 0.5 }).textStroke, { width: 7, color: [0, 0, 1, 0.2] });
  assert.deepEqual(glyphItem({ styleStroke, runStroke, parentOpacity: 0.5 }).textStroke, { width: 5, color: [0, 1, 0, 0.3] });
  assert.deepEqual(glyphItem({ styleStroke, parentOpacity: 0.5 }).textStroke, { width: 2, color: [1, 0, 0, 0.4] });
  // Mutation isolation: mutating the source style stroke after planning must not affect the item.
  const item = glyphItem({ styleStroke });
  styleStroke.color.r = 0.123;
  assert.equal(item.textStroke.color[0], 1);
  item.textStroke.color[0] = 0.456;
  assert.equal(styleStroke.color.r, 0.123);
});

test('M625 inherited textStroke reaches text-node glyphs (plain, extras-parent, shared-record); own stroke wins', () => {
  // Parent plain style carries the stroke; text node has its own plain style without one.
  assert.deepEqual(
    glyphItem({ styleStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 0.8 } }, parentOpacity: 0.5 }).textStroke,
    { width: 2, color: [1, 0, 0, 0.4] },
  );
  // Distinct own text-node stroke beats the inherited one.
  const text = textEl('A', 99);
  const root = el('DIV', 1, [text]);
  const styles = new Map([
    [root, { color: [1, 1, 1, 1], fontSize: 16, opacity: 1, textStroke: { width: 2, color: [1, 0, 0, 1] } }],
    [text, { color: [1, 1, 1, 1], textStroke: { width: 9, color: [0, 1, 0, 1] } }],
  ]);
  const rects = new Map([[root, { x: 0, y: 0, w: 120, h: 60 }], [text, { x: 10, y: 10, w: 40, h: 20 }]]);
  const plan = buildRenderPlan({
    root, styleOf: (n) => styles.get(n) || null, layoutOf: (n) => rects.get(n) || null, viewport: VP,
    textRunsProvider: () => ({ runs: [{ text: 'A', rect: [10, 10, 40, 20], glyphs: [{ rect: [10, 10, 12, 20], uvs: [0, 0, 0.1, 0.2], textureRef: 2 }] }] }),
  });
  assert.deepEqual(plan.items.find((i) => i.role === 'glyph').textStroke, { width: 9, color: [0, 1, 0, 1] });
  // Box-extras on the parent only (resolver inheritance transported via getBoxExtras).
  const text2 = textEl('A', 99);
  const root2 = el('DIV', 1, [text2]);
  const styles2 = new Map([
    [root2, { color: [1, 1, 1, 1], fontSize: 16, opacity: 0.5 }],
    [text2, { color: [1, 1, 1, 1] }],
  ]);
  const plan2 = buildRenderPlan({
    root: root2, styleOf: (n) => styles2.get(n) || null, layoutOf: (n) => rects.get(n) || null, viewport: VP,
    boxExtrasOf: (n) => (n === root2 ? { textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 0.8 } } } : null),
    textRunsProvider: () => ({ runs: [{ text: 'A', rect: [10, 10, 40, 20], glyphs: [{ rect: [10, 10, 12, 20], uvs: [0, 0, 0.1, 0.2], textureRef: 2 }] }] }),
  });
  assert.deepEqual(plan2.items.find((i) => i.role === 'glyph').textStroke, { width: 2, color: [1, 0, 0, 0.4] });
});

test('M625 packRenderPlan encodes GLYPH_STROKE exactly like air-render batch; no-stroke stays legacy', () => {
  const withStroke = packRenderPlan({ items: [{ kind: RENDER_KIND.GLYPH, role: 'glyph', rect: [0, 0, 10, 10], texOrAtlasPage: 1, textStroke: { width: 2.5, color: [1, 0, 0, 0.5] } }] });
  assert.deepEqual(slot(withStroke.buffer, 0, 'aParams'), [RENDER_KIND.GLYPH, 1, -1, INSTANCE_FLAGS.GLYPH_STROKE]);
  assert.deepEqual(slot(withStroke.buffer, 0, 'aExtra'), [2.5, 1.5, 0, 0]);
  assert.deepEqual(slot(withStroke.buffer, 0, 'aBorderColor'), [1, 0, 0, 0.5]);
  const plain = packRenderPlan({ items: [{ kind: RENDER_KIND.GLYPH, role: 'glyph', rect: [0, 0, 10, 10], texOrAtlasPage: 1, extra: [9, 9, 9, 9], borderColor: [0, 1, 0, 1] }] });
  assert.deepEqual(slot(plain.buffer, 0, 'aParams'), [RENDER_KIND.GLYPH, 1, -1, 0]);
  assert.deepEqual(slot(plain.buffer, 0, 'aExtra'), [9, 9, 9, 9]);
  assert.deepEqual(slot(plain.buffer, 0, 'aBorderColor'), [0, 1, 0, 1]);
  // Invalid/open stroke shapes on a GLYPH item fall back to legacy encoding.
  for (const bad of [{ width: 0, color: [1, 0, 0, 1] }, { width: 2, color: [1, 0, 0, 0] }, { width: 2 }, 'red', 42]) {
    const packed = packRenderPlan({ items: [{ kind: RENDER_KIND.GLYPH, role: 'glyph', rect: [0, 0, 10, 10], textStroke: bad }] });
    assert.equal(slot(packed.buffer, 0, 'aParams')[3], 0, `bad stroke ${JSON.stringify(bad)} must not set the flag`);
    assert.deepEqual(slot(packed.buffer, 0, 'aExtra'), [0, 0, 0, 0]);
  }
  // BOX item carrying a stroke field is not a glyph: encoder ignores it.
  const boxPacked = packRenderPlan({ items: [{ kind: RENDER_KIND.BOX, role: 'background', rect: [0, 0, 10, 10], textStroke: { width: 3, color: [1, 0, 0, 1] } }] });
  assert.equal(slot(boxPacked.buffer, 0, 'aParams')[3], 0);
  // Resolver object-color shape on the item encodes too (normalizeColor4 path).
  const objColor = renderPlanItemToInstanceFields({ kind: RENDER_KIND.GLYPH, rect: [0, 0, 10, 10], textStroke: { widthPx: 4, color: { r: 0, g: 0, b: 1, a: 0.25 } } });
  assert.deepEqual(objColor.aExtra, [4, 1.5, 0, 0]);
  assert.deepEqual(objColor.aBorderColor, [0, 0, 1, 0.25]);
});

test('M625 runtime forwards style textStroke into real emitGlyphQuads (expanded quads + packed flag)', () => {
  const text = textEl('AB', 20);
  const card = el('DIV', 11, [text]);
  const root = el('DIV', 1, [card]);
  const cardRec = createStyleRecord();
  writeStyleF32(cardRec, STYLE_U32.FONT_SIZE, 24);
  writeStyleF32(cardRec, STYLE_U32.LINE_HEIGHT, 28);
  writeStyleF32(cardRec, STYLE_U32.COLOR_R, 0.5);
  writeStyleF32(cardRec, STYLE_U32.COLOR_G, 0.25);
  writeStyleF32(cardRec, STYLE_U32.COLOR_B, 1);
  writeStyleF32(cardRec, STYLE_U32.COLOR_A, 1);
  // Real assembly font engine (allowed import path) with a baked FAF1 v2
  // FontAsset carrying the fixed metrics (no metricsProvider, no shaper): at
  // sizePx 24 the 1200-upem asset scales 1100/1000 units to A=22px / B=20px
  // and 1000/400 units to ascent 20 / descent 8. Glyphs are seeded under the
  // strict canonical keys the runtime resolves for family "font", weight 400,
  // style normal, sizePx 24.
  const fontEngine = createAssemblyFontEngine({
    fontFamily: 'font',
    defaultFontSizePx: 24,
    atlasOptions: { maxWidth: 256, maxHeight: 128, padding: 4 },
    fontAsset: {
      version: 2,
      unitsPerEm: 1200,
      fontSizePx: 1200,
      ascenderUnits: 1000,
      descenderUnits: 400,
      lineGapUnits: 0,
      faceIndex: 0,
      fontHash: 0x05ec1735,
      codePoints: [65, 66],
      advancesUnits: [1100, 1000],
    },
  });
  fontEngine.atlas.addGlyph({ key: 'font|400|normal|24|65', codePoint: 65, char: 'A', width: 20, height: 24, bearingX: 1, baselineY: 20, advancePx: 22 });
  fontEngine.atlas.addGlyph({ key: 'font|400|normal|24|66', codePoint: 66, char: 'B', width: 18, height: 24, bearingX: 1, baselineY: 20, advancePx: 20 });
  const emitCalls = [];
  const realEmit = fontEngine.emitGlyphQuads;
  fontEngine.emitGlyphQuads = (call) => {
    emitCalls.push(call);
    return realEmit(call);
  };
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 200, h: 100 }],
    [card, { x: 10, y: 10, w: 180, h: 60 }],
    [text, { x: 12, y: 14, w: 60, h: 28 }],
  ]);
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      resolveTree: () => ({ styles: new Map([[root, null], [card, cardRec]]), sideTables: {} }),
      styleOf: () => null,
      getBoxExtras: (node) => (node === card ? { textStroke: { width: 2, color: { r: 1, g: 0, b: 0, a: 0.75 } } } : null),
    },
    layoutEngine: { layoutTree: () => ({ layoutOf: (n) => boxes.get(n) || null }) },
    fontEngine,
    renderer: { drawPlan(input) { frames.push(input); return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 }; } },
    viewport: { width: 200, height: 100, dpr: 1 },
  });
  runtime.init({ root });
  const res = runtime.renderFrame(16);
  assert.equal(res.rendered, true, res.error || 'frame failed');
  assert.equal(emitCalls.length, 1);
  assert.deepEqual(emitCalls[0].textStroke, { width: 2, color: { r: 1, g: 0, b: 0, a: 0.75 } });
  const glyphs = frames[0].items.filter((i) => i.role === 'glyph');
  assert.equal(glyphs.length, 2);
  for (const g of glyphs) assert.deepEqual(g.textStroke, { width: 2, color: [1, 0, 0, 0.75] });
  // Packed instances carry the stroke flag/extra/color (first glyph instance index).
  const idx = glyphs[0].instanceIndex !== undefined ? frames[0].items.indexOf(glyphs[0]) : frames[0].items.indexOf(glyphs[0]);
  assert.deepEqual(slot(frames[0].instances, idx, 'aParams').slice(3), [INSTANCE_FLAGS.GLYPH_STROKE]);
  assert.deepEqual(slot(frames[0].instances, idx, 'aExtra'), [2, 1.5, 0, 0]);
  closeArray(slot(frames[0].instances, idx, 'aBorderColor'), [1, 0, 0, 0.75]);
});

test('M625 pseudo content anchors at content box (M573 numbers); zero-padding invariance + inset fallback', () => {
  const card = el('DIV', 1);
  const providerCalls = [];
  // Provider lays glyphs out from ctx.rect origin, like the real M514 bridge.
  const provider = (node, ctx) => {
    providerCalls.push(ctx);
    return {
      runs: [{
        text: node.textContent,
        rect: [ctx.rect.x, ctx.rect.y, 30, 20],
        glyphs: [
          { rect: [ctx.rect.x, ctx.rect.y, 12, 20], uvs: [0, 0, 0.25, 1], textureRef: 7 },
          { rect: [ctx.rect.x + 12, ctx.rect.y, 12, 20], uvs: [0.25, 0, 0.5, 1], textureRef: 7 },
        ],
      }],
    };
  };
  const padded = {
    originNode: card, pseudo: '::before', content: '"AB"',
    style: { color: [1, 1, 1, 1], fontSize: 16, bgColor: [0, 0, 0, 0.5], borderWidths: [0, 0, 0, 5], paddingWidths: [0, 0, 0, 30] },
    layoutBox: { x: 0, y: 0, w: 120, h: 40 },
  };
  const plan = buildRenderPlan({
    root: card,
    styleOf: (n) => (n === card ? { bgColor: [0.1, 0.1, 0.1, 1] } : null),
    layoutOf: (n) => (n === card ? { x: 0, y: 0, w: 200, h: 80 } : null),
    textRunsProvider: provider,
    viewport: VP,
    pseudoElements: [padded],
  });
  // M573 repro: contentX 35 (border 5 + padding 30) -> glyphs at x=35,47 (not border origin 0,12;
  // the review's -2,10 included a -2 quad offset from their probe font).
  assert.deepEqual(providerCalls[0].rect, { x: 35, y: 0, w: 85, h: 40 });
  const glyphs = plan.items.filter((i) => i.role === 'glyph');
  assert.deepEqual(glyphs.map((i) => i.rect), [[35, 0, 12, 20], [47, 0, 12, 20]]);
  assert.deepEqual(plan.textRuns[0].rect, [35, 0, 30, 20]);
  // Background box still spans the full border box.
  const bg = plan.items.find((i) => i.pseudo === '::before' && i.role !== 'glyph');
  assert.deepEqual(bg.rect, [0, 0, 120, 40]);

  // Zero padding/border: content rect == border box (byte-identical anchoring).
  providerCalls.length = 0;
  const plain = { ...padded, style: { color: [1, 1, 1, 1], fontSize: 16, bgColor: [0, 0, 0, 0.5] } };
  const plan2 = buildRenderPlan({
    root: card,
    styleOf: (n) => (n === card ? { bgColor: [0.1, 0.1, 0.1, 1] } : null),
    layoutOf: (n) => (n === card ? { x: 0, y: 0, w: 200, h: 80 } : null),
    textRunsProvider: provider,
    viewport: VP,
    pseudoElements: [plain],
  });
  assert.deepEqual(providerCalls[0].rect, { x: 0, y: 0, w: 120, h: 40 });
  assert.deepEqual(plan2.items.filter((i) => i.role === 'glyph').map((i) => i.rect), [[0, 0, 12, 20], [12, 0, 12, 20]]);

  // Insets exceeding the box fall back to the border box (no negative-size content rect).
  providerCalls.length = 0;
  const inverted = { ...padded, style: { ...padded.style, paddingWidths: [0, 0, 0, 500] } };
  buildRenderPlan({
    root: card,
    styleOf: (n) => (n === card ? { bgColor: [0.1, 0.1, 0.1, 1] } : null),
    layoutOf: (n) => (n === card ? { x: 0, y: 0, w: 200, h: 80 } : null),
    textRunsProvider: provider,
    viewport: VP,
    pseudoElements: [inverted],
  });
  assert.deepEqual(providerCalls[0].rect, { x: 0, y: 0, w: 120, h: 40 });
});

test('M625 pseudo placeholder box uses the content rect; StyleRecord padding feeds the same inset', () => {
  const card = el('DIV', 1);
  const plan = buildRenderPlan({
    root: card,
    styleOf: (n) => (n === card ? { bgColor: [0.1, 0.1, 0.1, 1] } : null),
    layoutOf: (n) => (n === card ? { x: 0, y: 0, w: 200, h: 80 } : null),
    viewport: VP,
    pseudoElements: [{
      originNode: card, pseudo: '::after', content: '"Hi"',
      style: { color: [1, 0, 0, 1], fontSize: 16, borderWidths: [2, 0, 0, 5], padding: [10, 0, 0, 30] },
      layoutBox: { x: 0, y: 0, w: 120, h: 40 },
    }],
  });
  const placeholder = plan.items.find((i) => i.role === 'pseudo-content');
  assert.ok(placeholder, 'placeholder emitted without a glyph provider');
  assert.deepEqual(placeholder.rect, [35, 12, 85, 28]);
  assert.deepEqual(plan.boxes.find((b) => b.role === 'pseudo-content').rect, [35, 12, 85, 28]);

  // StyleRecord pseudo style: padding comes from PT/PL slots.
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.PL, 30);
  writeStyleF32(rec, STYLE_U32.PT, 10);
  writeStyleF32(rec, STYLE_U32.BL, 5);
  writeStyleF32(rec, STYLE_U32.BT, 2);
  writeStyleF32(rec, STYLE_U32.COLOR_R, 1);
  writeStyleF32(rec, STYLE_U32.COLOR_A, 1);
  writeStyleF32(rec, STYLE_U32.FONT_SIZE, 16);
  const seen = [];
  buildRenderPlan({
    root: card,
    styleOf: (n) => (n === card ? { bgColor: [0.1, 0.1, 0.1, 1] } : null),
    layoutOf: (n) => (n === card ? { x: 0, y: 0, w: 200, h: 80 } : null),
    textRunsProvider: (node, ctx) => { seen.push(ctx.rect); return null; },
    viewport: VP,
    pseudoElements: [{ originNode: card, pseudo: '::before', content: '"X"', style: rec, layoutBox: { x: 0, y: 0, w: 120, h: 40 } }],
  });
  assert.deepEqual(seen[0], { x: 35, y: 12, w: 85, h: 28 });
});

test('M625 no-stroke plans stay byte-clean: no textStroke field on any item', () => {
  const item = glyphItem({});
  assert.equal('textStroke' in item, false);
  assert.equal(item.flags, 0);
  const root = el('DIV', 1);
  const plan = buildRenderPlan({
    root,
    styleOf: () => ({ bgColor: [1, 0, 0, 1] }),
    layoutOf: () => ({ x: 0, y: 0, w: 50, h: 50 }),
    viewport: VP,
    pseudoElements: [{ originNode: root, pseudo: '::before', content: '"X"', style: { color: [1, 1, 1, 1] }, layoutBox: { x: 0, y: 0, w: 20, h: 10 } }],
  });
  for (const entry of plan.items) assert.equal('textStroke' in entry, false);
});
