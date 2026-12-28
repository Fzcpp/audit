import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildRenderPlan,
  normalizeStyle,
  normalizeTextShadowLayers,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan.mjs';
import {
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';

const FLIPPY_TITLE_SHADOW = '0 0 36px rgba(255, 203, 99, 0.18)';
const FRUIT_TITLE_SHADOW = '0 0 28px rgba(255, 207, 92, .34), 0 4px 0 rgba(0, 0, 0, .24)';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) close(actual[i], expected[i], eps, `${msg || 'array'}[${i}]`);
}

function makeRect(x, y, w, h) {
  return { x, y, w, h };
}

function makeEl(nodeId, children = [], style = {}) {
  const node = { nodeId, tagName: 'DIV', nodeType: 1, parentNode: null, childNodes: [], textContent: '', style, flags: 0 };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function makeText(nodeId, text = 'GO') {
  return { nodeId, nodeType: 3, tagName: '#TEXT', textContent: text, parentNode: null, childNodes: [], style: {}, flags: 0 };
}

function twoGlyphRuns(rect = [10, 20, 60, 40]) {
  const [x, y, w, h] = rect;
  const gw = w / 2;
  return {
    runs: [{
      text: 'GO',
      rect,
      glyphCount: 2,
      glyphs: [
        { rect: [x, y, gw, h], uvs: [0, 0, 0.5, 1], textureRef: 0 },
        { rect: [x + gw, y, gw, h], uvs: [0.5, 0, 1, 1], textureRef: 0 },
      ],
    }],
  };
}

function planForTextNode({ textStyle = {}, rootStyle = {}, boxExtrasOf } = {}) {
  const textNode = makeText(42);
  const root = makeEl(41, [textNode], rootStyle);
  return buildRenderPlan({
    root,
    styleOf: (node) => (node === textNode
      ? { color: [1, 1, 1, 1], opacity: 1, ...textStyle }
      : { bgColor: [0, 0, 0, 1], opacity: 1, ...rootStyle }),
    layoutOf: (node) => (node === textNode ? makeRect(10, 20, 60, 40) : makeRect(0, 0, 200, 100)),
    textRunsProvider: () => twoGlyphRuns(),
    ...(boxExtrasOf ? { boxExtrasOf } : {}),
    viewport: { width: 400, height: 200 },
  });
}

function packedSlot(packed, index, name) {
  const offset = INSTANCE_ATTRIBS.find((a) => a.name === name).offsetFloats;
  const base = index * INSTANCE_STRIDE_FLOATS + offset;
  return [0, 1, 2, 3].map((i) => packed.buffer[base + i]);
}

test('CSS text-shadow strings normalize with blur radius and downward +y offset intact', () => {
  const flippy = normalizeTextShadowLayers(FLIPPY_TITLE_SHADOW);
  assert.equal(flippy.length, 1, 'one glow layer');
  assert.deepEqual(
    { x: flippy[0].x, y: flippy[0].y, blur: flippy[0].blur },
    { x: 0, y: 0, blur: 36 },
    'blur 36px survives string normalization',
  );
  closeArray(flippy[0].color, [1, 203 / 255, 99 / 255, 0.18], 1e-6, 'glow rgba');

  const fruit = normalizeTextShadowLayers(FRUIT_TITLE_SHADOW);
  assert.equal(fruit.length, 2, 'glow + hard drop layers');
  assert.deepEqual({ x: fruit[0].x, y: fruit[0].y, blur: fruit[0].blur }, { x: 0, y: 0, blur: 28 });
  assert.deepEqual({ x: fruit[1].x, y: fruit[1].y, blur: fruit[1].blur }, { x: 0, y: 4, blur: 0 },
    'hard 0 4px 0 shadow keeps blur 0 and +4 y (CSS +y = downward)');
  closeArray(fruit[0].color, [1, 207 / 255, 92 / 255, 0.34], 1e-6, 'glow rgba');
  closeArray(fruit[1].color, [0, 0, 0, 0.24], 1e-6, 'drop rgba');

  assert.deepEqual(normalizeTextShadowLayers('none'), []);
  assert.deepEqual(normalizeTextShadowLayers('   '), []);
  assert.deepEqual(normalizeTextShadowLayers('0 0 4px 2px red'), [], 'spread is invalid for text-shadow');
  assert.deepEqual(normalizeTextShadowLayers('inset 0 0 4px red'), [], 'inset is invalid for text-shadow');
  assert.deepEqual(normalizeTextShadowLayers('10% 0 4px red'), [], 'percentage lengths reject');
  assert.deepEqual(normalizeTextShadowLayers('0 0 -4px red'), [], 'negative blur is invalid');
});

test('flippy .title-outline glyphs carry blur=36 metadata and emit one base glyph per glyph', () => {
  const textStyle = {
    color: [1, 1, 1, 0],
    opacity: 0.5,
    textStroke: { width: 2, color: [1, 0.796078431372549, 0.38823529411764707, 1] },
    textShadow: FLIPPY_TITLE_SHADOW,
  };
  const plan = planForTextNode({ textStyle });
  const glyphs = plan.items.filter((item) => item.role === 'glyph');
  assert.equal(glyphs.length, 2, 'exactly one base glyph item per glyph — render-plan never duplicates base copies');
  for (const glyph of glyphs) {
    assert.equal(glyph.kind, RENDER_KIND.GLYPH);
    assert.equal(glyph.flags, 0, 'base glyph item carries no shadow/box flag');
    assert.equal(glyph.shadow, undefined);
    assert.ok(glyph.textStroke && glyph.textStroke.width === 2, 'stroke payload survives alongside textShadow');
    assert.equal(glyph.textShadow.length, 1, 'one plan layer entry per CSS layer');
    assert.deepEqual(
      { x: glyph.textShadow[0].x, y: glyph.textShadow[0].y, blur: glyph.textShadow[0].blur },
      { x: 0, y: 0, blur: 36 },
      'blur=36 is preserved on the item field the renderer repack reads',
    );
    closeArray(glyph.textShadow[0].color, [1, 203 / 255, 99 / 255, 0.09], 1e-6, 'layer alpha scaled by opacity 0.5');
  }
  assert.equal(plan.items.filter((item) => item.role === 'shadow').length, 0,
    'text-shadow never emits render-plan box-shadow items');

  const fields = renderPlanItemToInstanceFields(glyphs[0]);
  assert.equal(fields.aParams[0], RENDER_KIND.GLYPH);
  assert.equal(Math.round(fields.aParams[3]) & 3, 0, 'packed base glyph has no outer/inset shadow flag');
  assert.equal(Math.round(fields.aParams[3]), 64, 'only the GLYPH_STROKE bit is set on the stroked base glyph');
  assert.deepEqual(fields.aPosSize, [10, 20, 30, 40].map((v) => v), 'unshifted base glyph rect');
  closeArray(fields.aBorderColor, [1, 0.796078431372549, 0.38823529411764707, 0.5], 1e-6,
    'stroke color (alpha scaled by opacity 0.5) packed into aBorderColor');
  closeArray(fields.aExtra, [2, 1.5, 0, 0], 1e-6, 'stroke width packed into aExtra[0]');

  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, plan.items.length, 'render-plan packing stays one instance per item');
  const glyphIndices = plan.items.map((item, i) => (item.role === 'glyph' ? i : -1)).filter((i) => i >= 0);
  for (const index of glyphIndices) {
    const params = packedSlot(packed, index, 'aParams');
    assert.equal(Math.round(params[0]), RENDER_KIND.GLYPH);
    assert.equal(Math.round(params[3]) & 3, 0, 'no shadow flags on base glyph instance');
    closeArray(packedSlot(packed, index, 'aPosSize'), plan.items[index].rect, 1e-6, 'packed base glyph rect unshifted');
  }

  assert.deepEqual(plan.items.map((item) => item.role), ['background', 'glyph', 'glyph'],
    'background then exactly one base glyph per glyph: render-plan emits no hard shadow copies');
  assert.notEqual(glyphs[0].textShadow, glyphs[1].textShadow, 'glyph items never alias layer arrays');
  assert.notEqual(glyphs[0].textShadow[0].color, glyphs[1].textShadow[0].color, 'glyph items never alias layer colors');
});

