import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  buildRenderPlan,
  createDrawRenderPlan,
  formatFontFamilyList,
  normalizeStyle,
  packRenderPlan,
  parseFontFamilyList,
  parseFontFamilyName,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const IMG_SRC = 'pic.png';

function makeEl(tagName, opts = {}) {
  const node = {
    nodeType: 1,
    nodeId: opts.nodeId === undefined ? 1 : opts.nodeId,
    tagName: tagName.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: opts.textContent === undefined ? '' : opts.textContent,
    className: opts.className === undefined ? '' : opts.className,
    attributes: opts.attributes === undefined ? {} : opts.attributes,
    style: opts.style === undefined ? {} : opts.style,
    flags: opts.flags === undefined ? 0 : opts.flags,
  };
  for (const child of opts.children || []) appendNode(node, child);
  return node;
}

function appendNode(parent, child) {
  child.parentNode = parent;
  parent.childNodes.push(child);
  return child;
}

function makeDoc(children) {
  const node = {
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
  for (const child of children || []) appendNode(node, child);
  return node;
}

function resolveWith(resolver, nodes, viewport = VP) {
  const resolved = resolver.resolveTree(makeDoc(nodes), { viewport });
  return {
    styles: resolved.styles,
    sideTables: resolved.sideTables,
    styleOf: (node) => resolved.styles.get(node) || null,
    extrasOf: (node) => resolver.getBoxExtras(node),
  };
}

function imageInput(withExtras, resolver, img, resourceMap) {
  return buildRenderPlan({
    root: img,
    styleOf: resolver.styleOf,
    layoutOf: () => ({ x: 0, y: 0, width: 120, height: 100 }),
    resourceMap,
    boxExtrasOf: withExtras ? resolver.extrasOf : undefined,
    viewport: VP,
  });
}

test('createDrawRenderPlan excludes BACKDROP_BLUR items, remaps indices and leaves full plan intact', () => {
  const backdropItem = { kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', texOrAtlasPage: 0, blur: 4 };
  const plan = {
    items: [
      { kind: RENDER_KIND.BOX, role: 'background', texOrAtlasPage: 1 },
      backdropItem,
      { kind: RENDER_KIND.TEXTURE_QUAD, role: 'image', texOrAtlasPage: 2 },
    ],
    boxes: [{ itemIndex: 0, role: 'background' }, { itemIndex: 2, role: 'border' }],
    textRuns: [{ instanceIndex: 0, text: 'after-backdrop' }],
    images: [{ itemIndex: 2, resourceId: IMG_SRC }],
    backdropBlurs: [{ itemIndex: 1, blur: 4 }],
    itemCount: 3,
    texturePages: [0, 1, 2],
  };
  const drawPlan = createDrawRenderPlan(plan);
  assert.notEqual(drawPlan, plan);
  assert.deepEqual(drawPlan.items.map((item) => item.kind), [RENDER_KIND.BOX, RENDER_KIND.TEXTURE_QUAD]);
  assert.equal(drawPlan.itemCount, 2);
  assert.deepEqual(drawPlan.boxes.map((box) => box.itemIndex), [0, 1]);
  assert.deepEqual(drawPlan.images.map((image) => image.itemIndex), [1]);
  assert.deepEqual(drawPlan.textRuns.map((run) => run.instanceIndex), [0]);
  assert.deepEqual(drawPlan.texturePages, [1, 2], 'texture pages are recomputed from draw items only');
  assert.deepEqual(drawPlan.backdropBlurs, plan.backdropBlurs);
  assert.equal(plan.items.length, 3, 'source plan keeps its backdrop item');
  assert.deepEqual(plan.items.map((item) => item.kind), [RENDER_KIND.BOX, RENDER_KIND.BACKDROP_BLUR, RENDER_KIND.TEXTURE_QUAD]);
  assert.deepEqual(plan.boxes.map((box) => box.itemIndex), [0, 2], 'source plan indices are untouched');
  assert.deepEqual(plan.texturePages, [0, 1, 2]);
});

test('createDrawRenderPlan returns backdrop-free plans by reference and turns backdrop-only plans into empty draws', () => {
  const plain = {
    items: [{ kind: RENDER_KIND.BOX, role: 'background', texOrAtlasPage: 0 }],
    boxes: [{ itemIndex: 0 }],
    textRuns: [],
    images: [],
    backdropBlurs: [],
    itemCount: 1,
    texturePages: [0],
  };
  assert.equal(createDrawRenderPlan(plain), plain, 'no backdrop item leaves draw view byte-compatible');

  const backdropOnly = {
    items: [{ kind: RENDER_KIND.BACKDROP_BLUR, role: 'backdrop-blur', texOrAtlasPage: 0, blur: 6 }],
    boxes: [],
    textRuns: [],
    images: [],
    backdropBlurs: [{ itemIndex: 0, blur: 6 }],
    itemCount: 1,
    texturePages: [0],
  };
  const drawPlan = createDrawRenderPlan(backdropOnly);
  assert.deepEqual(drawPlan.items, []);
  assert.equal(drawPlan.itemCount, 0);
  assert.deepEqual(drawPlan.texturePages, []);
  assert.equal(backdropOnly.items.length, 1);
  assert.equal(packRenderPlan(drawPlan).instanceCount, 0);
});

test('runtime sends renderer a draw view without BACKDROP_BLUR while composite receives the full plan and packed buffer', () => {
  const root = makeEl('div', { nodeId: 100 });
  const boxes = new Map([[root, { x: 0, y: 0, w: 60, h: 40 }]]);
  const frames = [];
  const composites = [];
  const snapshots = [];
  const order = [];
  const runtime = createAirRuntime({
    styleResolver: {
      resolveTree: () => ({ styles: null, sideTables: { fontFamilies: [] } }),
      styleOf: () => ({ bgColor: [1, 0, 0, 1], backdropBlur: 4 }),
    },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        order.push(`draw:${input.count}`);
        return { instanceCount: input.count, drawCalls: input.count > 0 ? 1 : 0, textureUploads: 0 };
      },
    },
    composite: {
      snapshot(ctx) {
        snapshots.push(ctx);
        order.push('snapshot');
        return { ok: true };
      },
      composite(ctx) {
        composites.push(ctx);
        order.push('composite');
      },
    },
    viewport: VP,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(16);
  assert.equal(result.rendered, true, result.error || 'frame failed');
  assert.equal(frames.length, 2, 'segmented pre-draw frame draws the empty below segment, then the own-background segment');
  assert.equal(frames[0].count, 0, 'nothing paints before the backdrop item');
  const ownDraw = frames[1];
  assert.equal(ownDraw.items.length, 1, 'draw view keeps only the drawable background box');
  assert.equal(ownDraw.items[0].role, 'background');
  assert.equal(ownDraw.count, 1);
  assert.equal(ownDraw.instanceCount, 1);
  assert.equal(ownDraw.instances.length, INSTANCE_STRIDE_FLOATS);
  assert.equal(ownDraw.items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(result.instanceCount, 1);
  assert.equal(runtime.getDiagnostics().lastFrame.instanceCount, 1);
  assert.equal(runtime.getStats().lastInstanceCount, 1);
  assert.deepEqual(order, ['draw:0', 'snapshot', 'composite', 'draw:1'], 'snapshot then pre-draw composite run before the own background draws');

  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].phase, 'pre-draw-snapshot');
  assert.deepEqual(snapshots[0].backdropItems.map((b) => [b.itemIndex, b.item.nodeId]), [[0, 100]]);
  assert.equal(composites.length, 1);
  assert.equal(composites[0].phase, 'pre-draw-snapshot');
  assert.equal(composites[0].backdropHover, 'pre-draw');
  assert.equal(composites[0].plan.items.length, 2);
  const blurItem = composites[0].plan.items.find((item) => item.kind === RENDER_KIND.BACKDROP_BLUR);
  assert.ok(blurItem, 'composite receives the BACKDROP_BLUR item');
  assert.equal(blurItem.blur, 4);
  assert.deepEqual(composites[0].plan.items.map((item) => item.kind), [RENDER_KIND.BACKDROP_BLUR, RENDER_KIND.BOX], 'backdrop item precedes the element own background');
  assert.equal(composites[0].plan.backdropBlurs.length, 1);
  assert.equal(composites[0].plan.backdropBlurs[0].itemIndex, 0);
  assert.equal(composites[0].plan.items[composites[0].plan.backdropBlurs[0].itemIndex].kind, RENDER_KIND.BACKDROP_BLUR, 'mirror itemIndex points at the BACKDROP_BLUR item');
  assert.equal(composites[0].packed.instanceCount, 2, 'composite packed buffer still mirrors the full plan');
});

test('runtime with packOptions.target keeps composite full packed intact while draw view packs independently', () => {
  const blurChild = makeEl('div', { nodeId: 102 });
  const boxChild = makeEl('div', { nodeId: 103 });
  const root = makeEl('div', { nodeId: 100, children: [blurChild, boxChild] });
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 120, h: 80 }],
    [blurChild, { x: 0, y: 0, w: 60, h: 40 }],
    [boxChild, { x: 0, y: 40, w: 60, h: 40 }],
  ]);
  const frames = [];
  const composites = [];
  const snapshots = [];
  const order = [];
  const beginFrames = [];
  const target = new Float32Array(40 * INSTANCE_STRIDE_FLOATS);
  const runtime = createAirRuntime({
    styleResolver: {
      resolveTree: () => ({ styles: null, sideTables: { fontFamilies: [] } }),
      styleOf: (node) => {
        if (node === blurChild) return { backdropBlur: 4 };
        if (node === boxChild) return { bgColor: [1, 0, 0, 1] };
        return {};
      },
    },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    renderer: {
      beginFrame(info) {
        beginFrames.push(info);
      },
      drawPlan(input, packed) {
        frames.push({ input, packed });
        order.push(`draw:${input.count}`);
        return { instanceCount: input.count, drawCalls: input.count > 0 ? 1 : 0, textureUploads: 0 };
      },
    },
    composite: {
      snapshot(ctx) {
        snapshots.push(ctx);
        order.push('snapshot');
        return { ok: true };
      },
      composite(ctx) {
        composites.push(ctx);
        order.push('composite');
      },
    },
    packOptions: { target },
    viewport: VP,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(16);
  assert.equal(result.rendered, true, result.error || 'frame failed');

  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].phase, 'pre-draw-snapshot');
  assert.deepEqual(snapshots[0].backdropItems.map((b) => [b.itemIndex, b.item.nodeId]), [[0, 102]]);
  assert.equal(composites.length, 1);
  const compositeCtx = composites[0];
  assert.equal(compositeCtx.phase, 'pre-draw-snapshot');
  assert.deepEqual(compositeCtx.plan.items.map((item) => item.kind), [RENDER_KIND.BACKDROP_BLUR, RENDER_KIND.BOX]);
  assert.equal(compositeCtx.packed.buffer, target, 'full pack keeps the caller-supplied target');
  assert.equal(compositeCtx.packed.instanceCount, 2);
  const fullKinds = [0, 1].map((index) => compositeCtx.packed.buffer[index * INSTANCE_STRIDE_FLOATS + 20]);
  assert.deepEqual(fullKinds, [RENDER_KIND.BACKDROP_BLUR, RENDER_KIND.BOX], 'draw packing must not overwrite the full buffer handed to composite');
  assert.deepEqual(
    Array.from(compositeCtx.packed.buffer.slice(0, compositeCtx.packed.floatLength)),
    Array.from(packRenderPlan(compositeCtx.plan).buffer),
    'composite packed instances match a fresh full-plan pack byte for byte',
  );
  assert.equal(beginFrames.length, 2, 'segment-boundary re-begin uses clear:false for the own-paint segment');
  assert.equal(beginFrames[0].packed.buffer === target, false, 'renderer receives an independent draw buffer');
  assert.equal(beginFrames[1].packed.buffer === target, false, 'cumulative renderer buffer stays independent of the caller target');
  assert.equal(beginFrames[1].clear, false);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].input.count, 0, 'empty below segment draws before the backdrop snapshot');
  const lastDraw = frames[1];
  assert.equal(lastDraw.input.items.some((item) => item.kind === RENDER_KIND.BACKDROP_BLUR), false);
  assert.equal(lastDraw.packed.instanceCount, 1);
  assert.equal(lastDraw.packed.buffer[20], RENDER_KIND.BOX);
  assert.equal(lastDraw.input.instances, lastDraw.packed.buffer);
  assert.deepEqual(order, ['draw:0', 'snapshot', 'composite', 'draw:1'], 'snapshot then pre-draw composite run before the box own draw');
});

