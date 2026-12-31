import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, parseTransform } from '../../src/air-style/resolver.mjs';
import {
  expandShorthand,
  parseColor,
  parseFilterList,
  parseGradient,
} from '../../src/air-style/values.mjs';
import {
  AUX_NONE,
  STYLE_U32,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function resolve(nodes, rules = []) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport: VP });
  return { resolver, res };
}

function colorNear(actual, expected, eps = 0.02) {
  assert.ok(actual, 'color present');
  for (const k of ['r', 'g', 'b', 'a']) {
    assert.ok(Math.abs(actual[k] - expected[k]) <= eps, `${k}: ${actual[k]} vs ${expected[k]}`);
  }
}

test('m685 parseColor parses hsl/hsla comma and space/slash forms', () => {
  colorNear(parseColor('hsl(0 100% 50%)'), { r: 1, g: 0, b: 0, a: 1 }, 1e-9);
  colorNear(parseColor('hsl(120, 100%, 50%)'), { r: 0, g: 1, b: 0, a: 1 }, 1e-9);
  colorNear(parseColor('hsla(240, 100%, 50%, 0.25)'), { r: 0, g: 0, b: 1, a: 0.25 }, 1e-9);
  colorNear(parseColor('hsl(0.5turn 100% 50% / 50%)'), { r: 0, g: 1, b: 1, a: 0.5 }, 1e-9);
  colorNear(parseColor('hsl(-120 100% 50%)'), { r: 0, g: 0, b: 1, a: 1 }, 1e-9);
  colorNear(parseColor('hsl(none none none)'), { r: 0, g: 0, b: 0, a: 1 }, 1e-9);
  assert.equal(parseColor('hsl(0 100 50%)'), null);
  assert.equal(parseColor('hsl(0 100% 50% / )'), null);
  assert.equal(parseColor('hsl(calc(0) 100% 50%)'), null);
  assert.equal(parseColor('hsl(bogus)'), null);
});

test('m685 parseColor parses hwb with gray normalization', () => {
  colorNear(parseColor('hwb(120 0% 0%)'), { r: 0, g: 1, b: 0, a: 1 }, 1e-9);
  colorNear(parseColor('hwb(0 60% 60%)'), { r: 0.5, g: 0.5, b: 0.5, a: 1 }, 1e-9);
  colorNear(parseColor('hwb(0 0% 0% / 0.5)'), { r: 1, g: 0, b: 0, a: 0.5 }, 1e-9);
  assert.equal(parseColor('hwb(120, 0%, 0%)'), null);
});

test('m685 parseColor parses lab/lch and oklab/oklch to sRGB', () => {
  colorNear(parseColor('lab(100% 0 0)'), { r: 1, g: 1, b: 1, a: 1 });
  colorNear(parseColor('lab(0% 0 0)'), { r: 0, g: 0, b: 0, a: 1 });
  colorNear(parseColor('lab(53.24% 80.09 67.2)'), { r: 1, g: 0, b: 0, a: 1 });
  colorNear(parseColor('lch(100% 0 0)'), { r: 1, g: 1, b: 1, a: 1 });
  colorNear(parseColor('oklab(1 0 0)'), { r: 1, g: 1, b: 1, a: 1 });
  colorNear(parseColor('oklab(0 0 0)'), { r: 0, g: 0, b: 0, a: 1 });
  colorNear(parseColor('oklch(1 0 0)'), { r: 1, g: 1, b: 1, a: 1 });
  colorNear(parseColor('oklch(0.628 0.2577 29.23)'), { r: 1, g: 0, b: 0, a: 1 });
  const pctForm = parseColor('oklch(70% 0.1 180deg / 50%)');
  const numForm = parseColor('oklch(0.7 0.1 180)');
  colorNear(pctForm, { ...numForm, a: 0.5 }, 1e-9);
  assert.equal(parseColor('lab(50%, 20, -30)'), null);
  assert.equal(parseColor('oklch(0.7 0.1)'), null);
  assert.equal(parseColor('oklch(calc(0.5) 0.1 180)'), null);
});

test('m685 parseColor parses color(srgb/srgb-linear/display-p3 ...) and rejects unknown color() spaces', () => {
  colorNear(parseColor('color(srgb 1 0 0)'), { r: 1, g: 0, b: 0, a: 1 }, 1e-9);
  colorNear(parseColor('color(srgb 100% 0% 0% / 50%)'), { r: 1, g: 0, b: 0, a: 0.5 }, 1e-9);
  // M1467: srgb-linear compands linear-light components; display-p3
  // components are sRGB-transfer-encoded (decoded before the P3 matrix;
  // goldens pinned in color-function-spaces.test.mjs).
  colorNear(parseColor('color(srgb-linear 0.5 0 0)'), { r: 0.7353569830524495, g: 0, b: 0, a: 1 }, 1e-9);
  colorNear(parseColor('color(display-p3 1 0 0)'), { r: 1, g: 0, b: 0, a: 1 });
  colorNear(
    parseColor('color(display-p3 0.2 0.4 0.6)'),
    { r: 0.10405649654580151, g: 0.40593247414535655, b: 0.6170019532400826, a: 1 },
    1e-6,
  );
  assert.equal(parseColor('color(display-p3-linear 1 0 0)'), null);
  assert.equal(parseColor('color(unknownspace 1 0 0)'), null);
  assert.equal(parseColor('color(foo 1 0 0)'), null);
  assert.equal(parseColor('color(srgb 1 0)'), null);
});