test('fruit title layers: 0 4px 0 hard shadow keeps +4 downward y and CSS layer order on the base glyph', () => {
  const textStyle = { color: [1, 1, 1, 1], opacity: 1, textShadow: FRUIT_TITLE_SHADOW };
  const plan = planForTextNode({ textStyle });
  const glyphs = plan.items.filter((item) => item.role === 'glyph');
  assert.equal(glyphs.length, 2);
  const glyph = glyphs[0];
  assert.equal(glyph.textShadow.length, 2);
  assert.deepEqual(glyph.textShadow[0], { x: 0, y: 0, blur: 28, color: [1, 207 / 255, 92 / 255, 0.34] });
  assert.deepEqual(glyph.textShadow[1], { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.24] },
    'hard drop keeps blur 0 and +4 y, in CSS layer order');

  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, plan.items.length, 'one packed instance per glyph item, no shadow copies from render-plan');
  const glyphIndex = plan.items.indexOf(glyph);
  assert.equal(Math.round(packedSlot(packed, glyphIndex, 'aParams')[3]) & 3, 0, 'no shadow flag on base glyph instance');
  closeArray(packedSlot(packed, glyphIndex, 'aPosSize'), glyph.rect, 1e-6,
    'base glyph packed rect is unshifted (offset lives only on the shadow layer metadata)');

  // Hard blur=0-only shadow keeps a single layer with +4 y and no blur growth.
  const hardOnly = planForTextNode({ textStyle: { textShadow: '0 4px 0 rgba(0, 0, 0, .24)' } })
    .items.filter((item) => item.role === 'glyph');
  assert.equal(hardOnly.length, 2, 'still one base glyph item per glyph for a hard shadow');
  assert.deepEqual(hardOnly[0].textShadow, [{ x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.24] }]);
  close(hardOnly[0].textShadow[0].y, 4, 1e-6, 'positive y offset is CSS downward');
});

