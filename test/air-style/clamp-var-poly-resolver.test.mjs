import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver, parseTransform, resolveClipPath } from '../../src/air-style/resolver.mjs';
import { evaluateCalc, parseClipPath, resolveVars } from '../../src/air-style/values.mjs';
import {
  AUX_NONE,
  STYLE_U32,
  UNIT,
  readStyleF32,
  readStyleU32,
} from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { append, doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 900 };

const BOXHEAD_POLYGON = 'polygon(0 0, calc(100% - var(--cut)) 0, 100% var(--cut), 100% 100%, var(--cut) 100%, 0 calc(100% - var(--cut)))';
const CLASH_POLYGON = 'polygon(8px 0, 100% 0, 100% calc(100% - 8px), calc(100% - 8px) 100%, 0 100%, 0 8px)';

function closeNum(actual, expected, eps = 1e-4, label = '') {
  assert.ok(typeof actual === 'number' && Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  const tol = eps * Math.max(1, Math.abs(expected));
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: expected ${actual} ~= ${expected}`);
}

function closeMatrix(actual, expected, eps = 1e-6) {
  assert.ok(actual, 'expected a transform matrix');
  assert.equal(actual.length, 6);
  for (let i = 0; i < 6; i++) closeNum(actual[i], expected[i], eps, `matrix[${i}]`);
}

function mount(rules, nodes, viewport = VP) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(doc(nodes), { viewport });
  return { resolver, res };
}

const f = (res, node, slot) => readStyleF32(res.styles.get(node), STYLE_U32[slot]);
const u = (res, node, slot) => readStyleU32(res.styles.get(node), STYLE_U32[slot]);

function mountInPage(rules, bodyChildren, viewport = VP) {
  const html = el('html');
  const body = el('body');
  for (const child of bodyChildren) append(body, child);
  append(html, body);
  const { resolver, res } = mount(rules, [html], viewport);
  return { resolver, res, html, body };
}

test('M1250 clamp(12px, 1.6vh, 36px) resolves 14.4px at 1000x900 and tracks viewport height', () => {
  const direct = evaluateCalc('clamp(12px, 1.6vh, 36px)', { viewport: VP, parentFontSize: 16, rootFontSize: 16 });
  assert.ok(direct);
  assert.equal(direct.unit, 'px');
  closeNum(direct.value, 14.4);
  assert.ok(direct.value >= 12 && direct.value <= 36);

  const rules = [
    { selector: ':root', declarations: { '--ui-scale': '1' } },
    { selector: 'html', declarations: { fontSize: 'calc(clamp(12px, 1.6vh, 36px) * var(--ui-scale))' } },
    { selector: '.hud', declarations: { fontSize: 'clamp(12px, 1.6vh, 36px)' } },
  ];
  const htmlSizeAt = (viewport) => {
    const hud = el('div', { className: 'hud' });
    const { res, html } = mountInPage(rules, [hud], viewport);
    const htmlSize = f(res, html, 'FONT_SIZE');
    const hudSize = f(res, hud, 'FONT_SIZE');
    closeNum(hudSize, htmlSize, 1e-4, 'inherited hud font-size');
    return { htmlSize, hudSize };
  };

  const atVp = htmlSizeAt(VP);
  closeNum(atVp.htmlSize, 14.4, 1e-4, 'html font-size at 1000x900');
  closeNum(atVp.hudSize, 14.4, 1e-4, 'hud font-size at 1000x900');
  assert.ok(atVp.htmlSize > 12 && atVp.htmlSize < 36);

  // Height drives vh: same height but half the width must stay 14.4px
  // (a width-based bug would compute 1.6vw = 8px and clamp down to 12px).
  closeNum(htmlSizeAt({ width: 500, height: 900 }).htmlSize, 14.4, 1e-4, 'vh ignores viewport width');

  // 1.6vh = 8px -> clamped to the 12px minimum.
  closeNum(htmlSizeAt({ width: 1000, height: 500 }).htmlSize, 12, 1e-4, 'clamp min at 500px height');
  // 1.6vh = 48px -> clamped to the 36px maximum.
  closeNum(htmlSizeAt({ width: 1000, height: 3000 }).htmlSize, 36, 1e-4, 'clamp max at 3000px height');
});

test('M1250 clamp with vw unit resolves against viewport width and clamps both bounds', () => {
  const rules = [{ selector: '.hud', declarations: { fontSize: 'clamp(12px, 3vw, 34px)' } }];
  const sizeAt = (viewport) => {
    const hud = el('div', { className: 'hud' });
    const { res } = mount(rules, [hud], viewport);
    return f(res, hud, 'FONT_SIZE');
  };
  closeNum(sizeAt({ width: 1000, height: 900 }), 30, 1e-4, '3vw of 1000');
  closeNum(sizeAt({ width: 200, height: 900 }), 12, 1e-4, 'vw below min');
  closeNum(sizeAt({ width: 2000, height: 900 }), 34, 1e-4, 'vw above max');
  // Width-only: a short viewport with the same width keeps 30px.
  closeNum(sizeAt({ width: 1000, height: 100 }), 30, 1e-4, 'vw ignores viewport height');
});

test('M1250 var(--cut) substitution inside polygon calc() with fallbacks and nested functions', () => {
  const build = (className, rules) => {
    const node = el('div', { className });
    const { resolver, res } = mountInPage(rules, [node], VP);
    return { resolver, res, node };
  };
  const shapeRules = [
    { selector: ':root', declarations: { '--cut': '8px' } },
    { selector: '.root-cut', declarations: { clipPath: BOXHEAD_POLYGON } },
  ];

  const rootCut = build('root-cut', shapeRules);
  const rootShape = rootCut.resolver.getBoxExtras(rootCut.node)?.clipPath;
  assert.ok(rootShape, 'root-cut clip-path parsed');
  assert.equal(rootShape.type, 'polygon');
  assert.equal(rootShape.points.length, 6);
  assert.equal(rootShape.points[1].x.unit, 'calc');
  assert.ok(!rootShape.points[1].x.expression.includes('var('), 'var() must be substituted');
  assert.ok(rootShape.points[1].x.expression.includes('8px'));
  const rootGeom = resolveClipPath(rootShape, { width: 200, height: 100 });
  assert.ok(rootGeom);
  closeNum(rootGeom.points[0].x, 0);
  closeNum(rootGeom.points[0].y, 0);
  closeNum(rootGeom.points[1].x, 192);
  closeNum(rootGeom.points[1].y, 0);
  closeNum(rootGeom.points[2].x, 200);
  closeNum(rootGeom.points[2].y, 8);
  closeNum(rootGeom.points[3].x, 200);
  closeNum(rootGeom.points[3].y, 100);
  closeNum(rootGeom.points[4].x, 8);
  closeNum(rootGeom.points[4].y, 100);
  closeNum(rootGeom.points[5].x, 0);
  closeNum(rootGeom.points[5].y, 92);

  const fallbackCases = [
    {
      className: 'fallback',
      rules: [{ selector: '.fallback', declarations: { clipPath: BOXHEAD_POLYGON.replaceAll('var(--cut)', 'var(--cut, 8px)') } }],
    },
    {
      className: 'fallback-chain',
      rules: [
        { selector: ':root', declarations: { '--cut': 'var(--c, 8px)' } },
        { selector: '.fallback-chain', declarations: { clipPath: BOXHEAD_POLYGON.replaceAll('var(--cut)', 'var(--cut, var(--c, 8px))') } },
      ],
    },
  ];
  for (const { className, rules } of fallbackCases) {
    const { resolver, node } = build(className, rules);
    const shape = resolver.getBoxExtras(node)?.clipPath;
    assert.ok(shape, `${className} clip-path parsed`);
    const geom = resolveClipPath(shape, { width: 200, height: 100 });
    assert.ok(geom, `${className} geometry resolved`);
    closeNum(geom.points[1].x, 192, 1e-4, `${className} x1`);
    closeNum(geom.points[2].y, 8, 1e-4, `${className} y2`);
    closeNum(geom.points[5].y, 92, 1e-4, `${className} y5`);
  }

  const cutClamp = build('cut-clamp', [
    { selector: '.cut-clamp', declarations: { '--cut': 'clamp(4px, 2vw, 12px)', clipPath: BOXHEAD_POLYGON } },
  ]);
  const clampShape = cutClamp.resolver.getBoxExtras(cutClamp.node)?.clipPath;
  assert.ok(clampShape, 'clamp-valued --cut parsed');
  assert.ok(clampShape.points[1].x.expression.includes('clamp(4px, 2vw, 12px)'));
  const clampGeom = resolveClipPath(clampShape, { width: 200, height: 100, viewport: VP });
  assert.ok(clampGeom, 'clamp-valued --cut geometry resolved');
  // clamp(4px, 2vw, 12px) at width 1000 = clamp(4, 20, 12) = 12
  closeNum(clampGeom.points[1].x, 188);
  closeNum(clampGeom.points[2].y, 12);
  closeNum(clampGeom.points[4].x, 12);
  closeNum(clampGeom.points[5].y, 88);
  // narrower viewport: 2vw of 400 = 8 -> inside the clamp range
  const narrowGeom = resolveClipPath(clampShape, { width: 200, height: 100, viewport: { width: 400, height: 900 } });
  closeNum(narrowGeom.points[1].x, 192);
  closeNum(narrowGeom.points[2].y, 8);

  const deep = build('deep', [{
    selector: '.deep',
    declarations: {
      clipPath: 'polygon(0 0, calc(100% - var(--cut, clamp(4px, 2vw, 12px))) 0, 100% calc(min(var(--cut, 8px), 20px)), 100% 100%)',
    },
  }]);
  const deepShape = deep.resolver.getBoxExtras(deep.node)?.clipPath;
  assert.ok(deepShape, 'nested fallback polygon parsed');
  const deepGeom = resolveClipPath(deepShape, { width: 200, height: 100, viewport: VP });
  // fallback clamp(4px, 2vw, 12px) at width 1000 -> 12; min(var(--cut, 8px), 20px) -> 8
  closeNum(deepGeom.points[1].x, 188);
  closeNum(deepGeom.points[2].y, 8);

  // Direct paren-depth checks: commas inside nested functions belong to the
  // fallback / function argument, never to the outer var() split.
  assert.equal(
    resolveVars('calc(100% - var(--c, clamp(4px, 2vw, 12px)))', () => undefined),
    'calc(100% - clamp(4px, 2vw, 12px))',
  );
  assert.equal(
    resolveVars('calc(100% - var(--c, min(4px, max(2px, 1vw))))', () => undefined),
    'calc(100% - min(4px, max(2px, 1vw)))',
  );
  assert.equal(resolveVars('var(--color, rgba(255, 0, 0, 0.5))', () => undefined), 'rgba(255, 0, 0, 0.5)');
  assert.equal(resolveVars('var(--a, var(--b, 8px))', () => undefined), '8px');
});

test('M1250 clash-royale polygon px + calc(100% - 8px) resolves and clip-path: inherit copies it', () => {
  const card = el('div', { className: 'card' });
  const child = el('div', { className: 'child' });
  const parent = el('div', { className: 'parent', children: [child] });
  const { resolver } = mountInPage([
    { selector: '.card', declarations: { clipPath: CLASH_POLYGON } },
    { selector: '.parent', declarations: { '--cut': '8px', clipPath: BOXHEAD_POLYGON } },
    { selector: '.child', declarations: { clipPath: 'inherit' } },
    { selector: '.parent::before', declarations: { clipPath: 'inherit', content: '""' } },
  ], [card, parent]);
  const cardShape = resolver.getBoxExtras(card)?.clipPath;
  assert.ok(cardShape, 'clash polygon parsed');
  const cardGeom = resolveClipPath(cardShape, { width: 200, height: 100, viewport: VP });
  assert.ok(cardGeom);
  closeNum(cardGeom.points[0].x, 8);
  closeNum(cardGeom.points[0].y, 0);
  closeNum(cardGeom.points[1].x, 200);
  closeNum(cardGeom.points[1].y, 0);
  closeNum(cardGeom.points[2].x, 200);
  closeNum(cardGeom.points[2].y, 92);
  closeNum(cardGeom.points[3].x, 192);
  closeNum(cardGeom.points[3].y, 100);
  closeNum(cardGeom.points[4].x, 0);
  closeNum(cardGeom.points[4].y, 100);
  closeNum(cardGeom.points[5].x, 0);
  closeNum(cardGeom.points[5].y, 8);

  const parentShape = resolver.getBoxExtras(parent)?.clipPath;
  const childShape = resolver.getBoxExtras(child)?.clipPath;
  assert.ok(parentShape && parentShape.points.length === 6);
  assert.ok(childShape && childShape.points.length === 6);
  assert.deepEqual(childShape, parentShape);
  const childGeom = resolveClipPath(childShape, { width: 200, height: 100, viewport: VP });
  closeNum(childGeom.points[1].x, 192);
  closeNum(childGeom.points[2].y, 8);

  assert.ok(resolver.resolvePseudo(parent, '::before', { viewport: VP }));
  const pseudoShape = resolver.getBoxExtras(parent, '::before')?.clipPath;
  assert.ok(pseudoShape && pseudoShape.points.length === 6);
  assert.deepEqual(pseudoShape, parentShape);
  const pseudoGeom = resolveClipPath(pseudoShape, { width: 200, height: 100, viewport: VP });
  closeNum(pseudoGeom.points[1].x, 192);
  closeNum(pseudoGeom.points[5].y, 92);
});

test('M1250 no regression to plain px/em/rem/rgba/linear-gradient values', () => {
  const plain = el('div', { className: 'plain' });
  const tri = el('div', { className: 'tri' });
  const { resolver, res } = mount([
    {
      selector: '.plain',
      declarations: {
        width: '120px',
        height: '10em',
        marginTop: '2rem',
        borderTopLeftRadius: '6px',
        backgroundColor: 'rgba(255, 0, 0, 0.5)',
        backgroundImage: 'linear-gradient(180deg, #000000, transparent)',
        color: 'rgba(0, 128, 255, 0.25)',
      },
    },
    { selector: '.tri', declarations: { clipPath: 'polygon(50% 0, 100% 100%, 0 100%)' } },
  ], [plain, tri]);

  assert.equal(u(res, plain, 'WIDTH_U'), UNIT.PX);
  closeNum(f(res, plain, 'WIDTH_V'), 120);
  closeNum(f(res, plain, 'HEIGHT_V'), 160);
  closeNum(f(res, plain, 'MT'), 32);
  closeNum(f(res, plain, 'RADIUS_TL'), 6);
  closeNum(f(res, plain, 'BG_COLOR_R'), 1);
  closeNum(f(res, plain, 'BG_COLOR_G'), 0);
  closeNum(f(res, plain, 'BG_COLOR_B'), 0);
  closeNum(f(res, plain, 'BG_COLOR_A'), 0.5);
  closeNum(f(res, plain, 'COLOR_R'), 0);
  closeNum(f(res, plain, 'COLOR_G'), 128 / 255);
  closeNum(f(res, plain, 'COLOR_B'), 1);
  closeNum(f(res, plain, 'COLOR_A'), 0.25);

  const layers = resolver.getBackgroundLayers(plain);
  assert.ok(Array.isArray(layers), 'gradient layers parsed');
  assert.equal(layers.length, 1);
  assert.equal(layers[0].type, 'gradient');
  assert.equal(layers[0].gradient.stops.length, 2);
  assert.notEqual(u(res, plain, 'GRAD_REF'), AUX_NONE);

  const triShape = resolver.getBoxExtras(tri)?.clipPath;
  assert.ok(triShape);
  const triGeom = resolveClipPath(triShape, { width: 200, height: 100 });
  closeNum(triGeom.points[0].x, 100);
  closeNum(triGeom.points[0].y, 0);
  closeNum(triGeom.points[1].x, 200);
  closeNum(triGeom.points[1].y, 100);
  closeNum(triGeom.points[2].x, 0);
  closeNum(triGeom.points[2].y, 100);

  // em/rem against an explicit root font size stay intact.
  const html = el('html');
  const body = el('body');
  const child = el('div', { className: 'rel' });
  append(body, child);
  append(html, body);
  const rel = mount([
    { selector: 'html', declarations: { fontSize: '20px' } },
    { selector: '.rel', declarations: { height: '2em', marginTop: '3rem' } },
  ], [html]);
  const childEntry = rel.res.styles.get(child);
  closeNum(readStyleF32(childEntry, STYLE_U32.HEIGHT_V), 40);
  closeNum(readStyleF32(childEntry, STYLE_U32.MT), 60);
});

test('M1250 nested comma-bearing function arguments in transform survive argument splitting', () => {
  closeMatrix(parseTransform('translateY(clamp(10px, 2vw, 20px))', { viewport: VP }), [1, 0, 0, 1, 0, 20]);
  closeMatrix(parseTransform('scale(clamp(0.5, 1, 2))', { viewport: VP }), [1, 0, 0, 1, 0, 0]);
  closeMatrix(
    parseTransform('translate(clamp(1px, 2vw, 3px), clamp(2px, 3vw, 5px))', { viewport: VP }),
    [1, 0, 0, 1, 3, 5],
  );
  closeMatrix(
    parseTransform('matrix(clamp(0, 1, 1), 0, 0, 1, calc(10 + 5), 0)', { viewport: VP }),
    [1, 0, 0, 1, 15, 0],
  );
  const deg = (20 * Math.PI) / 180;
  closeMatrix(
    parseTransform('rotate(min(45, 20))', { viewport: VP }),
    [Math.cos(deg), Math.sin(deg), -Math.sin(deg), Math.cos(deg), 0, 0],
  );
  // Percentage terms under min/max/clamp remain nonlinear in the percentage
  // base and must still be rejected (m922 contract).
  assert.equal(parseTransform('translateX(clamp(10px, 50%, 120px))', { viewport: VP }), null);
  assert.equal(parseTransform('translateX(min(50%, 120px))', { viewport: VP }), null);

  const resolver = new StyleResolver();
  resolver.setRules([
    { selector: '.t', declarations: { transform: 'translateY(clamp(10px, 2vw, 20px))' } },
    { selector: '.tv', declarations: { transform: 'translateY(var(--lift, clamp(10px, 2vw, 20px)))' } },
    { selector: '.tx', declarations: { transform: 'translateX(calc(10px + 5px))' } },
  ]);
  const t = el('div', { className: 't' });
  const tv = el('div', { className: 'tv' });
  const tx = el('div', { className: 'tx' });
  const res = resolver.resolveTree(doc([t, tv, tx]), { viewport: VP });
  assert.notEqual(u(res, t, 'TRANSFORM_REF'), AUX_NONE, 'clamp transform must not be dropped');
  assert.notEqual(u(res, tv, 'TRANSFORM_REF'), AUX_NONE, 'var fallback clamp transform must not be dropped');
  assert.notEqual(u(res, tx, 'TRANSFORM_REF'), AUX_NONE, 'plain calc transform stays supported');
});
