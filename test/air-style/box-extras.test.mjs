import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  parseClipPath,
  parseFilterList,
  parseFontVariantNumeric,
  parseObjectPosition,
} from '../../src/air-style/values.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el, removeChild, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };
const L = (value, unit) => ({ type: 'length', value, unit });
const K = (value) => ({ type: 'keyword', value });
const CENTER = K('center');
const CENTER_POS = () => ({ x: { ...CENTER }, y: { ...CENTER } });
const LENGTH_CTX = { parentFontSize: 16, rootFontSize: 16, viewport: VP, percentBase: VP.width };

function extrasDefaults(overrides = {}) {
  return {
    objectFit: 'fill',
    objectPosition: '50% 50%',
    clipPath: null,
    filter: [],
    backdropFilter: [],
    fontVariantNumeric: ['normal'],
    fontStyle: 'normal',
    whiteSpace: 'normal',
    wordBreak: 'normal',
    overflowWrap: 'normal',
    animation: null,
    transition: null,
    backgroundClip: null,
    textFillColor: null,
    ...overrides,
  };
}

test('parseClipPath parses polygon points, fill rules and calc coordinates', () => {
  assert.deepEqual(parseClipPath('polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)'), {
    type: 'polygon',
    fillRule: 'nonzero',
    points: [
      { x: L(50, '%'), y: L(0, '%') },
      { x: L(100, '%'), y: L(50, '%') },
      { x: L(50, '%'), y: L(100, '%') },
      { x: L(0, '%'), y: L(50, '%') },
    ],
  });
  const evenodd = parseClipPath('polygon(evenodd, 0 0, 100% 0, calc(100% - 10px) 100%)');
  assert.equal(evenodd.fillRule, 'evenodd');
  assert.deepEqual(evenodd.points[0], { x: L(0, 'px'), y: L(0, 'px') });
  assert.deepEqual(evenodd.points[2].x, { type: 'length', value: 0, unit: 'calc', expression: 'calc(100% - 10px)' });
  assert.deepEqual(evenodd.points[2].y, L(100, '%'));
  const negative = parseClipPath('polygon(nonzero, -10px 5%, 20px 30px, 40% 50%)');
  assert.equal(negative.fillRule, 'nonzero');
  assert.deepEqual(negative.points[0], { x: L(-10, 'px'), y: L(5, '%') });
});

test('parseClipPath parses inset offsets and round radii', () => {
  assert.deepEqual(parseClipPath('inset(10px)'), {
    type: 'inset',
    top: L(10, 'px'),
    right: L(10, 'px'),
    bottom: L(10, 'px'),
    left: L(10, 'px'),
    round: null,
  });
  const three = parseClipPath('inset(10px 20px 30px)');
  assert.deepEqual([three.top, three.right, three.bottom, three.left], [L(10, 'px'), L(20, 'px'), L(30, 'px'), L(20, 'px')]);
  const percent = parseClipPath('inset(50% 10px round 8px)');
  assert.deepEqual([percent.top, percent.right, percent.bottom, percent.left], [L(50, '%'), L(10, 'px'), L(50, '%'), L(10, 'px')]);
  assert.deepEqual(percent.round, { horizontal: [L(8, 'px'), L(8, 'px'), L(8, 'px'), L(8, 'px')], vertical: null });
  const elliptical = parseClipPath('inset(1px 2px round 10px 20px / 5px)');
  assert.deepEqual([elliptical.top, elliptical.right, elliptical.bottom, elliptical.left], [L(1, 'px'), L(2, 'px'), L(1, 'px'), L(2, 'px')]);
  assert.deepEqual(elliptical.round, {
    horizontal: [L(10, 'px'), L(20, 'px'), L(10, 'px'), L(20, 'px')],
    vertical: [L(5, 'px'), L(5, 'px'), L(5, 'px'), L(5, 'px')],
  });
});