test('animated text-shadow endpoint synthesis uses static textShadowRef/string layers with blur', () => {
  const keyframes = { ts: [{ offset: 1, declarations: { 'text-shadow': '0 4px 0 rgba(0, 0, 0, 0)' } }] };

  const fromNormalizedRef = sampleAnimatedStyle({
    style: {
      animation: 'ts 1s linear',
      fontSize: 16,
      color: [1, 1, 1, 1],
      textShadowRef: [{ x: 0, y: 0, blur: 36, color: [1, 0.8, 0.4, 0.4] }],
    },
    keyframesOf: keyframes,
    timeMs: 500,
  });
  assert.equal(fromNormalizedRef.textShadowRef.length, 1);
  close(fromNormalizedRef.textShadowRef[0].x, 0);
  close(fromNormalizedRef.textShadowRef[0].y, 2, 1e-6, 'midpoint y 0 -> 4');
  close(fromNormalizedRef.textShadowRef[0].blur, 18, 1e-6, 'midpoint blur 36 -> 0');
  closeArray(fromNormalizedRef.textShadowRef[0].color, [1, 0.8, 0.4, 0.2], 1e-6,
    'premultiplied mix keeps rgb, alpha 0.4 -> 0');

  const fromCssString = sampleAnimatedStyle({
    style: { animation: 'ts 1s linear', fontSize: 16, color: [1, 1, 1, 1], textShadow: FLIPPY_TITLE_SHADOW },
    keyframesOf: { ts: [{ offset: 1, declarations: { 'text-shadow': '0 4px 0 rgba(255, 203, 99, 0)' } }] },
    timeMs: 500,
  });
  assert.equal(fromCssString.textShadowRef.length, 1);
  close(fromCssString.textShadowRef[0].blur, 18, 1e-6, 'string static blur 36 mixes to 18');
  close(fromCssString.textShadowRef[0].y, 2, 1e-6, 'string static y 0 mixes to 2');
  closeArray(fromCssString.textShadowRef[0].color, [1, 203 / 255, 99 / 255, 0.09], 1e-6,
    'string static layer alpha 0.18 mixes to midpoint 0.09');
});

test('plain style CSS string text-shadow reaches glyph items with blur preserved', () => {
  const normalized = normalizeStyle({ color: [1, 1, 1, 1], opacity: 1, textShadow: FLIPPY_TITLE_SHADOW });
  assert.equal(normalized.textShadowRef.length, 1);
  close(normalized.textShadowRef[0].blur, 36, 1e-6, 'plain normalizeStyle parses CSS string blur');

  const plan = planForTextNode({ rootStyle: { textShadow: FLIPPY_TITLE_SHADOW } });
  const glyphs = plan.items.filter((item) => item.role === 'glyph');
  assert.equal(glyphs.length, 2);
  for (const glyph of glyphs) {
    assert.equal(glyph.textShadow.length, 1);
    close(glyph.textShadow[0].blur, 36, 1e-6, 'inherited CSS string blur reaches glyph item');
    close(glyph.textShadow[0].color[3], 0.18, 1e-6);
  }
});