test('runtime renders a backdrop-only plan with an empty draw batch and still hands the item to composite', () => {
  const root = makeEl('div', { nodeId: 101 });
  const boxes = new Map([[root, { x: 10, y: 10, w: 60, h: 40 }]]);
  const frames = [];
  const composites = [];
  const snapshots = [];
  const order = [];
  const runtime = createAirRuntime({
    styleResolver: {
      resolveTree: () => ({ styles: null, sideTables: { fontFamilies: [] } }),
      styleOf: () => ({ backdropBlur: 5 }),
    },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        order.push(`draw:${input.count}`);
        return { instanceCount: input.count, drawCalls: input.count > 0 ? 1 : 0, textureUploads: 0 };
      },
    },
    composite: {
      snapshot(ctx) {
        snapshots.push(ctx);
        order.push('snapshot');
        return { ok: true };
      },
      composite(ctx) {
        composites.push(ctx);
        order.push('composite');
      },
    },
    viewport: VP,
  });
  runtime.init({ root });
  const result = runtime.renderFrame(20);
  assert.equal(result.rendered, true, result.error || 'frame failed');
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].items, []);
  assert.equal(frames[0].count, 0);
  assert.equal(frames[0].instances.length, 0);
  assert.equal(result.instanceCount, 0);
  assert.deepEqual(order, ['draw:0', 'snapshot', 'composite']);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].phase, 'pre-draw-snapshot');
  assert.deepEqual(snapshots[0].backdropItems.map((b) => [b.itemIndex, b.item.nodeId]), [[0, 101]]);
  assert.equal(composites.length, 1);
  assert.equal(composites[0].phase, 'pre-draw-snapshot');
  assert.equal(composites[0].plan.items.length, 1);
  assert.equal(composites[0].plan.items[0].kind, RENDER_KIND.BACKDROP_BLUR);
  assert.equal(composites[0].plan.items[0].blur, 5);
  assert.equal(composites[0].packed.instanceCount, 1);
});

