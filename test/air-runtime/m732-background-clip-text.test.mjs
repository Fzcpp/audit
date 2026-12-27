// M732: background-clip:text must not paint the element background box behind the
// glyphs (Chrome clips the background to the text). The render plan keeps the
// layers as metadata-only (reason background-clip-text) and records them on
// plan.backgroundClipText; glyphs take the text-fill color when clip is text.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDER_KIND,
  createStyleRecord,
  writeStyleF32,
  writeStyleU32,
  STYLE_U32,
} from '../../src/air-contracts/index.mjs';
import {
  buildRenderPlan,
  normalizeBackgroundClip,
  normalizeBoxExtras,
  normalizeStyle,
  normalizeTextFillColor,
} from '../../src/air-runtime/render-plan.mjs';
import { StyleResolver } from '../../src/air-style/resolver.mjs';
let __id = 1;
function el(tagName, opts = {}) {
  const node = { nodeId: opts.nodeId === undefined ? __id++ : opts.nodeId, tagName: String(tagName).toUpperCase(), parentNode: null, childNodes: [], textContent: '', className: opts.className || '', attributes: opts.attributes || {}, style: opts.style || {}, flags: 0 };
  if (opts.id !== undefined) node.id = opts.id;
  for (const c of opts.children || []) { c.parentNode = node; node.childNodes.push(c); }
  return node;
}
function textNode(t) { return { nodeId: __id++, tagName: '#TEXT', parentNode: null, childNodes: [], textContent: t, className: '', attributes: {}, style: {}, flags: 0 }; }
function doc(children) {
  const root = { nodeId: __id++, tagName: '#DOCUMENT', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  for (const c of children || []) { c.parentNode = root; root.childNodes.push(c); }
  return root;
}

const VP = { width: 1000, height: 800 };

function logoPlan(extraDecls = {}, opts = {}) {
  const tag = el('span', { className: 'logo-tag', children: [textNode('3D')] });
  const logo = el('h1', { className: 'logo', children: [textNode('羊了个羊'), tag] });
  const root = doc([logo]);
  const r = new StyleResolver();
  r.setRules([{
    selector: '.logo',
    declarations: {
      color: '#10200f',
      background: 'linear-gradient(180deg,#ffffff,#a6e15c)',
      'background-clip': 'text',
      '-webkit-text-fill-color': 'transparent',
      ...extraDecls,
    },
  }, {
    selector: '.logo-tag',
    declarations: { color: '#10200f', '-webkit-text-fill-color': '#10200f', background: '#a6e15c' },
  }]);
  const res = r.resolveTree(root, { viewport: VP });
  const layoutOf = (n) => (n === logo ? { x: 10, y: 10, width: 220, height: 70 } : null);
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => res.styles.get(n) || createStyleRecord(),
    sideTables: res.sideTables,
    viewport: VP,
    layoutOf,
    boxExtrasOf: (n) => r.getBoxExtras(n),
    backgroundLayersOf: (n) => r.getBackgroundLayers(n),
    ...(opts.noProvider ? {} : {
      textRunsProvider: (node) => [{
        text: node.textContent || '羊了个羊',
        rect: { x: 10, y: 10, w: 220, h: 70 },
        glyphs: [{ rect: { x: 10, y: 10, w: 20, h: 20 }, uvs: [0, 0, 0.5, 0.5], textureRef: 0 }],
      }],
    }),
  });
  return { plan, logo, tag };
}

test('M732 normalizeBackgroundClip / normalizeTextFillColor validation', () => {
  assert.equal(normalizeBackgroundClip('text'), 'text');
  assert.equal(normalizeBackgroundClip(' TEXT '), 'text');
  assert.equal(normalizeBackgroundClip('border-box'), 'border-box');
  assert.equal(normalizeBackgroundClip('bogus'), null);
  assert.equal(normalizeBackgroundClip(3), null);
  assert.deepEqual(normalizeTextFillColor({ r: 1, g: 0, b: 0, a: 0.5 }), [1, 0, 0, 0.5]);
  assert.deepEqual(normalizeTextFillColor([0, 0, 0, 0]), [0, 0, 0, 0]);
  assert.equal(normalizeTextFillColor('red'), null);
  assert.equal(normalizeTextFillColor(null), null);
});