test('m685 new color forms flow into gradients, shadows and shorthands', () => {
  const g = parseGradient('linear-gradient(hsl(0 100% 50%), oklch(0.628 0.2577 29.23))');
  assert.ok(g);
  colorNear(g.stops[0].color, { r: 1, g: 0, b: 0, a: 1 }, 1e-9);
  colorNear(g.stops[1].color, { r: 1, g: 0, b: 0, a: 1 });

  const border = expandShorthand('border', '1px solid oklch(0.628 0.2577 29.23)');
  assert.ok(border);
  assert.equal(border['border-top-color'], 'oklch(0.628 0.2577 29.23)');

  const bg = expandShorthand('background', 'hsl(120 100% 50%)');
  assert.ok(bg);
  assert.equal(bg['background-color'], 'hsl(120 100% 50%)');

  assert.equal(expandShorthand('border', '1px solid hsl(bogus)'), null);
});

test('m685 parseFilterList evaluates calc() adjustment and hue-rotate args', () => {
  assert.deepEqual(parseFilterList('brightness(calc(0.5 + 0.5))'), [{ type: 'brightness', value: 1 }]);
  assert.deepEqual(parseFilterList('opacity(clamp(0, 2, 1))'), [{ type: 'opacity', value: 1 }]);
  assert.deepEqual(parseFilterList('hue-rotate(calc(45))'), [{ type: 'hue-rotate', value: 45 }]);
  assert.equal(parseFilterList('brightness(calc(2px))'), null);
  assert.equal(parseFilterList('brightness(calc(-1))'), null);
  assert.equal(parseFilterList('hue-rotate(calc(45deg))'), null);
  assert.deepEqual(parseFilterList('grayscale(50%)'), [{ type: 'grayscale', value: 0.5 }]);
});

