import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';
import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  buildRenderPlan,
  getAnimKernelAdapter,
  packRenderPlan,
  sampleAnimatedStyle,
  setAnimKernelAdapter,
} from '../../src/air-runtime/render-plan.mjs';
import { createAirRuntime } from '../../src/air-runtime/runtime.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(Math.abs(actual - expected) <= eps, msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6) {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < expected.length; i++) close(actual[i], expected[i], eps, `index ${i}: ${actual[i]} ~= ${expected[i]}`);
}

const VP = { width: 400, height: 300 };
const CORE_WASM_PATH = new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url);
let cachedCore = null;
let cachedAnimAdapter = null;
function realAdapter() {
  if (cachedAnimAdapter === null) {
    if (cachedCore === null) cachedCore = loadCoreWasm({ wasmBytes: readFileSync(CORE_WASM_PATH), abi: 3 });
    cachedAnimAdapter = createAnimKernelAdapter({ core: cachedCore });
  }
  return cachedAnimAdapter;
}
function resolverSampling(resolver, res) {
  return {
    styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
    styleRecordV2SideTables: res.sideTablesV2,
    keyframesOf: (name) => resolver.getKeyframes(name),
    animKernel: realAdapter(),
  };
}
function makeResolver(rules, frames) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  if (frames !== undefined && frames !== null) {
    const entries = frames instanceof Map ? [...frames.entries()] : Object.entries(frames);
    resolver.setKeyframes(entries.map(([name, list]) => ({ name, frames: list })));
  }
  return resolver;
}

const FADE_FRAMES = [
  { offset: 0, declarations: { opacity: '0' } },
  { offset: 1, declarations: { opacity: '1' } },
];
const FRAMES_BY_NAME = new Map([['fade', FADE_FRAMES]]);

function animatedStyle(extra = {}) {
  return {
    opacity: 0.25,
    color: [1, 0, 0, 1],
    bgColor: [0, 0, 1, 1],
    borderColor: [0, 1, 0, 1],
    animation: 'fade 2s linear',
    ...extra,
  };
}

function makeScene(styleOverrides = {}) {
  const child = { nodeId: 2, tagName: 'DIV', className: 'child', childNodes: [], parentNode: null };
  const root = { nodeId: 1, tagName: 'DIV', className: 'root', childNodes: [child], parentNode: null };
  child.parentNode = root;
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
  ]);
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1] }],
    [child, { bgColor: [0, 0, 1, 1], opacity: 0.5, ...styleOverrides }],
  ]);
  return {
    root,
    child,
    styleOf: (node) => styles.get(node) || null,
    layoutOf: (node) => rects.get(node) || null,
  };
}

function boxItemsFor(plan, nodeId) {
  return plan.items.filter((item) => item.nodeId === nodeId && item.role === 'background');
}

test('M639 sampleAnimatedStyle: delay + fill backwards holds the first keyframe', () => {
  const style = animatedStyle({ animation: 'fade 1s linear 0.5s backwards' });
  const before = sampleAnimatedStyle({ style, keyframesOf: FRAMES_BY_NAME, timeMs: 200 });
  assert.ok(before, 'fill backwards must yield a value before the delay elapses');
  close(before.opacity, 0);
  const noFill = sampleAnimatedStyle({
    style: animatedStyle({ animation: 'fade 1s linear 0.5s' }),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 200,
  });
  assert.equal(noFill, null, 'fill none before delay yields no override');
});

