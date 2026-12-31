import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  INSTANCE_ATTRIBS,
  INSTANCE_STRIDE_FLOATS,
  writeInstance,
  NODE_FLAGS,
} from '../../src/air-contracts/index.mjs';
import {
  createStyleRecord,
  writeStyleDefaults,
  writeStyleF32,
  writeStyleU32,
  BORDER_STYLE,
  DISPLAY,
  OVERFLOW,
  STYLE_U32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  INSTANCE_FLAGS,
  AIR_RUNTIME_GLYPHS_UNAVAILABLE,
  buildRenderPlan,
  createGradientTableBuilder,
  packRenderPlan,
  renderPlanItemToInstanceFields,
  normalizeStyle,
  normalizeRect,
  normalizeColor4,
  normalizeViewport,
  parseFontFamilyName,
  resolveFontFamilyName,
} from './oracle/render-plan-oracle.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) close(actual[i], expected[i], eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
}

function fieldOffset(name) {
  const attrib = INSTANCE_ATTRIBS.find((a) => a.name === name);
  assert.ok(attrib, `missing attrib ${name}`);
  return attrib.offsetFloats;
}

function slotOf(buffer, index, name) {
  const base = index * INSTANCE_STRIDE_FLOATS + fieldOffset(name);
  return Array.from(buffer.slice(base, base + 4));
}

function makeBasicScene() {
  const textNode = { nodeType: 3, nodeId: 10, textContent: 'Hi' };
  const a = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
  const b = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [a, b] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [a, { x: 10, y: 10, width: 40, height: 20 }],
    [b, { x: 10, y: 40, width: 40, height: 20 }],
    [textNode, { x: 12, y: 12, width: 20, height: 16 }],
  ]);
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1], radius: [4, 3, 2, 1], borderWidth: 2, borderColor: [0, 1, 0, 1] }],
    [a, { bgColor: [0, 0, 1, 1], color: [1, 1, 0, 1] }],
    [b, { bgColor: [0, 0.5, 0, 1] }],
  ]);
  const styleOf = (node) => styles.get(node) || null;
  const layoutOf = (node) => rects.get(node) || null;
  const textRunsProvider = (node) => {
    if (node.nodeType !== 3) return null;
    return {
      runs: [{
        text: 'Hi',
        rect: [12, 12, 20, 16],
        glyphs: [
          { rect: [12, 12, 10, 16], uvs: [0, 0, 0.5, 1], textureRef: 3 },
          { rect: [22, 12, 10, 16], uvs: [0.5, 0, 1, 1], textureRef: 3 },
        ],
      }],
    };
  };
  return { root, styleOf, layoutOf, textRunsProvider, nodes: { root, a, b, textNode } };
}

test('buildRenderPlan emits items in DOM paint order: own background/border, child subtrees, text glyphs', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120 },
  });
  assert.deepEqual(plan.items.map((i) => i.kind), [
    RENDER_KIND.BOX, RENDER_KIND.BOX, RENDER_KIND.GLYPH, RENDER_KIND.GLYPH, RENDER_KIND.BOX,
  ]);
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1, 2, 10, 10, 3]);
  assert.deepEqual(plan.items.map((i) => i.role), ['background', 'background', 'glyph', 'glyph', 'background']);
  assert.equal(plan.itemCount, 5);

  const rootBox = plan.items[0];
  assert.deepEqual(rootBox.rect, [0, 0, 100, 80]);
  assert.deepEqual(rootBox.radius, [4, 3, 2, 1]);
  assert.deepEqual(rootBox.color, [1, 0, 0, 1]);
  assert.deepEqual(rootBox.borderColor, [0, 1, 0, 1]);
  assert.equal(rootBox.borderWidth, 2);
  assert.deepEqual(rootBox.matrix, [1, 0, 0, 1, 0, 0]);
  assert.equal(rootBox.clipRect, null);
  assert.equal(rootBox.textureRef, null);
  assert.equal(rootBox.glyphUvs, null);
  assert.equal(rootBox.auxHandle, -1);
  assert.deepEqual(rootBox.extra, [2, 0, 0, 0], 'BOX aExtra slot is [borderWidth, 0, 0, 0]');

  assert.equal(plan.boxes.length, 3);
  assert.deepEqual(plan.boxes.map((b) => [b.nodeId, b.itemIndex, b.role]), [[1, 0, 'background'], [2, 1, 'background'], [3, 4, 'background']]);
  assert.equal(plan.boxes[0].borderWidth, 2);

  const glyph0 = plan.items[2];
  assert.deepEqual(glyph0.rect, [12, 12, 10, 16]);
  assert.deepEqual(glyph0.color, [1, 1, 0, 1]);
  assert.deepEqual(glyph0.glyphUvs, [0, 0, 0.5, 1]);
  assert.equal(glyph0.textureRef, 3);
  assert.equal(glyph0.texOrAtlasPage, 3);
  assert.equal(glyph0.role, 'glyph');
  assert.deepEqual(glyph0.extra, [0, 0, 0, 0], 'texture-kind aExtra slots stay unused zeros');
  assert.equal(glyph0.fontSize, 16, 'glyph font size is carried as logical metadata');
  assert.equal(glyph0.letterSpacing, 0);
  assert.equal(plan.items[3].textureRef, 3);

  assert.equal(plan.textRuns.length, 1);
  assert.deepEqual(plan.textRuns[0], {
    text: 'Hi',
    rect: [12, 12, 20, 16],
    glyphCount: 2,
    source: 'air',
    instanceIndex: 2,
  });
  assert.deepEqual(plan.texturePages, [0, 3]);
  assert.equal(plan.images.length, 0);
});

test('buildRenderPlan converts layout coords to screen logical pixels using viewport scroll offsets', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120, scrollX: 5, scrollY: 7, dpr: 2 },
  });
  assert.deepEqual(plan.items[0].rect, [-5, -7, 100, 80]);
  assert.deepEqual(plan.items[1].rect, [5, 3, 40, 20]);
  assert.deepEqual(plan.items[2].rect, [7, 5, 10, 16]);
  assert.deepEqual(plan.textRuns[0].rect, [7, 5, 20, 16]);
  assert.deepEqual(plan.viewport, { width: 200, height: 120, scrollX: 5, scrollY: 7, dpr: 2 });
});

test('buildRenderPlan resolves shadow/transform/gradient side-table handles (array, Map, function, inline)', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const styleOf = () => ({
    gradRef: 2,
    transformRef: 1,
    shadowRef: 0,
    bgColor: [0, 0, 0, 0],
  });
  const layoutOf = () => ({ x: 0, y: 0, width: 100, height: 50 });
  const sideTables = {
    gradient: [null, null, { kind: 'radial', stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]], radius: 12 }],
    transform: [null, [1, 0, 0, 1, 5, 6]],
    shadow: [{ x: 1, y: 2, blur: 4, spread: 3, color: [0, 0, 0, 0.5] }],
  };
  const plan = buildRenderPlan({ root: node, styleOf, layoutOf, sideTables, viewport: { width: 200, height: 200 } });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    [RENDER_KIND.BOX, 'shadow'],
    [RENDER_KIND.RADIAL_GRAD, 'gradient'],
  ]);
  const shadow = plan.items[0];
  assert.deepEqual(shadow.rect, [0, 0, 100, 50], 'shadow keeps the unexpanded element rect');
  assert.deepEqual(shadow.color, [0, 0, 0, 0.5]);
  assert.equal(shadow.auxHandle, 0);
  assert.equal(shadow.flags, INSTANCE_FLAGS.OUTER_SHADOW, 'outer shadow is flagged for the shader shadow branch');
  assert.deepEqual(shadow.shadow, { x: 1, y: 2, blur: 4, spread: 3, color: [0, 0, 0, 0.5] });
  assert.deepEqual(shadow.extra, [4, 3, 1, 2], 'shadow aExtra = [blur, spread, offsetX, offsetY]');
  assert.deepEqual(shadow.matrix, [1, 0, 0, 1, 5, 6]);
  assert.equal(plan.boxes.length, 0, 'shadow boxes are not element boxes');

  const grad = plan.items[1];
  assert.equal(grad.auxHandle, 2);
  assert.deepEqual(grad.color, [1, 0, 0, 1]);
  assert.equal(grad.gradient.kind, 'radial');
  assert.equal(grad.gradient.stops.length, 2);
  assert.deepEqual(grad.extra, [12, 12, 0, 0], 'explicit radius 12 yields radial aExtra = [rx, ry, centerX, centerY]');
  assert.deepEqual(grad.uvRect, [0, 2, 0, 0], 'radial aUVRect carries [stopBase, stopCount, 0, 0]');
  assert.deepEqual(grad.matrix, [1, 0, 0, 1, 5, 6]);
  assert.equal(plan.gradTable.stopCount, 2);
  assert.deepEqual(Array.from(plan.gradTable.data.slice(0, 16)), [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);

  const mapTables = {
    gradient: new Map([[4, { kind: 'linear', stops: [[0, [0, 1, 0, 1]]], angle: 90 }]]),
    transform: (handle) => (handle === 9 ? [2, 0, 0, 2, 1, 2] : null),
    shadow: { 3: { x: -1, y: -2, blur: 2, spread: 0, color: [0, 0, 0, 0.25] } },
  };
  const plan2 = buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 4, transformRef: 9, shadowRef: 3 }),
    layoutOf,
    sideTables: mapTables,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(plan2.items.map((i) => i.kind), [RENDER_KIND.BOX, RENDER_KIND.LINEAR_GRAD]);
  assert.equal(plan2.items[0].auxHandle, 3);
  assert.equal(plan2.items[1].auxHandle, 4);
  assert.deepEqual(plan2.items[1].matrix, [2, 0, 0, 2, 1, 2]);
  assert.deepEqual(plan2.items[1].extra, [90, 0, 1, 0], 'linear gradient aExtra = [angleDeg, stopBase, stopCount, borderWidth]');

  const inlinePlan = buildRenderPlan({
    root: node,
    styleOf: () => ({
      shadow: { x: 0, y: 4, blur: 8, spread: 1, color: [0, 0, 0, 0.4] },
      gradient: { kind: 'linear', stops: [[0, [1, 1, 1, 1]], [1, [0, 0, 0, 1]]] },
      transform: [1, 0, 0.5, 1, 0, 0],
    }),
    layoutOf,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(inlinePlan.items.map((i) => i.kind), [RENDER_KIND.BOX, RENDER_KIND.LINEAR_GRAD]);
  assert.equal(inlinePlan.items[0].auxHandle, -1);
  assert.equal(inlinePlan.items[1].auxHandle, -1);
  assert.deepEqual(inlinePlan.items[1].extra, [180, 0, 2, 0], 'linear gradient without angle defaults to CSS 180deg');
  assert.deepEqual(inlinePlan.items[1].matrix, [1, 0, 0.5, 1, 0, 0]);

  const noTablePlan = buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 5, transformRef: 2, shadowRef: 1, bgColor: [0.2, 0.3, 0.4, 1] }),
    layoutOf,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(noTablePlan.items.map((i) => i.kind), [RENDER_KIND.BOX]);
  assert.deepEqual(noTablePlan.items[0].matrix, [1, 0, 0, 1, 0, 0]);
});

