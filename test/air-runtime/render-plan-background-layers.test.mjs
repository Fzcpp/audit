import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { parseBackgroundImageLayers, parseGradient } from '../../src/air-style/values.mjs';
import { INSTANCE_STRIDE_FLOATS, RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import {
  INSTANCE_FLAGS,
  buildRenderPlan,
  createDrawRenderPlan,
  normalizeBoxExtras,
  normalizeStyle,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';

const VP = Object.freeze({ width: 1000, height: 800 });
// Verbatim declarations from games/brick-breaker/styles.css.
const SCREEN_TITLE_CSS = 'linear-gradient(90deg, rgba(4, 8, 14, .88) 0%, rgba(4, 8, 14, .6) 48%, rgba(4, 8, 14, .12) 100%), radial-gradient(circle at 80% 24%, rgba(255, 176, 58, .1), transparent 40%)';
const CRT_CSS = 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)';
const SCREEN_CSS = 'radial-gradient(circle at 18% 12%, rgba(255, 176, 58, .07), transparent 36%), radial-gradient(circle at 82% 82%, rgba(93, 232, 255, .06), transparent 40%), rgba(4, 8, 14, .55)';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.equal(actual.length, expected.length, msg || 'array length');
  for (let i = 0; i < expected.length; i++) {
    close(actual[i], expected[i], eps, `${msg || 'array'} index ${i}: ${actual[i]} ~= ${expected[i]}`);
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
  for (const child of children || []) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function resolveRules(rules, nodes, viewport = VP) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const resolved = resolver.resolveTree(makeDoc(nodes), { viewport });
  return {
    resolver,
    styles: resolved.styles,
    sideTables: resolved.sideTables,
    styleOf: (node) => resolved.styles.get(node) || null,
    styleRecordV2Of: (node) => resolved.stylesV2.get(node) || null,
    styleRecordV2SideTables: resolved.sideTablesV2,
    layersOf: (node) => resolver.getBackgroundLayers(node),
  };
}

function planWith(scene, node, rect, extra = {}) {
  const { viewport = VP, ...rest } = extra;
  return buildRenderPlan({
    root: node,
    styleOf: scene.styleOf,
    styleRecordV2Of: scene.styleRecordV2Of,
    styleRecordV2SideTables: scene.styleRecordV2SideTables,
    layoutOf: typeof rect === 'function' ? rect : () => rect,
    sideTables: scene.sideTables,
    backgroundLayersOf: scene.layersOf,
    viewport,
    ...rest,
  });
}

function plainPlan(style, rect, extra = {}) {
  const node = extra.node || makeEl('div', { nodeId: 5 });
  const { viewport = VP, ...rest } = extra;
  return buildRenderPlan({
    root: node,
    styleOf: typeof style === 'function' ? style : () => style,
    layoutOf: () => rect,
    viewport,
    ...rest,
  });
}

function redBlueGradient(extra = {}) {
  return {
    type: 'linear',
    angle: 90,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
    ],
    ...extra,
  };
}

test('brick-breaker .screen-title two-layer gradient paints radial bottom then linear top', () => {
  const node = makeEl('div', { nodeId: 1, className: 'screen-title' });
  const scene = resolveRules([{ selector: '.screen-title', declarations: { background: SCREEN_TITLE_CSS } }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 800, h: 300 });

  assert.equal(plan.items.length, 2);
  const [bottom, top] = plan.items;
  assert.deepEqual(plan.items.map((item) => [item.kind, item.role]), [
    [RENDER_KIND.RADIAL_GRAD, 'gradient'],
    [RENDER_KIND.LINEAR_GRAD, 'gradient'],
  ]);
  assert.deepEqual(plan.items.map((item) => item.layerIndex), [1, 0], 'CSS layer 1 paints before layer 0');
  assert.deepEqual(plan.items.map((item) => item.layerCount), [2, 2]);
  assert.deepEqual(bottom.rect, [0, 0, 800, 300]);
  assert.deepEqual(top.rect, [0, 0, 800, 300]);
  assert.equal(bottom.pseudo, undefined);

  // Bottom radial: circle at 80% 24% over an 800x300 box -> farthest-corner radius hypot(640, 228).
  const radius = Math.hypot(640, 228);
  assert.equal(bottom.gradient.kind, 'radial');
  assert.equal(bottom.gradient.descriptor, 'circle at 80% 24%');
  closeArray(bottom.extra, [radius, radius, 240, -78], 1e-6);
  assert.deepEqual(bottom.uvRect, [0, 2, 0, 0], 'radial aUVRect = [stopBase, stopCount, 0, 0]');
  assert.deepEqual(bottom.gradient.stops.map((stop) => stop.offset), [0, 0.4]);
  closeArray(bottom.gradient.stops[0].color, [1, 176 / 255, 58 / 255, 0.1], 1e-6);
  assert.equal(bottom.flags, 0);

  // Top linear: 90deg with 0/48%/100% stops.
  assert.equal(top.gradient.kind, 'linear');
  assert.deepEqual(top.gradient.stops.map((stop) => stop.offset), [0, 0.48, 1]);
  closeArray(top.gradient.stops.map((stop) => stop.color[3]), [0.88, 0.6, 0.12], 1e-6);
  closeArray(top.gradient.stops[0].color, [4 / 255, 8 / 255, 14 / 255, 0.88], 1e-6);
  assert.deepEqual(top.extra, [90, 2, 3, 0], 'linear aExtra = [angle, stopBase, stopCount, borderWidth]');
  assert.equal(top.uvRect, null);
  assert.equal(plan.gradTable.stopCount, 5);
  assert.equal(plan.boxes.length, 0);

  assert.deepEqual(plan.backgroundLayers, [{
    nodeId: 1,
    layerCount: 2,
    layers: [
      { index: 0, type: 'gradient', repeat: false, paint: 'single', itemIndex: 1, itemCount: 1 },
      { index: 1, type: 'gradient', repeat: false, paint: 'single', itemIndex: 0, itemCount: 1 },
    ],
  }]);
});

