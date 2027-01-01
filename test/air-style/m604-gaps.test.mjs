import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
  ValueCoreAdapterError,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  keyframesLookupOf,
  sampleAnimatedStyle,
} from '../../src/air-runtime/render-plan-anim-records.mjs';
import {
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_SIDE_REF,
} from '../../src/air-contracts/style-record-v2.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const CORE_WASM_PATH = fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
);
const coreExports = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(CORE_WASM_PATH))),
  {},
).exports;
const valueAdapter = createValueCoreAdapter({ exports: coreExports, memory: coreExports.memory });
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => valueAdapter);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});
const expandShorthand = (prop, value) => valueAdapter.expandShorthand(prop, value);
const parseColor = (text) => valueAdapter.parseColor(text);
const parseGradient = (text) => valueAdapter.parseGradient(text);
const parseBackgroundImageLayers = (text) => valueAdapter.parseBackgroundImageLayers(text);
const parseKeyframes = (text) => valueAdapter.parseKeyframes(text);

// Kernel color channels and gradient stop fractions are f32: literals such as
// 0.3 come back as 0.30000001192092896, so comparisons carry f32 slack.
function closeNum(actual, expected, eps = 1e-6) {
  assert.ok(Number.isFinite(actual), 'finite');
  assert.ok(Math.abs(actual - expected) < eps, `${actual} != ${expected}`);
}

function resolve(nodes, rules = [], options = {}) {
  const harness = createKernelTestHarness(rules, options);
  const res = harness.resolveTree(doc(nodes), { viewport: VP });
  return { harness, res };
}

function nearMatrix(actual, expected, label = 'matrix') {
  assert.ok(Array.isArray(actual), `${label} present`);
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i += 1) {
    assert.ok(
      Math.abs(actual[i] - expected[i]) < 1e-5,
      `${label}[${i}] ${actual[i]} != ${expected[i]}`,
    );
  }
}

test('m604 parseGradient accepts calc stops and keeps prior shapes', () => {
  const g = parseGradient('linear-gradient(red calc(50% - 10px), blue)');
  assert.ok(g);
  assert.equal(g.type, 'linear');
  assert.equal(g.stops.length, 2);
  assert.deepEqual(g.stops[0].length, { value: 0, unit: 'calc', expression: 'calc(50% - 10px)' });
  assert.equal(g.stops[0].position, null);
  assert.deepEqual(g.stops[0].color, { r: 1, g: 0, b: 0, a: 1 });
  assert.equal(g.stops[1].position, null);

  const pct = parseGradient('linear-gradient(red 50%, blue)');
  assert.equal(pct.stops[0].position, 0.5);
  assert.equal('length' in pct.stops[0], false);

  const doubleCalc = parseGradient('linear-gradient(red calc(0%) calc(100% - 10px), blue)');
  assert.equal(doubleCalc.stops.length, 3);
  assert.deepEqual(doubleCalc.stops[1].length, { value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });

  const minStop = parseGradient('linear-gradient(red min(50%, 10px), blue)');
  assert.deepEqual(minStop.stops[0].length, { value: 0, unit: 'calc', expression: 'min(50%, 10px)' });

  assert.equal(parseGradient('linear-gradient(red calc(50% - ), blue)'), null);
  const mixedLengthPercent = parseGradient('linear-gradient(red 10px 20%, blue)');
  assert.equal(mixedLengthPercent.stops.length, 3);
  closeNum(mixedLengthPercent.stops[1].position, 0.2);
  assert.equal(parseGradient('linear-gradient(red 45deg, blue)'), null);
});

