import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import {
  VALUE_CORE_ADAPTER_ERROR,
  ValueCoreAdapterError,
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { doc, el, removeChild, textNode } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});
const parseClipPath = (text, options) => valueCoreAdapter.parseClipPath(text, options);
const parseFilterList = (text, options) => valueCoreAdapter.parseFilterList(text, options);
const parseFontVariantNumeric = (text, options) => valueCoreAdapter.parseFontVariantNumeric(text, options);
const parseObjectPosition = (text, options) => valueCoreAdapter.parseObjectPosition(text, options);

const VP = { width: 1000, height: 800 };
const L = (value, unit) => ({ type: 'length', value, unit });
const K = (value) => ({ type: 'keyword', value });
const CENTER = K('center');
const CENTER_POS = () => ({ x: { ...CENTER }, y: { ...CENTER } });
const LENGTH_CTX = { parentFontSize: 16, rootFontSize: 16, viewport: VP, percentBase: VP.width };

function near(actual, expected, label, eps = 1e-6) {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= eps,
    `${label}: expected ${actual} to be within ${eps} of ${expected}`,
  );
}

function nearColor(actual, expected, label) {
  for (const k of ['r', 'g', 'b', 'a']) {
    near(actual[k], expected[k], `${label}.${k}`, 1e-6);
  }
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
  // Non-string input fails closed with the typed adapter error (kernel contract).
  assert.throws(
    () => parseClipPath(null),
    (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
  // Geometry boxes are a supported prefix/suffix/bare keyword (bare keyword is
  // equivalent to `<box> inset(0)`), so `margin-box` parses as a zero inset.
  assert.deepEqual(parseClipPath('margin-box'), {
    type: 'inset',
    top: L(0, 'px'),
    right: L(0, 'px'),
    bottom: L(0, 'px'),
    left: L(0, 'px'),
    round: null,
  });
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
  assert.throws(
    () => parseObjectPosition(42),
    (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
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
  assert.deepEqual(parseFilterList('url(https://x/y.svg)'), [{ type: 'url', url: 'https://x/y.svg' }]);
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
  assert.throws(
    () => parseFilterList(null),
    (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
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
  assert.throws(
    () => parseFontVariantNumeric(null),
    (error) => error instanceof ValueCoreAdapterError && error.code === VALUE_CORE_ADAPTER_ERROR.INPUT_INVALID,
  );
});

test('computed box returns null for unresolved nodes and defaults for resolved ones', () => {
  const harness = createKernelTestHarness([{ selector: '.o', declarations: { objectFit: 'cover' } }]);
  try {
    const plain = el('div');
    const o = el('div', { className: 'o' });
    // Kernel getters resolve on demand from a live tree; a detached node with
    // no stylesheet match still gets a resolved default box (relevant:false).
    assert.equal(harness.getComputedBox(null), null);
    assert.equal(harness.getComputedBox(textNode('hi')), null);
    harness.resolveTree(doc([plain, o]), { viewport: VP });
    assert.equal(harness.getComputedBox(plain).relevant, false);
    assert.deepEqual(harness.getComputedBox(o), harness.getComputedBox(o));
    assert.equal(harness.getComputedBox(o).relevant, true);
    harness.resolveTree(plain, { viewport: VP });
    assert.equal(harness.getComputedBox(o).relevant, true);
    harness.resolveTree(doc([o]), { viewport: VP });
    assert.equal(harness.getComputedBox(o).objectFit, 'cover');
    assert.equal(harness.getComputedBox(o).objectPosition, '50% 50%');
  } finally {
    harness.dispose();
  }
});

test('object-fit and object-position side fields validate keywords through cascade', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { objectFit: 'contain', objectPosition: 'center top' } },
    { selector: '.b', declarations: { objectFit: 'scale-down', objectPosition: '25% 75%' } },
    { selector: '.c', declarations: { objectFit: 'potato', objectPosition: 'bogus' } },
    { selector: '.d', declarations: { objectFit: 'none', objectPosition: 'top left' } },
    { selector: '.e', declarations: { objectFit: 'cover' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const a2 = el('div', { className: 'a', style: { objectFit: 'fill' } });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const d = el('div', { className: 'd' });
    const e = el('div', { className: 'e' });
    harness.resolveTree(doc([a, a2, b, c, d, e]), { viewport: VP });

    assert.deepEqual([harness.getComputedBox(a).objectFit, harness.getComputedBox(a).objectPosition], ['contain', 'center top']);
    assert.deepEqual([harness.getComputedBox(a2).objectFit, harness.getComputedBox(a2).objectPosition], ['fill', 'center top']);
    assert.deepEqual([harness.getComputedBox(b).objectFit, harness.getComputedBox(b).objectPosition], ['scale-down', '25% 75%']);
    // Invalid keyword declarations are dropped; an element with no valid
    // object-fit/position declaration stays irrelevant with initial defaults.
    assert.equal(harness.getComputedBox(c).relevant, false);
    assert.deepEqual([harness.getComputedBox(c).objectFit, harness.getComputedBox(c).objectPosition], ['fill', '50% 50%']);
    assert.deepEqual([harness.getComputedBox(d).objectFit, harness.getComputedBox(d).objectPosition], ['none', 'left top']);
    assert.deepEqual([harness.getComputedBox(e).objectFit, harness.getComputedBox(e).objectPosition], ['cover', '50% 50%']);
  } finally {
    harness.dispose();
  }
});

test('clip-path side record is structured and none or invalid values fail safe', () => {
  const polygon = 'polygon(50% 0%, 100% 50%, 50% 100%, 0% 50%)';
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { clipPath: polygon } },
    { selector: '.i', declarations: { clipPath: 'inset(10px round 4px)' } },
    { selector: '.c', declarations: { clipPath: 'circle(30% at 50% 50%)' } },
    { selector: '.e', declarations: { clipPath: 'ellipse(50% 25% at center)' } },
    { selector: '.n', declarations: { clipPath: 'none' } },
    { selector: '.bad', declarations: { clipPath: 'polygon(0 0)' } },
    { selector: '.v', declarations: { clipPath: 'var(--shape)', '--shape': 'circle(10px at center)' } },
    { selector: '.z', declarations: { color: 'red' } },
  ]);
  try {
    const p = el('div', { className: 'p' });
    const i = el('div', { className: 'i' });
    const c = el('div', { className: 'c' });
    const e = el('div', { className: 'e' });
    const n = el('div', { className: 'n' });
    const bad = el('div', { className: 'bad' });
    const v = el('div', { className: 'v' });
    const z = el('div', { className: 'z' });
    harness.resolveTree(doc([p, i, c, e, n, bad, v, z]), { viewport: VP });

    assert.deepEqual(harness.getComputedBox(p).clipPath, parseClipPath(polygon));
    assert.equal(harness.getComputedBox(p).clipPath.type, 'polygon');
    assert.equal(harness.getComputedBox(p).clipPath.points.length, 4);
    assert.deepEqual(harness.getComputedBox(i).clipPath, {
      type: 'inset',
      top: L(10, 'px'),
      right: L(10, 'px'),
      bottom: L(10, 'px'),
      left: L(10, 'px'),
      round: { horizontal: [L(4, 'px'), L(4, 'px'), L(4, 'px'), L(4, 'px')], vertical: null },
    });
    assert.deepEqual(harness.getComputedBox(c).clipPath, {
      type: 'circle',
      radius: L(30, '%'),
      position: { x: L(50, '%'), y: L(50, '%') },
    });
    assert.deepEqual(harness.getComputedBox(e).clipPath, {
      type: 'ellipse',
      radiusX: L(50, '%'),
      radiusY: L(25, '%'),
      position: CENTER_POS(),
    });
    assert.ok(harness.getComputedBox(n));
    assert.equal(harness.getComputedBox(n).clipPath, null);
    assert.ok(harness.getComputedBox(bad));
    assert.equal(harness.getComputedBox(bad).clipPath, null);
    assert.deepEqual(harness.getComputedBox(v).clipPath, {
      type: 'circle',
      radius: L(10, 'px'),
      position: CENTER_POS(),
    });
    assert.equal(harness.getComputedBox(z).relevant, false);
  } finally {
    harness.dispose();
  }
});

test('filter and backdrop-filter chains resolve through cascade, var and currentColor', () => {
  const harness = createKernelTestHarness([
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
  try {
    const f = el('div', { className: 'f' });
    const fg = el('div', { className: 'f g' });
    const h = el('div', { className: 'h' });
    const bad = el('div', { className: 'bad' });
    const n = el('div', { className: 'n' });
    const cc = el('div', { className: 'cc' });
    harness.resolveTree(doc([f, fg, h, bad, n, cc]), { viewport: VP });

    const fe = harness.getComputedBox(f);
    assert.equal(fe.filter.length, 2);
    assert.equal(fe.filter[0].type, 'blur');
    near(fe.filter[0].value, 2, 'filter blur 2');
    assert.equal(fe.filter[1].type, 'brightness');
    near(fe.filter[1].value, 1.1, 'filter brightness 1.1');
    assert.equal(fe.backdropFilter.length, 2);
    assert.equal(fe.backdropFilter[0].type, 'drop-shadow');
    near(fe.backdropFilter[0].offsetY, 2, 'drop-shadow offsetY');
    near(fe.backdropFilter[0].blur, 4, 'drop-shadow blur');
    nearColor(fe.backdropFilter[0].color, { r: 0, g: 0, b: 0, a: 0.5 }, 'drop-shadow color');
    assert.equal(fe.backdropFilter[1].type, 'blur');
    near(fe.backdropFilter[1].value, 3, 'backdrop blur 3');

    const fge = harness.getComputedBox(fg);
    assert.equal(fge.filter.length, 1);
    near(fge.filter[0].value, 9, 'important blur 9');
    assert.deepEqual(fge.backdropFilter, []);

    const he = harness.getComputedBox(h);
    assert.equal(he.filter.length, 2);
    assert.equal(he.filter[0].type, 'contrast');
    near(he.filter[0].value, 1.2, 'contrast 1.2');
    assert.equal(he.filter[1].type, 'sepia');
    near(he.filter[1].value, 0.5, 'sepia 0.5');

    assert.equal(harness.getComputedBox(bad).relevant, false);
    assert.deepEqual(harness.getComputedBox(bad).filter, []);
    assert.equal(harness.getComputedBox(n).relevant, false);
    assert.deepEqual(harness.getComputedBox(n).filter, []);

    const cce = harness.getComputedBox(cc);
    assert.equal(cce.filter.length, 1);
    assert.equal(cce.filter[0].type, 'drop-shadow');
    near(cce.filter[0].offsetX, 1, 'cc offsetX');
    near(cce.filter[0].offsetY, 2, 'cc offsetY');
    assert.equal(cce.filter[0].blur, 0);
    nearColor(cce.filter[0].color, { r: 1, g: 0, b: 0, a: 1 }, 'cc currentColor');
  } finally {
    harness.dispose();
  }
});

test('font-variant-numeric side field inherits and honors inherit initial unset', () => {
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { fontVariantNumeric: 'tabular-nums lining-nums' } },
    { selector: '.g', declarations: { fontVariantNumeric: 'inherit' } },
    { selector: '.i', declarations: { fontVariantNumeric: 'initial' } },
    { selector: '.u', declarations: { fontVariantNumeric: 'unset' } },
    { selector: '.x', declarations: { fontVariantNumeric: 'ordinal' } },
    { selector: '.bad', declarations: { fontVariantNumeric: 'lining-nums oldstyle-nums' } },
  ]);
  try {
    const c = el('span');
    const g = el('span', { className: 'g' });
    const i = el('span', { className: 'i' });
    const u = el('span', { className: 'u' });
    const x = el('span', { className: 'x' });
    const bad = el('span', { className: 'bad' });
    const p = el('div', { className: 'p', children: [c, g, i, u, x, bad] });
    harness.resolveTree(p, { viewport: VP });

    // The kernel emits the font-variant-numeric bit set in canonical keyword
    // order (lining-nums, tabular-nums), a set-equivalent of the parsed list.
    const setOf = (node) => [...harness.getComputedBox(node).fontVariantNumeric].sort();
    assert.deepEqual(setOf(p), ['lining-nums', 'tabular-nums']);
    assert.deepEqual(setOf(c), ['lining-nums', 'tabular-nums']);
    assert.deepEqual(setOf(g), ['lining-nums', 'tabular-nums']);
    assert.deepEqual(harness.getComputedBox(i).fontVariantNumeric, ['normal']);
    assert.deepEqual(setOf(u), ['lining-nums', 'tabular-nums']);
    assert.deepEqual(harness.getComputedBox(x).fontVariantNumeric, ['ordinal']);
    // Invalid higher declaration is dropped, so the child inherits the parent list.
    assert.deepEqual(setOf(bad), ['lining-nums', 'tabular-nums']);
  } finally {
    harness.dispose();
  }
});