test('brick-breaker .crt repeating scanlines tile into 3px period quads anchored at the bottom', () => {
  const node = makeEl('div', { nodeId: 2, className: 'crt' });
  const scene = resolveRules([{ selector: '.crt', declarations: { background: CRT_CSS, opacity: '.25' } }], [node]);
  const plan = planWith(scene, node, { x: 10, y: 20, w: 200, h: 96 });

  assert.equal(plan.items.length, 32, '96px / 3px period = 32 tiles');
  assert.equal(plan.gradTable.stopCount, 4, 'identical tile stops dedupe into one 4-stop group');
  for (let i = 0; i < 32; i++) {
    const item = plan.items[i];
    assert.equal(item.kind, RENDER_KIND.LINEAR_GRAD);
    assert.equal(item.role, 'gradient');
    assert.equal(item.tileIndex, i);
    assert.equal(item.tileCount, 32);
    assert.equal(item.gradientRepeat, 'tiles');
    assert.equal(item.flags, 0, 'tiled quads are non-repeating single-period gradients');
    assert.equal(item.auxHandle, -1);
    assert.equal(item.layerIndex, undefined, 'single layer adds no layerIndex metadata');
    assert.deepEqual(item.rect, [10, 20 + 93 - i * 3, 200, 3], `tile ${i} stacks upward from the box bottom`);
    assert.deepEqual(item.extra, [0, 0, 4, 0]);
    assert.deepEqual(item.gradient.stops.map((stop) => stop.offset), [0, 1 / 3, 1 / 3, 1]);
    closeArray(item.gradient.stops.map((stop) => stop.color[3]), [0.12, 0.12, 0, 0], 1e-6, 'item.gradient keeps the unscaled source stops');
    assert.deepEqual(item.radius, [0, 0, 0, 0], 'tile quads never round interior corners');
  }
  closeArray(plan.items[0].color, [0, 0, 0, 0.03], 1e-6);
  close(plan.gradTable.data[3], 0.03, 1e-6, 'gradTable stop alpha is scaled by accumulated opacity');
  assert.equal(plan.items[0].gradient.repeating, true);
  assert.deepEqual(plan.backgroundLayers, [{
    nodeId: 2,
    layerCount: 1,
    layers: [{ index: 0, type: 'gradient', repeat: true, paint: 'tiles', gradientRepeat: 'tiles', tileCount: 32, itemIndex: 0, itemCount: 32 }],
  }]);
});