test('M732 normalizeBoxExtras / normalizeStyle carry clip+fill with explicit precedence', () => {
  const extras = normalizeBoxExtras({ backgroundClip: 'text', textFillColor: { r: 0.65, g: 0.88, b: 0.36, a: 1 } });
  assert.equal(extras.backgroundClip, 'text');
  assert.deepEqual(extras.textFillColor, [0.65, 0.88, 0.36, 1]);
  const bad = normalizeBoxExtras({ backgroundClip: 'bogus', textFillColor: 'red' });
  assert.equal(bad.backgroundClip, null);
  assert.equal(bad.textFillColor, null);
  const style = normalizeStyle({ backgroundClip: 'content-box', textFillColor: [1, 1, 1, 1] }, null, extras);
  assert.equal(style.backgroundClip, 'content-box', 'explicit style wins over extras');
  assert.deepEqual(style.textFillColor, [1, 1, 1, 1]);
  const merged = normalizeStyle({}, null, extras);
  assert.equal(merged.backgroundClip, 'text');
  assert.deepEqual(merged.textFillColor, [0.65, 0.88, 0.36, 1]);
});

test('M732 clip:text suppresses gradient box, records metadata-only layers', () => {
  const { plan } = logoPlan();
  const grads = plan.items.filter((it) => it.kind === RENDER_KIND.LINEAR_GRAD || it.kind === RENDER_KIND.RADIAL_GRAD);
  assert.equal(grads.length, 0);
  assert.equal(plan.backgroundClipText.length, 1);
  assert.equal(plan.backgroundClipText[0].layers[0].reason, 'background-clip-text');
  assert.equal(plan.backgroundClipText[0].layers[0].paint, 'metadata-only');
  const glyph = plan.items.find((it) => it.kind === RENDER_KIND.GLYPH);
  assert.ok(glyph, 'glyph item emitted');
  assert.deepEqual(glyph.textFillColor, [0, 0, 0, 0]);
  assert.deepEqual(glyph.color, [0, 0, 0, 0]);
});

test('M732 positive fill paints glyphs with fill color; non-text clip keeps gradient', () => {
  const filled = logoPlan({ '-webkit-text-fill-color': '#a6e15c' }).plan;
  const glyph = filled.items.find((it) => it.kind === RENDER_KIND.GLYPH && it.text === '羊了个羊');
  assert.ok(glyph, 'filled logo glyph emitted');
  const [r, g, b, a] = glyph.color;
  assert.ok(Math.abs(r - 166 / 255) < 1e-6 && Math.abs(g - 225 / 255) < 1e-6 && Math.abs(b - 92 / 255) < 1e-6 && a === 1);
  const plain = logoPlan({ 'background-clip': 'padding-box', '-webkit-text-fill-color': undefined }).plan;
  const grad = plain.items.find((it) => it.kind === RENDER_KIND.LINEAR_GRAD);
  assert.ok(grad, 'gradient paints normally without clip:text');
  assert.equal(plain.backgroundClipText.length, 0);
  const plainGlyph = plain.items.find((it) => it.kind === RENDER_KIND.GLYPH && it.text === '羊了个羊');
  assert.ok(plainGlyph, 'plain logo glyph emitted');
  assert.equal(plainGlyph.textFillColor, undefined, 'without clip:text and without fill the fill is not stamped');
  // An inherited fill is still painted (and stamped) even without clip:text — Chrome paints the
  // fill color regardless of clip; only the background is clipped. The parent declares no fill
  // here, but the tag's own fill must be stamped on the tag glyph.
  const tagGlyph = plain.items.find((it) => it.kind === RENDER_KIND.GLYPH && it.text === '3D');
  assert.deepEqual(tagGlyph.textFillColor, [0x10 / 255, 0x20 / 255, 0x0f / 255, 1]);
});

test('M732 GRAD_REF single-gradient path is also suppressed for clip:text', () => {
  const node = el('h1', { className: 'logo' });
  const extras = { backgroundClip: 'text', textFillColor: [0, 0, 0, 0] };
  const rec = createStyleRecord();
  writeStyleF32(rec, STYLE_U32.COLOR_A, 1);
  writeStyleU32(rec, STYLE_U32.GRAD_REF, 0);
  const gradTable = [{ type: 'linear', angle: 180, stops: [{ color: { r: 1, g: 1, b: 1, a: 1 }, position: 0 }, { color: { r: 0.65, g: 0.88, b: 0.36, a: 1 }, position: 1 }] }];
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => rec,
    sideTables: { gradients: gradTable },
    viewport: VP,
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 40 }),
    boxExtrasOf: () => extras,
  });
  assert.equal(plan.items.some((it) => it.role === 'gradient'), false);
  assert.ok(plan.items.every((it) => !(it.role === 'background' && it.color[3] > 0)));
});

