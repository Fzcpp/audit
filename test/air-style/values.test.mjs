import test from 'node:test';
import assert from 'node:assert/strict';

import {
  VAR_MAX_DEPTH,
  evaluateCalc,
  expandShorthand,
  isShorthand,
  lengthUnitToEnum,
  parseColor,
  parseGradient,
  parseLength,
  parseShadowList,
  resolveCalcLength,
  resolveLength,
  resolveVars,
  shorthandLonghands,
  splitValueTokens,
} from '../../src/air-style/values.mjs';
import { UNIT } from '../../src/air-contracts/style-contract.mjs';
import { approx } from './helpers.mjs';

test('parseColor parses hex forms #rgb #rgba #rrggbb #rrggbbaa', () => {
  assert.deepEqual(parseColor('#f00'), { r: 1, g: 0, b: 0, a: 1 });
  assert.deepEqual(parseColor('#0F08'), { r: 0, g: 1, b: 0, a: 0x88 / 255 });
  assert.deepEqual(parseColor('#112233'), { r: 0x11 / 255, g: 0x22 / 255, b: 0x33 / 255, a: 1 });
  assert.deepEqual(parseColor('#11223380'), { r: 0x11 / 255, g: 0x22 / 255, b: 0x33 / 255, a: 0x80 / 255 });
  assert.equal(parseColor('#12'), null);
  assert.equal(parseColor('#ggg'), null);
});

test('parseColor parses rgb()/rgba() comma and space/slash syntax', () => {
  assert.deepEqual(parseColor('rgb(255, 0, 128)'), { r: 1, g: 0, b: 128 / 255, a: 1 });
  assert.deepEqual(parseColor('rgba(0, 0, 0, 0.5)'), { r: 0, g: 0, b: 0, a: 0.5 });
  assert.deepEqual(parseColor('rgb(100% 0% 50%)'), { r: 1, g: 0, b: 0.5, a: 1 });
  assert.deepEqual(parseColor('rgb(0 0 255 / 50%)'), { r: 0, g: 0, b: 1, a: 0.5 });
  assert.deepEqual(parseColor('rgba(10 20 30 / 0.25)'), { r: 10 / 255, g: 20 / 255, b: 30 / 255, a: 0.25 });
  assert.equal(parseColor('rgb(1, 2)'), null);
  assert.equal(parseColor('rgba(0, 0, 0, bad)'), null);
  assert.equal(parseColor('rgba(0, 0, 0, 2)').a, 1);
});

test('parseColor handles named colors, transparent and currentColor', () => {
  assert.deepEqual(parseColor('transparent'), { r: 0, g: 0, b: 0, a: 0 });
  assert.deepEqual(parseColor('RebeccaPurple'), { r: 102 / 255, g: 51 / 255, b: 153 / 255, a: 1 });
  assert.deepEqual(parseColor('gold'), { r: 1, g: 215 / 255, b: 0, a: 1 });
  const cur = { r: 1, g: 0, b: 0, a: 1 };
  assert.deepEqual(parseColor('currentColor', cur), cur);
  assert.deepEqual(parseColor('currentColor', 'blue'), { r: 0, g: 0, b: 1, a: 1 });
  assert.equal(parseColor('currentColor'), null);
  assert.equal(parseColor('not-a-color'), null);
  assert.equal(parseColor('hsl(0, 100%, 50%)'), null);
});

test('parseLength returns {value, unit} and classifies math expressions', () => {
  assert.deepEqual(parseLength('12px'), { value: 12, unit: 'px' });
  assert.deepEqual(parseLength('1.5em'), { value: 1.5, unit: 'em' });
  assert.deepEqual(parseLength('2rem'), { value: 2, unit: 'rem' });
  assert.deepEqual(parseLength('50%'), { value: 50, unit: '%' });
  assert.deepEqual(parseLength('10vw'), { value: 10, unit: 'vw' });
  assert.deepEqual(parseLength('-4vh'), { value: -4, unit: 'vh' });
  assert.deepEqual(parseLength('auto'), { value: 0, unit: 'auto' });
  assert.deepEqual(parseLength('none'), { value: 0, unit: 'none' });
  assert.deepEqual(parseLength('0'), { value: 0, unit: 'px' });
  assert.deepEqual(parseLength('calc(100% - 10px)'), { value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });
  assert.deepEqual(parseLength('clamp(12px, 1.6vh, 36px)'), { value: 0, unit: 'calc', expression: 'clamp(12px, 1.6vh, 36px)' });
  assert.deepEqual(parseLength('MIN(10px, 20px)'), { value: 0, unit: 'calc', expression: 'MIN(10px, 20px)' });
  assert.equal(parseLength('12'), null);
  assert.equal(parseLength('2pt'), null);
  assert.equal(parseLength(''), null);
});

