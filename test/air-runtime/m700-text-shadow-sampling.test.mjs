import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { loadCoreWasm } from '../../src/air-kernel-core/core-loader.mjs';
import { createAnimKernelAdapter } from '../../src/air-runtime/anim-kernel-adapter.mjs';
import {
  buildRenderPlan,
  normalizeStyle,
  normalizeTextShadowLayers,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';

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

function close(actual, expected, eps = 1e-6, msg) {
  assert.ok(typeof actual === 'number' && Math.abs(actual - expected) <= eps,
    msg || `expected ${actual} ~= ${expected}`);
}

function closeArray(actual, expected, eps = 1e-6, msg) {
  assert.ok(Array.isArray(actual), msg || `expected array, got ${JSON.stringify(actual)}`);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) close(actual[i], expected[i], eps, `${msg || 'array'}[${i}]`);
}

function closeLayers(actual, expected, msg) {
  assert.ok(Array.isArray(actual), msg);
  assert.equal(actual.length, expected.length, msg);
  for (let i = 0; i < expected.length; i += 1) {
    close(actual[i].x, expected[i].x, 1e-6, `${msg} layer${i}.x`);
    close(actual[i].y, expected[i].y, 1e-6, `${msg} layer${i}.y`);
    close(actual[i].blur, expected[i].blur, 1e-6, `${msg} layer${i}.blur`);
    closeArray(actual[i].color, expected[i].color, 1e-6, `${msg} layer${i}.color`);
    assert.deepEqual(Object.keys(actual[i]).sort(), ['blur', 'color', 'x', 'y'], `${msg} layer${i} exposes no spread/inset`);
  }
}

const TS_PAIR = [
  { offset: 0, declarations: { 'text-shadow': '2px 2px 4px rgb(255 0 0)' } },
  { offset: 1, declarations: { 'text-shadow': '6px 2px 4px rgb(0 0 255)' } },
];

test('M700 text-shadow sampling: interpolates offsets/colors between keyframes', () => {
  const style = { animation: 'ts 1s linear', fontSize: 16, color: [0, 0, 0, 1] };
  const mid = sampleAnimatedStyle({ style, keyframesOf: { ts: TS_PAIR }, timeMs: 500 });
  closeLayers(mid.textShadowRef, [{ x: 4, y: 2, blur: 4, color: [0.5, 0, 0.5, 1] }], 'midpoint mix');

  const start = sampleAnimatedStyle({ style, keyframesOf: { ts: TS_PAIR }, timeMs: 0 });
  closeLayers(start.textShadowRef, [{ x: 2, y: 2, blur: 4, color: [1, 0, 0, 1] }], 'exact start');
});

test('M700 text-shadow sampling: none pads as transparent zero-length; empty result is []', () => {
  const style = { animation: 'ts 1s linear', fontSize: 16 };
  const fromNone = [
    { offset: 0, declarations: { 'text-shadow': 'none' } },
    { offset: 1, declarations: { 'text-shadow': '4px 4px 2px rgb(255 0 0)' } },
  ];
  const mid = sampleAnimatedStyle({ style, keyframesOf: { ts: fromNone }, timeMs: 500 });
  closeLayers(mid.textShadowRef, [{ x: 2, y: 2, blur: 1, color: [1, 0, 0, 0.5] }], 'none endpoint pads');

  const bothNone = [
    { offset: 0, declarations: { 'text-shadow': 'none' } },
    { offset: 1, declarations: { 'text-shadow': 'none' } },
  ];
  const empty = sampleAnimatedStyle({ style, keyframesOf: { ts: bothNone }, timeMs: 500 });
  assert.deepEqual(empty.textShadowRef, [], 'both none -> explicit empty list (no shadow)');
});