test('M639 sampleAnimatedStyle: midpoint interpolates opacity and premultiplied colors', () => {
  const frames = new Map([['mix', [
    { offset: 0, declarations: { opacity: '0', 'background-color': 'rgb(255, 0, 0)', color: '#000000' } },
    { offset: 1, declarations: { opacity: '1', 'background-color': 'rgba(0, 0, 255, 0)', color: '#ffffff' } },
  ]]]);
  const style = animatedStyle({ animation: 'mix 2s linear', color: [0, 0, 0, 1], bgColor: [1, 0, 0, 1] });
  const mid = sampleAnimatedStyle({ style, keyframesOf: frames, timeMs: 1000 });
  assert.ok(mid);
  close(mid.opacity, 0.5);
  // Premultiplied midpoint of opaque red and transparent blue is opaque red (alpha
  // halves, hue stays red); a naive channel mix would give purple at alpha 0.5.
  closeArray(mid.bgColor, [1, 0, 0, 0.5]);
  closeArray(mid.color, [0.5, 0.5, 0.5, 1]);
});

test('M639 sampleAnimatedStyle: transform interpolates matrices; missing endpoints synthesize from static style', () => {
  const frames = new Map([['slide', [
    { offset: 0.5, declarations: { transform: 'translateX(20px)', opacity: '0.4' } },
  ]]]);
  const style = animatedStyle({
    animation: 'slide 2s linear',
    transform: [1, 0, 0, 1, 0, 0],
    opacity: 0.8,
  });
  const quarter = sampleAnimatedStyle({ style, keyframesOf: frames, timeMs: 500 });
  assert.ok(quarter);
  close(quarter.transform[4], 10, 1e-6, 'synthesized 0 endpoint -> 20px keyframe midpoint');
  close(quarter.opacity, 0.6, 1e-6, 'synthesized 0.8 endpoint -> 0.4 keyframe midpoint');
  const end = sampleAnimatedStyle({ style, keyframesOf: frames, timeMs: 2000 });
  assert.equal(end, null, 'fill none after the final iteration yields no override');
});

test('M639 sampleAnimatedStyle: direction, iteration and fill forwards are honored', () => {
  const reverse = sampleAnimatedStyle({
    style: animatedStyle({ animation: 'fade 1s linear reverse' }),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 250,
  });
  assert.ok(reverse);
  close(reverse.opacity, 0.75);
  const secondPass = sampleAnimatedStyle({
    style: animatedStyle({ animation: 'fade 1s linear 2' }),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 1500,
  });
  assert.ok(secondPass);
  close(secondPass.opacity, 0.5);
  const held = sampleAnimatedStyle({
    style: animatedStyle({ animation: 'fade 1s linear forwards' }),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 5000,
  });
  assert.ok(held);
  close(held.opacity, 1);
  const infinite = sampleAnimatedStyle({
    style: animatedStyle({ animation: 'fade 1s linear infinite' }),
    keyframesOf: FRAMES_BY_NAME,
    timeMs: 10250,
  });
  assert.ok(infinite);
  close(infinite.opacity, 0.25);
});

test('M639 sampleAnimatedStyle: easing is per segment, so intermediate keyframes hit exactly (default ease included)', () => {
  const frames = new Map([['pulse', [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 0.5, declarations: { opacity: '1' } },
    { offset: 1, declarations: { opacity: '0' } },
  ]]]);
  const base = { opacity: 0.3 };
  const easeInMid = sampleAnimatedStyle({ style: { ...base, animation: 'pulse 2s ease-in' }, keyframesOf: frames, timeMs: 1000 });
  assert.ok(easeInMid);
  close(easeInMid.opacity, 1, 1e-6, 'ease-in at the 0.5 keyframe must reach the authored value');
  const easeDefaultMid = sampleAnimatedStyle({ style: { ...base, animation: 'pulse 2s' }, keyframesOf: frames, timeMs: 1000 });
  assert.ok(easeDefaultMid);
  close(easeDefaultMid.opacity, 1, 1e-6, 'default ease at the 0.5 keyframe must reach the authored value');
  const quarter = sampleAnimatedStyle({ style: { ...base, animation: 'pulse 2s ease-in' }, keyframesOf: frames, timeMs: 500 });
  assert.ok(quarter);
  assert.ok(quarter.opacity > 0 && quarter.opacity < 0.5, 'ease-in first half stays below the linear midpoint');
});