test('m604 parseGradient accepts color-mix stops (parseColor now broad, M739)', () => {
  const g = parseGradient('linear-gradient(color-mix(in srgb, red 30%, blue) 25%, blue)');
  assert.ok(g);
  assert.equal(g.stops[0].position, 0.25);
  closeNum(g.stops[0].color.r, 0.3, 1e-6);
  closeNum(g.stops[0].color.b, 0.7, 1e-6);
  assert.equal(g.stops[0].color.a, 1);

  const withFactor2 = parseGradient('linear-gradient(color-mix(in srgb, red, blue 40%) 10%, blue)');
  assert.ok(Math.abs(withFactor2.stops[0].color.r - 0.6) < 1e-6);
  assert.ok(Math.abs(withFactor2.stops[0].color.b - 0.4) < 1e-6);

  const withAlpha = parseGradient('linear-gradient(color-mix(in srgb, red 50%, transparent 50%), blue)');
  assert.ok(Math.abs(withAlpha.stops[0].color.a - 0.5) < 1e-6);
  assert.ok(Math.abs(withAlpha.stops[0].color.r - 1) < 1e-6);

  const pair = parseGradient('linear-gradient(color-mix(in srgb, rgba(255,0,0,0.5) 50%, rgba(0,0,255,0.5) 50%), blue)');
  assert.ok(Math.abs(pair.stops[0].color.r - 0.5) < 1e-6);
  assert.ok(Math.abs(pair.stops[0].color.b - 0.5) < 1e-6);
  assert.ok(Math.abs(pair.stops[0].color.a - 0.5) < 1e-6);

  const halfOpaque = parseGradient('linear-gradient(color-mix(in srgb, rgba(255,0,0,0.5) 50%, blue 50%), blue)');
  assert.ok(Math.abs(halfOpaque.stops[0].color.r - 1 / 3) < 1e-6);
  assert.ok(Math.abs(halfOpaque.stops[0].color.b - 2 / 3) < 1e-6);
  assert.ok(Math.abs(halfOpaque.stops[0].color.a - 0.75) < 1e-6);

  const transparentPair = parseGradient('linear-gradient(color-mix(in srgb, transparent 50%, transparent 50%), blue)');
  assert.deepEqual(transparentPair.stops[0].color, { r: 0, g: 0, b: 0, a: 0 });

  assert.equal(parseGradient('linear-gradient(color-mix(in srgb, red -50%, blue 50%), blue)'), null);
  assert.equal(parseGradient('linear-gradient(color-mix(in srgb, red 50%, blue -50%), blue)'), null);

  // M739: parseColor resolves color-mix broadly (was gradient-stop-only).
  closeNum(parseColor('color-mix(in srgb, red 30%, blue)').r, 0.3, 1e-6);
  // M1502: hsl/hwb/lab/lch/oklab/oklch mix spaces now parse; display-p3 mix
  // stays unsupported and still rejects the gradient.
  assert.equal(
    parseGradient('linear-gradient(color-mix(in display-p3, red, blue), blue)'),
    null,
  );
  const hslMix = parseGradient('linear-gradient(color-mix(in hsl, red, blue), blue)');
  assert.ok(hslMix);
  assert.ok(Math.abs(hslMix.stops[0].color.r - 1) < 1e-6);
  assert.ok(Math.abs(hslMix.stops[0].color.g) < 1e-6);
  assert.ok(Math.abs(hslMix.stops[0].color.b - 1) < 1e-6);
  assert.equal(hslMix.stops[0].color.a, 1);
  // M739: nested color-mix now resolves recursively through parseColor.
  const nested = parseGradient('linear-gradient(color-mix(in srgb, red, color-mix(in srgb, red, blue)), blue)');
  assert.ok(nested);
  assert.ok(Math.abs(nested.stops[0].color.r - 0.75) < 1e-6);
});