test('M700 text-shadow sampling: spread/inset/% string values reject the value', () => {
  const style = { animation: 'ts 1s linear', fontSize: 16 };
  const spread = [
    { offset: 0, declarations: { 'text-shadow': '2px 2px 4px 1px red' } },
    { offset: 1, declarations: { 'text-shadow': '6px 2px 4px 1px blue' } },
  ];
  const spreadOut = sampleAnimatedStyle({ style, keyframesOf: { ts: spread }, timeMs: 500 });
  assert.deepEqual(spreadOut.textShadowRef, [], 'spread endpoints both reject -> padded none');

  const inset = [
    { offset: 0, declarations: { 'text-shadow': 'inset 2px 2px red' } },
    { offset: 1, declarations: { 'text-shadow': 'inset 6px 2px blue' } },
  ];
  const insetOut = sampleAnimatedStyle({ style, keyframesOf: { ts: inset }, timeMs: 500 });
  assert.deepEqual(insetOut.textShadowRef, [], 'inset is invalid for text-shadow');

  const pct = [
    { offset: 0, declarations: { 'text-shadow': '10% 2px red' } },
    { offset: 1, declarations: { 'text-shadow': '6px 2px blue' } },
  ];
  const pctOut = sampleAnimatedStyle({ style, keyframesOf: { ts: pct }, timeMs: 500 });
  // %-length endpoint rejects -> discrete flip lands on the valid end at 0.5.
  closeLayers(pctOut.textShadowRef, [{ x: 6, y: 2, blur: 0, color: [0, 0, 1, 1] }], 'percent endpoint discrete fallback');
});

test('M700 text-shadow sampling: missing endpoints synthesize from static layers (grouped + field)', () => {
  const onlyEnd = [{ offset: 1, declarations: { 'text-shadow': '6px 2px 4px rgb(0 0 255)' } }];
  const grouped = sampleAnimatedStyle({
    style: { animation: 'ts 1s linear', fontSize: 16, shadowRef: 3 },
    sideTables: { shadow: [null, null, null, { textShadow: [{ offsetX: 2, offsetY: 2, blur: 4, color: { r: 1, g: 0, b: 0, a: 1 } }] }] },
    keyframesOf: { ts: onlyEnd },
    timeMs: 500,
  });
  closeLayers(grouped.textShadowRef, [{ x: 4, y: 2, blur: 4, color: [0.5, 0, 0.5, 1] }], 'synthesized 0% from grouped side table mixes to midpoint');

  const field = sampleAnimatedStyle({
    style: { animation: 'ts 1s linear', fontSize: 16, textShadow: [{ x: 2, y: 2, blur: 4, color: [1, 0, 0, 1] }] },
    keyframesOf: { ts: onlyEnd },
    timeMs: 500,
  });
  closeLayers(field.textShadowRef, [{ x: 4, y: 2, blur: 4, color: [0.5, 0, 0.5, 1] }], 'synthesized 0% from style field mixes to midpoint');
});

test('M700 backward compat: textShadowRef appears only when text-shadow animates', () => {
  const opacityOnly = sampleAnimatedStyle({
    style: { animation: 'a 1s linear', opacity: 0.5 },
    keyframesOf: { a: [{ offset: 0, declarations: { opacity: '0' } }, { offset: 1, declarations: { opacity: '1' } }] },
    timeMs: 500,
  });
  assert.deepEqual(Object.keys(opacityOnly), ['opacity']);

  const shadowOnly = sampleAnimatedStyle({
    style: { animation: 'a 1s linear' },
    keyframesOf: { a: [{ offset: 0, declarations: { 'box-shadow': '1px 1px red' } }, { offset: 1, declarations: { 'box-shadow': '3px 1px blue' } }] },
    timeMs: 500,
  });
  assert.ok('shadowRef' in shadowOnly);
  assert.ok(!('textShadowRef' in shadowOnly), 'box-shadow animation does not leak textShadowRef');
});

test('M700 normalizeTextShadowLayers + normalizeStyle carry static layers', () => {
  assert.deepEqual(normalizeTextShadowLayers(null), []);
  assert.deepEqual(
    normalizeTextShadowLayers([{ offsetX: 1, offsetY: 2, blur: 3, spread: 9, inset: true, color: { r: 1, g: 0, b: 0, a: 0.5 } }]),
    [{ x: 1, y: 2, blur: 3, color: [1, 0, 0, 0.5] }],
  );
  assert.deepEqual(
    normalizeTextShadowLayers({ textShadow: [{ x: 4, y: 5, blur: 0, color: [0, 0, 1, 1] }] }),
    [{ x: 4, y: 5, blur: 0, color: [0, 0, 1, 1] }],
  );

  const plain = normalizeStyle({
    color: [0, 0, 0, 1],
    textShadow: [{ x: 1, y: 2, blur: 3, color: [1, 0, 0, 0.5] }],
  });
  assert.deepEqual(plain.textShadowRef, [{ x: 1, y: 2, blur: 3, color: [1, 0, 0, 0.5] }]);

  const grouped = normalizeStyle(
    { color: [0, 0, 0, 1], shadowRef: 2 },
    { shadow: [null, null, { textShadow: [{ offsetX: 7, offsetY: 8, blur: 1, color: { r: 0, g: 1, b: 0, a: 1 } }] }] },
  );
  assert.deepEqual(grouped.textShadowRef, [{ x: 7, y: 8, blur: 1, color: [0, 1, 0, 1] }]);

  const none = normalizeStyle({ color: [0, 0, 0, 1] });
  assert.deepEqual(none.textShadowRef, []);
});