test('animation and transition expose structured kernel entries instead of verbatim shorthand strings', () => {
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { animation: 'float 2s ease-in-out infinite, pulse 1s linear', transition: 'transform .2s ease, opacity 1s' } },
  ]);
  try {
    const p = el('div', { className: 'p' });
    harness.resolveTree(doc([p]), { viewport: VP });
    const structured = harness.getAnimationStyle(p);
    assert.equal(structured.animations.length, 2);
    assert.deepEqual(structured.animations.map((a) => a.name), ['float', 'pulse']);
    assert.deepEqual(structured.animations.map((a) => a.duration), [2, 1], 'animation durations are seconds');
    assert.deepEqual(structured.animations.map((a) => a.timingFunction), ['ease-in-out', 'linear']);
    assert.deepEqual(structured.animations.map((a) => a.iterationCount), ['infinite', 1]);
    assert.deepEqual(structured.animations.map((a) => a.delay), [0, 0]);
    assert.equal(structured.transitions.length, 2);
    assert.deepEqual(structured.transitions.map((t) => t.property), ['transform', 'opacity']);
    near(structured.transitions[0].duration, 0.2, 'transform transition duration (s)');
    assert.equal(structured.transitions[0].timingFunction, 'ease');
    assert.equal(structured.transitions[1].duration, 1);
    assert.equal(structured.transitions[1].timingFunction, 'ease');

    const box = harness.getComputedBox(p);
    assert.deepEqual(box.animationStyle, structured, 'computed box carries the structured animation entries');
    assert.equal(box.relevant, false, 'animation/transition entries stay outside the box-extras relevance subset');
    assert.equal(box.animation, undefined, 'the kernel never fabricates verbatim animation shorthand strings');
    assert.equal(box.transition, undefined, 'the kernel never fabricates verbatim transition shorthand strings');
  } finally {
    harness.dispose();
  }
});