test('normalizeStyle keeps full family lists across repeated passes and prefers list fields over the compat name', () => {
  const first = normalizeStyle({ fontFamily: '"LatinFace, X", "CjkFace", sans-serif' });
  assert.equal(first.fontFamily, 'LatinFace, X');
  assert.deepEqual(first.fontFamilyList, ['LatinFace, X', 'CjkFace', 'sans-serif']);
  assert.equal(first.fontFamilyCss, '"LatinFace, X", CjkFace, sans-serif');

  const second = normalizeStyle(first);
  assert.equal(second.fontFamily, 'LatinFace, X', 'quoted comma family name stays intact on the second pass');
  assert.deepEqual(second.fontFamilyList, ['LatinFace, X', 'CjkFace', 'sans-serif']);
  assert.equal(second.fontFamilyCss, '"LatinFace, X", CjkFace, sans-serif');

  const withCompatName = normalizeStyle({
    fontFamily: 'LatinFace',
    fontFamilyList: ['LatinFace', 'CjkFace'],
    fontFamilyCss: '"LatinFace", "CjkFace"',
  });
  assert.equal(withCompatName.fontFamily, 'LatinFace');
  assert.deepEqual(withCompatName.fontFamilyList, ['LatinFace', 'CjkFace'], 'list wins over first-name fontFamily');
  assert.equal(withCompatName.fontFamilyCss, 'LatinFace, CjkFace');

  const cssOnly = normalizeStyle({ fontFamilyCss: '"A, B", serif' });
  assert.equal(cssOnly.fontFamily, 'A, B');
  assert.deepEqual(cssOnly.fontFamilyList, ['A, B', 'serif']);
  assert.equal(normalizeStyle({ fontFamilyList: [], fontFamilyCss: 'Alpha, Beta' }).fontFamilyCss, 'Alpha, Beta');
  assert.deepEqual(normalizeStyle({ fontFamily: '"Single"' }).fontFamilyList, ['Single']);
  assert.equal(normalizeStyle({ fontFamily: 'Plain' }).fontFamilyCss, 'Plain');
});