test('evaluateCalc handles arithmetic, nested expressions, clamp/min/max and units', () => {
  const ctx = {
    parentFontSize: 20,
    rootFontSize: 10,
    viewport: { width: 800, height: 600 },
    percentBase: 400,
  };
  assert.deepEqual(evaluateCalc('calc(10px + 2px)', ctx), { value: 12, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc((2px + 3px) * 2 - 4px)', ctx), { value: 6, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(2 * 3)', ctx), { value: 6, unit: 'number' });
  assert.deepEqual(evaluateCalc('calc(10px / 2)', ctx), { value: 5, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(2em + 1rem)', ctx), { value: 50, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(1vw + 2vh)', ctx), { value: 20, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(50% - 10px)', ctx), { value: 190, unit: 'px' });
  assert.deepEqual(evaluateCalc('clamp(12px, 1.6vh, 36px)', ctx), { value: 12, unit: 'px' });
  assert.deepEqual(evaluateCalc('clamp(12px, 200px, 36px)', ctx), { value: 36, unit: 'px' });
  assert.deepEqual(evaluateCalc('clamp(12px, 30px, 36px)', ctx), { value: 30, unit: 'px' });
  assert.deepEqual(evaluateCalc('min(10px, 2vw, 3rem)', ctx), { value: 10, unit: 'px' });
  assert.deepEqual(evaluateCalc('max(1em, 2px)', ctx), { value: 20, unit: 'px' });
  assert.deepEqual(evaluateCalc('min(1, 2, 3)', ctx), { value: 1, unit: 'number' });
  assert.deepEqual(evaluateCalc('calc(calc(2px + 3px) * 2)', ctx), { value: 10, unit: 'px' });
  assert.deepEqual(evaluateCalc('calc(min(10px, 20px) + max(1px, 2px))', ctx), { value: 12, unit: 'px' });
  assert.deepEqual(evaluateCalc('striped(10px)', ctx), null);
  assert.deepEqual(evaluateCalc('calc(clamp(12px, 1.6vh, 36px) * 1.5)', {
    viewport: { width: 800, height: 600 },
  }), { value: 18, unit: 'px' });
  assert.deepEqual(evaluateCalc('clamp(12px, 1.6vh, 36px)', {
    viewport: { width: 800, height: 2000 },
  }), { value: 32, unit: 'px' });
});

test('evaluateCalc resolves var() values after resolveVars and fails safely on invalid math', () => {
  const props = { '--ui-scale': '1.5', '--gap': 'calc(2px + 4px)' };
  const lookup = (n) => props[n];
  const vp = { viewport: { width: 800, height: 600 } };
  const resolved = resolveVars('calc(clamp(12px,1.6vh,36px)*var(--ui-scale))', lookup);
  assert.equal(resolved, 'calc(clamp(12px,1.6vh,36px)*1.5)');
  assert.deepEqual(evaluateCalc(resolved, vp), { value: 18, unit: 'px' });
  const nested = resolveVars('calc(var(--gap) * 2)', lookup);
  assert.deepEqual(evaluateCalc(nested, vp), { value: 12, unit: 'px' });
  const fallback = resolveVars('calc(var(--missing, 0.5) * 10px)', lookup);
  assert.equal(fallback, 'calc(0.5 * 10px)');
  assert.deepEqual(evaluateCalc(fallback, vp), { value: 5, unit: 'px' });
  const fallbackFn = resolveVars('calc(var(--missing, clamp(1px, 2px, 3px)) * 2)', lookup);
  assert.deepEqual(evaluateCalc(fallbackFn, vp), { value: 4, unit: 'px' });
  for (const bad of [
    '', 'calc(', 'calc(1px +)', 'calc(1px + 2)', 'calc(2px * 3px)', 'calc(2px / 0)',
    'unknown(1px)', 'calc(var(--x))', 'calc(1px) trailing', 'clamp(1px, 2px)', 'min(1px, 2)',
    'calc(1pt)', 'calc(1px ** 2)',
  ]) {
    assert.equal(evaluateCalc(bad, vp), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(resolveCalcLength('calc(2px * 3)', vp), 6);
  assert.equal(resolveCalcLength('calc(2 * 3)', vp), null);
});

test('lengthUnitToEnum and resolveLength map em/rem/%/vw/vh', () => {
  assert.equal(lengthUnitToEnum('px'), UNIT.PX);
  assert.equal(lengthUnitToEnum('%'), UNIT.PCT);
  assert.equal(lengthUnitToEnum('none'), UNIT.NONE);
  assert.equal(lengthUnitToEnum('pt'), null);
  const ctx = { parentFontSize: 20, rootFontSize: 10, viewport: { width: 800, height: 600 } };
  assert.equal(resolveLength({ value: 2, unit: 'em' }, ctx), 40);
  assert.equal(resolveLength({ value: 2, unit: 'rem' }, ctx), 20);
  assert.equal(resolveLength({ value: 50, unit: '%' }, { ...ctx, percentBase: 200 }), 100);
  assert.equal(resolveLength({ value: 50, unit: '%' }, ctx), 400);
  assert.equal(resolveLength({ value: 10, unit: 'vw' }, ctx), 80);
  assert.equal(resolveLength({ value: 25, unit: 'vh' }, ctx), 150);
  assert.equal(resolveLength({ value: 3, unit: 'px' }, ctx), 3);
  assert.equal(resolveLength({ value: 0, unit: 'auto' }, ctx), null);
});

test('expandShorthand expands margin/padding/inset 1-4 values', () => {
  assert.deepEqual(expandShorthand('margin', '10px'), {
    'margin-top': '10px', 'margin-right': '10px', 'margin-bottom': '10px', 'margin-left': '10px',
  });
  assert.deepEqual(expandShorthand('padding', '1px 2px'), {
    'padding-top': '1px', 'padding-right': '2px', 'padding-bottom': '1px', 'padding-left': '2px',
  });
  assert.deepEqual(expandShorthand('margin', '1px 2px 3px'), {
    'margin-top': '1px', 'margin-right': '2px', 'margin-bottom': '3px', 'margin-left': '2px',
  });
  assert.deepEqual(expandShorthand('inset', '1px 2px 3px 4px'), {
    top: '1px', right: '2px', bottom: '3px', left: '4px',
  });
  assert.equal(expandShorthand('margin', '1px 2px 3px 4px 5px'), null);
  assert.equal(expandShorthand('margin', ''), null);
});

test('expandShorthand expands border-width and border-radius 1-4 values', () => {
  assert.deepEqual(expandShorthand('border-width', '2px 4px'), {
    'border-top-width': '2px', 'border-right-width': '4px', 'border-bottom-width': '2px', 'border-left-width': '4px',
  });
  assert.deepEqual(expandShorthand('border-radius', '1px 2px 3px 4px'), {
    'border-top-left-radius': '1px',
    'border-top-right-radius': '2px',
    'border-bottom-right-radius': '3px',
    'border-bottom-left-radius': '4px',
  });
  assert.equal(expandShorthand('border-radius', '10px / 20px'), null);
});

test('expandShorthand expands flex none/auto/single/two/three values', () => {
  assert.deepEqual(expandShorthand('flex', 'none'), { 'flex-grow': '0', 'flex-shrink': '0', 'flex-basis': 'auto' });
  assert.deepEqual(expandShorthand('flex', 'auto'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': 'auto' });
  assert.deepEqual(expandShorthand('flex', '1'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': '0%' });
  assert.deepEqual(expandShorthand('flex', '20px'), { 'flex-grow': '1', 'flex-shrink': '1', 'flex-basis': '20px' });
  assert.deepEqual(expandShorthand('flex', '1 2'), { 'flex-grow': '1', 'flex-shrink': '2', 'flex-basis': '0%' });
  assert.deepEqual(expandShorthand('flex', '2 0 50%'), { 'flex-grow': '2', 'flex-shrink': '0', 'flex-basis': '50%' });
  assert.equal(expandShorthand('flex', '1 2 3 4'), null);
  assert.equal(expandShorthand('flex', 'nonsense'), null);
});

test('expandShorthand expands border and border-<side> width/style/color', () => {
  const all = expandShorthand('border', '1px solid red');
  assert.equal(all['border-top-width'], '1px');
  assert.equal(all['border-left-style'], 'solid');
  assert.equal(all['border-bottom-color'], 'red');
  assert.equal(Object.keys(all).length, 12);
  const top = expandShorthand('border-top', '2px dashed');
  assert.deepEqual(top, {
    'border-top-width': '2px',
    'border-top-style': 'dashed',
    'border-top-color': 'currentcolor',
  });
  const colorOnly = expandShorthand('border-left', '#00ff00');
  assert.equal(colorOnly['border-left-color'], '#00ff00');
  assert.equal(colorOnly['border-left-width'], 'medium');
  assert.equal(colorOnly['border-left-style'], 'none');
  assert.equal(expandShorthand('border', 'foo bar'), null);
});

test('expandShorthand expands font style weight size/line-height family', () => {
  const f = expandShorthand('font', 'italic bold 16px/1.5 "PingFang SC", sans-serif');
  assert.equal(f['font-style'], 'italic');
  assert.equal(f['font-weight'], 'bold');
  assert.equal(f['font-size'], '16px');
  assert.equal(f['line-height'], '1.5');
  assert.equal(f['font-family'], '"PingFang SC", sans-serif');
  const simple = expandShorthand('font', '12px Arial');
  assert.equal(simple['font-size'], '12px');
  assert.equal(simple['font-family'], 'Arial');
  assert.equal(simple['font-weight'], undefined);
  assert.equal(expandShorthand('font', 'caption'), null);
});

test('expandShorthand expands gap, background and overflow', () => {
  assert.deepEqual(expandShorthand('gap', '10px'), { 'row-gap': '10px', 'column-gap': '10px' });
  assert.deepEqual(expandShorthand('gap', '10px 20px'), { 'row-gap': '10px', 'column-gap': '20px' });
  const bg = expandShorthand('background', '#fff url(a.png) no-repeat center');
  assert.equal(bg['background-color'], '#fff');
  assert.equal(bg['background-image'], 'url(a.png)');
  const grad = expandShorthand('background', 'linear-gradient(red, blue)');
  assert.equal(grad['background-color'], 'transparent');
  assert.equal(grad['background-image'], 'linear-gradient(red, blue)');
  assert.deepEqual(expandShorthand('overflow', 'hidden auto'), { 'overflow-x': 'hidden', 'overflow-y': 'auto' });
  assert.equal(isShorthand('margin'), true);
  assert.equal(isShorthand('color'), false);
  assert.deepEqual(shorthandLonghands('border-top'), ['border-top-width', 'border-top-style', 'border-top-color']);
});

test('expandShorthand resolves calc tokens, rejects var() and non-shorthands', () => {
  assert.equal(expandShorthand('margin', 'var(--m)'), null);
  assert.equal(expandShorthand('margin', 'calc(1px + var(--m))'), null);
  assert.deepEqual(expandShorthand('padding', 'calc(1px + 2px)'), {
    'padding-top': 'calc(1px + 2px)',
    'padding-right': 'calc(1px + 2px)',
    'padding-bottom': 'calc(1px + 2px)',
    'padding-left': 'calc(1px + 2px)',
  });
  assert.deepEqual(expandShorthand('margin', 'calc(2px * 2) clamp(1px, 2vw, 5px)'), {
    'margin-top': 'calc(2px * 2)',
    'margin-right': 'clamp(1px, 2vw, 5px)',
    'margin-bottom': 'calc(2px * 2)',
    'margin-left': 'clamp(1px, 2vw, 5px)',
  });
  assert.equal(expandShorthand('color', 'red'), null);
  assert.equal(expandShorthand('display', 'flex'), null);
});

test('splitValueTokens respects nested parentheses and quotes', () => {
  assert.deepEqual(splitValueTokens('1px solid rgba(0, 0, 0, 0.5)'), ['1px', 'solid', 'rgba(0, 0, 0, 0.5)']);
  assert.deepEqual(splitValueTokens('"PingFang SC" sans-serif'), ['"PingFang SC"', 'sans-serif']);
});

test('resolveVars substitutes values, nested props and fallbacks', () => {
  const props = { '--a': 'red', '--b': 'var(--a)', '--e': '' };
  const lookup = (n) => props[n];
  assert.equal(resolveVars('var(--a)', lookup), 'red');
  assert.equal(resolveVars('1px solid var(--a)', lookup), '1px solid red');
  assert.equal(resolveVars('var(--b)', lookup), 'red');
  assert.equal(resolveVars('var(--missing, 4px)', lookup), '4px');
  assert.equal(resolveVars('var(--missing, var(--a))', lookup), 'red');
  assert.equal(resolveVars('var(--missing, rgba(0, 0, 0, 0.5))', lookup), 'rgba(0, 0, 0, 0.5)');
  assert.equal(resolveVars('var(--missing)', lookup), null);
  assert.equal(resolveVars('var(--missing,)', lookup), '');
  assert.equal(resolveVars('calc(var(--a) * 2)', lookup), 'calc(red * 2)');
  assert.equal(VAR_MAX_DEPTH, 10);
});

test('resolveVars protects against cycles and over-deep chains', () => {
  const cyclic = { '--a': 'var(--b)', '--b': 'var(--a)' };
  assert.equal(resolveVars('var(--a)', (n) => cyclic[n]), null);
  const self = { '--x': 'var(--x)' };
  assert.equal(resolveVars('var(--x)', (n) => self[n]), null);
  const chain = {};
  for (let i = 0; i < 5; i++) chain[`--c${i}`] = `var(--c${i + 1})`;
  chain['--c5'] = '1px';
  assert.equal(resolveVars('var(--c0)', (n) => chain[n]), '1px');
  const deep = {};
  for (let i = 0; i < 15; i++) deep[`--d${i}`] = `var(--d${i + 1})`;
  deep['--d15'] = '2px';
  assert.equal(resolveVars('var(--d0)', (n) => deep[n]), null);
  assert.equal(resolveVars('var(--bad name)', () => 'x'), null);
});

test('parseShadowList parses layers, inset and colors', () => {
  const layers = parseShadowList('0 2px 4px rgba(0, 0, 0, 0.5)');
  assert.equal(layers.length, 1);
  assert.equal(layers[0].offsetX, 0);
  assert.equal(layers[0].offsetY, 2);
  assert.equal(layers[0].blur, 4);
  assert.equal(layers[0].spread, 0);
  assert.equal(layers[0].inset, false);
  approx(layers[0].color.a, 0.5);
  const multi = parseShadowList('inset 1px 1px #fff, 2px 2px red');
  assert.equal(multi.length, 2);
  assert.equal(multi[0].inset, true);
  assert.equal(multi[1].blur, 0);
  assert.deepEqual(parseShadowList('none'), []);
  assert.equal(parseShadowList('1px'), null);
  assert.equal(parseShadowList('1em 2em'), null);
  const em = parseShadowList('1em 2em', { lengthCtx: { parentFontSize: 10, rootFontSize: 16, viewport: { width: 100, height: 100 } } });
  assert.equal(em[0].offsetX, 10);
  assert.equal(em[0].offsetY, 20);
});

test('parseGradient parses linear angle/direction and radial gradients', () => {
  const g1 = parseGradient('linear-gradient(45deg, #f00 0%, #00f 100%)');
  assert.equal(g1.type, 'linear');
  assert.equal(g1.angle, 45);
  assert.equal(g1.stops.length, 2);
  assert.equal(g1.stops[0].position, 0);
  assert.equal(g1.stops[1].position, 1);
  const g2 = parseGradient('linear-gradient(to right, red, blue)');
  assert.equal(g2.angle, 90);
  assert.equal(g2.stops[0].position, null);
  const g3 = parseGradient('radial-gradient(circle, red, blue)');
  assert.equal(g3.type, 'radial');
  assert.equal(g3.descriptor, 'circle');
  assert.equal(parseGradient('linear-gradient(red)'), null);
  assert.equal(parseGradient('nope'), null);
});