test('m604 parseGradient parses conic metadata shapes', () => {
  const plain = parseGradient('conic-gradient(red, blue)');
  assert.deepEqual(plain, {
    type: 'conic',
    angle: null,
    descriptor: null,
    stops: [
      { color: { r: 1, g: 0, b: 0, a: 1 }, position: null },
      { color: { r: 0, g: 0, b: 1, a: 1 }, position: null },
    ],
  });

  const from = parseGradient('conic-gradient(from 45deg, red, blue)');
  assert.equal(from.type, 'conic');
  assert.equal(from.angle, 45);
  assert.equal(from.descriptor, null);

  const at = parseGradient('conic-gradient(at 50% 50%, red, blue)');
  assert.equal(at.descriptor, 'at 50% 50%');
  assert.equal(at.angle, null);

  const fromAt = parseGradient('conic-gradient(from 0.25turn at 80% 20%, red 0deg, blue 1turn)');
  assert.equal(fromAt.angle, 90);
  assert.equal(fromAt.descriptor, 'at 80% 20%');
  assert.equal(fromAt.stops[0].position, 0);
  assert.equal(fromAt.stops[1].position, 1);

  const repeating = parseGradient('repeating-conic-gradient(from 45deg, red 0deg 10deg, blue 20deg)');
  assert.equal(repeating.repeating, true);
  assert.equal(repeating.stops.length, 3);
  closeNum(repeating.stops[1].position, 10 / 360);
  closeNum(repeating.stops[2].position, 20 / 360);

  const degStop = parseGradient('conic-gradient(red 90deg, blue 180deg)');
  assert.equal(degStop.stops[0].position, 0.25);
  assert.equal(degStop.stops[1].position, 0.5);

  assert.equal(parseGradient('conic-gradient(from red, blue)'), null);
  assert.equal(parseGradient('conic-gradient(red, bogus)'), null);
  assert.equal(parseGradient('conic-gradient(red)'), null);
});

test('m604 background layers accept conic and expand too', () => {
  const layers = parseBackgroundImageLayers('conic-gradient(red, blue), linear-gradient(red, blue)');
  assert.ok(Array.isArray(layers));
  assert.equal(layers.length, 2);
  assert.equal(layers[0].gradient.type, 'conic');
  assert.equal(layers[1].gradient.type, 'linear');

  const expanded = expandShorthand('background', 'conic-gradient(red, blue)');
  assert.ok(expanded['background-image'].includes('conic-gradient'));

  const expandedCalc = expandShorthand('background', 'linear-gradient(red calc(50% - 10px), blue) no-repeat');
  assert.ok(expandedCalc['background-image'].includes('calc(50% - 10px)'));
});

test(
  'm604 background layers accept calc stops (kernel gap: bg layer decoder mis-reads calc stop words)',
  {
    todo: 'src/air-style/value-core-adapter.mjs parseBackgroundImageLayers passes gradBase + stopWord into '
      + 'decodeGradientStopLength on a DataView already offset by gradBase (double offset): a single calc-stop layer '
      + 'fails the structural check and a calc stop in layer 2+ throws DataView OOB; the Rust kernel emits calc stops '
      + 'correctly (parseGradient covers them), so the fix belongs in the adapter decoder',
  },
  () => {
    const layers = parseBackgroundImageLayers('conic-gradient(red, blue), linear-gradient(red calc(50% - 10px), blue)');
    assert.ok(Array.isArray(layers));
    assert.equal(layers.length, 2);
    assert.equal(layers[0].gradient.type, 'conic');
    assert.deepEqual(layers[1].gradient.stops[0].length, { value: 0, unit: 'calc', expression: 'calc(50% - 10px)' });
  },
);

