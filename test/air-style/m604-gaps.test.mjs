import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, parseTransform, parseTransformOrigin } from '../../src/air-style/resolver.mjs';
import {
  expandShorthand,
  parseColor,
  parseGradient,
  parseBackgroundImageLayers,
  parseKeyframes,
} from '../../src/air-style/values.mjs';
import {
  AUX_NONE,
  STYLE_RECORD_BYTES,
  STYLE_STRIDE_U32,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { doc, el, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolve(nodes, rules = [], options = {}) {
  const resolver = new StyleResolver(options);
  resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function nearMatrix(actual, expected, label = 'matrix') {
  assert.ok(Array.isArray(actual), `${label} present`);
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) < 1e-9, `${label}[${i}] ${actual[i]} != ${expected[i]}`);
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
  assert.equal(mixedLengthPercent.stops[1].position, 0.2);
  assert.equal(parseGradient('linear-gradient(red 45deg, blue)'), null);
});

test('m604 parseGradient accepts color-mix stops (parseColor now broad, M739)', () => {
  const g = parseGradient('linear-gradient(color-mix(in srgb, red 30%, blue) 25%, blue)');
  assert.ok(g);
  assert.equal(g.stops[0].position, 0.25);
  assert.ok(Math.abs(g.stops[0].color.r - 0.3) < 1e-9);
  assert.ok(Math.abs(g.stops[0].color.b - 0.7) < 1e-9);
  assert.equal(g.stops[0].color.a, 1);

  const withFactor2 = parseGradient('linear-gradient(color-mix(in srgb, red, blue 40%) 10%, blue)');
  assert.ok(Math.abs(withFactor2.stops[0].color.r - 0.6) < 1e-9);
  assert.ok(Math.abs(withFactor2.stops[0].color.b - 0.4) < 1e-9);

  const withAlpha = parseGradient('linear-gradient(color-mix(in srgb, red 50%, transparent 50%), blue)');
  assert.ok(Math.abs(withAlpha.stops[0].color.a - 0.5) < 1e-9);
  assert.ok(Math.abs(withAlpha.stops[0].color.r - 1) < 1e-9);

  const pair = parseGradient('linear-gradient(color-mix(in srgb, rgba(255,0,0,0.5) 50%, rgba(0,0,255,0.5) 50%), blue)');
  assert.ok(Math.abs(pair.stops[0].color.r - 0.5) < 1e-9);
  assert.ok(Math.abs(pair.stops[0].color.b - 0.5) < 1e-9);
  assert.ok(Math.abs(pair.stops[0].color.a - 0.5) < 1e-9);

  const halfOpaque = parseGradient('linear-gradient(color-mix(in srgb, rgba(255,0,0,0.5) 50%, blue 50%), blue)');
  assert.ok(Math.abs(halfOpaque.stops[0].color.r - 1 / 3) < 1e-6);
  assert.ok(Math.abs(halfOpaque.stops[0].color.b - 2 / 3) < 1e-6);
  assert.ok(Math.abs(halfOpaque.stops[0].color.a - 0.75) < 1e-9);

  const transparentPair = parseGradient('linear-gradient(color-mix(in srgb, transparent 50%, transparent 50%), blue)');
  assert.deepEqual(transparentPair.stops[0].color, { r: 0, g: 0, b: 0, a: 0 });

  assert.equal(parseGradient('linear-gradient(color-mix(in srgb, red -50%, blue 50%), blue)'), null);
  assert.equal(parseGradient('linear-gradient(color-mix(in srgb, red 50%, blue -50%), blue)'), null);

  // M739: parseColor resolves color-mix broadly (was gradient-stop-only).
  assert.ok(Math.abs(parseColor('color-mix(in srgb, red 30%, blue)').r - 0.3) < 1e-9);
  // M1502: hsl/hwb/lab/lch/oklab/oklch mix spaces now parse; display-p3 mix
  // stays unsupported and still rejects the gradient.
  assert.equal(
    parseGradient('linear-gradient(color-mix(in display-p3, red, blue), blue)'),
    null,
  );
  const hslMix = parseGradient('linear-gradient(color-mix(in hsl, red, blue), blue)');
  assert.ok(hslMix);
  assert.ok(Math.abs(hslMix.stops[0].color.r - 1) < 1e-9);
  assert.ok(Math.abs(hslMix.stops[0].color.g) < 1e-9);
  assert.ok(Math.abs(hslMix.stops[0].color.b - 1) < 1e-9);
  assert.equal(hslMix.stops[0].color.a, 1);
  // M739: nested color-mix now resolves recursively through parseColor.
  const nested = parseGradient('linear-gradient(color-mix(in srgb, red, color-mix(in srgb, red, blue)), blue)');
  assert.ok(nested);
  assert.ok(Math.abs(nested.stops[0].color.r - 0.75) < 1e-9);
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
  assert.equal(repeating.stops[1].position, 10 / 360);

  const degStop = parseGradient('conic-gradient(red 90deg, blue 180deg)');
  assert.equal(degStop.stops[0].position, 0.25);
  assert.equal(degStop.stops[1].position, 0.5);

  assert.equal(parseGradient('conic-gradient(from red, blue)'), null);
  assert.equal(parseGradient('conic-gradient(red, bogus)'), null);
  assert.equal(parseGradient('conic-gradient(red)'), null);
});

