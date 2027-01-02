import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { splitTopLevel, splitValueTokens } from '../../src/air-style/value-tokenize.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  parseShadowOutset,
  parseShadowOutsetInput,
  shadowOutsetFor,
} from '../../src/air-composite/group-layer.mjs';
import {
  normalizeTextShadowLayers,
} from '../../src/air-runtime/render-plan-style.mjs';
import { sampleAnimatedStyle } from '../../src/air-runtime/render-plan-anim-records.mjs';

const CORE_WASM_URL = new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url);
const coreModule = new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_URL)));
const coreInstance = new WebAssembly.Instance(coreModule, {});
const valueCoreBinding = { exports: coreInstance.exports, memory: coreInstance.exports.memory };
const savedValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreBinding);
const valueCoreAdapter = createValueCoreAdapter(valueCoreBinding);

// Kernel-backed replacements for the retired JS value parser helpers: the
// reference layers come from the real Rust kernel (value-core-adapter over
// crates/audit-core/dist/audit_core.wasm), never from a JS oracle.
const parseLength = (text) => valueCoreAdapter.parseLength(text);
const parseShadowList = (text, opts) => valueCoreAdapter.parseShadowList(text, opts);

test.after(() => {
  setValueCoreAdapterProvider(savedValueCoreProvider);
});

const EPS = 1e-6;
const BLACK = Object.freeze({ r: 0, g: 0, b: 0, a: 1 });
const ANIM_FONT_SIZE = 10;
const ANIM_ROOT_FONT_SIZE = 16;
const ANIM_VIEWPORT = Object.freeze({ width: 1000, height: 800 });
const ANIM_LENGTH_CTX = Object.freeze({
  parentFontSize: ANIM_FONT_SIZE,
  rootFontSize: ANIM_ROOT_FONT_SIZE,
  viewport: ANIM_VIEWPORT,
  percentBase: ANIM_VIEWPORT.width,
});