test('repeating tile remainder slices the visible cycle fraction', () => {
  const node = makeEl('div', { nodeId: 3, className: 'crt-solid' });
  const scene = resolveRules([{
    selector: '.crt-solid',
    declarations: { backgroundImage: 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 200, h: 100 });

  assert.equal(plan.items.length, 34, '33 full 3px tiles plus a 1px remainder');
  const remainder = plan.items[33];
  assert.equal(remainder.tileIndex, 33);
  assert.equal(remainder.tileCount, 34);
  assert.deepEqual(remainder.rect, [0, 0, 200, 1], 'remainder sits at the end of the gradient line (top for 0deg)');
  assert.deepEqual(remainder.gradient.stops.map((stop) => stop.offset), [0, 1], 'visible 1/3 of the cycle remaps to [0, 1]');
  closeArray(remainder.gradient.stops.map((stop) => stop.color[3]), [0.12, 0.12], 1e-6);
  assert.equal(plan.gradTable.stopCount, 6, 'full-tile group (4 stops) + remainder group (2 stops)');
  assert.deepEqual(plan.items[32].rect, [0, 1, 200, 3]);

  const exact = planWith(scene, node, { x: 0, y: 0, w: 200, h: 99 });
  assert.equal(exact.items.length, 33);
  assert.equal(exact.items[32].tileIndex, 32);
  assert.deepEqual(exact.items[32].rect, [0, 0, 200, 3]);
  assert.equal(exact.gradTable.stopCount, 4);
});

test('brick-breaker .screen background shorthand paints background-color below two radial layers', () => {
  const node = makeEl('div', { nodeId: 4, className: 'screen' });
  const scene = resolveRules([{ selector: '.screen', declarations: { background: SCREEN_CSS } }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 800, h: 600 });

  assert.equal(plan.items.length, 3);
  const [bg, bottom, top] = plan.items;
  assert.equal(bg.kind, RENDER_KIND.BOX);
  assert.equal(bg.role, 'background');
  assert.deepEqual(bg.rect, [0, 0, 800, 600]);
  closeArray(bg.color, [4 / 255, 8 / 255, 14 / 255, 0.55], 1e-6);
  assert.deepEqual(bg.extra, [0, 0, 0, 0]);
  assert.equal(bottom.kind, RENDER_KIND.RADIAL_GRAD);
  assert.equal(top.kind, RENDER_KIND.RADIAL_GRAD);
  assert.deepEqual([bottom.layerIndex, top.layerIndex], [1, 0]);
  assert.equal(bottom.gradient.descriptor, 'circle at 82% 82%');
  assert.equal(top.gradient.descriptor, 'circle at 18% 12%');
  assert.deepEqual(bottom.gradient.stops.map((stop) => stop.offset), [0, 0.4]);
  assert.deepEqual(top.gradient.stops.map((stop) => stop.offset), [0, 0.36]);
  closeArray(bottom.extra.slice(2), [256, 192], 1e-6);
  closeArray(top.extra.slice(2), [-256, -228], 1e-6);
  assert.deepEqual(plan.boxes.map((box) => [box.itemIndex, box.role]), [[0, 'background']]);
  assert.deepEqual(plan.backgroundLayers[0].layers.map((layer) => [layer.index, layer.itemIndex]), [[0, 2], [1, 1]]);
});

test('multi-layer paint order is deterministic and always bottom-to-top across repeated builds', () => {
  const layers = parseBackgroundImageLayers([
    'linear-gradient(90deg, red, blue)',
    'radial-gradient(circle at 50% 50%, #00ff00, transparent 50%)',
    'linear-gradient(0deg, #0000ff, #ff0000)',
  ].join(', '));
  assert.equal(layers.length, 3);
  const style = { bgColor: [0, 0, 0, 0], backgroundLayers: layers };
  const rect = { x: 5, y: 7, w: 120, h: 60 };
  const first = plainPlan(style, rect);
  const second = plainPlan(style, rect);
  assert.equal(JSON.stringify(second), JSON.stringify(first), 'plans are byte-identical across builds');
  assert.deepEqual(first.items.map((item) => item.layerIndex), [2, 1, 0]);
  assert.deepEqual(first.items.map((item) => item.kind), [
    RENDER_KIND.LINEAR_GRAD,
    RENDER_KIND.RADIAL_GRAD,
    RENDER_KIND.LINEAR_GRAD,
  ]);
  assert.deepEqual(first.items.map((item) => item.gradient.angle), [0, 180, 90]);
  assert.deepEqual(first.items[0].gradient.stops.map((stop) => stop.color[0]), [0, 1], '0deg layer runs blue -> red');
  assert.deepEqual(first.backgroundLayers[0].layers.map((layer) => layer.itemIndex), [2, 1, 0]);
});

test('legacy GRAD_REF parity: real resolver single gradient is byte-identical with or without layers metadata', () => {
  for (const [cls, css] of [
    ['legacy-linear', 'linear-gradient(90deg, #ff0000 0%, #0000ff 100%)'],
    ['legacy-radial', 'radial-gradient(circle at 30% 20%, red, blue 60%)'],
    ['legacy-prefixed', '-webkit-linear-gradient(to right, red, blue)'],
  ]) {
    const node = makeEl('div', { nodeId: 9, className: cls });
    const scene = resolveRules([{ selector: `.${cls}`, declarations: { backgroundImage: css } }], [node]);
    const rect = { x: 0, y: 0, w: 800, h: 600 };
    const legacy = buildRenderPlan({
      root: node,
      styleOf: scene.styleOf,
      styleRecordV2Of: scene.styleRecordV2Of,
      styleRecordV2SideTables: scene.styleRecordV2SideTables,
      layoutOf: () => rect,
      sideTables: scene.sideTables,
      viewport: VP,
    });
    const layered = planWith(scene, node, rect);
    assert.equal(JSON.stringify(layered.items), JSON.stringify(legacy.items), `${cls}: item bytes match legacy GRAD_REF`);
    assert.equal(legacy.backgroundLayers.length, 1, 'v2-only word 114 side row supplies single-layer metadata without provider');
    assert.equal(layered.backgroundLayers.length, 1);
    assert.equal(layered.items[0].auxHandle, legacy.items[0].auxHandle, 'single-layer gradient keeps its GRAD_REF handle');
    for (const key of ['layerIndex', 'layerCount', 'tileIndex', 'tileCount', 'gradientRepeat', 'gradientFallback']) {
      assert.equal(Object.prototype.hasOwnProperty.call(layered.items[0], key), false, `${cls}: no ${key} on legacy-compatible item`);
    }
  }
});

test('legacy GRAD_REF snapshot stays byte-identical when side tables are present and no layers provider is given', () => {
  const node = { nodeId: 7, tagName: 'DIV', childNodes: [] };
  const styleOf = () => ({ gradRef: 0 });
  const layoutOf = () => ({ x: 0, y: 0, width: 100, height: 50 });
  const sideTables = {
    gradient: [{
      kind: 'linear',
      angle: 90,
      stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
    }],
  };
  const baseline = buildRenderPlan({ root: node, styleOf, layoutOf, sideTables, viewport: { width: 100, height: 100 } });
  assert.deepEqual(baseline.items[0], {
    kind: RENDER_KIND.LINEAR_GRAD,
    role: 'gradient',
    nodeId: 7,
    rect: [0, 0, 100, 50],
    radius: [0, 0, 0, 0],
    color: [1, 0, 0, 1],
    borderColor: [0, 0, 0, 0],
    borderWidth: 0,
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    textureRef: null,
    texOrAtlasPage: 0,
    glyphUvs: null,
    uvRect: null,
    auxHandle: 0,
    flags: 0,
    opacity: 1,
    extra: [90, 0, 2, 0],
    gradient: {
      kind: 'linear',
      stops: [
        { offset: 0, color: [1, 0, 0, 1] },
        { offset: 1, color: [0, 0, 1, 1] },
      ],
      angle: 90,
      descriptor: null,
      radius: null,
      rx: null,
      ry: null,
      centerX: null,
      centerY: null,
      repeating: false,
      stopBase: 0,
      stopCount: 2,
    },
  });
  assert.deepEqual(baseline.backgroundLayers, []);

  const baselineJson = JSON.stringify(baseline);
  for (const provider of [undefined, null, () => null, () => [], () => { throw new Error('boom'); }, () => 'not-layers']) {
    const variant = buildRenderPlan({
      root: node,
      styleOf,
      layoutOf,
      sideTables,
      viewport: { width: 100, height: 100 },
      backgroundLayersOf: provider,
    });
    assert.equal(JSON.stringify(variant), baselineJson, 'absent/empty/erroring layer providers leave the plan byte-identical');
  }
});

test('px stop lengths resolve to gradient-line fractions', () => {
  const node = makeEl('div', { nodeId: 10, className: 'px-stops' });
  const scene = resolveRules([{
    selector: '.px-stops',
    declarations: { backgroundImage: 'linear-gradient(90deg, #ff0000 0px, #00ff00 50px, #0000ff 100px)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 200, h: 40 });
  const item = plan.items[0];
  assert.equal(item.kind, RENDER_KIND.LINEAR_GRAD);
  closeArray(item.gradient.stops.map((stop) => stop.offset), [0, 0.25, 0.5], 1e-6);
  closeArray(item.gradient.stops[1].color, [0, 1, 0, 1], 1e-6);
  assert.equal(item.extra[0], 90);
});

test('em and rem stop lengths use the element font-size and rootFontSize option', () => {
  const node = makeEl('div', { nodeId: 11, className: 'em-stops' });
  const scene = resolveRules([{
    selector: '.em-stops',
    declarations: {
      fontSize: '20px',
      backgroundImage: 'linear-gradient(90deg, #ff0000 0, #0000ff 2em, #00ff00 2rem)',
    },
  }], [node]);
  const smallRoot = planWith(scene, node, { x: 0, y: 0, w: 200, h: 50 }, { rootFontSize: 10 });
  closeArray(smallRoot.items[0].gradient.stops.map((stop) => stop.offset), [0, 0.2, 0.2], 1e-6, '2em=40px=.2; 2rem=20px clamps to previous .2');
  const bigRoot = planWith(scene, node, { x: 0, y: 0, w: 200, h: 50 }, { rootFontSize: 100 });
  closeArray(bigRoot.items[0].gradient.stops.map((stop) => stop.offset), [0, 0.2, 1], 1e-6, '2rem at root 100 = 200px = 1');
  const defaultRoot = planWith(scene, node, { x: 0, y: 0, w: 200, h: 50 }, { rootFontSize: Number.NaN });
  closeArray(defaultRoot.items[0].gradient.stops.map((stop) => stop.offset), [0, 0.2, 0.08 + (0.2 - 0.08)], 1e-6, 'invalid rootFontSize falls back to 16');
});

test('vw and vh stop lengths resolve against the viewport dimensions', () => {
  const node = makeEl('div', { nodeId: 12, className: 'vw-stops' });
  const scene = resolveRules([{
    selector: '.vw-stops',
    declarations: { backgroundImage: 'linear-gradient(90deg, #ff0000 0, #0000ff 20vw, #00ff00 10vh)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 400, h: 100 }, { viewport: { width: 1000, height: 800 } });
  closeArray(plan.items[0].gradient.stops.map((stop) => stop.offset), [0, 0.5, 0.5], 1e-6, '20vw=200px/400=.5; 10vh=80px=.2 clamps to .5');
});

test('unresolvable stop length distributes as omitted position with fallback metadata', () => {
  const layers = [{
    type: 'gradient',
    gradient: {
      type: 'linear',
      angle: 90,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0, length: { value: 2, unit: 'ex' } },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 1 },
      ],
    },
  }];
  const plan = plainPlan({ backgroundLayers: layers }, { x: 0, y: 0, w: 100, h: 40 });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].gradientFallback, 'length-stop-unresolved');
  closeArray(plan.items[0].gradient.stops.map((stop) => stop.offset), [0, 1], 1e-6);
  assert.equal(plan.backgroundLayers[0].layers[0].gradientFallback, 'length-stop-unresolved');
  assert.equal(plan.backgroundLayers[0].layers[0].paint, 'single');
});

test('radial px stop lengths resolve against the ending-shape horizontal radius', () => {
  const node = makeEl('div', { nodeId: 13, className: 'radial-px' });
  const scene = resolveRules([{
    selector: '.radial-px',
    declarations: { backgroundImage: 'radial-gradient(circle 100px at 50% 50%, #ff0000 10px, #0000ff 60px)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 200, h: 100 });
  const item = plan.items[0];
  assert.equal(item.kind, RENDER_KIND.RADIAL_GRAD);
  closeArray(item.extra, [100, 100, 0, 0], 1e-6);
  closeArray(item.gradient.stops.map((stop) => stop.offset), [0.1, 0.6], 1e-6);
});

test('repeating radial gradient with fractional period scales stops and radii to one shader cycle', () => {
  const node = makeEl('div', { nodeId: 14, className: 'radial-repeat' });
  const scene = resolveRules([{
    selector: '.radial-repeat',
    declarations: { backgroundImage: 'repeating-radial-gradient(circle at 50% 50%, #ff0000 0%, #0000ff 25%)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 100, h: 100 });
  const item = plan.items[0];
  assert.equal(item.kind, RENDER_KIND.RADIAL_GRAD);
  assert.equal(item.flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(item.gradientRepeat, 'scaled');
  closeArray(item.gradient.stops.map((stop) => stop.offset), [0, 1], 1e-6);
  const baseRadius = Math.hypot(50, 50);
  closeArray(item.extra, [baseRadius * 0.25, baseRadius * 0.25, 0, 0], 1e-6);
  assert.deepEqual(item.uvRect, [0, 2, 0, 0]);
  assert.equal(plan.backgroundLayers[0].layers[0].paint, 'scaled');
  assert.equal(plan.backgroundLayers[0].layers[0].gradientRepeat, 'scaled');
});

test('repeating gradients whose last stop reaches 100% stay a single legacy-compatible repeat item', () => {
  const radialNode = makeEl('div', { nodeId: 15, className: 'radial-full' });
  const radialScene = resolveRules([{
    selector: '.radial-full',
    declarations: { backgroundImage: 'repeating-radial-gradient(circle, #ff0000 0%, #0000ff 100%)' },
  }], [radialNode]);
  const radialPlan = planWith(radialScene, radialNode, { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(radialPlan.items.length, 1);
  assert.equal(radialPlan.items[0].flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(radialPlan.items[0].gradientRepeat, undefined);
  closeArray(radialPlan.items[0].gradient.stops.map((stop) => stop.offset), [0, 1], 1e-6);

  const linearNode = makeEl('div', { nodeId: 16, className: 'linear-full' });
  const linearScene = resolveRules([{
    selector: '.linear-full',
    declarations: { backgroundImage: 'repeating-linear-gradient(90deg, #ff0000 0%, #0000ff 100%)' },
  }], [linearNode]);
  const linearPlan = planWith(linearScene, linearNode, { x: 0, y: 0, w: 100, h: 50 });
  assert.equal(linearPlan.items.length, 1);
  assert.equal(linearPlan.items[0].flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(linearPlan.items[0].gradientRepeat, undefined);
  assert.equal(linearPlan.items[0].tileIndex, undefined);
  assert.deepEqual(linearPlan.items[0].extra, [90, 0, 2, 0]);
  assert.equal(linearPlan.backgroundLayers[0].layers[0].paint, 'single');
});

test('angled repeating linear gradients fall back to one documented repeat item', () => {
  const node = makeEl('div', { nodeId: 17, className: 'angled-repeat' });
  const scene = resolveRules([{
    selector: '.angled-repeat',
    declarations: { backgroundImage: 'repeating-linear-gradient(45deg, #ff0000 0%, #0000ff 25%)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.kind, RENDER_KIND.LINEAR_GRAD);
  assert.equal(item.flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(item.gradientRepeat, 'fallback');
  assert.equal(item.gradientFallback, 'angled-repeating');
  assert.equal(item.tileIndex, undefined);
  closeArray(item.gradient.stops.map((stop) => stop.offset), [0, 0.25], 1e-6);
  assert.equal(plan.backgroundLayers[0].layers[0].paint, 'fallback');
  assert.equal(plan.backgroundLayers[0].layers[0].gradientFallback, 'angled-repeating');
});

test('repeating linear gradients on rounded boxes fall back to one documented repeat item', () => {
  const node = makeEl('div', { nodeId: 18, className: 'rounded-repeat' });
  const scene = resolveRules([{
    selector: '.rounded-repeat',
    declarations: { borderRadius: '8px', backgroundImage: 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 100, h: 60 });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(item.gradientRepeat, 'fallback');
  assert.equal(item.gradientFallback, 'rounded-corners');
  assert.deepEqual(item.radius, [8, 8, 8, 8], 'fallback keeps the element radius for rounded clipping');
  assert.equal(plan.backgroundLayers[0].layers[0].gradientFallback, 'rounded-corners');
});

test('repeating linear zero-period stops fall back deterministically', () => {
  const layers = [{
    type: 'gradient',
    gradient: {
      type: 'linear',
      repeating: true,
      angle: 90,
      stops: [
        { color: { r: 1, g: 0, b: 0, a: 1 }, position: 0 },
        { color: { r: 0, g: 0, b: 1, a: 1 }, position: 0 },
      ],
    },
  }];
  const plan = plainPlan({ backgroundLayers: layers }, { x: 0, y: 0, w: 100, h: 40 });
  assert.equal(plan.items.length, 1);
  assert.equal(plan.items[0].flags, INSTANCE_FLAGS.GRADIENT_REPEAT);
  assert.equal(plan.items[0].gradientRepeat, 'fallback');
  assert.equal(plan.items[0].gradientFallback, 'zero-period');
});

test('repeating gradients beyond 100% clip stops to the visible gradient line', () => {
  const node = makeEl('div', { nodeId: 19, className: 'repeat-over' });
  const scene = resolveRules([{
    selector: '.repeat-over',
    declarations: { backgroundImage: 'repeating-linear-gradient(90deg, #ff0000 0%, #0000ff 150%)' },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 100, h: 40 });
  assert.equal(plan.items.length, 1);
  const item = plan.items[0];
  assert.equal(item.flags, 0, 'clipped single pass needs no fract wrap');
  assert.equal(item.gradientRepeat, 'clipped');
  assert.equal(item.gradientFallback, undefined);
  closeArray(item.gradient.stops.map((stop) => stop.offset), [0, 1], 1e-6);
  closeArray(item.gradient.stops[1].color, [1 / 3, 0, 2 / 3, 1], 1e-6, '100% of the line is 2/3 of the way from red to blue at 150%');
});

test('repeating gradient continuous stop syntax with shared pixel positions tiles identically', () => {
  const node = makeEl('div', { nodeId: 20, className: 'crt-continuous' });
  const scene = resolveRules([{
    selector: '.crt-continuous',
    declarations: {
      backgroundImage: 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0px, rgba(0, 0, 0, .12) 1px, transparent 1px, transparent 3px)',
    },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 200, h: 9 });
  assert.equal(plan.items.length, 3);
  for (let i = 0; i < 3; i++) {
    const item = plan.items[i];
    assert.equal(item.tileIndex, i);
    assert.equal(item.tileCount, 3);
    closeArray(item.gradient.stops.map((stop) => stop.offset), [0, 1 / 3, 1 / 3, 1], 1e-6);
    closeArray(item.gradient.stops.map((stop) => stop.color[3]), [0.12, 0.12, 0, 0], 1e-6);
  }
  assert.deepEqual(plan.items.map((item) => item.rect[1]), [6, 3, 0]);
});

test('repeating em stop lengths tile using the element font-size', () => {
  const node = makeEl('div', { nodeId: 21, className: 'em-repeat' });
  const scene = resolveRules([{
    selector: '.em-repeat',
    declarations: {
      fontSize: '10px',
      backgroundImage: 'repeating-linear-gradient(180deg, #000000 0 0.3em, transparent 0.3em 1em)',
    },
  }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 40, h: 30 });
  assert.equal(plan.items.length, 3, '30px / (1em = 10px) = 3 tiles (font-size 10px, not the 16px default)');
  assert.equal(plan.items[0].rect[0], 0);
  assert.equal(plan.items[0].rect[2], 40);
  close(plan.items[0].rect[1], 0, 1e-9);
  close(plan.items[0].rect[3], 10, 1e-9, '180deg starts at the top edge');
  close(plan.items[2].rect[1], 20, 1e-9);
  assert.deepEqual(plan.items.map((item) => item.tileIndex), [0, 1, 2]);
  closeArray(plan.items[0].gradient.stops.map((stop) => stop.offset), [0, 0.3, 0.3, 1], 1e-6);
});

test('prefixed linear/radial gradients and legacy direction keywords are consumed', () => {
  const webkit = makeEl('div', { nodeId: 22, className: 'webkit-to' });
  const webkitScene = resolveRules([{
    selector: '.webkit-to',
    declarations: { backgroundImage: '-webkit-linear-gradient(to right, red, blue)' },
  }], [webkit]);
  const webkitPlan = planWith(webkitScene, webkit, { x: 0, y: 0, w: 100, h: 40 });
  assert.equal(webkitPlan.items[0].kind, RENDER_KIND.LINEAR_GRAD);
  assert.equal(webkitPlan.items[0].extra[0], 90);

  const moz = makeEl('div', { nodeId: 23, className: 'moz-repeat' });
  const mozScene = resolveRules([{
    selector: '.moz-repeat',
    declarations: { backgroundImage: '-moz-repeating-linear-gradient(90deg, red 0 1px, transparent 1px 4px)' },
  }], [moz]);
  const mozPlan = planWith(mozScene, moz, { x: 5, y: 5, w: 12, h: 10 });
  assert.equal(mozPlan.items.length, 3);
  assert.deepEqual(mozPlan.items.map((item) => item.rect), [
    [5, 5, 4, 10],
    [9, 5, 4, 10],
    [13, 5, 4, 10],
  ], '90deg tiles start at the left edge');
  assert.deepEqual(mozPlan.items.map((item) => item.tileIndex), [0, 1, 2]);

  const ms = makeEl('div', { nodeId: 24, className: 'ms-radial' });
  const msScene = resolveRules([{
    selector: '.ms-radial',
    declarations: { backgroundImage: '-ms-radial-gradient(circle, red, blue)' },
  }], [ms]);
  const msPlan = planWith(msScene, ms, { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(msPlan.items[0].kind, RENDER_KIND.RADIAL_GRAD);

  for (const [direction, angle] of [['from bottom', 0], ['from left', 90], ['top', 180], ['to top right', 45], ['from top left', 135], ['right', 270]]) {
    const plan = plainPlan({
      backgroundLayers: [{ type: 'gradient', gradient: { ...redBlueGradient(), angle: undefined, direction } }],
    }, { x: 0, y: 0, w: 100, h: 50 });
    assert.equal(plan.items.length, 1);
    assert.equal(plan.items[0].extra[0], angle, `direction ${direction} -> ${angle}deg`);
  }
});

test('mixed url and gradient layers resolve resources or stay metadata-only', () => {
  const node = makeEl('div', { nodeId: 25, className: 'mixed-bg' });
  const scene = resolveRules([{
    selector: '.mixed-bg',
    declarations: { backgroundImage: 'url(hero.png), linear-gradient(90deg, red, blue)' },
  }], [node]);
  const rect = { x: 0, y: 0, w: 100, h: 50 };
  const resolved = planWith(scene, node, rect, { resourceMap: { 'hero.png': { page: 2, textureRef: 2 } } });
  assert.equal(resolved.items.length, 2);
  assert.deepEqual(resolved.items.map((item) => [item.kind, item.role, item.layerIndex]), [
    [RENDER_KIND.LINEAR_GRAD, 'gradient', 1],
    [RENDER_KIND.TEXTURE_QUAD, 'background-image', 0],
  ]);
  const imageItem = resolved.items[1];
  assert.equal(imageItem.resourceId, 'hero.png');
  assert.equal(imageItem.texOrAtlasPage, 2);
  assert.equal(imageItem.textureRef, 2);
  assert.deepEqual(imageItem.uvRect, [0, 0, 1, 1]);
  assert.deepEqual(resolved.images, [{
    nodeId: 25,
    itemIndex: 1,
    rect: [0, 0, 100, 50],
    resourceId: 'hero.png',
    textureRef: 2,
    src: 'hero.png',
    uvRect: [0, 0, 1, 1],
  }]);
  assert.deepEqual(resolved.backgroundLayers[0].layers.map((layer) => [layer.index, layer.type, layer.paint, layer.itemIndex]), [
    [0, 'url', 'image', 1],
    [1, 'gradient', 'single', 0],
  ]);

  const unresolved = planWith(scene, node, rect);
  assert.equal(unresolved.items.length, 1);
  assert.equal(unresolved.items[0].kind, RENDER_KIND.LINEAR_GRAD);
  assert.equal(unresolved.backgroundLayers[0].layers[0].paint, 'metadata-only');
  assert.equal(unresolved.backgroundLayers[0].layers[0].reason, 'resource-unresolved');
  assert.equal(unresolved.backgroundLayers[0].layers[0].url, 'hero.png');
  assert.equal(unresolved.images.length, 0);
});

test('a single url layer keeps the legacy BG_IMAGE_RES_ID path even with a layers provider', () => {
  const node = makeEl('div', { nodeId: 26, className: 'single-url' });
  const scene = resolveRules([{
    selector: '.single-url',
    declarations: { backgroundImage: 'url(hero.png)' },
  }], [node]);
  const rect = { x: 0, y: 0, w: 100, h: 50 };
  const resourceMap = { 'hero.png': { page: 3, textureRef: 3 } };
  const legacy = buildRenderPlan({
    root: node,
    styleOf: scene.styleOf,
    styleRecordV2Of: scene.styleRecordV2Of,
    styleRecordV2SideTables: scene.styleRecordV2SideTables,
    layoutOf: () => rect,
    sideTables: scene.sideTables,
    resourceMap,
    viewport: VP,
  });
  const layered = planWith(scene, node, rect, { resourceMap });
  assert.equal(layered.items.length, 1);
  assert.equal(layered.items[0].role, 'background-image');
  assert.equal(layered.items[0].texOrAtlasPage, 3);
  assert.equal(JSON.stringify(layered.items), JSON.stringify(legacy.items));
  assert.deepEqual(layered.images, legacy.images);
  assert.deepEqual(layered.backgroundLayers, [], 'url-only lists never enter the gradient layer path');
});

test('pseudo-elements receive background layers from pseudoBackgroundLayersOf once per pseudo', () => {
  const el = makeEl('div', { nodeId: 27 });
  const layers = parseBackgroundImageLayers(SCREEN_TITLE_CSS);
  const calls = [];
  const plan = buildRenderPlan({
    root: el,
    styleOf: () => ({ bgColor: [0, 0, 0, 0] }),
    layoutOf: () => ({ x: 0, y: 0, w: 40, h: 20 }),
    viewport: VP,
    pseudoElements: [{
      originNode: el,
      pseudo: '::before',
      style: { opacity: 1 },
      layoutBox: { x: 0, y: 0, w: 20, h: 10 },
    }],
    pseudoBackgroundLayersOf: (node, pseudo) => {
      calls.push([node, pseudo]);
      return pseudo === '::before' ? layers : null;
    },
  });
  assert.deepEqual(calls, [[el, '::before']], 'pseudo provider called once for the pseudo origin; element path never calls it');
  assert.equal(plan.items.length, 2);
  assert.deepEqual(plan.items.map((item) => [item.kind, item.pseudo, item.layerIndex]), [
    [RENDER_KIND.RADIAL_GRAD, '::before', 1],
    [RENDER_KIND.LINEAR_GRAD, '::before', 0],
  ]);
  assert.deepEqual(plan.items[0].rect, [0, 0, 20, 10]);
  assert.equal(plan.backgroundLayers.length, 1);
  assert.equal(plan.backgroundLayers[0].pseudo, '::before');
  assert.equal(plan.backgroundLayers[0].layerCount, 2);
});

test('pseudo descriptor backgroundLayers and boxExtras.backgroundLayers feed the pseudo layer path', () => {
  const el = makeEl('div', { nodeId: 28 });
  const oneLayer = parseBackgroundImageLayers('linear-gradient(90deg, red, blue)');
  const fromDescriptor = buildRenderPlan({
    root: el,
    styleOf: () => ({ bgColor: [0, 0, 0, 0] }),
    layoutOf: () => ({ x: 0, y: 0, w: 40, h: 20 }),
    viewport: VP,
    pseudoElements: [{
      originNode: el,
      pseudo: '::after',
      style: { opacity: 1 },
      layoutBox: { x: 0, y: 0, w: 20, h: 10 },
      backgroundLayers: oneLayer,
    }],
  });
  assert.equal(fromDescriptor.items.length, 1);
  assert.equal(fromDescriptor.items[0].kind, RENDER_KIND.LINEAR_GRAD);
  assert.equal(fromDescriptor.items[0].pseudo, '::after');
  assert.equal(fromDescriptor.backgroundLayers[0].pseudo, '::after');

  const fromBoxExtras = buildRenderPlan({
    root: el,
    styleOf: () => ({ bgColor: [0, 0, 0, 0] }),
    layoutOf: () => ({ x: 0, y: 0, w: 40, h: 20 }),
    viewport: VP,
    pseudoElements: [{
      originNode: el,
      pseudo: '::before',
      style: { opacity: 1 },
      layoutBox: { x: 0, y: 0, w: 20, h: 10 },
      boxExtras: { backgroundLayers: oneLayer },
    }],
  });
  assert.equal(fromBoxExtras.items.length, 1);
  assert.equal(fromBoxExtras.items[0].pseudo, '::before');
  assert.equal(fromBoxExtras.backgroundLayers[0].layers[0].paint, 'single');
});

test('boxExtras.backgroundLayers and plain style backgroundLayers feed the element layer path without a provider', () => {
  const layers = parseBackgroundImageLayers(SCREEN_TITLE_CSS);
  let providerCalls = 0;
  const viaExtras = plainPlan({ bgColor: [0, 0, 0, 0] }, { x: 0, y: 0, w: 100, h: 50 }, {
    boxExtrasOf: () => ({ backgroundLayers: layers }),
    backgroundLayersOf: () => {
      providerCalls += 1;
      return null;
    },
  });
  assert.equal(viaExtras.items.length, 2);
  assert.deepEqual(viaExtras.items.map((item) => item.layerIndex), [1, 0]);
  assert.equal(providerCalls, 0, 'style/extras layers win and skip the provider');

  const viaStyle = plainPlan({ backgroundLayers: layers }, { x: 0, y: 0, w: 100, h: 50 }, {
    backgroundLayersOf: () => {
      providerCalls += 1;
      return null;
    },
  });
  assert.equal(viaStyle.items.length, 2);
  assert.equal(providerCalls, 0);

  const normalized = normalizeStyle({ backgroundLayers: layers });
  assert.equal(normalized.backgroundLayers.length, 2);
  assert.notEqual(normalized.backgroundLayers, layers, 'style layers are cloned');
  assert.equal(normalizeStyle(normalized).backgroundLayers.length, 2, 'normalizing an already-normalized style keeps layers');
  const extras = normalizeBoxExtras({ backgroundLayers: layers });
  assert.deepEqual(extras.backgroundLayers, layers);
  assert.notEqual(extras.backgroundLayers, layers, 'box extras clone background layers');
});

test('backgroundLayers provider is cached per node per plan and fails closed on errors', () => {
  const root = makeEl('div', { nodeId: 30 });
  const child = makeEl('div', { nodeId: 31 });
  const styled = makeEl('div', { nodeId: 32 });
  root.childNodes.push(child, styled);
  child.parentNode = root;
  styled.parentNode = root;
  const layers = parseBackgroundImageLayers(SCREEN_TITLE_CSS);
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1] }],
    [child, { bgColor: [0, 1, 0, 1] }],
    [styled, { bgColor: [0, 0, 0, 0], backgroundLayers: layers }],
  ]);
  const calls = [];
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: () => ({ x: 0, y: 0, w: 20, h: 10 }),
    viewport: VP,
    backgroundLayersOf: (node) => {
      calls.push(node);
      return node === child ? layers : null;
    },
  });
  assert.deepEqual(calls, [root, child], 'provider called once per painted element; style layers skip the provider');
  assert.equal(plan.items.length, 6, 'root box + child color box and two gradient layers + styled two gradient layers');
  assert.deepEqual(plan.items.map((item) => [item.kind, item.role, item.layerIndex]), [
    [RENDER_KIND.BOX, 'background', undefined],
    [RENDER_KIND.BOX, 'background', undefined],
    [RENDER_KIND.RADIAL_GRAD, 'gradient', 1],
    [RENDER_KIND.LINEAR_GRAD, 'gradient', 0],
    [RENDER_KIND.RADIAL_GRAD, 'gradient', 1],
    [RENDER_KIND.LINEAR_GRAD, 'gradient', 0],
  ]);

  const failClosed = plainPlan({ bgColor: [1, 1, 1, 0.5] }, { x: 0, y: 0, w: 10, h: 10 }, {
    backgroundLayersOf: () => {
      throw new Error('provider failure');
    },
  });
  assert.equal(failClosed.items.length, 1);
  assert.equal(failClosed.items[0].role, 'background');
  assert.deepEqual(failClosed.backgroundLayers, []);

  const invalidLayers = plainPlan({ bgColor: [1, 1, 1, 0.5] }, { x: 0, y: 0, w: 10, h: 10 }, {
    backgroundLayersOf: () => [{ type: 'gradient', gradient: null }],
  });
  assert.equal(invalidLayers.items.length, 1, 'unusable gradient metadata falls back to the legacy box');
  assert.equal(invalidLayers.items[0].role, 'background');
  assert.deepEqual(invalidLayers.backgroundLayers, []);
});

test('createDrawRenderPlan remaps backgroundLayers mirror indices when backdrop-blur items are excluded', () => {
  const blurNode = makeEl('div', { nodeId: 40 });
  const gradNode = makeEl('div', { nodeId: 41 });
  const root = makeEl('div', { nodeId: 42, children: [blurNode, gradNode] });
  const styles = new Map([
    [root, { bgColor: [0, 0, 0, 0] }],
    [blurNode, { backdropBlur: 2 }],
    [gradNode, { backgroundLayers: parseBackgroundImageLayers(SCREEN_TITLE_CSS) }],
  ]);
  const rects = new Map([
    [root, { x: 0, y: 0, w: 200, h: 100 }],
    [blurNode, { x: 0, y: 0, w: 50, h: 50 }],
    [gradNode, { x: 0, y: 0, w: 100, h: 50 }],
  ]);
  const plan = buildRenderPlan({
    root,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
    viewport: VP,
  });
  assert.deepEqual(plan.items.map((item) => item.role), ['backdrop-blur', 'gradient', 'gradient']);
  assert.deepEqual(plan.backgroundLayers[0].layers.map((layer) => layer.itemIndex), [2, 1], 'mirror holds full-plan indices');

  const drawPlan = createDrawRenderPlan(plan);
  assert.notEqual(drawPlan, plan);
  assert.equal(drawPlan.items.length, 2);
  assert.deepEqual(drawPlan.items.map((item) => item.layerIndex), [1, 0]);
  assert.deepEqual(drawPlan.backgroundLayers[0].layers.map((layer) => layer.itemIndex), [1, 0], 'draw view remaps mirror indices');
  assert.deepEqual(plan.backgroundLayers[0].layers.map((layer) => layer.itemIndex), [2, 1], 'original plan mirror is not mutated');

  const noBlurStyles = new Map([
    [root, { bgColor: [0, 0, 0, 0] }],
    [gradNode, { backgroundLayers: parseBackgroundImageLayers(SCREEN_TITLE_CSS) }],
  ]);
  const noBlurPlan = buildRenderPlan({
    root: gradNode,
    styleOf: (node) => noBlurStyles.get(node) || null,
    layoutOf: () => ({ x: 0, y: 0, w: 100, h: 50 }),
    viewport: VP,
  });
  assert.equal(createDrawRenderPlan(noBlurPlan), noBlurPlan, 'plans without backdrop-blur stay the same reference');
});

test('packRenderPlan packs multi-layer gradient items with their stop slots and gradTable', () => {
  const node = makeEl('div', { nodeId: 43, className: 'screen-title' });
  const scene = resolveRules([{ selector: '.screen-title', declarations: { background: SCREEN_TITLE_CSS } }], [node]);
  const plan = planWith(scene, node, { x: 0, y: 0, w: 800, h: 300 });
  const packed = packRenderPlan(plan);
  assert.equal(packed.instanceCount, 2);
  assert.equal(packed.strideFloats, INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.buffer.length, 2 * INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.gradTable, plan.gradTable);
  assert.equal(packed.gradTable.stopCount, 5);

  const radial = renderPlanItemToInstanceFields(plan.items[0]);
  assert.equal(radial.aParams[0], RENDER_KIND.RADIAL_GRAD);
  closeArray(radial.aExtra, plan.items[0].extra, 1e-6);
  assert.deepEqual(radial.aUVRect.slice(0, 2), [0, 2]);
  const linear = renderPlanItemToInstanceFields(plan.items[1]);
  assert.equal(linear.aParams[0], RENDER_KIND.LINEAR_GRAD);
  assert.deepEqual(linear.aExtra, [90, 2, 3, 0]);
  assert.deepEqual(linear.aUVRect, [0, 0, 1, 1]);
});

test('large multi-layer tiled plans stay linear and bounded (1280 gradient items)', () => {
  const children = [];
  for (let i = 0; i < 40; i++) {
    children.push(makeEl('div', { nodeId: 100 + i, className: 'crt' }));
  }
  const root = makeEl('div', { nodeId: 50, children });
  const scene = resolveRules([{ selector: '.crt', declarations: { background: CRT_CSS, opacity: '.25' } }], [root]);
  const rects = new Map([[root, { x: 0, y: 0, w: 200, h: 96 }]]);
  for (let i = 0; i < children.length; i++) {
    rects.set(children[i], { x: 0, y: i * 96, w: 200, h: 96 });
  }
  const started = performance.now();
  const plan = planWith(scene, root, (node) => rects.get(node) || null);
  const elapsedMs = performance.now() - started;
  assert.equal(plan.items.length, 1280, '40 elements x 32 tiles');
  assert.equal(plan.gradTable.stopCount, 4, 'identical tile stops intern once across all elements');
  assert.ok(plan.items.every((item) => item.kind === RENDER_KIND.LINEAR_GRAD && item.tileCount === 32));
  assert.ok(elapsedMs < 2000, `40 tiled elements should build well under 2s (took ${elapsedMs.toFixed(1)}ms)`);

  const huge = makeEl('div', { nodeId: 60, className: 'crt' });
  const hugeScene = resolveRules([{ selector: '.crt', declarations: { background: CRT_CSS, opacity: '.25' } }], [huge]);
  const hugeStarted = performance.now();
  const hugePlan = planWith(hugeScene, huge, { x: 0, y: 0, w: 100000, h: 100000 });
  const hugeElapsed = performance.now() - hugeStarted;
  assert.equal(hugePlan.items.length, 1, 'over-budget tile plans fail closed without allocating tiles');
  assert.equal(hugePlan.items[0].gradientFallback, 'tile-budget');
  assert.ok(hugeElapsed < 500, `over-budget tile fallback must be O(1) (took ${hugeElapsed.toFixed(1)}ms)`);
});

test('maxGradientRepeatTiles caps tile emission, rejects invalid values and clamps huge values', () => {
  const node = makeEl('div', { nodeId: 61, className: 'crt-solid' });
  const scene = resolveRules([{
    selector: '.crt-solid',
    declarations: { backgroundImage: 'repeating-linear-gradient(0deg, rgba(0, 0, 0, .12) 0 1px, transparent 1px 3px)' },
  }], [node]);
  const rect = { x: 0, y: 0, w: 200, h: 96 };
  const capped = planWith(scene, node, rect, { maxGradientRepeatTiles: 4 });
  assert.equal(capped.items.length, 1);
  assert.equal(capped.items[0].gradientRepeat, 'fallback');
  assert.equal(capped.items[0].gradientFallback, 'tile-budget');
  assert.equal(capped.backgroundLayers[0].layers[0].paint, 'fallback');
  for (const invalid of [0, -3, Number.NaN, Number.POSITIVE_INFINITY, '8']) {
    const fallback = planWith(scene, node, rect, { maxGradientRepeatTiles: invalid });
    assert.equal(fallback.items.length, 32, `invalid cap ${String(invalid)} falls back to the 512 default`);
  }
  const clampedRect = { x: 0, y: 0, w: 100, h: 13000 };
  const clamped = planWith(scene, node, clampedRect, { maxGradientRepeatTiles: 1e9 });
  assert.equal(clamped.items.length, 1, '4334 required tiles exceed the 4096 hard clamp');
  assert.equal(clamped.items[0].gradientFallback, 'tile-budget');
});

test('runtime auto-wires styleResolver.getBackgroundLayers and forwards repeat options', () => {
  const root = makeEl('div', { nodeId: 70 });
  const layers = parseBackgroundImageLayers(CRT_CSS);
  const styles = new Map([[root, { bgColor: [0, 0, 0, 0], opacity: 0.25 }]]);
  const layerCalls = [];
  const frames = [];
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: {
      resolveTree: () => ({ styles, sideTables: {} }),
      styleOf: (node) => styles.get(node) || null,
      getBackgroundLayers: (node) => {
        layerCalls.push(node);
        return node === root ? layers : null;
      },
    },
    layoutEngine: { layoutTree: () => ({ nodes: new Map([[root, { x: 0, y: 0, w: 200, h: 96 }]]) }) },
    renderer: {
      drawPlan(input) {
        frames.push(input);
        return { instanceCount: input.count, drawCalls: 1, textureUploads: 0 };
      },
    },
    viewport: { width: 400, height: 300, dpr: 1 },
    maxGradientRepeatTiles: 4,
  });
  runtime.init({ root });
  const first = runtime.renderFrame(16);
  assert.equal(first.rendered, true, first.error || 'first frame failed');
  assert.equal(layerCalls.length, 1, 'resolver.getBackgroundLayers wired automatically');
  assert.equal(frames[0].items.length, 1);
  assert.equal(frames[0].items[0].kind, RENDER_KIND.LINEAR_GRAD);
  assert.equal(frames[0].items[0].gradientRepeat, 'fallback');
  assert.equal(frames[0].items[0].gradientFallback, 'tile-budget', 'deps.maxGradientRepeatTiles forwarded');
  assert.equal(frames[0].backgroundLayers.length, 1);

  runtime.markRenderOnlyDirty('layers');
  const second = runtime.renderFrame(32);
  assert.equal(second.rendered, true, second.error || 'second frame failed');
  assert.equal(layerCalls.length, 2, 'per-frame provider cache resets on the next frame');
});