test('buildRenderPlan orders children by zIndex: negative ascending, zero in tree order, positive ascending (stable)', () => {
  const mk = (id, z) => ({ nodeId: id, tagName: 'DIV', childNodes: [], __z: z });
  const children = [mk(10, 2), mk(11, -1), mk(12, 0), mk(13, 2), mk(14, 1), mk(15, -3), mk(16, undefined)];
  const root = { nodeId: 1, tagName: 'DIV', childNodes: children };
  const styleOf = (n) => (n === root ? {} : { bgColor: [0.1, 0.1, 0.1, 1], zIndex: n.__z === undefined ? 0 : n.__z });
  const layoutOf = (n) => ({ x: 0, y: 0, width: 10, height: 10 });
  const plan = buildRenderPlan({ root, styleOf, layoutOf, viewport: { width: 50, height: 50 } });
  // root has no background; children sorted: -3 (15), -1 (11), 0 (12, 16 in tree order), 1 (14), 2 (10, 13 in tree order)
  assert.deepEqual(plan.items.map((i) => i.nodeId), [15, 11, 12, 16, 14, 10, 13]);
});

test('buildRenderPlan clips overflow-hidden descendants to the padding box and culls fully clipped items', () => {
  const grandKept = { nodeId: 21, tagName: 'DIV', childNodes: [] };
  const grandCulled = { nodeId: 22, tagName: 'DIV', childNodes: [] };
  const inside = { nodeId: 11, tagName: 'DIV', childNodes: [grandKept, grandCulled] };
  const partial = { nodeId: 12, tagName: 'DIV', childNodes: [] };
  const outside = { nodeId: 13, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [inside, partial, outside] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [inside, { x: 10, y: 10, width: 20, height: 20 }],
    [grandKept, { x: 25, y: 10, width: 15, height: 10 }],
    [grandCulled, { x: 30, y: 12, width: 10, height: 10 }],
    [partial, { x: 90, y: 10, width: 40, height: 20 }],
    [outside, { x: 120, y: 10, width: 20, height: 20 }],
  ]);
  const styles = new Map([
    [root, { overflowX: OVERFLOW.HIDDEN, bgColor: [0, 0, 0, 1] }],
    [inside, { bgColor: [1, 0, 0, 1], overflowX: OVERFLOW.SCROLL, borderWidth: 2, borderColor: [0, 0, 1, 1] }],
    [grandKept, { bgColor: [0, 1, 0, 1] }],
    [grandCulled, { bgColor: [0, 1, 0, 1] }],
    [partial, { bgColor: [0, 0, 1, 1] }],
    [outside, { bgColor: [0, 0, 1, 1] }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1, 11, 21, 12]);
  assert.equal(plan.items[0].clipRect, null, 'root owns parent (unclipped) region');
  assert.deepEqual(plan.items[1].clipRect, [0, 0, 100, 100], 'inside is clipped by root overflow');
  assert.deepEqual(plan.items[2].clipRect, [12, 12, 16, 16], 'grandchild clipped to inside padding box (border inset)');
  assert.deepEqual(plan.items[3].clipRect, [0, 0, 100, 100]);
  assert.deepEqual(plan.items[3].rect, [90, 10, 40, 20], 'partial overflow keeps full rect with clip');

  const scrolled = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    viewport: { width: 100, height: 100, scrollX: 4, scrollY: 6 },
  });
  assert.deepEqual(scrolled.items[2].clipRect, [8, 6, 16, 16]);
  assert.deepEqual(scrolled.items[2].rect, [21, 4, 15, 10]);
});

test('buildRenderPlan normalizes fontGlyphsOf array output and skips text nodes without a provider', () => {
  const textNode = { nodeType: 3, nodeId: 30, textContent: 'OK' };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
  const styleOf = (n) => (n === root ? { color: [0.5, 0.5, 0.5, 1], opacity: 0.5 } : null);
  const layoutOf = (n) => (n === root ? { x: 0, y: 0, width: 50, height: 30 } : null);
  const fontGlyphsOf = (node) => {
    if (node !== textNode) return null;
    return [
      { rect: [2, 3, 8, 10], uvs: [0, 0, 0.25, 0.5], page: 1 },
      { rect: [10, 3, 8, 10], uvs: [0.25, 0, 0.5, 0.5], page: 1 },
    ];
  };
  const plan = buildRenderPlan({ root, styleOf, layoutOf, fontGlyphsOf, viewport: { width: 100, height: 100 } });
  assert.equal(plan.items.length, 2);
  assert.deepEqual(plan.items.map((i) => i.kind), [RENDER_KIND.GLYPH, RENDER_KIND.GLYPH]);
  assert.equal(plan.textRuns.length, 1);
  assert.equal(plan.textRuns[0].text, 'OK');
  assert.deepEqual(plan.textRuns[0].rect, [2, 3, 16, 10]);
  assert.equal(plan.textRuns[0].glyphCount, 2);
  assert.equal(plan.textRuns[0].source, 'air');
  assert.equal(plan.textRuns[0].instanceIndex, 0);
  assert.deepEqual(plan.items[0].color, [0.5, 0.5, 0.5, 0.5], 'text color inherits parent with accumulated opacity');
  assert.deepEqual(plan.items[0].glyphUvs, [0, 0, 0.25, 0.5]);
  assert.equal(plan.items[0].textureRef, 1);

  const noProvider = buildRenderPlan({ root, styleOf, layoutOf, viewport: { width: 100, height: 100 } });
  assert.equal(noProvider.items.length, 0, 'no provider -> text nodes emit nothing');
  assert.equal(noProvider.textRuns.length, 0);
});

test('buildRenderPlan emits texture quads and image records for IMG nodes and background images', () => {
  const img = { nodeId: 5, tagName: 'IMG', flags: NODE_FLAGS.IS_IMAGE, attributes: new Map([['src', 'hero.png']]), childNodes: [] };
  const bgDiv = { nodeId: 6, tagName: 'DIV', childNodes: [] };
  const missing = { nodeId: 7, tagName: 'IMG', attributes: { src: 'missing.png' }, childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [img, bgDiv, missing] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [img, { x: 0, y: 0, width: 32, height: 32 }],
    [bgDiv, { x: 0, y: 40, width: 50, height: 30 }],
    [missing, { x: 0, y: 80, width: 10, height: 10 }],
  ]);
  const styles = new Map([
    [root, {}],
    [img, {}],
    [bgDiv, { bgImageResId: 'bg.png', borderWidth: 1, borderColor: [0.5, 0.5, 0.5, 1] }],
    [missing, {}],
  ]);
  const resourceMap = {
    'hero.png': { page: 2, uv: [0, 0, 1, 1], width: 32, height: 32 },
    'bg.png': { textureRef: 4, uvRect: [0, 0, 0.5, 0.5] },
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    resourceMap,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.nodeId]), [
    [RENDER_KIND.TEXTURE_QUAD, 'image', 5],
    [RENDER_KIND.TEXTURE_QUAD, 'background-image', 6],
    [RENDER_KIND.BOX, 'border', 6],
  ]);
  const imgItem = plan.items[0];
  assert.deepEqual(imgItem.rect, [0, 0, 32, 32]);
  assert.equal(imgItem.textureRef, 2);
  assert.equal(imgItem.texOrAtlasPage, 2);
  assert.deepEqual(imgItem.uvRect, [0, 0, 1, 1]);
  assert.deepEqual(imgItem.color, [1, 1, 1, 1]);
  const bgItem = plan.items[1];
  assert.equal(bgItem.textureRef, 4);
  assert.equal(bgItem.texOrAtlasPage, 4);
  assert.deepEqual(bgItem.uvRect, [0, 0, 0.5, 0.5]);
  assert.equal(plan.items[2].borderWidth, 1);
  assert.equal(plan.boxes.length, 1);
  assert.equal(plan.boxes[0].role, 'border');
  assert.equal(plan.images.length, 2);
  assert.deepEqual(plan.images.map((i) => [i.nodeId, i.itemIndex, i.resourceId]), [[5, 0, 'hero.png'], [6, 1, 'bg.png']]);
  assert.deepEqual(plan.texturePages, [0, 2, 4]);
});