function clamp01(value) {
  if (typeof value !== 'number' || Number.isNaN(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function assertClose(actual, expected, label) {
  assert.equal(typeof actual, 'number', `${label}: expected number, got ${typeof actual}`);
  assert.ok(Number.isFinite(actual), `${label}: expected finite, got ${actual}`);
  assert.ok(Math.abs(actual - expected) <= EPS, `${label}: expected ${expected}, got ${actual}`);
}

function assertColorClose(actual, expected, label) {
  assert.ok(Array.isArray(actual), `${label}: color must be an array`);
  assert.equal(actual.length, 4, `${label}: color must have 4 channels`);
  for (let i = 0; i < 4; i += 1) assertClose(actual[i], expected[i], `${label}[${i}]`);
}

// CSS Backgrounds 3 / Text Decoration 3 forbid <percentage> lengths in shadow
// slots. The kernel parseShadowList resolves them when lengthCtx is supplied
// (reported spec gap), so the animated render-plan path keeps this guard and
// the reference model applies the same CSS rule.
function hasPercentageLength(text) {
  for (const layerText of splitTopLevel(text, ',')) {
    for (const token of splitValueTokens(layerText.trim())) {
      const len = parseLength(token);
      if (!len) continue;
      if (len.unit === '%') return true;
      if (len.unit === 'calc' && len.expression && len.expression.includes('%')) return true;
    }
  }
  return false;
}

function canonicalRuntimeLayers(text, opts) {
  let parsed = null;
  try {
    parsed = parseShadowList(text, opts);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  if (hasPercentageLength(text)) return null;
  return parsed.map((layer) => ({
    x: layer.offsetX,
    y: layer.offsetY,
    blur: Math.max(0, layer.blur),
    spread: layer.spread,
    color: [
      clamp01(layer.color.r),
      clamp01(layer.color.g),
      clamp01(layer.color.b),
      clamp01(layer.color.a),
    ],
    inset: layer.inset === true,
  }));
}

function expectedAnimatedTextShadow(text) {
  const layers = canonicalRuntimeLayers(text, { currentColor: BLACK, lengthCtx: ANIM_LENGTH_CTX });
  if (layers === null) return null;
  for (const layer of layers) {
    if (layer.inset === true || layer.spread !== 0) return null;
  }
  return layers.map((layer) => ({
    x: layer.x,
    y: layer.y,
    blur: layer.blur,
    color: layer.color.slice(),
  }));
}

function expectedStaticTextShadow(text) {
  const trimmed = String(text).trim();
  if (!trimmed || trimmed.toLowerCase() === 'none') return [];
  let parsed = null;
  try {
    parsed = parseShadowList(trimmed, { currentColor: BLACK });
  } catch {
    return [];
  }
  if (!Array.isArray(parsed) || hasPercentageLength(trimmed)) return [];
  const out = [];
  for (const layer of parsed) {
    if (!layer || typeof layer !== 'object') return [];
    if (layer.inset === true || (Number.isFinite(layer.spread) && layer.spread !== 0)) return [];
    const x = Number(layer.offsetX);
    const y = Number(layer.offsetY);
    const blur = Number(layer.blur);
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(blur) || blur < 0) continue;
    const c = layer.color;
    if (!c || typeof c !== 'object') continue;
    const color = [clamp01(Number(c.r)), clamp01(Number(c.g)), clamp01(Number(c.b)), clamp01(Number(c.a))];
    if (!color.every(Number.isFinite) || !(color[3] > 0)) continue;
    out.push({ x, y, blur, color });
  }
  return out;
}

function sampleAnimatedShadowProperty(text, property) {
  const frames = [
    { offset: 0, declarations: { [property]: text } },
    { offset: 1, declarations: { [property]: text } },
  ];
  const sampled = sampleAnimatedStyle({
    style: { animation: 'sh 1s linear', fontSize: ANIM_FONT_SIZE, color: [0, 0, 0, 1] },
    keyframesOf: { sh: frames },
    timeMs: 0,
    viewport: ANIM_VIEWPORT,
    rootFontSize: ANIM_ROOT_FONT_SIZE,
  });
  if (property === 'box-shadow') {
    return sampled && sampled.shadowRef !== undefined ? sampled.shadowRef : null;
  }
  return sampled && sampled.textShadowRef !== undefined ? sampled.textShadowRef : null;
}

function assertRuntimeBoxLayers(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: expected null`);
    return;
  }
  assert.ok(Array.isArray(actual), `${label}: expected array`);
  assert.equal(actual.length, expected.length, `${label}: layer count`);
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    assert.deepEqual(Object.keys(a).sort(), ['blur', 'color', 'inset', 'spread', 'x', 'y'], `${label}[${i}] fields`);
    assertClose(a.x, e.x, `${label}[${i}].x`);
    assertClose(a.y, e.y, `${label}[${i}].y`);
    assertClose(a.blur, e.blur, `${label}[${i}].blur`);
    assertClose(a.spread, e.spread, `${label}[${i}].spread`);
    assertColorClose(a.color, e.color, `${label}[${i}].color`);
    assert.equal(a.inset, e.inset, `${label}[${i}].inset`);
  }
}

function assertTextLayers(actual, expected, label) {
  if (expected === null) {
    assert.equal(actual, null, `${label}: expected null`);
    return;
  }
  assert.ok(Array.isArray(actual), `${label}: expected array`);
  assert.equal(actual.length, expected.length, `${label}: layer count`);
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i];
    const e = expected[i];
    assert.deepEqual(Object.keys(a).sort(), ['blur', 'color', 'x', 'y'], `${label}[${i}] fields`);
    assertClose(a.x, e.x, `${label}[${i}].x`);
    assertClose(a.y, e.y, `${label}[${i}].y`);
    assertClose(a.blur, e.blur, `${label}[${i}].blur`);
    assertColorClose(a.color, e.color, `${label}[${i}].color`);
  }
}

test('M1461 golden fixtures: standard box-shadow/text-shadow strings compute to literal records', () => {
  const fixtures = [
    {
      text: '0 10px 30px red',
      box: [{ x: 0, y: 10, blur: 30, spread: 0, color: [1, 0, 0, 1], inset: false }],
      animatedTextShadow: [{ x: 0, y: 10, blur: 30, color: [1, 0, 0, 1] }],
      staticTextShadow: [{ x: 0, y: 10, blur: 30, color: [1, 0, 0, 1] }],
      geometry: { offsetX: 0, offsetY: 10, blur: 30, spread: 0 },
      outset: 55,
      boxOutset: 55,
    },
    {
      text: '#000 2px 3px 4px 5px',
      box: [{ x: 2, y: 3, blur: 4, spread: 5, color: [0, 0, 0, 1], inset: false }],
      animatedTextShadow: null,
      staticTextShadow: [],
      geometry: { offsetX: 2, offsetY: 3, blur: 4, spread: 5 },
      outset: 6 + 5 + Math.hypot(2, 3),
      boxOutset: 6 + 5 + Math.hypot(2, 3),
    },
    {
      text: 'rgba(0, 0, 0, 0.5) 0 10px 30px',
      box: [{ x: 0, y: 10, blur: 30, spread: 0, color: [0, 0, 0, 0.5], inset: false }],
      animatedTextShadow: [{ x: 0, y: 10, blur: 30, color: [0, 0, 0, 0.5] }],
      staticTextShadow: [{ x: 0, y: 10, blur: 30, color: [0, 0, 0, 0.5] }],
      geometry: { offsetX: 0, offsetY: 10, blur: 30, spread: 0 },
      outset: 55,
      boxOutset: 55,
    },
    {
      text: '0 10px 30px rgba(0, 0, 0, 0.5) inset',
      box: [{ x: 0, y: 10, blur: 30, spread: 0, color: [0, 0, 0, 0.5], inset: true }],
      animatedTextShadow: null,
      staticTextShadow: [],
      geometry: { offsetX: 0, offsetY: 10, blur: 30, spread: 0 },
      outset: 55,
      boxOutset: 0,
    },
    {
      text: 'rgb(10 20 30) 5px 8px 20px',
      box: [{ x: 5, y: 8, blur: 20, spread: 0, color: [10 / 255, 20 / 255, 30 / 255, 1], inset: false }],
      animatedTextShadow: [{ x: 5, y: 8, blur: 20, color: [10 / 255, 20 / 255, 30 / 255, 1] }],
      staticTextShadow: [{ x: 5, y: 8, blur: 20, color: [10 / 255, 20 / 255, 30 / 255, 1] }],
      geometry: { offsetX: 5, offsetY: 8, blur: 20, spread: 0 },
      outset: 30 + Math.hypot(5, 8),
      boxOutset: 30 + Math.hypot(5, 8),
    },
    {
      text: 'hsl(120 50% 40% / 0.5) 5px 8px 20px',
      box: [{ x: 5, y: 8, blur: 20, spread: 0, color: [0.2, 0.6, 0.2, 0.5], inset: false }],
      animatedTextShadow: [{ x: 5, y: 8, blur: 20, color: [0.2, 0.6, 0.2, 0.5] }],
      staticTextShadow: [{ x: 5, y: 8, blur: 20, color: [0.2, 0.6, 0.2, 0.5] }],
      geometry: { offsetX: 5, offsetY: 8, blur: 20, spread: 0 },
      outset: 30 + Math.hypot(5, 8),
      boxOutset: 30 + Math.hypot(5, 8),
    },
    {
      text: '0 1px 0 color-mix(in srgb, cyan 24%, transparent)',
      box: [{ x: 0, y: 1, blur: 0, spread: 0, color: [0, 1, 1, 0.24], inset: false }],
      animatedTextShadow: [{ x: 0, y: 1, blur: 0, color: [0, 1, 1, 0.24] }],
      staticTextShadow: [{ x: 0, y: 1, blur: 0, color: [0, 1, 1, 0.24] }],
      geometry: { offsetX: 0, offsetY: 1, blur: 0, spread: 0 },
      outset: 1,
      boxOutset: 1,
    },
    {
      text: 'oklch(0.5 0.2 120) 2px 3px',
      box: [{ x: 2, y: 3, blur: 0, spread: 0, color: [0.34215461809304254, 0.4377689839938342, 0, 1], inset: false }],
      animatedTextShadow: [{ x: 2, y: 3, blur: 0, color: [0.34215461809304254, 0.4377689839938342, 0, 1] }],
      staticTextShadow: [{ x: 2, y: 3, blur: 0, color: [0.34215461809304254, 0.4377689839938342, 0, 1] }],
      geometry: { offsetX: 2, offsetY: 3, blur: 0, spread: 0 },
      outset: Math.hypot(2, 3),
      boxOutset: Math.hypot(2, 3),
    },
    {
      text: '0 0 36px rgba(255, 203, 99, .18), 0 4px 0 rgba(0, 0, 0, .5)',
      box: [
        { x: 0, y: 0, blur: 36, spread: 0, color: [1, 203 / 255, 99 / 255, 0.18], inset: false },
        { x: 0, y: 4, blur: 0, spread: 0, color: [0, 0, 0, 0.5], inset: false },
      ],
      animatedTextShadow: [
        { x: 0, y: 0, blur: 36, color: [1, 203 / 255, 99 / 255, 0.18] },
        { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.5] },
      ],
      staticTextShadow: [
        { x: 0, y: 0, blur: 36, color: [1, 203 / 255, 99 / 255, 0.18] },
        { x: 0, y: 4, blur: 0, color: [0, 0, 0, 0.5] },
      ],
      geometry: null,
      outset: Math.max(54, Math.hypot(0, 4)),
      boxOutset: Math.max(54, Math.hypot(0, 4)),
    },
    {
      text: 'inset 1px 1px #fff, 2px 2px red',
      box: [
        { x: 1, y: 1, blur: 0, spread: 0, color: [1, 1, 1, 1], inset: true },
        { x: 2, y: 2, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false },
      ],
      animatedTextShadow: null,
      staticTextShadow: [],
      geometry: null,
      outset: Math.hypot(2, 2),
      boxOutset: Math.hypot(2, 2),
    },
  ];

  for (const fixture of fixtures) {
    const { text } = fixture;
    assertRuntimeBoxLayers(sampleAnimatedShadowProperty(text, 'box-shadow'), fixture.box, `box ${text}`);
    assertTextLayers(sampleAnimatedShadowProperty(text, 'text-shadow'), fixture.animatedTextShadow, `animated text-shadow ${text}`);
    assertTextLayers(normalizeTextShadowLayers(text), fixture.staticTextShadow, `static text-shadow ${text}`);
    if (fixture.geometry) {
      assert.deepEqual(parseShadowOutsetInput(text), fixture.geometry, `group geometry ${text}`);
    } else {
      assert.equal(parseShadowOutsetInput(text), null, `group geometry rejects list ${text}`);
    }
    assertClose(parseShadowOutset(text), fixture.outset, `group outset ${text}`);
    assertClose(parseShadowOutset(text, { boxShadow: true }), fixture.boxOutset, `group box outset ${text}`);
  }

  // Contextual lengths resolve only where a layout context exists (animated
  // render-plan); group-layer and static text-shadow reject relative units.
  assertRuntimeBoxLayers(
    sampleAnimatedShadowProperty('1em 2rem 3px red', 'box-shadow'),
    [{ x: 10, y: 32, blur: 3, spread: 0, color: [1, 0, 0, 1], inset: false }],
    'animated em/rem box-shadow with fontSize 10 / root 16',
  );
  assertRuntimeBoxLayers(
    sampleAnimatedShadowProperty('2vw 3vh 4px blue', 'box-shadow'),
    [{ x: 20, y: 24, blur: 4, spread: 0, color: [0, 0, 1, 1], inset: false }],
    'animated vw/vh box-shadow with 1000x800 viewport',
  );
  assertRuntimeBoxLayers(
    sampleAnimatedShadowProperty('calc(1px + 2px) 4px red', 'box-shadow'),
    [{ x: 3, y: 4, blur: 0, spread: 0, color: [1, 0, 0, 1], inset: false }],
    'animated calc() box-shadow',
  );
  assert.equal(parseShadowOutsetInput('1em 2rem 3px red'), null);
  assert.equal(parseShadowOutset('1em 2rem 3px red'), 0);
  assert.deepEqual(normalizeTextShadowLayers('1em 2rem 3px red'), []);

  // `none` is the empty list (canonical []), never an error.
  assert.deepEqual(parseShadowList('none'), []);
  assert.equal(parseShadowOutsetInput('none'), null);
  assert.equal(parseShadowOutset('none'), 0);
  assert.equal(parseShadowOutset('none', { boxShadow: true }), 0);
  assert.deepEqual(sampleAnimatedShadowProperty('none', 'box-shadow'), []);
  assert.deepEqual(sampleAnimatedShadowProperty('none', 'text-shadow'), []);
  assert.deepEqual(normalizeTextShadowLayers('none'), []);
});

test('M1461 CSS spec: shadow layers stay in source order (front-to-back)', () => {
  // CSS Backgrounds 3 §7.1 / Text Decoration 3: shadows are applied
  // front-to-back, the first shadow in the list paints on top. The canonical
  // parser and both module adapters preserve that list order verbatim.
  const text = '1px 1px 1px red, 2px 2px 2px lime, 3px 3px 3px blue';
  const canonical = parseShadowList(text);
  assert.deepEqual(canonical.map((layer) => layer.color.r === 1 && layer.color.g === 0 ? 'red' : layer.color.g === 1 ? 'lime' : 'blue'), ['red', 'lime', 'blue']);

  assertRuntimeBoxLayers(sampleAnimatedShadowProperty(text, 'box-shadow'), canonical.map((layer) => ({
    x: layer.offsetX,
    y: layer.offsetY,
    blur: layer.blur,
    spread: layer.spread,
    color: [layer.color.r, layer.color.g, layer.color.b, layer.color.a],
    inset: layer.inset === true,
  })), 'animated box-shadow order');

  assertTextLayers(sampleAnimatedShadowProperty(text, 'text-shadow'), canonical.map((layer) => ({
    x: layer.offsetX,
    y: layer.offsetY,
    blur: layer.blur,
    color: [layer.color.r, layer.color.g, layer.color.b, layer.color.a],
  })), 'animated text-shadow order');

  assertTextLayers(normalizeTextShadowLayers(text), canonical.map((layer) => ({
    x: layer.offsetX,
    y: layer.offsetY,
    blur: layer.blur,
    color: [layer.color.r, layer.color.g, layer.color.b, layer.color.a],
  })), 'static text-shadow order');

  // Group outset is max over layers (order-independent), while boxShadow skips
  // only layers flagged inset at any list position.
  const reversed = '3px 3px 3px blue, 2px 2px 2px lime, 1px 1px 1px red';
  assertClose(parseShadowOutset(text), parseShadowOutset(reversed), 'outset order-independent');
  assertClose(parseShadowOutset(text, { boxShadow: true }), parseShadowOutset(reversed, { boxShadow: true }), 'box outset order-independent');
  const insetLast = '1px 1px 1px red, inset 20px 20px 2px blue';
  const insetFirst = 'inset 20px 20px 2px blue, 1px 1px 1px red';
  const outerReach = shadowOutsetFor({ offsetX: 1, offsetY: 1, blur: 1, spread: 0 });
  assertClose(parseShadowOutset(insetLast, { boxShadow: true }), outerReach, 'inset last still skipped');
  assertClose(parseShadowOutset(insetFirst, { boxShadow: true }), outerReach, 'inset first still skipped');
  assertClose(parseShadowOutset(insetFirst), shadowOutsetFor({ offsetX: 20, offsetY: 20, blur: 2, spread: 0 }), 'text/drop-shadow ignores inset flag');
});

const ORDER_COLORS = [
  'red',
  'rgba(0, 0, 0, 0.5)',
  'rgb(0 0 0 / 50%)',
  'hsl(120 50% 40% / 0.5)',
  'oklch(0.5 0.2 120)',
  'color-mix(in srgb, cyan 24%, transparent)',
];
const ORDER_LENGTH_SETS = ['0 10px', '1px 2px 3px', '1px 2px 3px 4px'];
const ORDER_CASES = [];
for (const color of ORDER_COLORS) {
  for (const lengths of ORDER_LENGTH_SETS) {
    const tokens = lengths.split(' ');
    ORDER_CASES.push(
      `${lengths} ${color}`,
      `${color} ${lengths}`,
      `${tokens[0]} ${color} ${tokens.slice(1).join(' ')}`,
      `inset ${lengths} ${color}`,
      `${color} ${lengths} inset`,
      `inset ${color} ${lengths}`,
    );
  }
}

const EXPLICIT_CASES = [
  // 2/3/4 lengths, zeros, negatives, decimals, exponents, whitespace
  '0 0',
  '0 0 0',
  '0 0 0 0',
  '1px 2px',
  '1px 2px 3px',
  '1px 2px 3px 4px',
  '-1px -2px',
  '-1px -2px 3px',
  '-1px -2px 3px -4px',
  '+1px +2px',
  '.5px 1.5px 2px',
  '1e2px 2px',
  '1E2px 2Px',
  '1000000000px 0 0',
  '0 10px 30px',
  '0 20px 100px',
  '2px 3px 4px 5px',
  '0 0 0 10000px black',
  '-0px 1px 2px',
  '0.0px 0.0px 0.0px 0.0px',
  ' 0 10px 30px red ',
  '0 10px 30px   red',
  '0\t10px\t30px\tred',
  '0 10px 30px\nred',
  // Color positions and color spaces
  'red 1px 2px',
  '1px red 2px',
  '1px 2px red',
  'blue 1px',
  '0 0 blue',
  'rebeccapurple 1px 2px',
  'transparent 1px 2px',
  '1px 2px transparent',
  'currentColor 1px 2px',
  '1px currentColor 2px',
  'CURRENTCOLOR 1px 2px',
  '#000 1px 2px',
  '#fff 1px 2px',
  '#f00 1px 2px',
  '#ff000080 1px 2px',
  '#12345678 1px 2px',
  '#ABCDEF 1px 2px',
  '#abcd 1px 2px',
  'rgb(0, 0, 0) 1px 2px',
  'rgba(0, 0, 0, 0.5) 1px 2px',
  'rgb(255, 255, 255) 1px 2px',
  'rgb(10 20 30) 1px 2px',
  'rgb(10 20 30 / 50%) 1px 2px',
  'rgb(100%, 0%, 0%) 1px 2px',
  'hsl(120, 50%, 40%) 1px 2px',
  'hsla(0, 50%, 50%, 0.5) 1px 2px',
  'hwb(120 10% 20%) 1px 2px',
  'lab(50% 40 59.5) 1px 2px',
  'lch(50% 40 120) 1px 2px',
  'oklab(0.5 -0.1 0.1) 1px 2px',
  'oklch(0.5 0.2 120) 1px 2px',
  'color-mix(in srgb, red 50%, blue) 1px 2px',
  'color-mix(in srgb, cyan 24%, transparent) 0 1px 0',
  'COLOR-MIX(in srgb, cyan 24%, transparent) 0 1px 0',
  'rgba(255, 0, 0, 1) 10px 20px 8px 4px',
  'red 1px 2px 3px 4px',
  '1px 2px 3px 4px rgba(0,0,0,0.25)',
  // inset placement
  'inset 1px -2px',
  '1px -2px inset',
  'inset 0 10px 30px red',
  '0 10px 30px rgba(0, 0, 0, 0.5) inset',
  'inset 2px 3px 4px 5px',
  '2px 3px 4px 5px inset',
  'inset red 2px 3px',
  'red inset 2px 3px',
  'inset 0 0 0 10000px black',
  // Multi-layer lists (order preserved)
  '0 10px 30px red, 2px 2px 4px blue',
  'inset 0 10px 30px red, 2px 2px 4px blue',
  '0 10px 30px red, inset 2px 2px 4px blue',
  '0 0 2px #fff, 3px -4px 12px rgba(0, 0, 0, 0.3)',
  '0 0 36px rgba(255, 203, 99, .18), 0 4px 0 rgba(0, 0, 0, .5)',
  '1px 1px 2px red, 0 20px 100px blue',
  'inset 1px 1px #fff, 2px 2px red',
  '0 0 red, 1px 1px blue, 2px 2px green',
  '0 0 2px #fff, 3px -4px 12px rgba(0,0,0,0.3), inset 0 0 5px blue',
  '0 0 2px currentColor, 1px 1px 1px red',
  'none',
  'NONE',
  'None',
  // Relative units / math / percentages
  '1em 2em',
  '1em 2em red',
  '1em 2rem 3px red',
  '1rem 2px red',
  '1ch 2ch red',
  '2vw 3vh 4px blue',
  'calc(1px + 2px) 1px',
  'calc(1px + 2px) 4px red',
  'min(1px, 4px) 5px red',
  'max(1px, 4px) 5px red',
  'clamp(1px, 2px, 3px) 4px red',
  '10% 20%',
  '10% 2px red',
  '0 0 50% red',
  '0 0 10% 5px red',
  'calc(10% + 2px) 2px',
  'calc(10% + 2px) 2px red',
  // Invalid or edge declarations
  '',
  '   ',
  '\t\n',
  '10px',
  '1px',
  'red',
  'red blue 1px 2px',
  'inset inset 1px 2px',
  '1px 2px 3px 4px 5px',
  '10px 20px 30px 40px 50px',
  'inset 1px 2px 3px 4px 5px',
  'none 1px 2px',
  'auto 1px 2px',
  '1px onoff 2px',
  '1px 2px /',
  '1px 2px / 2',
  '0 10px 30px rgba(0,0,0,0.5) / 2',
  '1px 2px,',
  ', 1px 2px',
  '1px 2px, , 3px 4px',
  '1px 2px, garbage',
  ', ',
  'rgb(1,2) 1px 2px',
  'unknown(1) 2px 3px',
  '"1px 2px"',
  "'1px 2px'",
  '1px 2px 3px red extra',
  'inset',
  '0 0 0 0 0 0',
  '1.2.3px 2px',
  '--x 1px 2px',
  'var(--shadow)',
  '0 0 10px rgba(0,0,0,0.5) extra',
  '0 0 -5px red',
  'inset 0 0 -5px red',
  '0 0 -5px 2px red',
  '1px 2px 3px 0 red',
  '1px 2px 3px 1px red',
  'inset 2px 2px red',
  'transparent 1px 2px 3px 4px',
  '1px 2px 3px 4px transparent',
  'rgba(0,0,0,0) 1px 2px',
  '0 0 4px rgba(0,0,0,0)',
  '0 0 4px hsla(0, 0%, 0%, 0)',
  'currentColor 0 0 2px',
  '0 0 2px currentColor',
  'inherit',
  'initial',
  'unset',
  '0 0 10px 5px rgba(1, 2, 3, 0.25)',
  '1px 2px 3px 4px #ABCDEF',
  '1px 2px 3px 4px #abcd',
  '0 10px 30px red,',
  '5px 5px 10px blue',
  '0 4px 0 rgba(0, 0, 0, 0.5)',
  '0 0 36px rgba(255, 203, 99, .18)',
  '2px 2px 4px rgba(255, 0, 0, 0.5)',
  'inset 0 2px 4px rgba(0, 0, 0, 0.5)',
  '0 0 1px 0 red',
  '0 0 0 red',
  '1px 1px 0 0 red',
  '0 0 0 0 blue',
];

const PARITY_STRINGS = [...new Set([...ORDER_CASES, ...EXPLICIT_CASES])];

test('M1461 parity corpus: at least 150 distinct shadow strings', () => {
  assert.ok(PARITY_STRINGS.length >= 150, `expected >=150 parity strings, got ${PARITY_STRINGS.length}`);
});

test('M1461 parity: group-layer and render-plan shadow parsing forward bound kernel parseShadowList results', () => {
  for (const text of PARITY_STRINGS) {
    const label = JSON.stringify(text);
    const canonical = parseShadowList(text);
    const canonicalLayers = Array.isArray(canonical) ? canonical : null;

    // group-layer.parseShadowOutsetInput: one-layer geometry adapter
    const geometry = parseShadowOutsetInput(text);
    if (canonicalLayers && canonicalLayers.length === 1) {
      const layer = canonicalLayers[0];
      assert.ok(geometry, `${label}: expected geometry`);
      assert.deepEqual(Object.keys(geometry).sort(), ['blur', 'offsetX', 'offsetY', 'spread'], `${label}: geometry fields`);
      assertClose(geometry.offsetX, layer.offsetX, `${label}: geometry.offsetX`);
      assertClose(geometry.offsetY, layer.offsetY, `${label}: geometry.offsetY`);
      assertClose(geometry.blur, Math.max(0, layer.blur), `${label}: geometry.blur`);
      assertClose(geometry.spread, layer.spread, `${label}: geometry.spread`);
    } else {
      assert.equal(geometry, null, `${label}: expected null geometry`);
    }

    // group-layer.parseShadowOutset: max reach, inset skipped for box-shadow
    const expectedOutset = canonicalLayers
      ? Math.max(0, ...canonicalLayers.map((layer) => shadowOutsetFor(layer)))
      : 0;
    const expectedBoxOutset = canonicalLayers
      ? Math.max(0, ...canonicalLayers.filter((layer) => layer.inset !== true).map((layer) => shadowOutsetFor(layer)))
      : 0;
    assertClose(parseShadowOutset(text), expectedOutset, `${label}: parseShadowOutset`);
    assertClose(parseShadowOutset(text, { boxShadow: true }), expectedBoxOutset, `${label}: parseShadowOutset boxShadow`);

    // render-plan animated box-shadow (contextual lengths, percentage guard)
    const expectedBox = canonicalRuntimeLayers(text, { currentColor: BLACK, lengthCtx: ANIM_LENGTH_CTX });
    const actualBox = sampleAnimatedShadowProperty(text, 'box-shadow');
    assertRuntimeBoxLayers(actualBox, expectedBox, `${label}: animated box-shadow`);

    // render-plan animated text-shadow (same parser, spread/inset reject)
    const expectedAnimatedText = expectedAnimatedTextShadow(text);
    const actualAnimatedText = sampleAnimatedShadowProperty(text, 'text-shadow');
    assertTextLayers(actualAnimatedText, expectedAnimatedText, `${label}: animated text-shadow`);

    // render-plan static text-shadow (no layout context: relative units/% reject)
    const expectedStaticText = expectedStaticTextShadow(text);
    const actualStaticText = normalizeTextShadowLayers(text);
    assertTextLayers(actualStaticText, expectedStaticText, `${label}: static text-shadow`);
  }
});

test('M1461 spec grammar: invalid shadow declarations are rejected across group-layer and render-plan', () => {
  const invalid = [
    '',
    '   ',
    '10px',
    '1px',
    'red',
    'red blue 1px 2px',
    'inset inset 1px 2px',
    '1px 2px 3px 4px 5px',
    'none 1px 2px',
    'auto 1px 2px',
    '10% 2px red',
    '0 0 50% red',
    'calc(10% + 2px) 2px red',
    '1px 2px,',
    ', 1px 2px',
    '1px 2px, garbage',
    'rgb(1,2) 1px 2px',
    'var(--shadow)',
  ];
  for (const text of invalid) {
    const label = JSON.stringify(text);
    assert.equal(parseShadowList(text), null, `${label}: kernel rejects`);
    assert.equal(parseShadowOutsetInput(text), null, `${label}: group geometry rejects`);
    assert.equal(parseShadowOutset(text), 0, `${label}: group outset rejects`);
    assert.equal(parseShadowOutset(text, { boxShadow: true }), 0, `${label}: group box outset rejects`);
    assert.deepEqual(normalizeTextShadowLayers(text), [], `${label}: static text-shadow rejects`);
    assert.equal(sampleAnimatedShadowProperty(text, 'box-shadow'), null, `${label}: animated box-shadow rejects`);
  }

  // Percentages are invalid shadow lengths per CSS Backgrounds 3 / Text
  // Decoration 3. The animated parser rejects them even though kernel
  // parseShadowList resolves them when lengthCtx is supplied (reported gap).
  assert.equal(sampleAnimatedShadowProperty('10% 2px red', 'box-shadow'), null);
  assert.equal(sampleAnimatedShadowProperty('10% 2px red', 'text-shadow'), null);
  // rgb(100%, 0%, 0%) = pure red (1, 0, 0, 1) per CSS Color 4.
  assert.deepEqual(parseShadowList('rgb(100%, 0%, 0%) 1px 2px'), [
    { offsetX: 1, offsetY: 2, blur: 0, spread: 0, color: { r: 1, g: 0, b: 0, a: 1 }, inset: false },
  ]);
});

test('M1461 hostile/non-string inputs preserve each exported function contract', () => {
  const nonStrings = [
    null,
    undefined,
    42,
    NaN,
    Infinity,
    true,
    false,
    Symbol('shadow'),
    () => {},
    {},
    [],
    new Uint8Array(0),
    new String('0 1px 2px'),
  ];
  for (const value of nonStrings) {
    const label = String(typeof value === 'symbol' ? 'Symbol(shadow)' : value);
    assert.equal(parseShadowOutsetInput(value), null, `${label}: group geometry`);
    assert.equal(parseShadowOutset(value), 0, `${label}: group outset`);
    assert.equal(parseShadowOutset(value, { boxShadow: true }), 0, `${label}: group box outset`);
    assert.deepEqual(normalizeTextShadowLayers(value), [], `${label}: static text-shadow`);
  }

  // Structured non-string shapes keep their existing accepted forms/defaults.
  assert.deepEqual(parseShadowOutsetInput({ dx: 5, dy: -5, blurRadius: 10, spread: 1 }),
    { offsetX: 5, offsetY: -5, blur: 10, spread: 1 });
  assert.deepEqual(parseShadowOutsetInput({ x: 5, y: -5, blur: 10 }),
    { offsetX: 5, offsetY: -5, blur: 10, spread: 0 });
  assert.deepEqual(parseShadowOutsetInput([5, -5, 10, 1]),
    { offsetX: 5, offsetY: -5, blur: 10, spread: 1 });
  assert.deepEqual(parseShadowOutsetInput(new Float32Array([5, -5, 10, 1])),
    { offsetX: 5, offsetY: -5, blur: 10, spread: 1 });
  assert.equal(parseShadowOutsetInput([5]), null);
  assert.equal(parseShadowOutsetInput({ offsetX: 'bad', offsetY: 2 }), null);
  assert.deepEqual(parseShadowOutsetInput({ offsetX: 0, offsetY: 10, blur: -4, spread: 2 }),
    { offsetX: 0, offsetY: 10, blur: 0, spread: 2 });

  // ADR-037: hostile getters on read fields propagate verbatim without fail-soft [] fallback.
  const evilTextShadow = new Error('evil textShadow');
  assert.throws(
    () => normalizeTextShadowLayers({ get textShadow() { throw evilTextShadow; } }),
    (err) => err === evilTextShadow,
  );
  const evilX = new Error('evil x');
  assert.throws(
    () => normalizeTextShadowLayers([{ get x() { throw evilX; } }]),
    (err) => err === evilX,
  );
  assert.deepEqual(normalizeTextShadowLayers({ get boxShadow() { throw new Error('evil'); } }), []);
  const hostileInset = { get inset() { throw new Error('evil'); } };
  assert.throws(
    () => parseShadowOutset(hostileInset, { boxShadow: true }),
    (err) => err instanceof Error && err.message === 'evil',
  );
});