test('m604 background layers accept conic and calc stops, expand too', () => {
  const layers = parseBackgroundImageLayers('conic-gradient(red, blue), linear-gradient(red calc(50% - 10px), blue)');
  assert.ok(Array.isArray(layers));
  assert.equal(layers.length, 2);
  assert.equal(layers[0].gradient.type, 'conic');
  assert.deepEqual(layers[1].gradient.stops[0].length, { value: 0, unit: 'calc', expression: 'calc(50% - 10px)' });

  const expanded = expandShorthand('background', 'conic-gradient(red, blue)');
  assert.ok(expanded['background-image'].includes('conic-gradient'));

  const expandedCalc = expandShorthand('background', 'linear-gradient(red calc(50% - 10px), blue) no-repeat');
  assert.ok(expandedCalc['background-image'].includes('calc(50% - 10px)'));
});

test('m604 resolver interns calc-stop linear but keeps conic and calc stops out of GRAD_REF', () => {
  const calcNode = el('div', { className: 'calcstop' });
  const conicNode = el('div', { className: 'conic' });
  const plainNode = el('div', { className: 'plain' });
  const { resolver, res } = resolve([calcNode, conicNode, plainNode], [
    { selector: '.calcstop', declarations: { backgroundImage: 'linear-gradient(red calc(50% - 10px), blue)' } },
    { selector: '.conic', declarations: { backgroundImage: 'conic-gradient(red, blue)' } },
    { selector: '.plain', declarations: { backgroundImage: 'linear-gradient(red, blue)' } },
  ]);
  assert.equal(readStyleU32(res.styles.get(calcNode), STYLE_U32.GRAD_REF), AUX_NONE);
  assert.equal(readStyleU32(res.styles.get(conicNode), STYLE_U32.GRAD_REF), AUX_NONE);
  assert.notEqual(readStyleU32(res.styles.get(plainNode), STYLE_U32.GRAD_REF), AUX_NONE);
  const calcLayers = resolver.getBackgroundLayers(calcNode);
  assert.equal(calcLayers[0].gradient.stops[0].length.unit, 'calc');
  assert.equal(resolver.getBackgroundLayers(conicNode)[0].gradient.type, 'conic');
  const rec = res.styles.get(plainNode);
  assert.equal(rec.u32.length, STYLE_STRIDE_U32);
  assert.equal(rec.buffer.byteLength, STYLE_RECORD_BYTES);
});