test('parseFontFamilyList decodes CSS escapes via air-font-stack and keeps the lenient fallback', () => {
  const bs = String.fromCharCode(92);
  const escapedComma = '"Foo' + bs + '26  Bar", serif';
  assert.deepEqual(parseFontFamilyList(escapedComma), ['Foo& Bar', 'serif']);
  assert.equal(parseFontFamilyName(escapedComma), 'Foo& Bar');
  assert.deepEqual(parseFontFamilyList('"A' + bs + '"B", monospace'), ['A"B', 'monospace']);
  assert.deepEqual(parseFontFamilyList('LatinFace, , CjkFace'), ['LatinFace', 'CjkFace'], 'malformed commas fall back leniently');
  assert.deepEqual(parseFontFamilyList('"Unterminated, serif'), ['Unterminated, serif']);
  assert.equal(formatFontFamilyList(['Foo& Bar', 'serif']), '"Foo& Bar", serif');
  assert.deepEqual(parseFontFamilyList('"LatinFace", "CjkFace"'), ['LatinFace', 'CjkFace']);
});

test('runtime layout font descriptor keeps the full list from a pre-normalized plain style', () => {
  const pre = normalizeStyle({ fontFamily: '"LatinFace", "CjkFace", sans-serif', fontSize: 20 });
  const textNode = { nodeType: 3, nodeId: 111, textContent: 'A', parentNode: null, childNodes: [] };
  const root = makeEl('div', { nodeId: 110, children: [textNode] });
  const boxes = new Map([
    [root, { x: 0, y: 0, w: 120, h: 40 }],
    [textNode, { x: 0, y: 0, w: 40, h: 20 }],
  ]);
  const layoutCalls = [];
  const runtime = createAirRuntime({
    styleResolver: { resolveTree: () => ({ styles: null, sideTables: {} }), styleOf: () => pre },
    layoutEngine: { layoutTree: () => ({ nodes: boxes }) },
    fontEngine: {
      layoutText(options) {
        layoutCalls.push(options);
        return { lines: [], rect: { width: 0, height: 20 } };
      },
      atlas: { getGlyph: () => null },
      emitGlyphQuads: () => [],
    },
    viewport: VP,
  });
  runtime.init({ root });
  runtime.renderFrame(16);
  assert.equal(layoutCalls.length, 1);
  assert.equal(layoutCalls[0].font.family, 'LatinFace, CjkFace, sans-serif', 'second normalization pass must not truncate the chain');
  assert.deepEqual(layoutCalls[0].font.familyList, ['LatinFace', 'CjkFace', 'sans-serif']);
  assert.equal(layoutCalls[0].font.sizePx, 20);
});