// ---------------------------------------------------------------------------
// Plan-level consumption: glyph items carry textShadow (static + animated)
// ---------------------------------------------------------------------------

function makeRect(x, y, w, h) {
  return { x, y, w, h };
}

function makeEl(id, children = []) {
  const node = { nodeId: id, tagName: 'DIV', nodeType: 1, parentNode: null, childNodes: [], textContent: '', style: {}, flags: 0 };
  for (const child of children) {
    child.parentNode = node;
    node.childNodes.push(child);
  }
  return node;
}

function textPlan({ styleExtra = {}, animationTimeMs, resolver = null } = {}) {
  const textNode = { nodeId: 2, nodeType: 3, tagName: '#TEXT', textContent: 'Hi', parentNode: null, childNodes: [], style: {}, flags: 0 };
  const root = makeEl(1, [textNode]);
  let sampling = null;
  if (resolver !== null) {
    root.className = 'ts';
    const res = resolver.resolveTree(root, { viewport: { width: 300, height: 160 } });
    sampling = {
      styleRecordV2Of: (node, pseudo) => resolver.getStyleRecordV2(node, pseudo),
      styleRecordV2SideTables: res.sideTablesV2,
      keyframesOf: (name) => resolver.getKeyframes(name),
      animKernel: realAdapter(),
    };
  }
  return buildRenderPlan({
    root,
    styleOf: (n) => (n === textNode
      ? { color: [0, 0, 0, 1], opacity: 1, ...styleExtra }
      : { bgColor: [1, 1, 1, 1], opacity: 1, ...styleExtra }),
    layoutOf: (n) => (n === textNode ? makeRect(0, 0, 20, 16) : makeRect(0, 0, 100, 100)),
    viewport: { width: 300, height: 160 },
    textRunsProvider: () => ({
      runs: [{
        text: 'Hi',
        rect: [0, 0, 20, 16],
        glyphCount: 2,
        glyphs: [
          { rect: [0, 0, 10, 16], uvs: [0, 0, 0.5, 1], textureRef: 0 },
          { rect: [10, 0, 10, 16], uvs: [0.5, 0, 1, 1], textureRef: 0 },
        ],
      }],
    }),
    keyframesOf: { ts: TS_PAIR },
    ...(animationTimeMs !== undefined ? { animationTimeMs } : {}),
    ...(sampling || {}),
  });
}

test('M700 plan: static textShadow lands on glyph items (opacity-scaled), absent otherwise', () => {
  const withShadow = textPlan({
    styleExtra: { textShadow: [{ x: 2, y: 2, blur: 1, color: [1, 0, 0, 0.5] }] },
  });
  const glyphs = withShadow.items.filter((i) => i.role === 'glyph');
  assert.equal(glyphs.length, 2);
  for (const g of glyphs) {
    assert.deepEqual(g.textShadow, [{ x: 2, y: 2, blur: 1, color: [1, 0, 0, 0.5] }]);
  }

  const without = textPlan({});
  for (const g of without.items.filter((i) => i.role === 'glyph')) {
    assert.ok(!('textShadow' in g), 'no text-shadow -> no key (byte-identical legacy items)');
  }
});

test('M700 plan: animated text-shadow reaches glyph items at the sampled instant', () => {
  const resolver = new StyleResolver();
  resolver.setRules([{
    selector: '.ts',
    declarations: { color: 'rgb(0, 0, 0)', opacity: '1', animation: 'ts 1s linear' },
  }]);
  resolver.setKeyframes([{ name: 'ts', frames: TS_PAIR }]);
  const plan = textPlan({
    styleExtra: { animation: 'ts 1s linear' },
    animationTimeMs: 500,
    resolver,
  });
  const glyphs = plan.items.filter((i) => i.role === 'glyph');
  assert.equal(glyphs.length, 2);
  for (const g of glyphs) {
    closeLayers(g.textShadow, [{ x: 4, y: 2, blur: 4, color: [0.5, 0, 0.5, 1] }], 'animated midpoint on glyph item');
  }
});