test('m604 parseTransformOrigin keyword and length forms', () => {
  assert.deepEqual(parseTransformOrigin('left top'), { x: '0%', y: '0%', z: null });
  assert.deepEqual(parseTransformOrigin('center'), { x: '50%', y: '50%', z: null });
  assert.deepEqual(parseTransformOrigin('25% 10px'), { x: '25%', y: '10px', z: null });
  assert.deepEqual(parseTransformOrigin('10px 20px 5px'), { x: '10px', y: '20px', z: '5px' });
  assert.deepEqual(parseTransformOrigin('left calc(50% - 10px)'), { x: '0%', y: 'calc(50% - 10px)', z: null });
  assert.deepEqual(parseTransformOrigin('calc(100% - 10px) top'), { x: 'calc(100% - 10px)', y: '0%', z: null });
  assert.deepEqual(parseTransformOrigin('calc(50%) calc(25%)'), { x: 'calc(50%)', y: 'calc(25%)', z: null });
  assert.equal(parseTransformOrigin('calc(50%-10px)'), null);
  assert.equal(parseTransformOrigin('left calc(50%-10px)'), null);
  assert.equal(parseTransformOrigin('bogus'), null);
  assert.equal(parseTransformOrigin(null), null);
  assert.equal(parseTransformOrigin(42), null);
  assert.equal(parseTransformOrigin(''), null);
});

test('m604 parseTransform adds z-axis exact projections and keeps 3D null', () => {
  const identity = [1, 0, 0, 1, 0, 0];
  nearMatrix(parseTransform('rotateX(0deg)'), identity);
  nearMatrix(parseTransform('rotateY(0deg)'), identity);
  nearMatrix(parseTransform('rotateX(0deg) scale(2)'), [2, 0, 0, 2, 0, 0]);
  nearMatrix(parseTransform('translate3d(5px, 7px, 9px)'), [1, 0, 0, 1, 5, 7]);
  nearMatrix(parseTransform('scale3d(2, 3, 4)'), [2, 0, 0, 3, 0, 0]);
  nearMatrix(parseTransform('rotate3d(0, 0, 1, 90deg)'), [0, 1, -1, 0, 0, 0]);
  nearMatrix(parseTransform('rotate3d(0, 0, -1, 90deg)'), [0, -1, 1, 0, 0, 0]);
  nearMatrix(parseTransform('rotate3d(0, 0, -2, 90deg)'), [0, -1, 1, 0, 0, 0]);
  nearMatrix(parseTransform('rotate3d(0, 0, -1, -90deg)'), [0, 1, -1, 0, 0, 0]);
  nearMatrix(parseTransform('matrix3d(1,0,0,0, 0,1,0,0, 0,0,1,0, 10,20,0,1)'), [1, 0, 0, 1, 10, 20]);
  assert.equal(parseTransform('rotateX(45deg)'), null);
  assert.equal(parseTransform('rotateY(45deg)'), null);
  assert.equal(parseTransform('rotate3d(1, 1, 0, 45deg)'), null);
  assert.equal(parseTransform('rotate3d(0, 0, 0, 45deg)'), null);
  assert.equal(parseTransform('translate3d(1px, bogus, 3px)'), null);
  assert.equal(parseTransform('matrix3d(1,0,0,0, 0,1,0,0.5, 0,0,1,0, 10,20,0,1)'), null);
  assert.equal(parseTransform('perspective(500px)'), null);
  assert.equal(parseTransform('perspective(0px) translate(1px, 2px)'), null);
});

test('m604 resolver exposes transformOrigin in box extras', () => {
  const node = el('div', { className: 'org' });
  const child = el('span', { style: { transformOrigin: 'inherit' } });
  const parent = el('div', { style: { transformOrigin: 'left top' }, children: [child] });
  const { resolver } = resolve([node, parent], [
    { selector: '.org', declarations: { transformOrigin: '25% 10px' } },
  ]);
  assert.deepEqual(resolver.getBoxExtras(node).transformOrigin, { x: '25%', y: '10px', z: null });
  assert.deepEqual(resolver.getBoxExtras(parent).transformOrigin, { x: '0%', y: '0%', z: null });
  assert.deepEqual(resolver.getBoxExtras(child).transformOrigin, { x: '0%', y: '0%', z: null });
  assert.equal(resolver.getBoxExtras(node, '!!'), null);
  assert.equal(resolver.getBoxExtras(null), null);
  assert.equal(resolver.getBoxExtras(textNode('hi')), null);
});