test('buildRenderPlan reads style contract records and honors display/visibility semantics', () => {
  const rec = { bgColor: [0.25, 0.5, 0.75, 1], radius: [3, 0, 0, 0], borderStyle: BORDER_STYLE.SOLID, borderWidths: [1.5, 0, 0, 0] };
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const inheritedChild = { nodeId: 4, tagName: 'DIV', childNodes: [] };
  const hiddenChild = { nodeId: 3, tagName: 'DIV', childNodes: [child, inheritedChild] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [hiddenChild] };
  const styleOf = (n) => {
    if (n === root) return rec;
    if (n === hiddenChild) {
      return { visibility: 'hidden' };
    }
    if (n === child) return { bgColor: [0, 1, 0, 1], visibility: 'visible' };
    return { bgColor: [1, 1, 0, 1] };
  };
  const layoutOf = () => ({ x: 0, y: 0, width: 20, height: 20 });
  const plan = buildRenderPlan({ root, styleOf, layoutOf, viewport: { width: 50, height: 50 } });
  assert.deepEqual(plan.items.map((i) => i.nodeId), [1, 2], 'visibility hidden hides own box; explicit visible descendant reappears while plain descendants inherit hidden');
  closeArray(plan.items[0].color, [0.25, 0.5, 0.75, 1]);
  closeArray(plan.items[0].radius, [3, 0, 0, 0]);
  close(plan.items[0].borderWidth, 1.5);
  assert.equal(plan.items[0].borderStyle, undefined);
  assert.deepEqual(plan.items[0].borderColor, [0, 0, 0, 1]);

  const noneRec = { display: DISPLAY.NONE, bgColor: [1, 0, 0, 1] };
  const hiddenRoot = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const nonePlan = buildRenderPlan({
    root: hiddenRoot,
    styleOf: (n) => (n === hiddenRoot ? noneRec : { bgColor: [1, 0, 0, 1] }),
    layoutOf,
    viewport: { width: 50, height: 50 },
  });
  assert.equal(nonePlan.items.length, 0, 'display:none removes whole subtree');

  const norm = normalizeStyle(null);
  assert.deepEqual(norm.bgColor, [0, 0, 0, 0]);
  assert.deepEqual(norm.color, [0, 0, 0, 1]);
  assert.equal(norm.opacity, 1);
  assert.equal(norm.display, DISPLAY.BLOCK);
  assert.equal(norm.overflowX, OVERFLOW.VISIBLE);
  assert.equal(norm.fontSize, 16);

  assert.throws(() => normalizeStyle(createStyleRecord()), (err) => Boolean(err && err.code === 'V1_RECORD_UNSUPPORTED'), 'bare 80-word v1 record without v2 context fails closed');
  assert.deepEqual(normalizeStyle(null).radius, [0, 0, 0, 0]);
});

test('buildRenderPlan applies accumulated opacity and emits border box after gradient background', () => {
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const styles = new Map([
    [root, { opacity: 0.5, gradRef: 0, borderWidth: 2, borderColor: [0, 0, 1, 1], bgColor: [1, 0, 0, 1] }],
    [child, { opacity: 0.5, bgColor: [1, 1, 1, 1] }],
  ]);
  const sideTables = {
    gradient: [{ kind: 'linear', stops: [[0, [1, 0, 0, 1]], [1, [0, 1, 0, 1]]] }],
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: () => ({ x: 0, y: 0, width: 30, height: 30 }),
    sideTables,
    viewport: { width: 100, height: 100 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role, i.nodeId]), [
    [RENDER_KIND.LINEAR_GRAD, 'gradient', 1],
    [RENDER_KIND.BOX, 'border', 1],
    [RENDER_KIND.BOX, 'background', 2],
  ]);
  close(plan.items[0].color[3], 0.5, 1e-6, 'gradient color alpha scaled by opacity');
  close(plan.items[1].borderColor[3], 0.5, 1e-6, 'border alpha scaled by opacity');
  close(plan.items[2].color[3], 0.25, 1e-6, 'child opacity accumulates with parent opacity');
  assert.equal(plan.boxes.length, 2);
  assert.deepEqual(plan.boxes.map((b) => b.role), ['border', 'background']);
});

test('packRenderPlan aligns every item to 40-float instances at contract attribute offsets', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120 },
  });
  const packed = packRenderPlan(plan);
  assert.ok(packed.buffer instanceof Float32Array);
  assert.equal(packed.instanceCount, plan.items.length);
  assert.equal(packed.strideFloats, INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.buffer.length, plan.items.length * INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.byteLength, packed.buffer.length * 4);

  const buf = packed.buffer;
  const base0 = 0;
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aPosSize'), base0 + fieldOffset('aPosSize') + 4)), [0, 0, 100, 80]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aMatLoc1'), base0 + fieldOffset('aMatLoc1') + 4)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aMatLoc2'), base0 + fieldOffset('aMatLoc2') + 4)), [0, 0, 0, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aRadius'), base0 + fieldOffset('aRadius') + 4)), [4, 3, 2, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aColor'), base0 + fieldOffset('aColor') + 4)), [1, 0, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aParams'), base0 + fieldOffset('aParams') + 4)), [RENDER_KIND.BOX, 0, -1, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aExtra'), base0 + fieldOffset('aExtra') + 4)), [2, 0, 0, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aBorderColor'), base0 + fieldOffset('aBorderColor') + 4)), [0, 1, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aClipRect'), base0 + fieldOffset('aClipRect') + 4)), [0, 0, -1, 0]);
  assert.deepEqual(Array.from(buf.slice(base0 + fieldOffset('aUVRect'), base0 + fieldOffset('aUVRect') + 4)), [0, 0, 1, 1]);

  const glyphIdx = 2;
  const gBase = glyphIdx * INSTANCE_STRIDE_FLOATS;
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aPosSize'), gBase + fieldOffset('aPosSize') + 4)), [12, 12, 10, 16]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aColor'), gBase + fieldOffset('aColor') + 4)), [1, 1, 0, 1]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aParams'), gBase + fieldOffset('aParams') + 4)), [RENDER_KIND.GLYPH, 3, -1, 0]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aUVRect'), gBase + fieldOffset('aUVRect') + 4)), [0, 0, 0.5, 1]);
  assert.deepEqual(Array.from(buf.slice(gBase + fieldOffset('aExtra'), gBase + fieldOffset('aExtra') + 4)), [0, 0, 0, 0]);

  for (let i = 0; i < plan.items.length; i++) {
    const ref = new Float32Array(INSTANCE_STRIDE_FLOATS);
    writeInstance(ref, 0, renderPlanItemToInstanceFields(plan.items[i]));
    for (let k = 0; k < INSTANCE_STRIDE_FLOATS; k++) {
      close(buf[i * INSTANCE_STRIDE_FLOATS + k], ref[k], 0, `instance ${i} float ${k}`);
    }
  }
});

test('packRenderPlan honors custom writeInstance, reuses target buffers, and rejects undersized targets', () => {
  const scene = makeBasicScene();
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    textRunsProvider: scene.textRunsProvider,
    viewport: { width: 200, height: 120 },
  });
  const calls = [];
  const packed = packRenderPlan(plan, {
    writeInstance: (target, index, fields) => {
      calls.push({ index, fields });
      writeInstance(target, index, fields);
      return target;
    },
  });
  assert.equal(calls.length, 5);
  assert.equal(calls[0].index, 0);
  assert.equal(calls[2].fields.aParams[0], RENDER_KIND.GLYPH);
  assert.deepEqual(calls[2].fields.aUVRect, [0, 0, 0.5, 1]);
  assert.equal(packed.instanceCount, 5);

  const target = new Float32Array(5 * INSTANCE_STRIDE_FLOATS);
  const reused = packRenderPlan(plan, { target });
  assert.equal(reused.buffer, target);
  assert.equal(reused.instanceCount, 5);

  assert.throws(() => packRenderPlan(plan, { target: new Float32Array(10) }), RangeError);

  const empty = packRenderPlan({ items: [] });
  assert.equal(empty.instanceCount, 0);
  assert.equal(empty.buffer.length, 0);
  assert.equal(empty.byteLength, 0);
});