test('M639 buildRenderPlan: transform endpoint synthesis honors a side-table transformRef', () => {
  const scene = makeScene({
    opacity: 1,
    animation: 'slide 2s linear',
    transformRef: 7,
  });
  const slideFrames = new Map([['slide', [
    { offset: 0.5, declarations: { transform: 'translateX(20px)' } },
  ]]]);
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: {
        'background-color': 'rgb(0, 0, 255)',
        opacity: '1',
        transform: 'translateX(7px)',
        animation: 'slide 2s linear',
      },
    },
  ], slideFrames);
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  const sideTables = { transforms: [] };
  sideTables.transforms[7] = [1, 0, 0, 1, 7, 0];
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...resolverSampling(resolver, res),
    animationTimeMs: 0,
    sideTables,
  });
  const item = boxItemsFor(plan, 2)[0];
  closeArray(item.matrix, [1, 0, 0, 1, 7, 0], 1e-6);
});

test('M639 sampleAnimatedStyle: provider shapes, unknown names and malformed input fall through to null', () => {
  const style = animatedStyle();
  assert.equal(sampleAnimatedStyle({ style, keyframesOf: null, timeMs: 0 }), null);
  assert.equal(sampleAnimatedStyle({ style, keyframesOf: FRAMES_BY_NAME, timeMs: Number.NaN }), null);
  assert.equal(
    sampleAnimatedStyle({ style: animatedStyle({ animation: 'missing 1s linear' }), keyframesOf: FRAMES_BY_NAME, timeMs: 0 }),
    null,
  );
  assert.equal(
    sampleAnimatedStyle({ style: animatedStyle({ animation: 'fade' }), keyframesOf: new Map(), timeMs: 0 }),
    null,
  );
  assert.equal(
    sampleAnimatedStyle({ style: animatedStyle({ animation: 'garbage !! tokens' }), keyframesOf: FRAMES_BY_NAME, timeMs: 0 }),
    null,
  );
  const fromArray = sampleAnimatedStyle({
    style,
    keyframesOf: [{ name: 'Fade', frames: FADE_FRAMES }],
    timeMs: 1000,
  });
  assert.ok(fromArray, 'array blocks resolve case-insensitively');
  close(fromArray.opacity, 0.5);
  const fromObject = sampleAnimatedStyle({ style, keyframesOf: { fade: FADE_FRAMES }, timeMs: 1000 });
  assert.ok(fromObject);
  close(fromObject.opacity, 0.5);
  const fromFn = sampleAnimatedStyle({
    style,
    keyframesOf: (name) => (name === 'fade' ? FADE_FRAMES : null),
    timeMs: 1000,
  });
  assert.ok(fromFn);
  close(fromFn.opacity, 0.5);
  const throwing = sampleAnimatedStyle({
    style,
    keyframesOf: () => { throw new Error('hostile provider'); },
    timeMs: 1000,
  });
  assert.equal(throwing, null, 'a throwing provider never breaks sampling');
});

test('M639 buildRenderPlan: sampled opacity/transform drive items; descendants inherit sampled opacity', () => {
  const scene = makeScene({
    opacity: 1,
    animation: 'fade 2s linear',
  });
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1', animation: 'fade 2s linear' },
    },
  ], FRAMES_BY_NAME);
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...resolverSampling(resolver, res),
    animationTimeMs: 1000,
  });
  const childItems = boxItemsFor(plan, 2);
  assert.equal(childItems.length, 1);
  close(childItems[0].opacity, 0.5, 1e-6, 'midpoint of the 2s fade at t=1000ms');
  close(childItems[0].color[3], 0.5, 1e-6, 'background alpha premultiplied by sampled opacity');

  const moving = makeScene({
    opacity: 1,
    animation: 'slide 2s linear',
  });
  const slideFrames = new Map([['slide', [
    { offset: 0, declarations: { transform: 'translateX(0px)' } },
    { offset: 1, declarations: { transform: 'translateX(30px)' } },
  ]]]);
  const movingResolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1', animation: 'slide 2s linear' },
    },
  ], slideFrames);
  const movingRes = movingResolver.resolveTree(moving.root, { viewport: VP });
  const moved = buildRenderPlan({
    root: moving.root,
    styleOf: moving.styleOf,
    layoutOf: moving.layoutOf,
    ...resolverSampling(movingResolver, movingRes),
    animationTimeMs: 1000,
  });
  const movedItem = boxItemsFor(moved, 2)[0];
  closeArray(movedItem.matrix, [1, 0, 0, 1, 15, 0]);
});

