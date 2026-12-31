import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  INSTANCE_FLAGS,
  buildRenderPlan,
  normalizeStyle,
  packRenderPlan,
} from '../../src/air-runtime/render-plan.mjs';

const VP = Object.freeze({ width: 1000, height: 800 });

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.ok(Array.isArray(actual), `${msg || 'array'}: expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg || 'array length');
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(
      typeof actual[i] === 'number' && Math.abs(actual[i] - expected[i]) <= eps,
      `${msg || 'array'}[${i}]: expected ${actual[i]} ~= ${expected[i]}`,
    );
  }
}

function makeEl(tagName, opts = {}) {
  const node = {
    nodeType: 1,
    nodeId: opts.nodeId === undefined ? 1 : opts.nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: 0,
  };
  for (const child of opts.children || []) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function makeText(text, nodeId) {
  return {
    nodeType: 3,
    nodeId,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function makeDoc(children) {
  const doc = {
    nodeType: 9,
    nodeId: 0,
    tagName: '#DOCUMENT',
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
  for (const child of children || []) {
    child.parentNode = doc;
    doc.childNodes.push(child);
  }
  return doc;
}

function resolveTree(rules, nodes, viewport = VP) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const resolved = resolver.resolveTree(makeDoc(nodes), { viewport });
  return {
    resolver,
    styles: resolved.styles,
    sideTables: resolved.sideTables,
    styleOf: (node) => resolved.styles.get(node) || null,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: resolved.sideTablesV2,
    layersOf: (node) => resolver.getBackgroundLayers(node),
    extrasOf: (node) => resolver.getBoxExtras(node),
  };
}

function planWithResolver(scene, root, layoutOf, extra = {}) {
  const { viewport = VP, ...rest } = extra;
  return buildRenderPlan({
    root,
    styleOf: scene.styleOf,
    styleRecordV2Of: scene.styleRecordV2Of,
    styleRecordV2SideTables: scene.styleRecordV2SideTables,
    layoutOf,
    sideTables: scene.sideTables,
    backgroundLayersOf: scene.layersOf,
    boxExtrasOf: scene.extrasOf,
    viewport,
    ...rest,
  });
}

const ROW_OFFSETS = Object.freeze({
  aPosSize: 0,
  aMatLoc1: 4,
  aMatLoc2: 8,
  aRadius: 12,
  aColor: 16,
  aParams: 20,
  aExtra: 24,
  aBorderColor: 28,
  aClipRect: 32,
  aUVRect: 36,
});

function packedSlot(packed, index, attrName) {
  const base = index * INSTANCE_STRIDE_FLOATS + ROW_OFFSETS[attrName];
  return Array.from(packed.buffer.slice(base, base + 4));
}

// ---------------------------------------------------------------------------
// 1. Multi-background layer paint order: last CSS layer paints first
// ---------------------------------------------------------------------------

test('multi-layer gradient background paints the last CSS layer first (B before A, A on top)', () => {
  const node = makeEl('div', { nodeId: 10, className: 'two-grad' });
  const scene = resolveTree([{
    selector: '.two-grad',
    declarations: {
      backgroundImage: 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), linear-gradient(0deg, rgb(0, 255, 0), rgb(0, 0, 0))',
    },
  }], [node]);
  const rect = { x: 5, y: 7, w: 120, h: 60 };
  const plan = planWithResolver(scene, node, () => rect);

  assert.equal(plan.items.length, 2);
  const [bottom, top] = plan.items;
  assert.deepEqual(plan.items.map((item) => [item.kind, item.role]), [
    [RENDER_KIND.LINEAR_GRAD, 'gradient'],
    [RENDER_KIND.LINEAR_GRAD, 'gradient'],
  ]);
  assert.deepEqual(plan.items.map((item) => item.layerIndex), [1, 0],
    'CSS layer 1 (B) must paint BEFORE layer 0 (A) so A ends up on top');
  assert.deepEqual(plan.items.map((item) => item.layerCount), [2, 2]);
  assert.equal(bottom.gradient.angle, 0, 'first emitted item is the second CSS layer (0deg)');
  assert.equal(top.gradient.angle, 90, 'last emitted item is the first CSS layer (90deg, topmost)');
  closeArray(bottom.gradient.stops[0].color, [0, 1, 0, 1], 1e-6, 'B starts green');
  closeArray(top.gradient.stops[0].color, [1, 0, 0, 1], 1e-6, 'A starts red');
  assert.deepEqual(plan.backgroundLayers[0].layers.map((layer) => [layer.index, layer.itemIndex]), [[0, 1], [1, 0]]);
});

test('multi-layer url-only background-image paints B before A (last CSS layer first) with mirror entries', () => {
  const node = makeEl('div', { nodeId: 11, className: 'two-url' });
  const scene = resolveTree([{
    selector: '.two-url',
    declarations: {
      backgroundColor: 'rgb(16, 32, 48)',
      backgroundImage: 'url(layer-a.png), url(layer-b.png)',
    },
  }], [node]);
  const rect = { x: 0, y: 0, w: 200, h: 80 };
  const resourceMap = {
    'layer-a.png': { page: 1, textureRef: 1, uvRect: [0, 0, 0.5, 1], src: 'layer-a.png' },
    'layer-b.png': { page: 2, textureRef: 2, uvRect: [0.5, 0, 1, 1], src: 'layer-b.png' },
  };
  const plan = planWithResolver(scene, node, () => rect, { resourceMap });

  assert.equal(plan.items.length, 3,
    'background color + two url layers (multi-url lists must not drop both layers)');
  assert.deepEqual(plan.items.map((item) => item.role), ['background', 'background-image', 'background-image']);
  assert.deepEqual(plan.items.map((item) => item.layerIndex), [undefined, 1, 0],
    'layer B (CSS index 1) must be emitted before layer A (CSS index 0)');
  const [bg, bottom, top] = plan.items;
  closeArray(bg.color, [16 / 255, 32 / 255, 48 / 255, 1], 1e-6, 'background-color paints below every layer');
  assert.equal(bottom.src, 'layer-b.png', 'bottom layer is the last CSS layer B');
  assert.equal(top.src, 'layer-a.png', 'top layer is the first CSS layer A');
  assert.deepEqual(bottom.uvRect, [0.5, 0, 1, 1]);
  assert.deepEqual(top.uvRect, [0, 0, 0.5, 1]);
  assert.deepEqual(bottom.rect, [0, 0, 200, 80]);
  assert.deepEqual(top.rect, [0, 0, 200, 80]);
  assert.deepEqual(
    plan.images.map((image) => [image.itemIndex, image.resourceId, image.src]),
    [[1, 'layer-b.png', 'layer-b.png'], [2, 'layer-a.png', 'layer-a.png']],
  );
  assert.equal(plan.backgroundLayers.length, 1);
  assert.equal(plan.backgroundLayers[0].layerCount, 2);
  assert.deepEqual(
    plan.backgroundLayers[0].layers.map((layer) => [layer.index, layer.type, layer.paint, layer.itemIndex]),
    [[0, 'url', 'image', 2], [1, 'url', 'image', 1]],
  );
});

test('mixed gradient + url layers keep bottom-to-top order (url bottom, gradient top)', () => {
  const node = makeEl('div', { nodeId: 12, className: 'mixed-bg' });
  const scene = resolveTree([{
    selector: '.mixed-bg',
    declarations: {
      backgroundImage: 'linear-gradient(90deg, rgb(255, 0, 0), rgb(0, 0, 255)), url(over.png)',
    },
  }], [node]);
  const plan = planWithResolver(scene, node, () => ({ x: 0, y: 0, w: 100, h: 50 }), {
    resourceMap: { 'over.png': { page: 3, textureRef: 3, uvRect: [0, 0, 1, 1], src: 'over.png' } },
  });
  assert.deepEqual(plan.items.map((item) => [item.kind, item.role, item.layerIndex]), [
    [RENDER_KIND.TEXTURE_QUAD, 'background-image', 1],
    [RENDER_KIND.LINEAR_GRAD, 'gradient', 0],
  ], 'last-listed url layer (index 1) paints below the topmost gradient (index 0)');
});

test('single url layer still keeps the legacy BG_IMAGE_RES_ID path with empty layer mirror', () => {
  const node = makeEl('div', { nodeId: 13, className: 'one-url' });
  const scene = resolveTree([{
    selector: '.one-url',
    declarations: { backgroundImage: 'url(only.png)' },
  }], [node]);
  const plan = planWithResolver(scene, node, () => ({ x: 0, y: 0, w: 100, h: 50 }), {
    resourceMap: { 'only.png': { page: 4, textureRef: 4, uvRect: [0, 0, 1, 1], src: 'only.png' } },
  });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].role, 'background-image');
  assert.equal(plan.items[0].src, 'only.png');
  assert.deepEqual(plan.backgroundLayers, [], 'single-url lists keep the legacy byte-identical path');
});

// ---------------------------------------------------------------------------
// 2. Inset box-shadow: flagged/clipped inside the box, above background,
//    below text glyphs, never a plain full opaque fill
// ---------------------------------------------------------------------------

test('inset box-shadow paints above the background box and below descendant text glyphs', () => {
  const textNode = makeText('Hi', 22);
  const panel = makeEl('div', { nodeId: 21, children: [textNode] });
  const styleOf = (node) => (node === textNode
    ? { color: [1, 1, 1, 1] }
    : {
      bgColor: [32 / 255, 48 / 255, 64 / 255, 1],
      color: [1, 1, 1, 1],
      shadowRef: 0,
      opacity: 0.5,
    });
  const sideTables = {
    shadows: [{
      boxShadow: [{ offsetX: 0, offsetY: 0, blur: 0, spread: 2, color: [1, 0, 0, 1], inset: true }],
      textShadow: [],
    }],
  };
  const plan = buildRenderPlan({
    root: panel,
    styleOf,
    layoutOf: (node) => (node === textNode
      ? { x: 10, y: 10, width: 40, height: 20 }
      : { x: 0, y: 0, width: 200, height: 100 }),
    sideTables,
    textRunsProvider: () => ({
      runs: [{
        text: 'Hi',
        rect: [10, 10, 40, 20],
        glyphCount: 2,
        glyphs: [
          { rect: [10, 10, 20, 20], uvs: [0, 0, 0.5, 1], textureRef: 0 },
          { rect: [30, 10, 20, 20], uvs: [0.5, 0, 1, 1], textureRef: 0 },
        ],
      }],
    }),
    viewport: VP,
  });

  const shadowIndex = plan.items.findIndex((item) => item.role === 'shadow' && item.nodeId === 21);
  const bgIndex = plan.items.findIndex((item) => item.role === 'background' && item.nodeId === 21);
  const glyphIndexes = plan.items
    .map((item, index) => (item.role === 'glyph' ? index : -1))
    .filter((index) => index >= 0);
  assert.ok(shadowIndex >= 0, 'inset shadow item emitted');
  assert.ok(bgIndex >= 0, 'background item emitted');
  assert.equal(glyphIndexes.length, 2, 'both base glyphs emitted once');

  assert.ok(bgIndex < shadowIndex,
    `inset shadow must paint above the element background/border (bg ${bgIndex}, shadow ${shadowIndex})`);
  for (const glyphIndex of glyphIndexes) {
    assert.ok(shadowIndex < glyphIndex,
      `text glyphs must paint after the inset shadow item (shadow ${shadowIndex}, glyph ${glyphIndex})`);
  }

  const shadow = plan.items[shadowIndex];
  assert.equal(shadow.kind, RENDER_KIND.BOX);
  assert.equal(shadow.role, 'shadow');
  assert.equal(shadow.flags, INSTANCE_FLAGS.INSET_SHADOW, 'exactly the inset marker bit');
  assert.equal(shadow.flags & INSTANCE_FLAGS.OUTER_SHADOW, 0, 'never flagged as an outer shadow');
  assert.deepEqual(shadow.shadow, { x: 0, y: 0, blur: 0, spread: 2, color: [1, 0, 0, 1], inset: true },
    'layer metadata keeps the raw normalized layer (item.color carries opacity-scaled alpha)');
  assert.deepEqual(shadow.extra, [0, 2, 0, 0], 'aExtra = [blur, spread, offsetX, offsetY]');
  assert.deepEqual(shadow.rect, [0, 0, 200, 100], 'unexpanded element box rect; shader clips the inset ring inside it');
  assert.deepEqual(shadow.color, [1, 0, 0, 0.5], 'shadow alpha is premultiplied by accumulated opacity');
  assert.equal(shadow.borderWidth, 0);
  assert.deepEqual(shadow.borderColor, [0, 0, 0, 0]);

  // The glyphs keep their own color/rect and stay above the shadow: the inset
  // item is not a solid fill painted over text.
  for (const glyphIndex of glyphIndexes) {
    const glyph = plan.items[glyphIndex];
    assert.equal(glyph.kind, RENDER_KIND.GLYPH);
    assert.deepEqual(glyph.color, [1, 1, 1, 0.5], 'glyph color is the base text color, not the shadow color');
    assert.equal(glyph.shadow, undefined, 'no box-shadow payload leaks onto glyph items');
  }

  // Packed shader slots carry the INSET_SHADOW flag (shader takes the inset
  // branch instead of a solid box fill) and text instances stay transparent
  // to the shadow color.
  const packed = packRenderPlan(plan);
  const shadowParams = packedSlot(packed, shadowIndex, 'aParams');
  assert.equal(Math.round(shadowParams[0]), RENDER_KIND.BOX);
  assert.equal(Math.round(shadowParams[3]) & INSTANCE_FLAGS.INSET_SHADOW, INSTANCE_FLAGS.INSET_SHADOW);
  assert.equal(Math.round(shadowParams[3]) & INSTANCE_FLAGS.OUTER_SHADOW, 0);
  assert.deepEqual(packedSlot(packed, shadowIndex, 'aExtra'), [0, 2, 0, 0]);
  closeArray(packedSlot(packed, shadowIndex, 'aColor'), [1, 0, 0, 0.5], 1e-6, 'packed shadow color');
  for (const glyphIndex of glyphIndexes) {
    closeArray(packedSlot(packed, glyphIndex, 'aColor'), [1, 1, 1, 0.5], 1e-6, 'packed glyph color');
  }
});

test('inset box-shadow from resolved CSS carries the inset marker and honors ancestor clip', () => {
  const resolver = new StyleResolver();
  const clipParent = makeEl('div', { nodeId: 30, className: 'clip' });
  const panel = makeEl('div', { nodeId: 31, className: 'panel' });
  clipParent.childNodes.push(panel);
  panel.parentNode = clipParent;

  resolver.setRules([
    { selector: '.clip', declarations: { overflow: 'hidden' } },
    { selector: '.panel', declarations: { backgroundColor: '#203040', boxShadow: 'inset 0 0 0 2px red' } },
  ]);
  const resolved = resolver.resolveTree(makeDoc([clipParent]), { viewport: VP });
  const rects = new Map([
    [clipParent, { x: 0, y: 0, width: 100, height: 80 }],
    [panel, { x: 10, y: 10, width: 200, height: 100 }],
  ]);
  const plan = buildRenderPlan({
    root: clipParent,
    styleOf: (node) => resolved.styles.get(node) || null,
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: resolved.sideTablesV2,
    layoutOf: (node) => rects.get(node) || null,
    sideTables: resolved.sideTables,
    boxExtrasOf: (node) => resolver.getBoxExtras(node),
    viewport: VP,
  });

  const shadow = plan.items.find((item) => item.role === 'shadow' && item.nodeId === 31);
  assert.ok(shadow, 'resolver inset box-shadow emits a shadow item');
  assert.equal(shadow.flags, INSTANCE_FLAGS.INSET_SHADOW);
  assert.equal(shadow.shadow.inset, true);
  assert.deepEqual(shadow.extra, [0, 2, 0, 0], 'inset 0 0 0 2px red -> blur 0, spread 2, no offset');
  assert.deepEqual(shadow.color, [1, 0, 0, 1]);
  assert.deepEqual(shadow.clipRect, [0, 0, 100, 80], 'inset shadow is scissored by the ancestor clip, never expanded');
  assert.deepEqual(shadow.rect, [10, 10, 200, 100]);

  const bg = plan.items.find((item) => item.role === 'background' && item.nodeId === 31);
  assert.ok(bg);
  assert.ok(plan.items.indexOf(bg) < plan.items.indexOf(shadow),
    'inset shadow sits above the panel background box');
});

test('mixed outer + inset box-shadow keeps outer below background, inset above background and below text', () => {
  const textNode = makeText('X', 42);
  const node = makeEl('div', { nodeId: 41, className: 'hud', children: [textNode] });
  const scene = resolveTree([{
    selector: '.hud',
    declarations: {
      backgroundColor: '#1a1a1a',
      color: '#ffffff',
      opacity: '0.5',
      boxShadow: '0 4px 8px rgba(0, 0, 0, 0.5), inset 0 0 0 2px rgb(185, 116, 32)',
    },
  }], [node]);
  const plan = planWithResolver(scene, node, (target) => (target === textNode
    ? { x: 20, y: 20, width: 40, height: 20 }
    : { x: 0, y: 0, width: 200, height: 100 }), {
    textRunsProvider: () => ({
      runs: [{
        text: 'X',
        rect: [20, 20, 20, 20],
        glyphCount: 1,
        glyphs: [{ rect: [20, 20, 20, 20], uvs: [0, 0, 1, 1], textureRef: 0 }],
      }],
    }),
  });

  const shadowItems = plan.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.role === 'shadow' && item.nodeId === 41);
  assert.equal(shadowItems.length, 2, 'both shadow layers emit');
  const outer = shadowItems.find(({ item }) => (item.flags & INSTANCE_FLAGS.OUTER_SHADOW) !== 0);
  const inset = shadowItems.find(({ item }) => (item.flags & INSTANCE_FLAGS.INSET_SHADOW) !== 0);
  assert.ok(outer && inset, 'outer and inset flags are distinct');
  assert.equal(outer.item.flags, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.equal(inset.item.flags, INSTANCE_FLAGS.INSET_SHADOW);
  closeArray(outer.item.color, [0, 0, 0, 0.25], 1e-6, 'outer shadow alpha * opacity');
  closeArray(inset.item.color, [185 / 255, 116 / 255, 32 / 255, 0.5], 1e-6, 'inset highlight alpha * opacity');

  const bgIndex = plan.items.findIndex((item) => item.role === 'background' && item.nodeId === 41);
  const glyphIndex = plan.items.findIndex((item) => item.role === 'glyph');
  assert.ok(bgIndex >= 0 && glyphIndex >= 0);
  assert.ok(outer.index < bgIndex, `outer box-shadow paints beneath the background (outer ${outer.index}, bg ${bgIndex})`);
  assert.ok(bgIndex < inset.index, `inset box-shadow paints above the background (bg ${bgIndex}, inset ${inset.index})`);
  assert.ok(inset.index < glyphIndex, `descendant text paints after the inset shadow (inset ${inset.index}, glyph ${glyphIndex})`);
});

// ---------------------------------------------------------------------------
// 3. Multi-layer text-shadow: ordered layers on every base glyph item
//    (one shadow copy per layer is painted beneath the single base fill by
//    the air-render repack consuming glyph.textShadow; no extra base copies)
// ---------------------------------------------------------------------------

test('resolver text-shadow reaches glyph items in CSS layer order (StyleRecord path)', () => {
  const textNode = makeText('GO', 62);
  const title = makeEl('div', { nodeId: 61, className: 'title', children: [textNode] });
  const scene = resolveTree([{
    selector: '.title',
    declarations: {
      color: 'rgb(255, 255, 255)',
      opacity: '0.5',
      textShadow: '0 0 28px rgba(255, 0, 0, 0.8), 0 4px 0 rgb(0, 0, 0)',
    },
  }], [title]);
  const normalized = normalizeStyle(null, null, null, {
    styleRecordV2: scene.styleRecordV2Of(title),
    sideTablesV2: scene.styleRecordV2SideTables,
  });
  assert.ok(Array.isArray(normalized.textShadowRef), 'normalized v2 record carries textShadowRef layers');
  assert.equal(normalized.textShadowRef.length, 2, 'both text-shadow layers survive style-record normalization');
  assert.deepEqual(normalized.textShadowRef[0], { x: 0, y: 0, blur: 28, color: [1, 0, 0, 0.8] });
  assert.deepEqual(normalized.textShadowRef[1], { x: 0, y: 4, blur: 0, color: [0, 0, 0, 1] });
  const normalizedWithoutExtras = normalizeStyle(null, null, null, {
    styleRecordV2: scene.styleRecordV2Of(title),
    sideTablesV2: scene.styleRecordV2SideTables,
  });
  assert.deepEqual(normalizedWithoutExtras.textShadowRef, normalized.textShadowRef,
    'grouped shadow side-table fallback recovers text-shadow even without box extras');

  const plan = planWithResolver(scene, title, (node) => (node === textNode
    ? { x: 10, y: 20, width: 60, height: 40 }
    : { x: 0, y: 0, width: 200, height: 100 }), {
    textRunsProvider: () => ({
      runs: [{
        text: 'GO',
        rect: [10, 20, 60, 40],
        glyphCount: 2,
        glyphs: [
          { rect: [10, 20, 30, 40], uvs: [0, 0, 0.5, 1], textureRef: 0 },
          { rect: [40, 20, 30, 40], uvs: [0.5, 0, 1, 1], textureRef: 0 },
        ],
      }],
    }),
  });

  const glyphs = plan.items.filter((item) => item.role === 'glyph');
  assert.equal(glyphs.length, 2, 'one base glyph item per glyph, no duplicated base text from shadow layers');
  for (const glyph of glyphs) {
    assert.ok(Array.isArray(glyph.textShadow), 'glyph carries ordered text-shadow layers');
    assert.equal(glyph.textShadow.length, 2, 'one plan layer entry per CSS text-shadow layer');
    assert.deepEqual(glyph.textShadow[0], { x: 0, y: 0, blur: 28, color: [1, 0, 0, 0.4] },
      'first CSS layer (halo) stays first; alpha scaled by accumulated opacity 0.5');
    assert.deepEqual(glyph.textShadow[1], { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.5] },
      'second CSS layer (drop) stays second; alpha scaled by accumulated opacity 0.5');
    assert.equal(glyph.kind, RENDER_KIND.GLYPH);
    assert.equal(glyph.flags, 0, 'base glyph item is never flagged as an element shadow fill');
    assert.equal(glyph.shadow, undefined, 'no box-shadow payload leaks onto glyph items');
  }
  // Glyphs are the final items: no shadow item is emitted above the base text.
  assert.equal(plan.items[plan.items.length - 1].role, 'glyph');
  assert.equal(plan.items.filter((item) => item.role === 'shadow').length, 0,
    'text-shadow layers never leak into element box-shadow items');

  // Packing without repack keeps one base glyph instance per glyph (no extra
  // base copies); the glyph item carries the layer list, not a solid fill.
  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, plan.items.length);
  const glyphIndices = plan.items.map((item, index) => (item.role === 'glyph' ? index : -1)).filter((i) => i >= 0);
  for (const glyphIndex of glyphIndices) {
    const params = packedSlot(packed, glyphIndex, 'aParams');
    assert.equal(Math.round(params[0]), RENDER_KIND.GLYPH);
    assert.equal(Math.round(params[3]), 0, 'no shadow/box flag on the base glyph instance');
    closeArray(packedSlot(packed, glyphIndex, 'aColor'), [1, 1, 1, 0.5], 1e-6, 'base glyph fill color');
  }
});

test('multi text-shadow keeps every CSS layer on each base glyph without extra glyph copies (plain style)', () => {
  function build(styleExtra, textShadow) {
    const textNode = makeText('GO', 72);
    const root = makeEl('div', { nodeId: 71, children: [textNode] });
    return buildRenderPlan({
      root,
      styleOf: (node) => (node === textNode
        ? { color: [1, 1, 1, 1], opacity: 1 }
        : {
          color: [1, 1, 1, 1],
          opacity: 1,
          backgroundColor: [0, 0, 0, 1],
          textShadow,
          ...styleExtra,
        }),
      layoutOf: (node) => (node === textNode
        ? { x: 10, y: 20, width: 60, height: 40 }
        : { x: 0, y: 0, width: 200, height: 100 }),
      textRunsProvider: () => ({
        runs: [{
          text: 'GO',
          rect: [10, 20, 60, 40],
          glyphCount: 2,
          glyphs: [
            { rect: [10, 20, 30, 40], uvs: [0, 0, 0.5, 1], textureRef: 0 },
            { rect: [40, 20, 30, 40], uvs: [0.5, 0, 1, 1], textureRef: 0 },
          ],
        }],
      }),
      viewport: VP,
    });
  }

  const orange = [255 / 255, 176 / 255, 58 / 255, 0.8];
  const dark = [0, 0, 0, 0.6];
  const plan = build({}, [
    { x: 0, y: 0, blur: 28, color: orange },
    { x: 0, y: 4, blur: 0, color: dark },
  ]);
  const glyphs = plan.items.filter((item) => item.role === 'glyph');
  assert.equal(glyphs.length, 2, 'no extra base glyph items emitted for shadow layers');
  assert.deepEqual(plan.items.map((item) => item.role), ['background', 'glyph', 'glyph'],
    'background then exactly one base glyph item per glyph: shadow items never paint above/after base text');
  for (const glyph of glyphs) {
    assert.equal(glyph.kind, RENDER_KIND.GLYPH);
    assert.deepEqual(glyph.color, [1, 1, 1, 1], 'base glyph keeps the base text color');
    assert.equal(glyph.textShadow.length, 2, 'one shadow layer entry per CSS layer');
    assert.deepEqual(glyph.textShadow[0], { x: 0, y: 0, blur: 28, color: orange },
      'CSS first layer (wide halo) stays first (painted above later shadow layers, beneath base text)');
    assert.deepEqual(glyph.textShadow[1], { x: 0, y: 4, blur: 0, color: dark },
      'CSS second layer (4px drop) stays second (painted first/bottom)');
    assert.equal(glyph.shadow, undefined);
    assert.equal(glyph.flags, 0);
  }
  // Independent layer arrays per glyph item (no shared mutable aliases).
  assert.notEqual(glyphs[0].textShadow, glyphs[1].textShadow);
  assert.notEqual(glyphs[0].textShadow[0].color, glyphs[1].textShadow[0].color);

  // Opacity scales every layer alpha uniformly and keeps layer ordering.
  const dimmed = build({ opacity: 0.25 }, [
    { x: 0, y: 0, blur: 28, color: orange },
    { x: 0, y: 4, blur: 0, color: dark },
  ]);
  const dimGlyph = dimmed.items.find((item) => item.role === 'glyph');
  assert.ok(dimGlyph);
  closeArray(dimGlyph.textShadow[0].color, [1, 176 / 255, 58 / 255, 0.2], 1e-6, 'halo alpha * opacity');
  closeArray(dimGlyph.textShadow[1].color, [0, 0, 0, 0.15], 1e-6, 'drop alpha * opacity');
});

test('pseudo-element content glyphs carry ordered multi text-shadow layers too', () => {
  const host = makeEl('div', { nodeId: 80 });
  const layers = [
    { x: 0, y: 0, blur: 28, color: [1, 0, 0, 0.8] },
    { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.6] },
  ];
  const plan = buildRenderPlan({
    root: host,
    styleOf: () => ({ bgColor: [0, 0, 0, 0] }),
    layoutOf: () => ({ x: 0, y: 0, width: 120, height: 40 }),
    viewport: VP,
    pseudoElements: [{
      originNode: host,
      pseudo: '::before',
      style: { color: [1, 1, 1, 1], opacity: 0.5, textShadow: layers },
      layoutBox: { x: 0, y: 0, width: 120, height: 40 },
      content: 'A',
      runs: [{
        text: 'A',
        rect: [0, 0, 20, 30],
        glyphCount: 1,
        glyphs: [{ rect: [0, 0, 20, 30], uvs: [0, 0, 1, 1], textureRef: 0 }],
      }],
    }],
  });
  const pseudoGlyphs = plan.items.filter((item) => item.role === 'glyph' && item.pseudo === '::before');
  assert.equal(pseudoGlyphs.length, 1);
  assert.equal(pseudoGlyphs[0].textShadow.length, 2);
  assert.deepEqual(pseudoGlyphs[0].textShadow[0], { x: 0, y: 0, blur: 28, color: [1, 0, 0, 0.4] });
  assert.deepEqual(pseudoGlyphs[0].textShadow[1], { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.3] });
});