test('buildRenderPlan hides visibility:hidden text and only records runs that emitted visible glyphs', () => {
  const makeScene = () => {
    const textNode = { nodeType: 3, nodeId: 30, textContent: 'Hi' };
    const hidden = { nodeId: 2, tagName: 'DIV', childNodes: [textNode] };
    const root = { nodeId: 1, tagName: 'DIV', childNodes: [hidden] };
    const rects = new Map([
      [root, { x: 0, y: 0, width: 100, height: 100 }],
      [hidden, { x: 0, y: 0, width: 100, height: 50 }],
      [textNode, { x: 2, y: 2, width: 20, height: 16 }],
    ]);
    const provider = () => ({
      runs: [{
        text: 'Hi',
        rect: [2, 2, 20, 16],
        glyphs: [{ rect: [2, 2, 10, 16], uvs: [0, 0, 0.5, 1], textureRef: 1 }],
      }],
    });
    const build = (hiddenStyle, textStyle) => buildRenderPlan({
      root,
      styleOf: (n) => {
        if (n === root) return { bgColor: [0, 0, 0, 1] };
        if (n === hidden) return hiddenStyle;
        if (n === textNode) return textStyle === undefined ? null : textStyle;
        return null;
      },
      layoutOf: (n) => rects.get(n) || null,
      textRunsProvider: provider,
      viewport: { width: 100, height: 100 },
    });
    return { textNode, build };
  };

  const scene = makeScene();
  const inheritedHidden = scene.build({ visibility: 'hidden' }, undefined);
  assert.deepEqual(inheritedHidden.items.map((i) => i.nodeId), [1], 'hidden ancestor suppresses text with no own style');
  assert.equal(inheritedHidden.textRuns.length, 0, 'no text run is recorded when the text is hidden');

  const ownHidden = scene.build({}, { visibility: 'hidden' });
  assert.deepEqual(ownHidden.items.map((i) => i.nodeId), [1], 'hidden text emits no glyph even when provider returns glyphs');
  assert.equal(ownHidden.textRuns.length, 0);
  assert.equal(ownHidden.items.some((i) => i.kind === RENDER_KIND.GLYPH), false);

  const ownVisible = scene.build({ visibility: 'hidden' }, { visibility: 'visible', color: [1, 0, 0, 1] });
  const glyphs = ownVisible.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 1, 'explicit visibility:visible text under a hidden ancestor reappears');
  assert.deepEqual(glyphs[0].color, [1, 0, 0, 1]);
  assert.equal(ownVisible.textRuns.length, 1);
  assert.equal(ownVisible.textRuns[0].instanceIndex, ownVisible.items.indexOf(glyphs[0]));

  const recordHidden = scene.build({ visibility: 'hidden' }, undefined);
  assert.deepEqual(recordHidden.items.map((i) => i.nodeId), [1], 'computed StyleRecord hidden suppresses inherited text too');
  assert.equal(recordHidden.textRuns.length, 0);

  const txt = { nodeType: 3, nodeId: 31, textContent: 'ab' };
  const box = { nodeId: 1, tagName: 'DIV', childNodes: [txt] };
  const culled = buildRenderPlan({
    root: box,
    styleOf: (n) => (n === box ? { overflowX: 'hidden', overflowY: 'hidden' } : {}),
    layoutOf: (n) => (n === box ? { x: 0, y: 0, width: 100, height: 100 } : { x: 0, y: 0, width: 100, height: 16 }),
    textRunsProvider: () => ({
      runs: [{
        text: 'ab',
        rect: [0, 0, 100, 16],
        glyphs: [{ rect: [500, 500, 8, 8], uvs: [0, 0, 1, 1], textureRef: 1 }],
      }],
    }),
    viewport: { width: 100, height: 100 },
  });
  assert.equal(culled.items.some((i) => i.kind === RENDER_KIND.GLYPH), false);
  assert.equal(culled.textRuns.length, 0, 'a run whose glyphs are all culled is not recorded with instanceIndex -1');
});

test('buildRenderPlan normalizes gradient stops with null/omitted positions by CSS even distribution', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const layoutOf = () => ({ x: 0, y: 0, width: 100, height: 50 });
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const green = { r: 0, g: 1, b: 0, a: 1 };
  const makePlan = (grad) => buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 0 }),
    layoutOf,
    sideTables: { gradients: [grad] },
    viewport: { width: 100, height: 100 },
  });

  const twoNull = makePlan({
    type: 'linear',
    angle: 90,
    stops: [{ color: red, position: null }, { color: blue, position: null }],
  });
  assert.equal(twoNull.items.length, 1);
  assert.equal(twoNull.items[0].kind, RENDER_KIND.LINEAR_GRAD);
  assert.deepEqual(twoNull.items[0].gradient.stops.map((s) => s.offset), [0, 1], 'linear-gradient(90deg, red, blue) -> [0, 1]');
  closeArray(twoNull.items[0].gradient.stops[0].color, [1, 0, 0, 1]);
  closeArray(twoNull.items[0].gradient.stops[1].color, [0, 0, 1, 1]);
  assert.deepEqual(twoNull.items[0].extra, [90, 0, 2, 0], 'M513 linear gradient encodes [angleDeg, stopBase, stopCount, borderWidth]');
  assert.equal(twoNull.gradTable.stopCount, 2);
  assert.deepEqual(Array.from(twoNull.gradTable.data.slice(0, 16)), [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);

  const mixed = makePlan({
    type: 'linear',
    angle: 90,
    stops: [
      { color: red, position: null },
      { color: green, position: 0.25 },
      { color: blue, position: null },
      { color: red, position: null },
      { color: blue, position: 0.75 },
      { color: green, position: null },
    ],
  });
  const offsets = mixed.items[0].gradient.stops.map((s) => s.offset);
  close(offsets[0], 0);
  close(offsets[1], 0.25);
  close(offsets[2], 0.25 + 0.5 / 3);
  close(offsets[3], 0.25 + 1.0 / 3);
  close(offsets[4], 0.75);
  close(offsets[5], 1);

  const clamped = makePlan({
    type: 'linear',
    stops: [
      { color: red, position: 0.5 },
      { color: green, position: 0.2 },
      { color: blue, position: 0.8 },
      { color: red, offset: null },
    ],
  });
  assert.deepEqual(clamped.items[0].gradient.stops.map((s) => s.offset), [0.5, 0.5, 0.8, 1], 'positions clamp non-decreasing');

  const single = makePlan({ type: 'linear', stops: [{ color: red, position: null }] });
  assert.deepEqual(single.items[0].gradient.stops.map((s) => s.offset), [0]);

  const undefinedPos = makePlan({ kind: 'radial', radius: 8, stops: [{ color: red }, { color: blue }] });
  assert.deepEqual(undefinedPos.items[0].gradient.stops.map((s) => s.offset), [0, 1]);
  assert.equal(undefinedPos.items[0].kind, RENDER_KIND.RADIAL_GRAD);
});

test('buildRenderPlan unwraps grouped shadow side-table entries and emits every shadow layer', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const layoutOf = () => ({ x: 0, y: 0, width: 100, height: 50 });
  const sideTables = {
    shadows: [{
      boxShadow: [
        { offsetX: 2, offsetY: 3, blur: 4, spread: 1, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false },
        { offsetX: -1, offsetY: -2, blur: 6, spread: 0, color: { r: 1, g: 0, b: 0, a: 0.25 }, inset: false },
      ],
      textShadow: [],
    }],
  };
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => ({ shadowRef: 0 }),
    layoutOf,
    sideTables,
    viewport: { width: 200, height: 200 },
  });
  const shadows = plan.items.filter((i) => i.role === 'shadow');
  assert.equal(shadows.length, 2, 'multi-layer box-shadow emits one shadow box per layer');
  assert.deepEqual(shadows[0].rect, [0, 0, 100, 50], 'shadow items use the unexpanded element rect');
  assert.deepEqual(shadows[0].color, [0, 0, 0, 0.5]);
  assert.deepEqual(shadows[0].shadow, { x: 2, y: 3, blur: 4, spread: 1, color: [0, 0, 0, 0.5] });
  assert.deepEqual(shadows[0].extra, [4, 1, 2, 3], 'uses offsetX/offsetY/blur/spread from boxShadow[0]');
  assert.equal(shadows[0].flags, INSTANCE_FLAGS.OUTER_SHADOW);
  assert.deepEqual(shadows[1].rect, [0, 0, 100, 50]);
  assert.deepEqual(shadows[1].shadow, { x: -1, y: -2, blur: 6, spread: 0, color: [1, 0, 0, 0.25] });
  assert.deepEqual(shadows[1].extra, [6, 0, -1, -2]);
  assert.equal(shadows[1].flags, INSTANCE_FLAGS.OUTER_SHADOW);

  const textOnly = buildRenderPlan({
    root: node,
    styleOf: () => ({ shadowRef: 0 }),
    layoutOf,
    sideTables: {
      shadows: [{
        boxShadow: [],
        textShadow: [{ offsetX: 1, offsetY: 2, blur: 0, spread: 0, color: [0, 0, 1, 0.75], inset: false }],
      }],
    },
    viewport: { width: 200, height: 200 },
  });
  // M992: a textShadow-only grouped entry must NOT leak into box-shadow quads;
  // text-shadow paints via the glyph halo (textShadowRef), never as element shadow boxes.
  assert.equal(textOnly.items.filter((i) => i.role === 'shadow').length, 0, 'textShadow-only group paints no box-shadow quads (M992)');
  assert.equal(textOnly.items.length, 0, 'textShadow-only group emits no shadow items at all');
});