test('m685 parseTransform accepts unitless calc() factors and angles', () => {
  assert.deepEqual(parseTransform('scale(calc(2))'), [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(parseTransform('scale(150%)'), [1.5, 0, 0, 1.5, 0, 0]);
  assert.deepEqual(parseTransform('matrix(calc(1), 0, 0, calc(1), 5, 6)'), [1, 0, 0, 1, 5, 6]);
  const rot = parseTransform('rotate(calc(90))');
  assert.ok(rot);
  assert.ok(Math.abs(rot[0]) < 1e-9 && Math.abs(rot[1] - 1) < 1e-9);
  assert.equal(parseTransform('scale(calc(2px))'), null);
  assert.equal(parseTransform('rotate(calc(45deg))'), null);
  assert.equal(parseTransform('rotateX(45deg)'), null);
  assert.deepEqual(parseTransform('scale(2)'), [2, 0, 0, 2, 0, 0]);
});

test('m685 resolver resolves var() + hsl color and keeps invalid hsl inherited', () => {
  const viaVar = el('div', { style: { '--c': 'hsl(240 100% 50%)', color: 'var(--c)' } });
  const bad = el('span', { className: 'kid' });
  const parent = el('div', { style: { color: '#ff0000' }, children: [bad] });
  const { res } = resolve([viaVar, parent], [
    { selector: '.kid', declarations: { color: 'hsl(bogus)' } },
  ]);
  const rec = res.styles.get(viaVar);
  assert.equal(readStyleF32(rec, STYLE_U32.COLOR_R), 0);
  assert.equal(readStyleF32(rec, STYLE_U32.COLOR_G), 0);
  assert.equal(readStyleF32(rec, STYLE_U32.COLOR_B), 1);
  const kid = res.styles.get(bad);
  assert.equal(readStyleF32(kid, STYLE_U32.COLOR_R), 1);
  assert.equal(readStyleF32(kid, STYLE_U32.COLOR_G), 0);
});

test('m685 resolver resolves calc(var()) width and var() transform scale', () => {
  const wide = el('div', { style: { width: 'calc(var(--w, 10px) + 5px)' } });
  const scaled = el('div', { style: { '--s': '2', transform: 'scale(var(--s))' } });
  const { res } = resolve([wide, scaled]);
  const wrec = res.styles.get(wide);
  assert.equal(readStyleU32(wrec, STYLE_U32.WIDTH_U), 0);
  assert.equal(readStyleF32(wrec, STYLE_U32.WIDTH_V), 15);
  const handle = readStyleU32(res.styles.get(scaled), STYLE_U32.TRANSFORM_REF);
  assert.notEqual(handle, AUX_NONE);
  assert.deepEqual(res.sideTables.transforms[handle], [2, 0, 0, 2, 0, 0]);
});

test('m685 resolver resolves filter var/calc and backdrop blur calc slot', () => {
  const filtered = el('div', { style: { '--b': 'calc(0.5 + 0.5)', filter: 'brightness(var(--b))' } });
  const backed = el('div', { style: { backdropFilter: 'blur(calc(2px + 3px))' } });
  const { resolver, res } = resolve([filtered, backed]);
  assert.deepEqual(resolver.getBoxExtras(filtered)?.filter, [{ type: 'brightness', value: 1 }]);
  assert.deepEqual(resolver.getBoxExtras(backed)?.backdropFilter, [{ type: 'blur', value: 5 }]);
  assert.equal(readStyleF32(res.styles.get(backed), STYLE_U32.BACKDROP_BLUR), 5);
});

test('m685 resolver resolves hsl gradient stops and border oklch shorthand', () => {
  const grad = el('div', { style: { backgroundImage: 'linear-gradient(hsl(0 100% 50%), blue)' } });
  const bordered = el('div', { style: { border: '1px solid oklch(0.628 0.2577 29.23)' } });
  const { resolver, res } = resolve([grad, bordered]);
  assert.notEqual(readStyleU32(res.styles.get(grad), STYLE_U32.GRAD_REF), AUX_NONE);
  const layers = resolver.getBackgroundLayers(grad);
  colorNear(layers[0].gradient.stops[0].color, { r: 1, g: 0, b: 0, a: 1 }, 1e-9);
  const brec = res.styles.get(bordered);
  assert.ok(Math.abs(readStyleF32(brec, STYLE_U32.BORDER_COLOR_R) - 1) <= 0.02);
  assert.ok(Math.abs(readStyleF32(brec, STYLE_U32.BORDER_COLOR_G)) <= 0.02);
});

test('m685-r1 backdrop blur slot finds blur() anywhere in the chain (F1)', () => {
  const a = el('div', { style: { backdropFilter: 'brightness(1) blur(6px)' } });
  const b = el('div', { style: { backdropFilter: 'contrast(2) opacity(0.5) blur(6px)' } });
  const c = el('div', { style: { backdropFilter: 'blur(4px) brightness(2)' } });
  const d = el('div', { style: { backdropFilter: 'brightness(1) blur(calc(2px + 3px))' } });
  const { resolver, res } = resolve([a, b, c, d]);
  assert.deepEqual(resolver.getBoxExtras(a)?.backdropFilter, [
    { type: 'brightness', value: 1 },
    { type: 'blur', value: 6 },
  ]);
  assert.equal(readStyleF32(res.styles.get(a), STYLE_U32.BACKDROP_BLUR), 6);
  assert.equal(readStyleF32(res.styles.get(b), STYLE_U32.BACKDROP_BLUR), 6);
  assert.equal(readStyleF32(res.styles.get(c), STYLE_U32.BACKDROP_BLUR), 4);
  assert.equal(readStyleF32(res.styles.get(d), STYLE_U32.BACKDROP_BLUR), 5);
});

test('m685-r1 matrix/matrix3d accept scientific-notation factors (F2)', () => {
  assert.deepEqual(parseTransform('matrix(1e2, 0, 0, 1, 0, 0)'), [100, 0, 0, 1, 0, 0]);
  assert.deepEqual(parseTransform('matrix(1E1, 0, 0, 2.5e-1, 1e1, -2e0)'), [10, 0, 0, 0.25, 10, -2]);
  assert.deepEqual(
    parseTransform('matrix3d(1e0, 0, 0, 0, 0, 1e0, 0, 0, 0, 0, 1, 0, 5, 6, 0, 1)'),
    [1, 0, 0, 1, 5, 6],
  );
  assert.equal(parseTransform('matrix(1e400, 0, 0, 1, 0, 0)'), null);
  assert.equal(parseTransform('matrix(1e, 0, 0, 1, 0, 0)'), null);
});

test('m685 repeated new-form parsing stays correct (linear scan)', () => {
  for (let i = 0; i < 500; i += 1) {
    colorNear(parseColor('hsl(0 100% 50%)'), { r: 1, g: 0, b: 0, a: 1 }, 1e-9);
    assert.deepEqual(parseFilterList('brightness(calc(0.5 + 0.5))'), [{ type: 'brightness', value: 1 }]);
  }
});