test('inherited font-variant-numeric extras never alter an undeclared IMG rect or scissor clip', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.hud', declarations: { fontVariantNumeric: 'tabular-nums' } },
    { selector: 'img', declarations: { border: '10px solid #000000', padding: '5px' } },
  ]);
  const img = makeEl('img', { nodeId: 121, attributes: { [IMG_SRC]: IMG_SRC, src: IMG_SRC } });
  const hud = makeEl('div', { nodeId: 120, className: 'hud', children: [img] });
  const resolved = resolveWith(resolver, [hud]);
  const extras = resolved.extrasOf(img);
  assert.equal(extras.objectFit, 'fill', 'resolver record reports the default fill');
  assert.deepEqual(extras.fontVariantNumeric, ['tabular-nums']);
  const resourceMap = { [IMG_SRC]: { page: 2, naturalWidth: 300, naturalHeight: 80 } };

  const layoutOf = () => ({ x: 0, y: 0, width: 120, height: 100 });
  const without = buildRenderPlan({ root: img, styleOf: resolved.styleOf, layoutOf, resourceMap, viewport: VP });
  const withExtras = buildRenderPlan({
    root: img,
    styleOf: resolved.styleOf,
    layoutOf,
    resourceMap,
    boxExtrasOf: resolved.extrasOf,
    viewport: VP,
  });
  const legacyItem = without.items.find((item) => item.role === 'image');
  const extrasItem = withExtras.items.find((item) => item.role === 'image');
  assert.deepEqual(legacyItem.rect, [0, 0, 120, 100]);
  assert.equal(legacyItem.clipRect, null);
  assert.deepEqual(extrasItem.rect, [0, 0, 120, 100], 'default fill extras must not resize the IMG to the content box');
  assert.equal(extrasItem.clipRect, null, 'legacy ancestor-only clip must stay null');
  assert.equal('objectFit' in extrasItem, false);
  assert.equal('objectPosition' in extrasItem, false);
  assert.equal('contentRect' in extrasItem, false);
  assert.deepEqual(withExtras.images[0].rect, [0, 0, 120, 100]);
  assert.equal('objectFit' in withExtras.images[0], false);
  assert.deepEqual(extrasItem.fontVariantNumeric, ['tabular-nums'], 'inherited meaningful metadata still reaches the item');
  assert.equal('fontVariantNumeric' in legacyItem, false);
});