test('buildRenderPlan culls IMG texture quads outside an overflow-hidden clip and resolves side-table bg images', () => {
  const img = { nodeId: 5, tagName: 'IMG', attributes: new Map([['src', 'far.png']]), childNodes: [] };
  const inside = { nodeId: 2, tagName: 'DIV', childNodes: [img] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [inside] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 50, height: 50 }],
    [inside, { x: 0, y: 0, width: 50, height: 50 }],
    [img, { x: 500, y: 500, width: 20, height: 20 }],
  ]);
  const styles = new Map([
    [root, { overflowX: 'hidden' }],
    [inside, {}],
    [img, {}],
  ]);
  const clipped = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    resourceMap: { 'far.png': { page: 1, uv: [0, 0, 1, 1] } },
    viewport: { width: 50, height: 50 },
  });
  assert.equal(clipped.items.length, 0, 'IMG fully outside an overflow-hidden ancestor clip emits nothing');
  assert.equal(clipped.images.length, 0);

  const bgNode = { nodeId: 8, tagName: 'DIV', childNodes: [] };
  const bgPlan = buildRenderPlan({
    root: bgNode,
    styleOf: () => ({ bgImageResId: 0 }),
    layoutOf: () => ({ x: 0, y: 0, width: 40, height: 20 }),
    sideTables: { images: ['hero.png'] },
    resourceMap: { 'hero.png': { page: 5, uv: [0, 0, 0.5, 1] } },
    viewport: { width: 100, height: 100 },
  });
  assert.equal(bgPlan.items.length, 1);
  assert.equal(bgPlan.items[0].kind, RENDER_KIND.TEXTURE_QUAD);
  assert.equal(bgPlan.items[0].role, 'background-image');
  assert.equal(bgPlan.items[0].texOrAtlasPage, 5);
  assert.equal(bgPlan.items[0].src, 'hero.png');
  assert.deepEqual(bgPlan.items[0].uvRect, [0, 0, 0.5, 1]);
  assert.equal(bgPlan.images.length, 1);
  assert.equal(bgPlan.images[0].resourceId, 'hero.png');
});

test('packRenderPlan writes M516 shadow and gradient shader slots with a gradTable', () => {
  const a = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const b = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [a, b] };
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 200 }],
    [a, { x: 10, y: 10, width: 100, height: 40 }],
    [b, { x: 10, y: 60, width: 100, height: 40 }],
  ]);
  const styles = new Map([
    [root, {}],
    [a, { shadowRef: 0, gradRef: 0, radius: 6 }],
    [b, { gradRef: 1 }],
  ]);
  const sideTables = {
    shadows: [{
      boxShadow: [
        { offsetX: 2, offsetY: 3, blur: 4, spread: 1, color: { r: 0, g: 0, b: 0, a: 0.5 }, inset: false },
        { offsetX: -1, offsetY: -2, blur: 6, spread: 0, color: { r: 0, g: 0, b: 0, a: 0.25 }, inset: true },
      ],
      textShadow: [],
    }],
    gradients: [
      {
        type: 'linear',
        angle: 90,
        stops: [
          { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
          { color: { r: 0, g: 1, b: 0, a: 1 }, position: 0.5 },
          { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
        ],
      },
      {
        type: 'radial',
        descriptor: 'circle at 25% 75%',
        stops: [
          { color: { r: 1, g: 1, b: 0, a: 1 }, position: 0 },
          { color: { r: 1, g: 0, b: 1, a: 1 }, position: 1 },
        ],
      },
    ],
  };
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables,
    viewport: { width: 200, height: 200 },
  });
  assert.deepEqual(plan.items.map((i) => [i.kind, i.role]), [
    [RENDER_KIND.BOX, 'shadow'],
    [RENDER_KIND.BOX, 'shadow'],
    [RENDER_KIND.LINEAR_GRAD, 'gradient'],
    [RENDER_KIND.RADIAL_GRAD, 'gradient'],
  ]);

  const packed = packRenderPlan(plan);
  assert.equal(packed.gradTable, plan.gradTable, 'packed buffer carries the built gradient table');
  const table = packed.gradTable;
  assert.equal(table.height, 1);
  assert.equal(table.texelsPerStop, 2);
  assert.equal(table.floatsPerStop, 8);
  assert.equal(table.stopCount, 5);
  assert.equal(table.width, 16);
  assert.deepEqual(Array.from(table.data.slice(0, 40)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 1, 0, 1, 0.5, 0, 0, 0,
    0, 0, 1, 1, 1, 0, 0, 0,
    1, 1, 0, 1, 0, 0, 0, 0,
    1, 0, 1, 1, 1, 0, 0, 0,
  ], 'each stop is [r,g,b,a] then [pos,0,0,0] unpremultiplied texels');

  const buf = packed.buffer;
  const slot = (index, name) => {
    const base = index * INSTANCE_STRIDE_FLOATS + fieldOffset(name);
    return Array.from(buf.slice(base, base + 4));
  };

  assert.deepEqual(slot(0, 'aParams'), [RENDER_KIND.BOX, 0, 0, INSTANCE_FLAGS.OUTER_SHADOW]);
  assert.deepEqual(slot(0, 'aPosSize'), [10, 10, 100, 40]);
  assert.deepEqual(slot(0, 'aExtra'), [4, 1, 2, 3], 'outer shadow aExtra = [blur, spread, offsetX, offsetY]');
  assert.deepEqual(slot(0, 'aColor'), [0, 0, 0, 0.5]);
  assert.deepEqual(slot(0, 'aRadius'), [6, 6, 6, 6]);

  assert.deepEqual(slot(1, 'aParams'), [RENDER_KIND.BOX, 0, 0, INSTANCE_FLAGS.INSET_SHADOW]);
  assert.deepEqual(slot(1, 'aPosSize'), [10, 10, 100, 40]);
  assert.deepEqual(slot(1, 'aExtra'), [6, 0, -1, -2]);
  assert.deepEqual(slot(1, 'aColor'), [0, 0, 0, 0.25]);

  assert.deepEqual(slot(2, 'aParams'), [RENDER_KIND.LINEAR_GRAD, 0, 0, 0]);
  assert.deepEqual(slot(2, 'aExtra'), [90, 0, 3, 0], 'linear gradient aExtra = [angleDeg, stopBase, stopCount, borderWidth]');
  assert.deepEqual(slot(2, 'aUVRect'), [0, 0, 1, 1]);

  const expectedRadius = Math.hypot(75, 30);
  assert.deepEqual(slot(3, 'aParams'), [RENDER_KIND.RADIAL_GRAD, 0, 1, 0]);
  closeArray(slot(3, 'aExtra'), [expectedRadius, expectedRadius, -25, 10], 1e-3, 'radial aExtra = [rx, ry, centerX, centerY]');
  assert.deepEqual(slot(3, 'aUVRect'), [3, 2, 0, 0], 'radial aUVRect = [stopBase, stopCount, 0, 0]');
});