test('M639 buildRenderPlan: no clock or no keyframes keeps the static plan byte-identical', () => {
  const scene = makeScene({ animation: 'fade 2s linear' });
  const legacy = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
  });
  const noClock = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    keyframesOf: FRAMES_BY_NAME,
  });
  const noFrames = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    animationTimeMs: 1000,
  });
  assert.deepEqual(noClock, legacy, 'keyframes without a clock must not change the plan');
  assert.deepEqual(noFrames, legacy, 'a clock without keyframes must not change the plan');
  const legacyPacked = packRenderPlan(legacy);
  const noClockPacked = packRenderPlan(noClock);
  assert.equal(noClockPacked.instanceCount, legacyPacked.instanceCount);
  assert.deepEqual(
    Array.from(noClockPacked.buffer),
    Array.from(legacyPacked.buffer),
    'packed instances stay byte-identical without sampling inputs',
  );
});

test('M639 buildRenderPlan: pseudo-elements sample with the same clock', () => {
  const scene = makeScene({ opacity: 1 });
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    { selector: '.child', declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1' } },
    {
      selector: '.child::before',
      declarations: {
        content: '""',
        'background-color': 'rgb(0, 255, 0)',
        opacity: '1',
        animation: 'fade 2s linear',
      },
    },
  ], FRAMES_BY_NAME);
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  resolver.resolvePseudo(scene.child, '::before', { viewport: VP });
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...resolverSampling(resolver, res),
    animationTimeMs: 1000,
    pseudoElements: new Map([[scene.child, [{
      pseudo: '::before',
      style: { bgColor: [0, 1, 0, 1], opacity: 1, animation: 'fade 2s linear' },
      layoutBox: { x: 10, y: 10, width: 40, height: 20 },
    }]]]),
  });
  const pseudoItems = plan.items.filter((item) => item.pseudo === '::before');
  assert.ok(pseudoItems.length > 0, 'pseudo box paints');
  for (const item of pseudoItems) {
    close(item.opacity, 0.5, 1e-6, 'pseudo opacity is sampled at the midpoint');
  }
});

test('M639 runtime: frame timestamp advances the sampled value end to end', () => {
  const child = { nodeId: 2, tagName: 'DIV', className: 'child', childNodes: [], parentNode: null };
  const root = { nodeId: 1, tagName: 'DIV', className: 'root', childNodes: [child], parentNode: null };
  child.parentNode = root;
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1', animation: 'fade 2s linear' },
    },
  ], FRAMES_BY_NAME);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
  ]);
  const drawn = [];
  const previousAdapter = getAnimKernelAdapter();
  setAnimKernelAdapter(realAdapter());
  try {
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: resolver,
      layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
      keyframesOf: FRAMES_BY_NAME,
      renderer: {
        drawPlan(plan) {
          drawn.push(plan);
          return { drawCalls: 1, textureUploads: 0 };
        },
      },
    });
    runtime.init({ root });
    const first = runtime.renderFrame(500);
    assert.equal(first.rendered, true);
    const firstChild = drawn[drawn.length - 1].items.find((item) => item.nodeId === 2);
    close(firstChild.opacity, 0.25, 1e-6, 't=500ms of a 2s fade');
    runtime.handleDirty(child);
    const second = runtime.renderFrame(1500);
    assert.equal(second.rendered, true);
    const secondChild = drawn[drawn.length - 1].items.find((item) => item.nodeId === 2);
    close(secondChild.opacity, 0.75, 1e-6, 't=1500ms of a 2s fade');
    runtime.stop();
  } finally {
    setAnimKernelAdapter(previousAdapter);
  }
});