test('parseClipPath parses circle and ellipse radii, keywords and positions', () => {
  assert.deepEqual(parseClipPath('circle()'), {
    type: 'circle',
    radius: K('closest-side'),
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('circle(40% at 30% 40%)'), {
    type: 'circle',
    radius: L(40, '%'),
    position: { x: L(30, '%'), y: L(40, '%') },
  });
  assert.deepEqual(parseClipPath('circle(closest-side at top)'), {
    type: 'circle',
    radius: K('closest-side'),
    position: { x: { ...CENTER }, y: K('top') },
  });
  assert.deepEqual(parseClipPath('circle(farthest-side at right 25%)'), {
    type: 'circle',
    radius: K('farthest-side'),
    position: { x: K('right'), y: L(25, '%') },
  });
  assert.deepEqual(parseClipPath('circle(calc(50% - 4px))'), {
    type: 'circle',
    radius: { type: 'length', value: 0, unit: 'calc', expression: 'calc(50% - 4px)' },
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('ellipse()'), {
    type: 'ellipse',
    radiusX: K('closest-side'),
    radiusY: K('closest-side'),
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('ellipse(closest-side farthest-side at center top)'), {
    type: 'ellipse',
    radiusX: K('closest-side'),
    radiusY: K('farthest-side'),
    position: { x: { ...CENTER }, y: K('top') },
  });
  assert.deepEqual(parseClipPath('ellipse(50% 30% at 10px 20px)'), {
    type: 'ellipse',
    radiusX: L(50, '%'),
    radiusY: L(30, '%'),
    position: { x: L(10, 'px'), y: L(20, 'px') },
  });
});

test('parseClipPath rejects none, malformed and unsupported values', () => {
  const invalid = [
    '',
    'none',
    'url(#clip)',
    'path("M0 0")',
    'margin-box',
    'polygon()',
    'polygon(0 0, 100% 0)',
    'polygon(evenodd, 0 0, 10% 0, 20% 20% extra)',
    'polygon(0 0, 100% 0, 10% auto)',
    'polygon(0 0, 100% 0, 10% 10%',
    'inset()',
    'inset(1px 2px 3px 4px 5px)',
    'inset(10px round)',
    'inset(10px round 1px / 2px / 3px)',
    'inset(1px round -2px)',
    'circle(50% 20%)',
    'circle(-10%)',
    'circle(50% at)',
    'circle(50% at top bottom)',
    'circle(50% at 1px 2px 3px)',
    'ellipse(50%)',
    'ellipse(closest-side)',
    'ellipse(10px)',
    'ellipse(50% 20% 10%)',
  ];
  for (const value of invalid) {
    assert.equal(parseClipPath(value), null, `expected null for ${JSON.stringify(value)}`);
  }
  assert.equal(parseClipPath(null), null);
});

test('parseObjectPosition normalizes keywords and length values', () => {
  assert.equal(parseObjectPosition('50% 50%'), '50% 50%');
  assert.equal(parseObjectPosition('center'), 'center center');
  assert.equal(parseObjectPosition('top'), 'center top');
  assert.equal(parseObjectPosition('left'), 'left center');
  assert.equal(parseObjectPosition('top left'), 'left top');
  assert.equal(parseObjectPosition('left top'), 'left top');
  assert.equal(parseObjectPosition('center 10px'), 'center 10px');
  assert.equal(parseObjectPosition('20px center'), '20px center');
  assert.equal(parseObjectPosition('left 25%'), 'left 25%');
  assert.equal(parseObjectPosition('CENTER BOTTOM'), 'center bottom');
  for (const bad of ['', 'left right', 'top bottom', 'left 10px top', 'middle', 'auto', '10', 'none', 'top 10px', '10px left']) {
    assert.equal(parseObjectPosition(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseObjectPosition(42), null);
});

test('parseFilterList parses blur, hue-rotate and adjustment functions with defaults', () => {
  assert.deepEqual(parseFilterList('none'), []);
  assert.deepEqual(parseFilterList('blur(6px)'), [{ type: 'blur', value: 6 }]);
  assert.deepEqual(parseFilterList('blur()'), [{ type: 'blur', value: 0 }]);
  assert.deepEqual(parseFilterList('blur(2px)brightness(1.5)'), [
    { type: 'blur', value: 2 },
    { type: 'brightness', value: 1.5 },
  ]);
  assert.deepEqual(parseFilterList('brightness(150%) contrast(0.5) saturate(2)'), [
    { type: 'brightness', value: 1.5 },
    { type: 'contrast', value: 0.5 },
    { type: 'saturate', value: 2 },
  ]);
  assert.deepEqual(parseFilterList('grayscale(2) invert(120%) opacity(.5) sepia(0)'), [
    { type: 'grayscale', value: 1 },
    { type: 'invert', value: 1 },
    { type: 'opacity', value: 0.5 },
    { type: 'sepia', value: 0 },
  ]);
  assert.deepEqual(parseFilterList('hue-rotate(90deg)'), [{ type: 'hue-rotate', value: 90 }]);
  assert.deepEqual(parseFilterList('hue-rotate(0.25turn)'), [{ type: 'hue-rotate', value: 90 }]);
  assert.deepEqual(parseFilterList('hue-rotate(200grad)'), [{ type: 'hue-rotate', value: 180 }]);
  assert.deepEqual(parseFilterList('hue-rotate(-90deg)'), [{ type: 'hue-rotate', value: -90 }]);
  assert.deepEqual(parseFilterList('hue-rotate() brightness() grayscale()'), [
    { type: 'hue-rotate', value: 0 },
    { type: 'brightness', value: 1 },
    { type: 'grayscale', value: 1 },
  ]);
  assert.deepEqual(parseFilterList('blur(1rem)', { lengthCtx: LENGTH_CTX }), [{ type: 'blur', value: 16 }]);
  // M925: rem resolves at the 16px default without a lengthCtx instead of
  // invalidating the whole filter.
  assert.deepEqual(parseFilterList('blur(1rem)'), [{ type: 'blur', value: 16 }]);
});

test('parseFilterList parses drop-shadow and url functions with colors and lengths', () => {
  assert.deepEqual(parseFilterList('drop-shadow(0 4px 8px rgba(0,0,0,.5))'), [{
    type: 'drop-shadow',
    offsetX: 0,
    offsetY: 4,
    blur: 8,
    color: { r: 0, g: 0, b: 0, a: 0.5 },
  }]);
  assert.deepEqual(parseFilterList('drop-shadow(-2px 3px red)'), [{
    type: 'drop-shadow',
    offsetX: -2,
    offsetY: 3,
    blur: 0,
    color: { r: 1, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(
    parseFilterList('drop-shadow(1px 2px currentColor)', { currentColor: { r: 1, g: 0, b: 0, a: 1 } }),
    [{ type: 'drop-shadow', offsetX: 1, offsetY: 2, blur: 0, color: { r: 1, g: 0, b: 0, a: 1 } }],
  );
  assert.deepEqual(parseFilterList('drop-shadow(1px 2px)'), [{
    type: 'drop-shadow',
    offsetX: 1,
    offsetY: 2,
    blur: 0,
    color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('drop-shadow(1rem 2px)', { lengthCtx: LENGTH_CTX }), [{
    type: 'drop-shadow',
    offsetX: 16,
    offsetY: 2,
    blur: 0,
    color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  // M925: 3rem blur resolves at the 16px default without a lengthCtx (blur
  // 48), which the old contract treated as an invalid filter value.
  assert.deepEqual(parseFilterList('drop-shadow(1px 2px 3rem)'), [{
    type: 'drop-shadow',
    offsetX: 1,
    offsetY: 2,
    blur: 48,
    color: { r: 0, g: 0, b: 0, a: 1 },
  }]);
  assert.deepEqual(parseFilterList('url("#glow") blur(2px)'), [
    { type: 'url', url: '#glow' },
    { type: 'blur', value: 2 },
  ]);
  assert.deepEqual(parseFilterList("url(https://x/y.svg)"), [{ type: 'url', url: 'https://x/y.svg' }]);
});

test('parseFilterList rejects invalid functions and values', () => {
  const invalid = [
    '',
    'blur',
    'blur(-1px)',
    'blur(10%)',
    'blur(1px 2px)',
    'blur(1px) bogus(2px)',
    'brightness(-1)',
    'contrast(abc)',
    'grayscale(-10%)',
    'hue-rotate(10)',
    'hue-rotate(10px)',
    'drop-shadow(0 4px 8px 2px 1px)',
    'drop-shadow(4px)',
    'drop-shadow(-2px 3px -4px)',
    'drop-shadow(1px 2px red blue)',
    'drop-shadow(1px 2px inset)',
    'drop-shadow(1px 2px 50%)',
    'url()',
    'url(a b)',
    'none blur(1px)',
    'drop-shadow(1px 2px 3px',
  ];
  for (const value of invalid) {
    assert.equal(parseFilterList(value), null, `expected null for ${JSON.stringify(value)}`);
  }
  assert.equal(parseFilterList(null), null);
});

test('parseFontVariantNumeric validates keywords, duplicates and conflicts', () => {
  assert.deepEqual(parseFontVariantNumeric('normal'), ['normal']);
  assert.deepEqual(parseFontVariantNumeric('Normal'), ['normal']);
  assert.deepEqual(parseFontVariantNumeric('tabular-nums'), ['tabular-nums']);
  assert.deepEqual(parseFontVariantNumeric('tabular-nums lining-nums'), ['tabular-nums', 'lining-nums']);
  assert.deepEqual(parseFontVariantNumeric('ordinal slashed-zero diagonal-fractions'), ['ordinal', 'slashed-zero', 'diagonal-fractions']);
  for (const bad of [
    '',
    'normal tabular-nums',
    'normal normal',
    'telling-nums',
    'tabular-nums tabular-nums',
    'lining-nums oldstyle-nums',
    'proportional-nums tabular-nums',
    'diagonal-fractions stacked-fractions',
  ]) {
    assert.equal(parseFontVariantNumeric(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
  assert.equal(parseFontVariantNumeric(null), null);
});

test('getBoxExtras returns null without relevant declarations and defaults otherwise', () => {
  const r = new StyleResolver();
  const plain = el('div');
  assert.equal(r.getBoxExtras(plain), null);
  r.setRules([{ selector: '.o', declarations: { objectFit: 'cover' } }]);
  const o = el('div', { className: 'o' });
  r.resolveTree(doc([plain, o]), { viewport: VP });
  assert.equal(r.getBoxExtras(plain), null);
  assert.equal(r.getBoxExtras(o), r.getBoxExtras(o));
  assert.ok(r.getBoxExtras(o));
  assert.equal(r.getBoxExtras(null), null);
  r.resolveTree(plain, { viewport: VP });
  assert.equal(r.getBoxExtras(textNode('hi')), null);
  r.resolveTree(doc([o]), { viewport: VP });
  const extras = r.getBoxExtras(o);
  assert.deepEqual(extras, extrasDefaults({ objectFit: 'cover' }));
});

test('object-fit and object-position side fields validate keywords through cascade', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { objectFit: 'contain', objectPosition: 'center top' } },
    { selector: '.b', declarations: { objectFit: 'scale-down', objectPosition: '25% 75%' } },
    { selector: '.c', declarations: { objectFit: 'potato', objectPosition: 'bogus' } },
    { selector: '.d', declarations: { objectFit: 'none', objectPosition: 'top left' } },
    { selector: '.e', declarations: { objectFit: 'cover' } },
  ]);
  const a = el('div', { className: 'a' });
  const a2 = el('div', { className: 'a', style: { objectFit: 'fill' } });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  const e = el('div', { className: 'e' });
  r.resolveTree(doc([a, a2, b, c, d, e]), { viewport: VP });

  assert.deepEqual([r.getBoxExtras(a).objectFit, r.getBoxExtras(a).objectPosition], ['contain', 'center top']);
  assert.deepEqual([r.getBoxExtras(a2).objectFit, r.getBoxExtras(a2).objectPosition], ['fill', 'center top']);
  assert.deepEqual([r.getBoxExtras(b).objectFit, r.getBoxExtras(b).objectPosition], ['scale-down', '25% 75%']);
  assert.deepEqual([r.getBoxExtras(c).objectFit, r.getBoxExtras(c).objectPosition], ['fill', '50% 50%']);
  assert.deepEqual([r.getBoxExtras(d).objectFit, r.getBoxExtras(d).objectPosition], ['none', 'left top']);
  assert.deepEqual([r.getBoxExtras(e).objectFit, r.getBoxExtras(e).objectPosition], ['cover', '50% 50%']);
});

test('clip-path side record is structured and none or invalid values fail safe', () => {
  const r = new StyleResolver();
  const polygon = 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)';
  r.setRules([
    { selector: '.p', declarations: { clipPath: polygon } },
    { selector: '.i', declarations: { clipPath: 'inset(10px round 4px)' } },
    { selector: '.c', declarations: { clipPath: 'circle(30% at 50% 50%)' } },
    { selector: '.e', declarations: { clipPath: 'ellipse(50% 25% at center)' } },
    { selector: '.n', declarations: { clipPath: 'none' } },
    { selector: '.bad', declarations: { clipPath: 'polygon(0 0)' } },
    { selector: '.v', declarations: { clipPath: 'var(--shape)', '--shape': 'circle(10px at center)' } },
    { selector: '.z', declarations: { color: 'red' } },
  ]);
  const p = el('div', { className: 'p' });
  const i = el('div', { className: 'i' });
  const c = el('div', { className: 'c' });
  const e = el('div', { className: 'e' });
  const n = el('div', { className: 'n' });
  const bad = el('div', { className: 'bad' });
  const v = el('div', { className: 'v' });
  const z = el('div', { className: 'z' });
  r.resolveTree(doc([p, i, c, e, n, bad, v, z]), { viewport: VP });

  assert.deepEqual(r.getBoxExtras(p).clipPath, parseClipPath(polygon));
  assert.equal(r.getBoxExtras(p).clipPath.type, 'polygon');
  assert.equal(r.getBoxExtras(p).clipPath.points.length, 4);
  assert.deepEqual(r.getBoxExtras(i).clipPath, {
    type: 'inset',
    top: L(10, 'px'),
    right: L(10, 'px'),
    bottom: L(10, 'px'),
    left: L(10, 'px'),
    round: { horizontal: [L(4, 'px'), L(4, 'px'), L(4, 'px'), L(4, 'px')], vertical: null },
  });
  assert.deepEqual(r.getBoxExtras(c).clipPath, {
    type: 'circle',
    radius: L(30, '%'),
    position: { x: L(50, '%'), y: L(50, '%') },
  });
  assert.deepEqual(r.getBoxExtras(e).clipPath, {
    type: 'ellipse',
    radiusX: L(50, '%'),
    radiusY: L(25, '%'),
    position: CENTER_POS(),
  });
  assert.ok(r.getBoxExtras(n));
  assert.equal(r.getBoxExtras(n).clipPath, null);
  assert.ok(r.getBoxExtras(bad));
  assert.equal(r.getBoxExtras(bad).clipPath, null);
  assert.deepEqual(r.getBoxExtras(v).clipPath, parseClipPath('circle(10px at center)'));
  assert.equal(r.getBoxExtras(z), null);
});

test('filter and backdrop-filter chains resolve through cascade, var and currentColor', () => {
  const r = new StyleResolver();
  r.setRules([
    {
      selector: '.f',
      declarations: {
        filter: 'blur(2px) brightness(1.1)',
        backdropFilter: 'drop-shadow(0 2px 4px rgba(0,0,0,.5)) blur(3px)',
      },
    },
    { selector: '.g', declarations: { filter: 'blur(9px) !important', backdropFilter: 'none' } },
    { selector: '.h', declarations: { filter: 'var(--fx)', '--fx': 'contrast(120%) sepia(50%)' } },
    { selector: '.bad', declarations: { filter: 'blur(-4px)', backdropFilter: 'bogus(1px)' } },
    { selector: '.n', declarations: { filter: 'none', backdropFilter: 'none' } },
    { selector: '.cc', declarations: { color: 'red', filter: 'drop-shadow(1px 2px currentColor)' } },
  ]);
  const f = el('div', { className: 'f' });
  const fg = el('div', { className: 'f g' });
  const h = el('div', { className: 'h' });
  const bad = el('div', { className: 'bad' });
  const n = el('div', { className: 'n' });
  const cc = el('div', { className: 'cc' });
  r.resolveTree(doc([f, fg, h, bad, n, cc]), { viewport: VP });

  const fe = r.getBoxExtras(f);
  assert.deepEqual(fe.filter, [{ type: 'blur', value: 2 }, { type: 'brightness', value: 1.1 }]);
  assert.deepEqual(fe.backdropFilter, [
    { type: 'drop-shadow', offsetX: 0, offsetY: 2, blur: 4, color: { r: 0, g: 0, b: 0, a: 0.5 } },
    { type: 'blur', value: 3 },
  ]);

  const fge = r.getBoxExtras(fg);
  assert.deepEqual(fge.filter, [{ type: 'blur', value: 9 }]);
  assert.deepEqual(fge.backdropFilter, []);

  assert.deepEqual(r.getBoxExtras(h).filter, [
    { type: 'contrast', value: 1.2 },
    { type: 'sepia', value: 0.5 },
  ]);

  assert.deepEqual(r.getBoxExtras(bad), extrasDefaults());
  assert.deepEqual(r.getBoxExtras(n), extrasDefaults());

  const cce = r.getBoxExtras(cc);
  assert.deepEqual(cce.filter, [{
    type: 'drop-shadow',
    offsetX: 1,
    offsetY: 2,
    blur: 0,
    color: { r: 1, g: 0, b: 0, a: 1 },
  }]);
});

test('font-variant-numeric side field inherits and honors inherit initial unset', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { fontVariantNumeric: 'tabular-nums lining-nums' } },
    { selector: '.g', declarations: { fontVariantNumeric: 'inherit' } },
    { selector: '.i', declarations: { fontVariantNumeric: 'initial' } },
    { selector: '.u', declarations: { fontVariantNumeric: 'unset' } },
    { selector: '.x', declarations: { fontVariantNumeric: 'ordinal' } },
    { selector: '.bad', declarations: { fontVariantNumeric: 'lining-nums oldstyle-nums' } },
  ]);
  const c = el('span');
  const g = el('span', { className: 'g' });
  const i = el('span', { className: 'i' });
  const u = el('span', { className: 'u' });
  const x = el('span', { className: 'x' });
  const bad = el('span', { className: 'bad' });
  const p = el('div', { className: 'p', children: [c, g, i, u, x, bad] });
  r.resolveTree(p, { viewport: VP });

  assert.deepEqual(r.getBoxExtras(p).fontVariantNumeric, ['tabular-nums', 'lining-nums']);
  assert.deepEqual(r.getBoxExtras(c).fontVariantNumeric, ['tabular-nums', 'lining-nums']);
  assert.deepEqual(r.getBoxExtras(g).fontVariantNumeric, ['tabular-nums', 'lining-nums']);
  assert.deepEqual(r.getBoxExtras(i).fontVariantNumeric, ['normal']);
  assert.deepEqual(r.getBoxExtras(u).fontVariantNumeric, ['tabular-nums', 'lining-nums']);
  assert.deepEqual(r.getBoxExtras(x).fontVariantNumeric, ['ordinal']);
  assert.deepEqual(r.getBoxExtras(bad).fontVariantNumeric, ['tabular-nums', 'lining-nums']);
});

test('animation and transition keep verbatim declarations with cascade priority', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { animation: 'float 2s ease-in-out infinite, pulse 1s linear', transition: 'transform .2s ease, opacity 1s' } },
    { selector: '.c', declarations: { animation: 'inherit', transition: 'inherit' } },
    { selector: '.i', declarations: { animation: 'initial', transition: 'unset' } },
    { selector: '.x', declarations: { animation: 'spin 1s linear', transition: 'all .3s' } },
    { selector: '.y', declarations: { animation: 'fall 2s cubic-bezier(.2,.8,.2,1) infinite', transition: 'transform .2s ease !important' } },
  ]);
  const c = el('span', { className: 'c' });
  const i = el('span', { className: 'i' });
  const p = el('div', { className: 'p', children: [c, i] });
  const x = el('div', { className: 'x' });
  const xInline = el('div', { className: 'x', style: { animation: 'Pulse  2S linear', transition: 'opacity .5s' } });
  const xy = el('div', { className: 'x y' });
  r.resolveTree(doc([p, x, xInline, xy]), { viewport: VP });

  const pe = r.getBoxExtras(p);
  assert.equal(pe.animation, 'float 2s ease-in-out infinite, pulse 1s linear');
  assert.equal(pe.transition, 'transform .2s ease, opacity 1s');
  const ce = r.getBoxExtras(c);
  assert.equal(ce.animation, 'float 2s ease-in-out infinite, pulse 1s linear');
  assert.equal(ce.transition, 'transform .2s ease, opacity 1s');
  const ie = r.getBoxExtras(i);
  assert.ok(ie);
  assert.equal(ie.animation, null);
  assert.equal(ie.transition, null);

  const xe = r.getBoxExtras(x);
  assert.equal(xe.animation, 'spin 1s linear');
  assert.equal(xe.transition, 'all .3s');
  const xie = r.getBoxExtras(xInline);
  assert.equal(xie.animation, 'Pulse  2S linear');
  assert.equal(xie.transition, 'opacity .5s');
  const xye = r.getBoxExtras(xy);
  assert.equal(xye.animation, 'fall 2s cubic-bezier(.2,.8,.2,1) infinite');
  assert.equal(xye.transition, 'transform .2s ease');
});

test('box extras track resolveDirty updates, pseudo-elements and removed nodes', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.d', declarations: { clipPath: 'circle(10px)', transition: 'opacity .2s' } },
    { selector: '.q::before', declarations: { content: '""', clipPath: 'circle(10px)', animation: 'fade 1s linear' } },
  ]);
  const d = el('div', { className: 'd' });
  const q = el('div', { className: 'q' });
  r.resolveTree(doc([d, q]), { viewport: VP });
  const before = r.getBoxExtras(d);
  assert.equal(before.clipPath.type, 'circle');
  assert.equal(r.getBoxExtras(d), before);

  d.style = { clipPath: 'inset(4px)', transition: 'transform .5s' };
  r.resolveDirty([{ node: d, mask: DIRTY.STYLE }], { viewport: VP });
  const after = r.getBoxExtras(d);
  assert.notEqual(after, before);
  assert.equal(after.clipPath.type, 'inset');
  assert.equal(after.transition, 'transform .5s');

  assert.equal(r.getBoxExtras(q), null);
  assert.equal(r.getBoxExtras(q, '::before'), null);
  assert.ok(r.resolvePseudo(q, '::before', { viewport: VP }));
  const pseudo = r.getBoxExtras(q, '::before');
  assert.equal(pseudo.clipPath.type, 'circle');
  assert.equal(pseudo.animation, 'fade 1s linear');
  assert.equal(r.getBoxExtras(q, '::after'), null);
  assert.equal(r.getBoxExtras(q, '!!'), null);

  const holder = el('div', { children: [d] });
  r.resolveTree(holder, { viewport: VP });
  assert.ok(r.getBoxExtras(d));
  removeChild(holder, d);
  r.resolveTree(holder, { viewport: VP });
  assert.equal(r.getBoxExtras(d), null);
});