test('buildRenderPlan resolves radial gradient geometry from descriptors and dedupes/grows the gradient table', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const layoutOf = () => ({ x: 0, y: 0, width: 100, height: 40 });
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const makePlan = (grad) => buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 0 }),
    layoutOf,
    sideTables: { gradients: [grad] },
    viewport: { width: 100, height: 100 },
  });

  const defaultRadial = makePlan({ kind: 'radial', stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] });
  closeArray(defaultRadial.items[0].extra, [50 * Math.SQRT2, 20 * Math.SQRT2, 0, 0], 1e-4, 'default ellipse farthest-corner at center');
  assert.deepEqual(defaultRadial.items[0].extra.slice(2), [0, 0]);

  const closestSide = makePlan({ type: 'radial', descriptor: 'circle closest-side at center', stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] });
  assert.deepEqual(closestSide.items[0].extra, [20, 20, 0, 0], 'circle closest-side uses the nearest side distance (20)');

  const corner = makePlan({ type: 'radial', descriptor: 'ellipse farthest-corner at left top', stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] });
  assert.deepEqual(corner.items[0].extra.slice(2), [-50, -20], 'at left top places the center at the box top-left');
  closeArray(corner.items[0].extra.slice(0, 2), [100 * Math.SQRT2, 40 * Math.SQRT2], 1e-4, 'farthest-corner ellipse keeps farthest-side aspect ratio');

  const explicit = makePlan({ kind: 'radial', rx: 30, ry: 10, centerX: 5, centerY: -5, stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] });
  assert.deepEqual(explicit.items[0].extra, [30, 10, 5, -5]);

  const repeating = makePlan({ kind: 'linear', angle: 45, repeating: true, stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] });
  assert.equal(repeating.items[0].flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.deepEqual(repeating.items[0].extra, [45, 0, 2, 0]);

  const stopsList = [
    { r: 1, g: 0, b: 0, a: 1 },
    { r: 0, g: 1, b: 0, a: 1 },
    { r: 0, g: 0, b: 1, a: 1 },
  ];
  const children = [];
  for (let i = 0; i < 6; i++) children.push({ nodeId: 20 + i, tagName: 'DIV', childNodes: [] });
  const multiRoot = { nodeId: 1, tagName: 'DIV', childNodes: children };
  const multiRects = new Map([[multiRoot, { x: 0, y: 0, width: 200, height: 200 }]]);
  children.forEach((child, i) => multiRects.set(child, { x: 0, y: i * 20, width: 50, height: 20 }));
  const sharedGradient = {
    type: 'linear',
    angle: 90,
    stops: stopsList.map((color, k) => ({ color, position: k / 2 })),
  };
  const multi = buildRenderPlan({
    root: multiRoot,
    styleOf: (n) => (n === multiRoot ? {} : { gradRef: 0 }),
    layoutOf: (n) => multiRects.get(n) || null,
    sideTables: { gradients: [sharedGradient] },
    viewport: { width: 200, height: 200 },
  });
  assert.equal(multi.items.length, 6);
  // Every child references the same gradient, so stops dedupe to one 3-stop group.
  assert.deepEqual(multi.items.map((i) => i.extra.slice(1, 3)), [
    [0, 3], [0, 3], [0, 3], [0, 3], [0, 3], [0, 3],
  ]);
  assert.equal(multi.gradTable.stopCount, 3);

  // A single plan with six distinct gradients exercises table growth past the initial 16-texel capacity.
  const nodesByIndex = children.slice(0, 5).concat([{ nodeId: 60, tagName: 'DIV', childNodes: [] }]);
  const handleByNode = new Map(nodesByIndex.map((child, index) => [child, index]));
  const growRoot = { nodeId: 90, tagName: 'DIV', childNodes: nodesByIndex };
  const growRects = new Map([[growRoot, { x: 0, y: 0, width: 200, height: 200 }]]);
  nodesByIndex.forEach((child, i) => growRects.set(child, { x: 0, y: i * 20, width: 50, height: 20 }));
  const growGradients = [];
  for (let i = 0; i < 6; i++) {
    growGradients.push({
      type: 'linear',
      angle: 90 + i,
      stops: [0, 1, 2].map((k) => ({ color: { r: 0.125 + i * 0.125, g: k / 2, b: 0.5, a: 1 }, position: k / 2 })),
    });
  }
  const grown = buildRenderPlan({
    root: growRoot,
    styleOf: (n) => (n === growRoot ? {} : { gradRef: handleByNode.get(n) }),
    layoutOf: (n) => growRects.get(n) || null,
    sideTables: { gradients: growGradients },
    viewport: { width: 200, height: 200 },
  });
  assert.equal(grown.items.length, 6);
  assert.deepEqual(grown.items.map((i) => i.extra.slice(0, 3)), [
    [90, 0, 3], [91, 3, 3], [92, 6, 3], [93, 9, 3], [94, 12, 3], [95, 15, 3],
  ]);
  assert.equal(grown.gradTable.stopCount, 18);
  assert.equal(grown.gradTable.usedTexels, 36);
  assert.equal(grown.gradTable.width, 64, '18 stops (36 texels) grow the table from 16 to 64 texels');
  assert.equal(grown.gradTable.data.length, 256);
  // Values from early stops survive the capacity growth copy.
  assert.deepEqual(Array.from(grown.gradTable.data.slice(0, 8)), [0.125, 0, 0.5, 1, 0, 0, 0, 0]);
  assert.deepEqual(Array.from(grown.gradTable.data.slice(136, 144)), [0.75, 1, 0.5, 1, 1, 0, 0, 0]);
});

test('buildRenderPlan normalizers and input guards behave deterministically', () => {
  assert.throws(() => buildRenderPlan({}), TypeError);
  assert.throws(() => buildRenderPlan({ root: { nodeId: 1 }, styleOf: null }), TypeError);
  assert.deepEqual(normalizeRect([1, 2, 3, 4]), { x: 1, y: 2, w: 3, h: 4 });
  assert.deepEqual(normalizeRect({ left: 5, top: 6, width: 7, height: 8 }), { x: 5, y: 6, w: 7, h: 8 });
  assert.equal(normalizeRect([1, 2, 3]), null);
  assert.equal(normalizeRect(null), null);
  assert.deepEqual(normalizeColor4([2, -1, 0.5, 1.5]), [1, 0, 0.5, 1]);
  assert.deepEqual(normalizeColor4({ r: 0, g: 0.25, b: 0.5, a: 0.75 }), [0, 0.25, 0.5, 0.75]);
  assert.equal(normalizeColor4(null), null);
  assert.deepEqual(normalizeViewport(null), { width: 0, height: 0, scrollX: 0, scrollY: 0, dpr: 1 });

  const flat = { nodeId: 1, tagName: 'DIV', childNodes: [{ nodeId: 2, tagName: 'DIV', childNodes: [] }] };
  const plan = buildRenderPlan({
    root: flat,
    styleOf: () => ({ bgColor: [0.2, 0.2, 0.2, 1], borderStyle: 'solid', borderWidth: [1, 2, 3, 4] }),
    layoutOf: () => [0, 0, 10, 10],
    viewport: undefined,
  });
  assert.equal(plan.items.length, 2);
  assert.equal(plan.items[0].borderWidth, 4);
  assert.equal(normalizeStyle({ borderWidth: 2 }).borderWidth, 2);
  assert.equal(normalizeStyle({ borderWidth: 2 }).borderStyle, BORDER_STYLE.SOLID);
  assert.equal(normalizeStyle(null).borderStyle, BORDER_STYLE.NONE);
});

function makeMc514Quad(x, pageIndex, index, overrides = {}) {
  const quad = {
    x,
    y: 12,
    w: 10,
    h: 16,
    u0: 0.01 * (index + 1),
    v0: 0.02 * (index + 1),
    u1: 0.01 * (index + 1) + 0.05,
    v1: 0.02 * (index + 1) + 0.1,
    color: [1, 0, 0, 1],
    clipRect: null,
    ...overrides,
  };
  Object.defineProperty(quad, 'pageIndex', { value: pageIndex, enumerable: false, writable: true, configurable: true });
  return quad;
}

test('buildRenderPlan normalizes M514 emitGlyphQuads u0/v0/u1/v1, non-enumerable pageIndex and glyph color', () => {
  const textNode = { nodeType: 3, nodeId: 40, textContent: 'ABC' };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
  const layoutOf = (n) => (n === root ? { x: 0, y: 0, width: 100, height: 40 } : { x: 10, y: 12, width: 60, height: 20 });
  const sharedStyle = { color: [1, 1, 1, 1], opacity: 0.5 };
  const styleOf = () => sharedStyle;
  const quads = [makeMc514Quad(10, 1, 0), makeMc514Quad(20, 2, 1, { color: [0, 1, 0, 0.8] }), makeMc514Quad(30, 1, 2)];

  const direct = buildRenderPlan({
    root,
    styleOf,
    layoutOf,
    textRunsProvider: () => quads,
    viewport: { width: 100, height: 40 },
  });
  let glyphs = direct.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 3);
  const expectedUvs = [
    [0.01, 0.02, 0.06, 0.12],
    [0.02, 0.04, 0.07, 0.14],
    [0.03, 0.06, 0.08, 0.16],
  ];
  glyphs.forEach((g, i) => closeArray(g.glyphUvs, expectedUvs[i], 1e-9, 'M514 quads keep their atlas UVs (never default [0,0,1,1])'));
  assert.deepEqual(glyphs.map((g) => g.texOrAtlasPage), [1, 2, 1], 'non-enumerable pageIndex becomes texOrAtlasPage');
  assert.equal(glyphs.every((g) => g.glyphUvs.join(',') !== '0,0,1,1'), true);
  assert.deepEqual(glyphs.map((g) => g.rect), [[10, 12, 10, 16], [20, 12, 10, 16], [30, 12, 10, 16]]);
  closeArray(glyphs[0].color, [1, 0, 0, 0.5], 1e-6, 'per-glyph color alpha is scaled once by element opacity');
  closeArray(glyphs[1].color, [0, 1, 0, 0.4], 1e-6, 'glyph color overrides run/style color and scales by opacity');

  const packed = packRenderPlan(direct);
  closeArray(slotOf(packed.buffer, 0, 'aUVRect'), [0.01, 0.02, 0.06, 0.12], 1e-6);
  assert.deepEqual(slotOf(packed.buffer, 0, 'aParams'), [RENDER_KIND.GLYPH, 1, -1, 0]);
  closeArray(slotOf(packed.buffer, 1, 'aUVRect'), [0.02, 0.04, 0.07, 0.14], 1e-6);
  assert.deepEqual(slotOf(packed.buffer, 1, 'aParams'), [RENDER_KIND.GLYPH, 2, -1, 0]);

  const wrapped = buildRenderPlan({
    root,
    styleOf,
    layoutOf,
    textRunsProvider: () => ({ runs: [{ text: 'ABC', glyphs: quads }] }),
    viewport: { width: 100, height: 40 },
  });
  glyphs = wrapped.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 3);
  assert.deepEqual(glyphs.map((g) => g.texOrAtlasPage), [1, 2, 1]);
  closeArray(glyphs[2].glyphUvs, [0.03, 0.06, 0.08, 0.16], 1e-9);

  const fallback = buildRenderPlan({
    root,
    styleOf,
    layoutOf,
    textRunsProvider: () => ({
      runs: [{
        text: 'X',
        rect: [10, 12, 30, 20],
        textureRef: 7,
        color: [0, 0, 1, 0.5],
        glyphs: [{ rect: [10, 12, 8, 16], uvs: [0.2, 0.3, 0.4, 0.5] }],
      }],
    }),
    viewport: { width: 100, height: 40 },
  });
  const fallbackGlyphs = fallback.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(fallbackGlyphs.length, 1);
  assert.equal(fallbackGlyphs[0].texOrAtlasPage, 7, 'run.textureRef remains the page fallback');
  assert.deepEqual(fallbackGlyphs[0].glyphUvs, [0.2, 0.3, 0.4, 0.5]);
  closeArray(fallbackGlyphs[0].color, [0, 0, 1, 0.25], 1e-6, 'run color alpha scales once by opacity 0.5');
});