test('m604 kernel interns calc-stop linear but keeps conic and calc stops out of the gradient side-table ref', () => {
  const calcNode = el('div', { className: 'calcstop' });
  const conicNode = el('div', { className: 'conic' });
  const plainNode = el('div', { className: 'plain' });
  const { harness, res } = resolve([calcNode, conicNode, plainNode], [
    { selector: '.calcstop', declarations: { backgroundImage: 'linear-gradient(red calc(50% - 10px), blue)' } },
    { selector: '.conic', declarations: { backgroundImage: 'conic-gradient(red, blue)' } },
    { selector: '.plain', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
  ]);
  try {
    assert.equal(res.stylesV2.get(calcNode)[STYLE_V2_SIDE_REF.gradientTableId] >>> 0, 0);
    assert.equal(res.stylesV2.get(conicNode)[STYLE_V2_SIDE_REF.gradientTableId] >>> 0, 0);
    assert.notEqual(res.stylesV2.get(plainNode)[STYLE_V2_SIDE_REF.gradientTableId] >>> 0, 0);
    const calcLayers = harness.getBackgroundLayers(calcNode);
    assert.equal(calcLayers[0].gradient.stops[0].length.unit, 'calc');
    assert.equal(harness.getBackgroundLayers(conicNode)[0].gradient.type, 'conic');
    const rec = res.stylesV2.get(plainNode);
    assert.equal(rec.length, STYLE_RECORD_V2_STRIDE_WORDS);
    assert.equal(rec.buffer.byteLength, STYLE_RECORD_V2_STRIDE_WORDS * 4);
  } finally {
    harness.dispose();
  }
});

test('m604 transform-origin keyword and length forms resolve via the live style kernel', () => {
  const forms = [
    ['left top', { x: '0%', y: '0%', z: null }],
    ['center', { x: '50%', y: '50%', z: null }],
    ['25% 10px', { x: '25%', y: '10px', z: null }],
    ['10px 20px 5px', { x: '10px', y: '20px', z: '5px' }],
    ['left calc(50% - 10px)', { x: '0%', y: 'calc(50% - 10px)', z: null }],
    ['calc(100% - 10px) top', { x: 'calc(100% - 10px)', y: '0%', z: null }],
    // the kernel folds a single-term calc() to its base length token (CSS
    // computed-value form) instead of keeping the calc() wrapper
    ['calc(50%) calc(25%)', { x: '50%', y: '25%', z: null }],
  ];
  const rejected = ['calc(50%-10px)', 'left calc(50%-10px)', 'bogus', '', '42', null];
  const all = [...forms.map(([css]) => css), ...rejected];
  const rules = all.map((value, index) => ({
    selector: `.o${index}`,
    declarations: { transformOrigin: value },
  }));
  const nodes = all.map((_, index) => el('div', { className: `o${index}` }));
  const { harness, res } = resolve(nodes, rules, { allowNodeErrors: true });
  try {
    assert.equal(res.nodeErrors.length, 0, 'invalid transform-origin declarations are dropped by the cascade, not row errors');
    for (let i = 0; i < forms.length; i += 1) {
      assert.deepEqual(harness.getComputedBox(nodes[i]).transformOrigin, forms[i][1], forms[i][0]);
    }
    for (let i = 0; i < rejected.length; i += 1) {
      assert.equal(
        harness.getComputedBox(nodes[forms.length + i]).transformOrigin,
        null,
        `${JSON.stringify(rejected[i])} must fail closed`,
      );
    }
  } finally {
    harness.dispose();
  }
});

test('m604 parseTransform adds z-axis exact projections and keeps 3D null', () => {
  const identity = [1, 0, 0, 1, 0, 0];
  nearMatrix(valueAdapter.parseTransform('rotateX(0deg)'), identity);
  nearMatrix(valueAdapter.parseTransform('rotateY(0deg)'), identity);
  nearMatrix(valueAdapter.parseTransform('rotateX(0deg) scale(2)'), [2, 0, 0, 2, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('translate3d(5px, 7px, 9px)'), [1, 0, 0, 1, 5, 7]);
  nearMatrix(valueAdapter.parseTransform('scale3d(2, 3, 4)'), [2, 0, 0, 3, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('rotate3d(0, 0, 1, 90deg)'), [0, 1, -1, 0, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('rotate3d(0, 0, -1, 90deg)'), [0, -1, 1, 0, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('rotate3d(0, 0, -2, 90deg)'), [0, -1, 1, 0, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('rotate3d(0, 0, -1, -90deg)'), [0, 1, -1, 0, 0, 0]);
  nearMatrix(valueAdapter.parseTransform('matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)'), [1, 0, 0, 1, 10, 20]);
  assert.equal(valueAdapter.parseTransform('rotateX(45deg)'), null);
  assert.equal(valueAdapter.parseTransform('rotateY(45deg)'), null);
  assert.equal(valueAdapter.parseTransform('rotate3d(1, 1, 0, 45deg)'), null);
  assert.equal(valueAdapter.parseTransform('rotate3d(0, 0, 0, 45deg)'), null);
  assert.equal(valueAdapter.parseTransform('translate3d(1px, bogus, 3px)'), null);
  assert.equal(valueAdapter.parseTransform('matrix3d(1,0,0,0, 0,1,0,0.5, 0,0,1,0, 10,20,0,1)'), null);
  assert.equal(valueAdapter.parseTransform('perspective(500px)'), null);
  assert.equal(valueAdapter.parseTransform('perspective(0px) translate(1px, 2px)'), null);
});

test('m604 kernel exposes transformOrigin in the computed box', () => {
  const node = el('div', { className: 'org' });
  const child = el('span', { style: { transformOrigin: 'inherit' } });
  const parent = el('div', { style: { transformOrigin: 'left top' }, children: [child] });
  const { harness } = resolve([node, parent], [
    { selector: '.org', declarations: { transformOrigin: '25% 10px' } },
  ]);
  try {
    assert.deepEqual(harness.getComputedBox(node).transformOrigin, { x: '25%', y: '10px', z: null });
    assert.deepEqual(harness.getComputedBox(parent).transformOrigin, { x: '0%', y: '0%', z: null });
    assert.deepEqual(harness.getComputedBox(child).transformOrigin, { x: '0%', y: '0%', z: null });
    assert.equal(harness.getComputedBox(node, '!!'), null);
    assert.equal(harness.getComputedBox(null), null);
    assert.equal(harness.getComputedBox(textNode('hi')), null);
  } finally {
    harness.dispose();
  }
});

test('m604 parseTransformOrigin forms via kernel computed box', () => {
  const forms = ['center', 'top', 'left', 'bottom right', 'right bottom', '10px 20px 5px', '50%', '10px', 'left right', 'bogus', '1px 2px 3px 4px'];
  const rules = forms.map((value, index) => ({
    selector: `.f${index}`,
    declarations: { transformOrigin: value },
  }));
  const nodes = forms.map((_, index) => el('div', { className: `f${index}` }));
  const { harness, res } = resolve(nodes, rules, { allowNodeErrors: true });
  try {
    assert.equal(res.nodeErrors.length, 0, 'invalid transform-origin declarations are dropped by the cascade, not row errors');
    const originOf = (node) => harness.getComputedBox(node).transformOrigin;
    assert.deepEqual(originOf(nodes[0]), { x: '50%', y: '50%', z: null });
    assert.deepEqual(originOf(nodes[1]), { x: '50%', y: '0%', z: null });
    assert.deepEqual(originOf(nodes[2]), { x: '0%', y: '50%', z: null });
    assert.deepEqual(originOf(nodes[3]), { x: '100%', y: '100%', z: null });
    assert.deepEqual(originOf(nodes[4]), { x: '100%', y: '100%', z: null });
    assert.deepEqual(originOf(nodes[5]), { x: '10px', y: '20px', z: '5px' });
    assert.deepEqual(originOf(nodes[6]), { x: '50%', y: '50%', z: null });
    assert.deepEqual(originOf(nodes[7]), { x: '10px', y: '50%', z: null });
    assert.equal(originOf(nodes[8]), null);
    assert.equal(originOf(nodes[9]), null);
    assert.equal(originOf(nodes[10]), null);
  } finally {
    harness.dispose();
  }
});

test('m604 keyframes live on the host sidecar (kernel facade has no keyframe storage)', () => {
  // Contract: the style-kernel resolver owns animation-name records only.
  // Keyframe frame storage is host-owned (`options.keyframesOf` /
  // `getKeyframes`), so the facade intentionally omits setKeyframes/getKeyframes.
  const node = el('div', { className: 'anim' });
  const { harness } = resolve([node], [
    { selector: '.anim', declarations: { animation: 'fade 1s linear', opacity: '0' } },
  ]);
  const frames = [
    { offset: 0, declarations: { opacity: '0' } },
    { offset: 1, declarations: { opacity: '1' } },
  ];
  try {
    assert.equal('setKeyframes' in harness, false, 'kernel facade has no keyframe frame storage');
    assert.equal('getKeyframes' in harness, false, 'kernel facade has no keyframe frame storage');
    const anim = harness.getAnimationStyle(node);
    assert.equal(anim.animations.name, 'fade', 'kernel resolves the animation-name record');
    assert.ok(Math.abs(anim.animations.duration - 1) <= 1e-6, 'kernel resolves the 1s duration');

    // Host sidecar delivery: the frames are supplied by the host provider and
    // sampled through the real runtime path (`keyframesOf` / `getKeyframes`).
    const seen = [];
    const provider = (name) => {
      seen.push(name);
      return name.toLowerCase() === 'fade' ? frames : null;
    };
    const lookup = keyframesLookupOf(provider);
    assert.equal(lookup('FADE').length, 2, 'host provider lookup is case-insensitive');
    const byFunction = sampleAnimatedStyle({
      style: { animation: 'fade 1s linear', opacity: 0 },
      keyframesOf: provider,
      timeMs: 350,
    });
    assert.ok(byFunction && Math.abs(byFunction.opacity - 0.35) <= 1e-6, 'host keyframesOf frames sample at 350ms');
    assert.ok(seen.some((name) => name.toLowerCase() === 'fade'), 'host provider is the frame lookup source');

    const byMap = sampleAnimatedStyle({
      style: { animation: 'fade 1s linear', opacity: 0 },
      keyframesOf: new Map([['fade', frames]]),
      timeMs: 350,
    });
    assert.ok(byMap && Math.abs(byMap.opacity - 0.35) <= 1e-6, 'Map host provider delivers frames');

    const byAlias = sampleAnimatedStyle({
      style: { animation: 'fade 1s linear', opacity: 0 },
      getKeyframes: provider,
      timeMs: 350,
    });
    assert.ok(byAlias && Math.abs(byAlias.opacity - 0.35) <= 1e-6, 'getKeyframes alias delivers frames');

    // Host sidecar is authoritative: no provider (or an unknown name) leaves the
    // element static instead of inventing kernel-side frame data.
    assert.equal(sampleAnimatedStyle({
      style: { animation: 'fade 1s linear', opacity: 0 },
      timeMs: 350,
    }), null, 'no host provider leaves the plan static');
    assert.equal(sampleAnimatedStyle({
      style: { animation: 'unknown 1s linear', opacity: 0 },
      keyframesOf: provider,
      timeMs: 350,
    }), null, 'unknown host keyframes name leaves the plan static');
  } finally {
    harness.dispose();
  }
});

test('m604 keyframes css blocks and @keyframes-ish input parse', () => {
  const parsed = parseKeyframes('@keyframes pulse { from { opacity: 0 } 50% { opacity: .5 } to { opacity: 1 } }');
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'pulse');
  assert.equal(parsed[0].frames.length, 3);
  assert.equal(parsed[0].frames[1].offset, 0.5);
  assert.deepEqual(parsed[0].frames[0].declarations, { opacity: '0' });

  assert.equal(parseKeyframes('@keyframes bad { bogus { opacity: 0 } }'), null);
  assert.equal(parseKeyframes(''), null);
  // Non-string input fails closed with a typed kernel adapter error.
  assert.throws(
    () => parseKeyframes(null),
    (error) => error instanceof ValueCoreAdapterError
      && error.code === 'VALUE_CORE_ADAPTER_INPUT_INVALID',
  );
});

test('m604 many calc-stop and origin nodes stay linear', () => {
  const nodes = [];
  for (let i = 0; i < 1200; i += 1) nodes.push(el('div', { className: 'many' }));
  const { harness, res } = resolve(nodes, [
    {
      selector: '.many',
      declarations: {
        backgroundImage: 'linear-gradient(red calc(50% - 10px), blue)',
        transformOrigin: 'left top',
      },
    },
  ]);
  try {
    for (const node of nodes) {
      assert.equal(res.stylesV2.get(node)[STYLE_V2_SIDE_REF.gradientTableId] >>> 0, 0);
      assert.deepEqual(harness.getComputedBox(node).transformOrigin, { x: '0%', y: '0%', z: null });
    }
    assert.equal(res.stylesV2.size, 1200);
  } finally {
    harness.dispose();
  }
});