test('animation and transition cascade through the kernel structured animation style', () => {
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { animation: 'float 2s ease-in-out infinite, pulse 1s linear', transition: 'transform .2s ease, opacity 1s' } },
    { selector: '.c', declarations: { animation: 'inherit', transition: 'inherit' } },
    { selector: '.i', declarations: { animation: 'initial', transition: 'unset' } },
    { selector: '.x', declarations: { animation: 'spin 1s linear', transition: 'all .3s' } },
    { selector: '.y', declarations: { animation: 'fall 2s cubic-bezier(.2,.8,.2,1) infinite', transition: 'transform .2s ease !important' } },
  ]);
  try {
    const c = el('span', { className: 'c' });
    const i = el('span', { className: 'i' });
    const p = el('div', { className: 'p', children: [c, i] });
    const x = el('div', { className: 'x' });
    const xInline = el('div', { className: 'x', style: { animation: 'Pulse  2S linear', transition: 'opacity .5s' } });
    const xy = el('div', { className: 'x y' });
    harness.resolveTree(doc([p, x, xInline, xy]), { viewport: VP });

    const pe = harness.getAnimationStyle(p);
    assert.equal(pe.animations.length, 2);
    assert.equal(pe.animations[0].name, 'float');
    assert.equal(pe.animations[0].duration, 2);
    assert.equal(pe.animations[0].timingFunction, 'ease-in-out');
    assert.equal(pe.animations[0].iterationCount, 'infinite');
    assert.equal(pe.animations[1].name, 'pulse');
    assert.equal(pe.transitions.length, 2);
    assert.equal(pe.transitions[0].property, 'transform');
    assert.ok(Math.abs(pe.transitions[0].duration - 0.2) < 1e-6);
    assert.equal(pe.transitions[1].property, 'opacity');
    assert.equal(pe.transitions[1].duration, 1);

    const ce = harness.getAnimationStyle(c);
    assert.equal(ce.animations[0].name, 'float');
    assert.equal(ce.transitions[0].property, 'transform');

    assert.equal(harness.getAnimationStyle(i), null, 'initial resets both to no entries');

    const xe = harness.getAnimationStyle(x);
    assert.equal(xe.animations.name, 'spin');
    assert.equal(xe.animations.duration, 1);
    assert.equal(xe.animations.timingFunction, 'linear');
    assert.equal(xe.transitions.property, 'all');
    assert.ok(Math.abs(xe.transitions.duration - 0.3) < 1e-6);

    const xie = harness.getAnimationStyle(xInline);
    assert.equal(xie.animations.name, 'Pulse');
    assert.equal(xie.animations.duration, 2);
    assert.equal(xie.animations.timingFunction, 'linear');
    assert.equal(xie.transitions.property, 'opacity');
    assert.ok(Math.abs(xie.transitions.duration - 0.5) < 1e-6);

    const xye = harness.getAnimationStyle(xy);
    assert.equal(xye.animations.name, 'fall');
    assert.equal(xye.animations.timingFunction, 'cubic-bezier(0.2, 0.8, 0.2, 1)');
    assert.equal(xye.animations.iterationCount, 'infinite');
    assert.equal(xye.transitions.property, 'transform');
    assert.ok(Math.abs(xye.transitions.duration - 0.2) < 1e-6);
  } finally {
    harness.dispose();
  }
});