test('m604 parseTransformOrigin forms via resolver box extras', () => {
  const mk = (value) => {
    const node = el('div', { style: { transformOrigin: value } });
    return resolve([node]).resolver.getBoxExtras(node)?.transformOrigin ?? null;
  };
  assert.deepEqual(mk('center'), { x: '50%', y: '50%', z: null });
  assert.deepEqual(mk('top'), { x: '50%', y: '0%', z: null });
  assert.deepEqual(mk('left'), { x: '0%', y: '50%', z: null });
  assert.deepEqual(mk('bottom right'), { x: '100%', y: '100%', z: null });
  assert.deepEqual(mk('right bottom'), { x: '100%', y: '100%', z: null });
  assert.deepEqual(mk('10px 20px 5px'), { x: '10px', y: '20px', z: '5px' });
  assert.deepEqual(mk('50%'), { x: '50%', y: '50%', z: null });
  assert.deepEqual(mk('10px'), { x: '10px', y: '50%', z: null });
  assert.equal(mk('left right'), null);
  assert.equal(mk('bogus'), null);
  assert.equal(mk('1px 2px 3px 4px'), null);
});

test('m604 keyframes capture prerequisites', () => {
  const resolver = new StyleResolver();
  assert.equal(typeof resolver.setKeyframes, 'function');
  resolver.setKeyframes([
    {
      name: 'pulse',
      frames: [
        { offset: 0, declarations: { opacity: '0', transform: 'scale(1)' } },
        { offset: 0.5, declarations: { opacity: '0.5' } },
        { offset: 1, declarations: { opacity: '1' } },
      ],
    },
  ]);
  const frames = resolver.getKeyframes('pulse');
  assert.equal(frames.length, 3);
  assert.equal(frames[0].offset, 0);
  assert.deepEqual(frames[0].declarations, { opacity: '0', transform: 'scale(1)' });
  assert.equal(resolver.getKeyframes('PULSE'), frames);
  assert.equal(resolver.getKeyframes('missing'), null);
  assert.equal(resolver.getKeyframes(''), null);
  assert.equal(resolver.getKeyframes(null), null);
  resolver.setKeyframes([]);
  assert.equal(resolver.getKeyframes('pulse'), null);
});

test('m604 keyframes css blocks and @keyframes-ish input', () => {
  const parsed = parseKeyframes('@keyframes pulse { from { opacity: 0 } 50% { opacity: .5 } to { opacity: 1 } }');
  assert.ok(Array.isArray(parsed));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].name, 'pulse');
  assert.equal(parsed[0].frames.length, 3);
  assert.equal(parsed[0].frames[1].offset, 0.5);
  assert.deepEqual(parsed[0].frames[0].declarations, { opacity: '0' });

  const resolver = new StyleResolver();
  resolver.setKeyframes(parsed);
  assert.equal(resolver.getKeyframes('pulse').length, 3);

  assert.equal(parseKeyframes('@keyframes bad { bogus { opacity: 0 } }'), null);
  assert.equal(parseKeyframes(''), null);
  assert.equal(parseKeyframes(null), null);
});

test('m604 many calc-stop and origin nodes stay linear', () => {
  const nodes = [];
  for (let i = 0; i < 1200; i += 1) nodes.push(el('div', { className: 'many' }));
  const { resolver, res } = resolve(nodes, [
    {
      selector: '.many',
      declarations: {
        backgroundImage: 'linear-gradient(red calc(50% - 10px), blue)',
        transformOrigin: 'left top',
      },
    },
  ]);
  for (const node of nodes) {
    assert.equal(readStyleU32(res.styles.get(node), STYLE_U32.GRAD_REF), AUX_NONE);
    assert.deepEqual(resolver.getBoxExtras(node).transformOrigin, { x: '0%', y: '0%', z: null });
  }
  assert.equal(res.styles.size, 1200);
});