test('IMG extras carrying only resets (clip-path none, backdrop-filter none, animation) keep legacy geometry and silence default metadata', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    {
      selector: '.reset-img',
      declarations: { clipPath: 'none', backdropFilter: 'none', animation: 'spin 1s linear infinite' },
    },
  ]);
  const img = makeEl('img', { nodeId: 131, className: 'reset-img', attributes: { [IMG_SRC]: IMG_SRC, src: IMG_SRC } });
  const resolved = resolveWith(resolver, [img]);
  const extras = resolved.extrasOf(img);
  assert.equal(extras.objectFit, 'fill');
  assert.deepEqual(extras.fontVariantNumeric, ['normal']);
  const resourceMap = { [IMG_SRC]: { page: 2, naturalWidth: 300, naturalHeight: 80 } };
  const plan = imageInput(true, resolved, img, resourceMap);
  const item = plan.items.find((entry) => entry.role === 'image');
  assert.deepEqual(item.rect, [0, 0, 120, 100]);
  assert.equal(item.clipRect, null);
  assert.equal('objectFit' in item, false);
  assert.equal('clipPath' in item, false);
  assert.equal('backdropFilter' in item, false);
  assert.equal('fontVariantNumeric' in item, false, 'default [normal] metadata is omitted');
  for (const entry of plan.items) {
    assert.equal(Object.prototype.hasOwnProperty.call(entry, 'fontVariantNumeric'), false);
  }
});

test('IMG default fill with a non-default extras objectPosition still activates M544 fill geometry', () => {
  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.positioned', declarations: { objectFit: 'fill', objectPosition: 'left top' } },
  ]);
  const img = makeEl('img', { nodeId: 141, className: 'positioned', attributes: { [IMG_SRC]: IMG_SRC, src: IMG_SRC } });
  const resolved = resolveWith(resolver, [img]);
  const extras = resolved.extrasOf(img);
  assert.equal(extras.objectFit, 'fill');
  assert.equal(extras.objectPosition, 'left top');
  const plan = imageInput(true, resolved, img, { [IMG_SRC]: { page: 2, naturalWidth: 300, naturalHeight: 80 } });
  const item = plan.items.find((entry) => entry.role === 'image');
  assert.equal(item.objectFit, 'fill');
  assert.equal(item.objectPosition, 'left top');
  assert.deepEqual(item.rect, [0, 0, 120, 100]);
  assert.deepEqual(item.contentRect, [0, 0, 120, 100]);
  assert.deepEqual(item.clipRect, [0, 0, 120, 100]);
  assert.equal(plan.images[0].objectFit, 'fill');
});

test('normalizeStyle adopts extras objectFit only for non-default fit declarations and drops default fontVariantNumeric', () => {
  const defaultOnly = { objectFit: 'fill', objectPosition: '50% 50%', fontVariantNumeric: ['normal'] };
  const fromDefault = normalizeStyle({}, null, defaultOnly);
  assert.equal(fromDefault.objectFit, null);
  assert.equal(fromDefault.objectPosition, null);
  assert.equal(fromDefault.fontVariantNumeric, null);

  const explicitRaw = normalizeStyle({ objectFit: 'fill', backdropBlur: 3 }, null, defaultOnly);
  assert.equal(explicitRaw.objectFit, 'fill', 'raw explicit objectFit fill is preserved');
  assert.equal(explicitRaw.objectPosition, '50% 50%');

  const nonDefault = normalizeStyle({}, null, { objectFit: 'contain', objectPosition: 'center top' });
  assert.equal(nonDefault.objectFit, 'contain');
  assert.equal(nonDefault.objectPosition, 'center top');

  const positional = normalizeStyle({}, null, { objectFit: 'fill', objectPosition: 'left top' });
  assert.equal(positional.objectFit, 'fill');
  assert.equal(positional.objectPosition, 'left top');

  const meaningfulFvn = normalizeStyle({}, null, { fontVariantNumeric: ['normal', 'tabular-nums'] });
  assert.deepEqual(meaningfulFvn.fontVariantNumeric, ['normal', 'tabular-nums']);
});