test('buildRenderPlan { lines } fallback emits only glyphs with explicit atlas UVs + page and fails closed otherwise', () => {
  const textNode = { nodeType: 3, nodeId: 41, textContent: 'AB' };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [textNode] };
  const sharedStyle = { color: [1, 1, 1, 1] };
  const baseLayout = (n) => (n === root ? { x: 0, y: 0, width: 100, height: 40 } : { x: 10, y: 12, width: 20, height: 18 });
  const makeLines = (glyphs) => ({
    text: 'AB',
    visualText: 'AB',
    lines: [{ text: 'AB', width: 20, height: 18, baselineY: 14, x: 0, y: 0, lineIndex: 0, glyphs }],
    rect: { width: 20, height: 18 },
    width: 20,
    height: 18,
    glyphCount: glyphs.length,
  });

  // Bare M514 layoutText lines carry no atlas UVs/pages: default [0,0,1,1] page-0 glyphs would paint nothing.
  assert.throws(
    () => buildRenderPlan({
      root,
      styleOf: () => sharedStyle,
      layoutOf: baseLayout,
      textRunsProvider: () => makeLines([
        { codePoint: 65, char: 'A', advancePx: 10, x: 0, lineIndex: 0 },
        { codePoint: 66, char: 'B', advancePx: 10, x: 10, lineIndex: 0 },
      ]),
      viewport: { width: 100, height: 40 },
    }),
    (error) => error && error.code === AIR_RUNTIME_GLYPHS_UNAVAILABLE && /explicit atlas UVs/.test(error.message),
  );

  // Explicit UVs without a texture page still fail closed.
  assert.throws(
    () => buildRenderPlan({
      root,
      styleOf: () => sharedStyle,
      layoutOf: baseLayout,
      textRunsProvider: () => makeLines([
        { codePoint: 65, char: 'A', advancePx: 10, x: 0, lineIndex: 0, uvs: [0, 0, 0.5, 1] },
      ]),
      viewport: { width: 100, height: 40 },
    }),
    (error) => error && error.code === AIR_RUNTIME_GLYPHS_UNAVAILABLE,
  );

  const plan = buildRenderPlan({
    root,
    styleOf: () => sharedStyle,
    layoutOf: baseLayout,
    textRunsProvider: () => makeLines([
      { codePoint: 65, char: 'A', advancePx: 10, x: 0, lineIndex: 0, uvs: [0.1, 0.2, 0.4, 0.6], pageIndex: 2 },
      { codePoint: 32, char: ' ', advancePx: 10, x: 10, lineIndex: 0 },
      { codePoint: 66, char: 'B', advancePx: 10, x: 20, lineIndex: 0, u0: 0.5, v0: 0.1, u1: 0.75, v1: 0.3, textureRef: 3 },
    ]),
    viewport: { width: 100, height: 40 },
  });
  const glyphs = plan.items.filter((i) => i.kind === RENDER_KIND.GLYPH);
  assert.equal(glyphs.length, 2, 'paintable glyphs convert; an unpainted whitespace glyph is skipped');
  assert.deepEqual(glyphs.map((g) => g.glyphUvs), [[0.1, 0.2, 0.4, 0.6], [0.5, 0.1, 0.75, 0.3]]);
  assert.deepEqual(glyphs.map((g) => g.texOrAtlasPage), [2, 3]);
  assert.deepEqual(glyphs.map((g) => g.rect), [[10, 12, 10, 18], [30, 12, 10, 18]]);
  assert.equal(plan.textRuns.length, 1);
  assert.deepEqual(plan.textRuns[0].rect, [10, 12, 20, 18]);

  // Whitespace-only lines stay legitimately blank without throwing.
  const blank = buildRenderPlan({
    root,
    styleOf: () => sharedStyle,
    layoutOf: baseLayout,
    textRunsProvider: () => ({
      ...makeLines([{ codePoint: 32, char: ' ', advancePx: 10, x: 0, lineIndex: 0 }]),
      text: ' ',
      visualText: ' ',
    }),
    viewport: { width: 100, height: 40 },
  });
  assert.equal(blank.items.filter((i) => i.kind === RENDER_KIND.GLYPH).length, 0);
  assert.equal(blank.textRuns.length, 0);
});

test('buildRenderPlan scales gradTable stop alpha by accumulated element/ancestor opacity and dedupes scaled stops', () => {
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const sharedGradient = { type: 'linear', angle: 90, stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] };
  const a = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const b = { nodeId: 3, tagName: 'DIV', childNodes: [] };
  const c = { nodeId: 4, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [a, b, c] };
  const styles = new Map([
    [root, { opacity: 0.5 }],
    [a, { gradRef: 0 }],
    [b, { gradRef: 0, opacity: 0.5 }],
    [c, { gradRef: 0, opacity: 0 }],
  ]);
  const rects = new Map([
    [root, { x: 0, y: 0, width: 200, height: 60 }],
    [a, { x: 0, y: 0, width: 50, height: 20 }],
    [b, { x: 0, y: 20, width: 50, height: 20 }],
    [c, { x: 0, y: 40, width: 50, height: 20 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => styles.get(n) || null,
    layoutOf: (n) => rects.get(n) || null,
    sideTables: { gradients: [sharedGradient] },
    viewport: { width: 200, height: 60 },
  });
  const gradientItems = plan.items.filter((i) => i.kind === RENDER_KIND.LINEAR_GRAD);
  assert.equal(gradientItems.length, 3);
  assert.deepEqual(gradientItems.map((i) => i.extra.slice(1, 3)), [[0, 2], [2, 2], [4, 2]], 'same raw stops under distinct opacities do not collide in dedupe');
  closeArray(gradientItems[0].color, [1, 0, 0, 0.5], 1e-6);
  closeArray(gradientItems[1].color, [1, 0, 0, 0.25], 1e-6);
  closeArray(gradientItems[2].color, [1, 0, 0, 0], 1e-6);
  assert.equal(plan.gradTable.stopCount, 6);
  assert.deepEqual(Array.from(plan.gradTable.data.slice(0, 48)), [
    1, 0, 0, 0.5, 0, 0, 0, 0,
    0, 0, 1, 0.5, 1, 0, 0, 0,
    1, 0, 0, 0.25, 0, 0, 0, 0,
    0, 0, 1, 0.25, 1, 0, 0, 0,
    1, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 1, 0, 1, 0, 0, 0,
  ], 'uGradTable stop texels carry the opacity-scaled alpha (shader ignores aColor for gradients)');
  closeArray(gradientItems[0].gradient.stops[0].color, [1, 0, 0, 1]);
  closeArray(gradientItems[1].gradient.stops[0].color, [1, 0, 0, 1]);
  assert.equal(packRenderPlan(plan).gradTable, plan.gradTable);

  const node = { nodeId: 9, tagName: 'DIV', childNodes: [] };
  const makeSingle = (opacity) => buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 0, opacity }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 50 }),
    sideTables: { gradients: [{ kind: 'radial', stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] }] },
    viewport: { width: 100, height: 50 },
  });
  const full = makeSingle(1);
  assert.equal(full.items[0].kind, RENDER_KIND.RADIAL_GRAD);
  assert.deepEqual(Array.from(full.gradTable.data.slice(0, 16)), [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
  const hidden = makeSingle(0);
  assert.deepEqual(Array.from(hidden.gradTable.data.slice(0, 16)), [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0]);
});

test('buildRenderPlan parses radial descriptors with explicit sizes and multi-token position forms', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const makePlan = (descriptor, width = 200, height = 100) => buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 0 }),
    layoutOf: () => ({ x: 0, y: 0, width, height }),
    sideTables: { gradients: [{ type: 'radial', descriptor, stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] }] },
    viewport: { width, height },
  });
  const extra = (descriptor, w, h) => makePlan(descriptor, w, h).items[0].extra;

  assert.deepEqual(extra('50px'), [50, 50, 0, 0], 'single <length> is a circle radius');
  assert.deepEqual(extra('circle 50px at center'), [50, 50, 0, 0]);
  assert.deepEqual(extra('ellipse 40px 60px at center'), [40, 60, 0, 0]);
  assert.deepEqual(extra('ellipse 50% 25% at center'), [100, 25, 0, 0], 'percentage sizes resolve against box w/h');

  const circleLeft = extra('circle at center left');
  closeArray(circleLeft.slice(2), [-100, 0], 1e-6, 'at center left => cx=-w/2, cy=0');
  closeArray(circleLeft.slice(0, 2), [Math.hypot(200, 50), Math.hypot(200, 50)], 1e-4, 'circle farthest-corner radius from left-center');

  assert.deepEqual(extra('circle 30px at left 10px top 20px'), [30, 30, -90, -30], '4-token <edge> <offset> ... offsets');
  assert.deepEqual(extra('circle 30px at right 10px bottom 20px'), [30, 30, 90, 30], 'right/bottom offsets measure from far edges');
  assert.deepEqual(extra('circle 30px at top 30% left 25%'), [30, 30, -50, -20], 'percentage edge offsets');
  closeArray(extra('at left 10px top 20px').slice(2), [-90, -30], 1e-6);
  closeArray(extra('at right 10px bottom 20px').slice(2), [90, 30], 1e-6);
  closeArray(extra('at top 30% left 25%').slice(2), [-50, -20], 1e-6);
  closeArray(extra('at 25% 75%').slice(2), [-50, 25], 1e-6, 'two-token percentage position');
  closeArray(extra('at left top').slice(2), [-100, -50], 1e-6);
  closeArray(extra('circle at top').slice(2), [0, -50], 1e-6);
});