test('computed box tracks resolveDirty updates, pseudo-elements and removed nodes', () => {
  const harness = createKernelTestHarness([
    { selector: '.d', declarations: { clipPath: 'circle(10px)', transition: 'opacity .2s' } },
    { selector: '.q::before', declarations: { content: '""', clipPath: 'circle(10px)', animation: 'fade 1s linear' } },
  ]);
  try {
    const d = el('div', { className: 'd' });
    const q = el('div', { className: 'q' });
    harness.resolveTree(doc([d, q]), { viewport: VP });
    const before = harness.getComputedBox(d);
    assert.equal(before.clipPath.type, 'circle');
    assert.deepEqual(harness.getComputedBox(d), before, 'repeated reads return equal computed boxes');

    d.style = { clipPath: 'inset(4px)', transition: 'transform .5s' };
    harness.resolveDirty([{ node: d, mask: DIRTY.STYLE }], { viewport: VP });
    const after = harness.getComputedBox(d);
    assert.notEqual(after, before);
    assert.equal(after.clipPath.type, 'inset');
    assert.equal(harness.getAnimationStyle(d).transitions.property, 'transform');
    assert.ok(Math.abs(harness.getAnimationStyle(d).transitions.duration - 0.5) < 1e-6);

    assert.equal(harness.getComputedBox(q).relevant, false);
    // The kernel resolves every matched pseudo row during resolveTree, so the
    // ::before computed box is already available before resolvePseudo.
    assert.equal(harness.getComputedBox(q, '::before').clipPath.type, 'circle');
    assert.ok(harness.resolvePseudo(q, '::before', { viewport: VP }));
    const pseudo = harness.getComputedBox(q, '::before');
    assert.equal(pseudo.clipPath.type, 'circle');
    assert.equal(harness.getAnimationStyle(q, '::before').animations.name, 'fade');
    assert.equal(harness.getComputedBox(q, '::after'), null);
    assert.equal(harness.getComputedBox(q, '!!'), null);

    const holder = el('div', { children: [d] });
    const attached = harness.resolveTree(holder, { viewport: VP });
    assert.equal(attached.stylesV2.has(d), true, 'child node is part of the resolved snapshot');
    assert.ok(harness.getStyleRecordV2(d) instanceof Uint32Array);
    removeChild(holder, d);
    const removed = harness.resolveTree(holder, { viewport: VP });
    assert.equal(removed.stylesV2.has(d), false, 'removed node leaves the resolved snapshot');
    assert.equal(harness.getStyleRecordV2(d), null, 'removed node has no snapshot v2 row');
  } finally {
    harness.dispose();
  }
});