test('M639 runtime: resolver getKeyframes registry feeds sampling when deps stay silent', () => {
  const child = { nodeId: 2, tagName: 'DIV', className: 'child', childNodes: [], parentNode: null };
  const root = { nodeId: 1, tagName: 'DIV', className: 'root', childNodes: [child], parentNode: null };
  child.parentNode = root;
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '1', animation: 'fade 2s linear' },
    },
  ], FRAMES_BY_NAME);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
  ]);
  let drawnPlan = null;
  const previousAdapter = getAnimKernelAdapter();
  setAnimKernelAdapter(realAdapter());
  try {
    const runtime = createAirRuntime({
      renderPlanMode: 'js',
      styleResolver: resolver,
      layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
      renderer: {
        drawPlan(plan) {
          drawnPlan = plan;
          return { drawCalls: 1, textureUploads: 0 };
        },
      },
    });
    runtime.init({ root });
    const result = runtime.renderFrame(1000);
    assert.equal(result.rendered, true);
    const childItem = drawnPlan.items.find((item) => item.nodeId === 2);
    close(childItem.opacity, 0.5, 1e-6, 'resolver registry midpoint');
    runtime.stop();
  } finally {
    setAnimKernelAdapter(previousAdapter);
  }
});

test('M639 runtime without keyframes provider keeps static opacity (teeth: removing the forward turns this red)', () => {
  const child = { nodeId: 2, tagName: 'DIV', childNodes: [] };
  const root = { nodeId: 1, tagName: 'DIV', childNodes: [child] };
  const styles = new Map([
    [root, { bgColor: [1, 0, 0, 1] }],
    [child, { bgColor: [0, 0, 1, 1], opacity: 0.3, animation: 'fade 2s linear' }],
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 100, height: 80 }],
    [child, { x: 10, y: 10, width: 40, height: 20 }],
  ]);
  let drawnPlan = null;
  const runtime = createAirRuntime({
    renderPlanMode: 'js',
    styleResolver: { styleOf: (node) => styles.get(node) || null },
    layoutEngine: { layoutTree: () => ({ layoutOf: (node) => boxes.get(node) || null }) },
    renderer: {
      drawPlan(plan) {
        drawnPlan = plan;
        return { drawCalls: 1, textureUploads: 0 };
      },
    },
  });
  runtime.init({ root });
  const result = runtime.renderFrame(1000);
  assert.equal(result.rendered, true);
  const childItem = drawnPlan.items.find((item) => item.nodeId === 2);
  close(childItem.opacity, 0.3, 1e-6, 'static opacity without a keyframes provider');
  runtime.stop();
});

test('M639 packed stride sanity: sampling does not change instance layout', () => {
  const scene = makeScene({ animation: 'fade 2s linear' });
  const resolver = makeResolver([
    { selector: '.root', declarations: { 'background-color': 'rgb(255, 0, 0)' } },
    {
      selector: '.child',
      declarations: { 'background-color': 'rgb(0, 0, 255)', opacity: '0.5', animation: 'fade 2s linear' },
    },
  ], FRAMES_BY_NAME);
  const res = resolver.resolveTree(scene.root, { viewport: VP });
  const plan = buildRenderPlan({
    root: scene.root,
    styleOf: scene.styleOf,
    layoutOf: scene.layoutOf,
    ...resolverSampling(resolver, res),
    animationTimeMs: 1000,
  });
  const packed = packRenderPlan(plan);
  assert.equal(packed.strideFloats, INSTANCE_STRIDE_FLOATS);
  assert.equal(packed.buffer.length, packed.instanceCount * INSTANCE_STRIDE_FLOATS);
});