test('M732 clip:text with NO fill (exact game logo) resolves and plans without throwing', () => {
  const { plan, logo, tag } = logoPlan({ color: 'transparent', '-webkit-text-fill-color': undefined });
  assert.ok(plan.items.length >= 1, 'plan still emits items');
  assert.equal(plan.items.some((it) => it.kind === RENDER_KIND.LINEAR_GRAD), false);
  assert.ok(plan.backgroundClipText.length >= 1);
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH);
  const byText = new Map(glyphs.map((g) => [g.text, g]));
  assert.ok(byText.has('羊了个羊'), 'logo glyph emitted');
  assert.ok(byText.has('3D'), 'tag glyph emitted');
  assert.equal(byText.get('羊了个羊').textFillColor, undefined, 'no fill declared -> no textFillColor');
  // The tag declares its own fill, so it paints with it even though the parent has none.
  assert.deepEqual(byText.get('3D').textFillColor, [0x10 / 255, 0x20 / 255, 0x0f / 255, 1]);
});

test('M732 .logo-tag own fill wins under a clip:text parent; clip does not leak', () => {
  const { plan } = logoPlan();
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH);
  const byText = new Map(glyphs.map((g) => [g.text, g]));
  assert.ok(byText.has('羊了个羊'), 'logo glyph emitted');
  assert.ok(byText.has('3D'), 'tag glyph emitted');
  assert.deepEqual(byText.get('羊了个羊').textFillColor, [0, 0, 0, 0], 'parent fill stays transparent');
  assert.deepEqual(byText.get('3D').textFillColor, [0x10 / 255, 0x20 / 255, 0x0f / 255, 1], 'own fill wins over the inherited transparent fill');
  assert.deepEqual(byText.get('3D').color, [0x10 / 255, 0x20 / 255, 0x0f / 255, 1]);
});

test('M732 pseudo placeholder fill follows textFillColor under clip:text (no provider)', () => {
  const node = el('p', { nodeId: 41 });
  const filled = buildRenderPlan({
    root: node,
    styleOf: () => createStyleRecord(),
    viewport: VP,
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 40 }),
    pseudoElements: [{
      originNode: node,
      pseudo: '::before',
      content: '"ABC"',
      style: { color: [1, 0, 0, 1], backgroundClip: 'text', textFillColor: [0, 0, 0, 0], fontSize: 20 },
      layoutBox: { x: 0, y: 0, w: 60, h: 20 },
    }],
  });
  const placeholder = filled.items.find((it) => it.role === 'pseudo-content');
  assert.ok(placeholder, 'placeholder emitted without a provider');
  assert.deepEqual(placeholder.color, [0, 0, 0, 0], 'transparent fill must win over opaque color');
  const opaqueFill = buildRenderPlan({
    root: node,
    styleOf: () => createStyleRecord(),
    viewport: VP,
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 40 }),
    pseudoElements: [{
      originNode: node,
      pseudo: '::before',
      content: '"ABC"',
      style: { color: [1, 0, 0, 1], backgroundClip: 'text', textFillColor: [0.25, 0.5, 0.75, 1], fontSize: 2e1 },
      layoutBox: { x: 0, y: 0, w: 60, h: 20 },
    }],
  });
  assert.deepEqual(opaqueFill.items.find((it) => it.role === 'pseudo-content').color, [0.25, 0.5, 0.75, 1]);
  const noFill = buildRenderPlan({
    root: node,
    styleOf: () => createStyleRecord(),
    viewport: VP,
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 40 }),
    pseudoElements: [{
      originNode: node,
      pseudo: '::before',
      content: '"ABC"',
      style: { color: [1, 0, 0, 1], backgroundClip: 'text', fontSize: 20 },
      layoutBox: { x: 0, y: 0, w: 60, h: 20 },
    }],
  });
  assert.deepEqual(noFill.items.find((it) => it.role === 'pseudo-content').color, [1, 0, 0, 1], 'absent fill keeps the element color');
});