test('buildRenderPlan reuses gradTable storage/version across frames and returns null without gradients', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const red = { r: 1, g: 0, b: 0, a: 1 };
  const blue = { r: 0, g: 0, b: 1, a: 1 };
  const grad = { type: 'linear', angle: 90, stops: [{ color: red, position: 0 }, { color: blue, position: 1 }] };
  const builder = createGradientTableBuilder();
  const make = (withGradient, opacity = 1, stops = grad.stops) => buildRenderPlan({
    root: node,
    styleOf: () => (withGradient ? { gradRef: 0, opacity } : { opacity }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 50 }),
    sideTables: { gradients: [withGradient ? { ...grad, stops } : null] },
    gradTableBuilder: builder,
    viewport: { width: 100, height: 50 },
  });

  const noGradient = make(false);
  assert.equal(noGradient.gradTable, null, 'frames without gradients omit the table');
  assert.equal(packRenderPlan(noGradient).gradTable, null);

  const first = make(true, 1);
  assert.ok(first.gradTable);
  const data = first.gradTable.data;
  const version = first.gradTable.version;
  assert.equal(version, 1);
  assert.equal(first.gradTable.stopCount, 2);

  const repeat = make(true, 1);
  assert.equal(repeat.gradTable, first.gradTable, 'descriptor identity is stable across frames');
  assert.equal(repeat.gradTable.data, data, 'backing Float32Array is reused, not reallocated per frame');
  assert.equal(repeat.gradTable.version, version, 'identical stops keep version stable');

  const changed = make(true, 0.5);
  assert.equal(changed.gradTable, first.gradTable);
  assert.equal(changed.gradTable.data, data);
  assert.ok(changed.gradTable.version > version, 'changed stop alpha increments version');
  const changedVersion = changed.gradTable.version;
  assert.deepEqual(Array.from(data.slice(0, 16)), [1, 0, 0, 0.5, 0, 0, 0, 0, 0, 0, 1, 0.5, 1, 0, 0, 0]);

  const again = make(true, 0.5);
  assert.equal(again.gradTable.version, changedVersion, 'identical changed stops stay stable');

  const skipped = make(false);
  assert.equal(skipped.gradTable, null);
  const back = make(true, 0.5);
  assert.equal(back.gradTable, first.gradTable);
  assert.equal(back.gradTable.data, data);
  assert.equal(back.gradTable.version, changedVersion, 'non-gradient frame leaves reusable table state intact');

  const manyStops = Array.from({ length: 12 }, (_, i) => ({ color: { r: i / 12, g: 0, b: 0.5, a: 1 }, position: i / 11 }));
  const grown = make(true, 1, manyStops);
  assert.equal(grown.gradTable, first.gradTable, 'descriptor identity survives capacity growth');
  assert.notEqual(grown.gradTable.data, data, 'capacity growth swaps in a larger backing array');
  assert.equal(grown.gradTable.width, 32, '24 texels rounds up to 32');
  assert.equal(grown.gradTable.stopCount, 12);
  assert.ok(grown.gradTable.version > changedVersion);

  const fresh = buildRenderPlan({
    root: node,
    styleOf: () => ({ gradRef: 0 }),
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 50 }),
    sideTables: { gradients: [grad] },
    viewport: { width: 100, height: 50 },
  });
  assert.notEqual(fresh.gradTable, first.gradTable, 'plans without a builder get independent tables');
  assert.notEqual(fresh.gradTable.data, data);
});


test('normalizeStyle/font-family helpers resolve M513 FONT_FAMILY_STR_ID side tables and CSS family stacks', () => {
  assert.equal(parseFontFamilyName('Arial'), 'Arial');
  assert.equal(parseFontFamilyName('  "Times New Roman", serif '), 'Times New Roman');
  assert.equal(parseFontFamilyName("'Segoe UI', sans-serif"), 'Segoe UI');
  assert.equal(parseFontFamilyName(''), null);
  assert.equal(parseFontFamilyName(null), null);

  const sideTables = { fontFamilies: ['"Arial", sans-serif'] };
  assert.equal(resolveFontFamilyName(sideTables, 0), 'Arial');
  assert.equal(resolveFontFamilyName({ fontFamilies: new Map([[2, 'Multi'], [3, 'Other']]) }, 2), 'Multi');
  assert.equal(resolveFontFamilyName({ fontFamilies: (idx) => (idx === 1 ? 'FnFamily' : null) }, 1), 'FnFamily');
  assert.equal(resolveFontFamilyName(sideTables, 9), null);

  const resolver = new StyleResolver();
  resolver.setRules([{ selector: 'div', declarations: { fontFamily: '"Arial", sans-serif', fontSize: '20px' } }]);
  const elNode = { nodeType: 1, nodeId: 9001, tagName: 'DIV', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  const docNode = { nodeType: 9, nodeId: 0, tagName: '#DOCUMENT', parentNode: null, childNodes: [elNode], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  elNode.parentNode = docNode;
  const res = resolver.resolveTree(docNode, { viewport: { width: 200, height: 100 } });
  const v2row = resolver.getStyleRecordV2(elNode);
  const v2ctx = { styleRecordV2: v2row, sideTablesV2: res.sideTablesV2 };
  const resolved = normalizeStyle(null, null, null, v2ctx);
  assert.equal(resolved.fontFamily, 'Arial');
  assert.equal(resolved.fontFamilyStrId, 0);
  assert.equal(resolved.fontSize, 20);
  assert.throws(
    () => normalizeStyle(null, null, null, { styleRecordV2: v2row, sideTablesV2: null }),
    (err) => Boolean(err && err.name === 'StyleRecordV2NormalizeError'),
    'v2-only path fails closed typed when the fontFamilies string pool is missing',
  );

  const untouchedWords = new Uint32Array(v2row);
  untouchedWords[SIDE_TABLE_REF_WORD.textExtras] = 0;
  assert.equal(normalizeStyle(null, null, null, { styleRecordV2: untouchedWords, sideTablesV2: res.sideTablesV2 }).fontFamily, null, 'absent font handle never indexes the string table');

  const plain = normalizeStyle({ fontFamily: '"Segoe UI", sans-serif', fontSize: 18 });
  assert.equal(plain.fontFamily, 'Segoe UI');
  assert.equal(plain.fontSize, 18);
  assert.equal(normalizeStyle({ fontFamilyStrId: 0 }, sideTables).fontFamily, 'Arial');
});

test('createGradientTableBuilder keeps version stable for non-binary float32 stop alphas and bumps once on growth', () => {
  const builder = createGradientTableBuilder();
  const stops = [
    { offset: 0, color: [1, 0, 0, 0.8] },
    { offset: 1, color: [0, 0, 1, 0.8] },
  ];
  builder.begin();
  builder.addStops(stops);
  const first = builder.build();
  assert.ok(first);
  assert.equal(first.version, 1);
  assert.equal(first.data[3], Math.fround(0.8));
  assert.equal(first.data[11], Math.fround(0.8));
  assert.notEqual(first.data[3], 0.8, 'float32 storage rounds 0.8 so a raw float64 compare would always report a change');
  for (let i = 0; i < 10; i++) {
    builder.begin();
    builder.addStops(stops);
    const next = builder.build();
    assert.equal(next, first, 'descriptor identity is stable');
    assert.equal(next.version, 1, `identical frame ${i + 1} keeps version 1`);
  }

  // Capacity growth (18 stops -> 36 texels -> 64) bumps version exactly once even though growth also marks changed.
  const many = Array.from({ length: 18 }, (_, i) => ({ offset: i / 17, color: [i / 18, 0.2, 0.8, 0.8] }));
  builder.begin();
  builder.addStops(many);
  const grown = builder.build();
  assert.equal(grown, first);
  assert.equal(grown.version, 2);
  assert.equal(grown.width, 64);
  assert.equal(grown.stopCount, 18);
  assert.equal(grown.data[3], Math.fround(0.8));
  builder.begin();
  builder.addStops(many);
  assert.equal(builder.build().version, 2, 'identical grown frame stays at version 2');

  builder.begin();
  builder.addStops([...many, ...many]);
  const regrown = builder.build();
  assert.equal(regrown.version, 3, 'one capacity bump per changed frame');
  assert.equal(regrown.stopCount, 36);
});
