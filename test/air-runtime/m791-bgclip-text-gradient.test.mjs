// M791: background-clip:text gradient-through-glyphs. Under clip:text the gradient layer is never
// emitted as a background quad; glyphs take the gradient color evaluated at each glyph center against
// the element-box frame, still surface the source as `textGradient`, and keep the M732 metadata-only
// layer mirror. A declared solid textFillColor still wins over the gradient sample.
import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/index.mjs';
import { createStyleRecord } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { buildRenderPlan, normalizeStyle, normalizeBoxExtras } from './oracle/render-plan-oracle.mjs';
import { validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';

let __id = 1;
function el(tagName, opts = {}) {
  const node = {
    nodeId: opts.nodeId === undefined ? __id++ : opts.nodeId,
    tagName: String(tagName).toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: opts.className || '',
    attributes: opts.attributes || {},
    style: opts.style || {},
    flags: 0,
  };
  if (opts.id !== undefined) node.id = opts.id;
  for (const c of opts.children || []) { c.parentNode = node; node.childNodes.push(c); }
  return node;
}
function textNode(t) {
  return { nodeId: __id++, tagName: '#TEXT', parentNode: null, childNodes: [], textContent: t, className: '', attributes: {}, style: {}, flags: 0 };
}
function doc(children) {
  const root = { nodeId: __id++, tagName: '#DOCUMENT', parentNode: null, childNodes: [], textContent: '', className: '', attributes: {}, style: {}, flags: 0 };
  for (const c of children || []) { c.parentNode = root; root.childNodes.push(c); }
  return root;
}

const VP = { width: 1000, height: 800 };

const GRAD_LAYER = {
  type: 'gradient',
  gradient: {
    kind: 'linear',
    angle: 180,
    stops: [
      { offset: 0, color: [1, 1, 1, 1] },
      { offset: 1, color: [0.65, 0.88, 0.36, 1] },
    ],
  },
};

function logoTree() {
  const tag = el('span', { className: 'logo-tag', children: [textNode('3D')] });
  const logo = el('h1', { className: 'logo', children: [textNode('AB'), tag] });
  return { root: doc([logo]), logo, tag };
}

function glyphRun(x, y, w, h) {
  return [{
    text: 'AB',
    rect: { x, y, w: 220, h: 70 },
    glyphs: [
      { rect: { x, y, w, h }, uvs: [0, 0, 0.5, 0.5], textureRef: 0 },
      { rect: { x: x + w, y, w, h }, uvs: [0.5, 0, 1, 0.5], textureRef: 0 },
    ],
  }];
}

function planFor(style, opts = {}) {
  const { root, logo } = logoTree();
  const directText = logo.childNodes[0];
  const provider = opts.textRunsProvider || ((node) => {
    if (node.textContent === 'AB') return glyphRun(10, 10, 20, 20);
    return [];
  });
  return buildRenderPlan({
    root,
    // The direct text child shares the element style record (resolver behavior); the nested tag
    // span and its text fall back to the default record.
    styleOf: (n) => (n === logo || n === directText ? style : null),
    sideTables: opts.sideTables || null,
    viewport: VP,
    layoutOf: (n) => (n === logo ? { x: 10, y: 10, width: 220, height: 70 } : null),
    boxExtrasOf: opts.boxExtrasOf || null,
    backgroundLayersOf: opts.backgroundLayersOf || null,
    textRunsProvider: provider,
  });
}

function assertColorApprox(actual, expected, eps = 1e-6, label = 'color') {
  assert.ok(Array.isArray(actual), `${label}: expected array, got ${actual}`);
  for (let i = 0; i < 4; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= eps, `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
}

test('M791 vertical gradient: glyph color follows glyph center in the element frame', () => {
  const style = normalizeStyle({
    color: [0, 0, 0, 1],
    backgroundClip: 'text',
    backgroundLayers: [GRAD_LAYER],
  });
  const plan = planFor(style);
  // No background gradient quad is emitted under clip:text.
  assert.equal(plan.items.some((it) => it.kind === RENDER_KIND.LINEAR_GRAD || it.kind === RENDER_KIND.RADIAL_GRAD), false);
  // The metadata mirror still describes the layer and now carries the gradient source.
  assert.equal(plan.backgroundClipText.length, 1);
  assert.equal(plan.backgroundClipText[0].layers[0].reason, 'background-clip-text');
  assert.equal(plan.backgroundClipText[0].layers[0].paint, 'metadata-only');
  assert.ok(plan.backgroundClipText[0].textGradient, 'mirror carries textGradient source');
  assert.equal(plan.backgroundClipText[0].textGradient.stops.length, 2);

  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.equal(glyphs.length, 2);
  // Element box: x=10,y=10,w=220,h=70. Glyphs 20x20 at (10,10) and (30,10): centers y=20 -> t=(20-45)/70+0.5 = 1/7.
  const t = 1 / 7;
  const expected = [1 + (0.65 - 1) * t, 1 + (0.88 - 1) * t, 1 + (0.36 - 1) * t, 1];
  for (const g of glyphs) {
    assertColorApprox(g.color, expected, 1e-6, 'glyph color');
    assert.ok(g.textGradient, 'glyph carries textGradient');
    assert.equal(g.textGradient.stops.length, 2);
    assert.equal(g.textFillColor, undefined, 'no solid fill stamped when gradient paints');
  }
  // The nested .logo-tag glyph must NOT inherit the parent gradient (no leak).
  const tagGlyph = plan.items.find((it) => it.kind === RENDER_KIND.GLYPH && it.text === '3D');
  if (tagGlyph) {
    assert.equal(tagGlyph.textGradient, undefined, 'child element without clip does not inherit gradient');
  }
});

test('M791 horizontal gradient: left glyph differs from right glyph', () => {
  const layer = {
    type: 'gradient',
    gradient: {
      kind: 'linear',
      angle: 90,
      stops: [
        { offset: 0, color: [0, 0, 0, 1] },
        { offset: 1, color: [1, 1, 1, 1] },
      ],
    },
  };
  const style = normalizeStyle({ color: [0, 0, 0, 1], backgroundClip: 'text', backgroundLayers: [layer] });
  const { root, logo } = logoTree();
  const directText = logo.childNodes[0];
  const plan = buildRenderPlan({
    root,
    styleOf: (n) => (n === logo || n === directText ? style : null),
    viewport: VP,
    layoutOf: (n) => (n === logo ? { x: 10, y: 10, width: 220, height: 70 } : null),
    textRunsProvider: (node) => (node.textContent === 'AB' ? [{
      text: 'AB',
      rect: { x: 10, y: 10, w: 220, h: 70 },
      glyphs: [
        { rect: { x: 10, y: 10, w: 20, h: 20 }, uvs: [0, 0, 0.5, 0.5], textureRef: 0 },
        { rect: { x: 210, y: 10, w: 20, h: 20 }, uvs: [0.5, 0, 1, 0.5], textureRef: 0 },
      ],
    }] : []),
  });
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.equal(glyphs.length, 2);
  // Element center x = 120. Left glyph center x=20 -> t = (20-120)/220 + 0.5 = 0.04545...
  // Right glyph center x=220 -> t = (220-120)/220 + 0.5 = 0.9545...
  assertColorApprox(glyphs[0].color, [0.0454545, 0.0454545, 0.0454545, 1], 1e-5, 'left glyph');
  assertColorApprox(glyphs[1].color, [0.9545455, 0.9545455, 0.9545455, 1], 1e-5, 'right glyph');
});

test('M791 declared solid textFillColor wins over the gradient', () => {
  const style = normalizeStyle({
    color: [0, 0, 0, 1],
    backgroundClip: 'text',
    textFillColor: [0.25, 0.5, 0.75, 1],
    backgroundLayers: [GRAD_LAYER],
  });
  const plan = planFor(style);
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.equal(glyphs.length, 2);
  for (const g of glyphs) {
    assert.deepEqual(g.color, [0.25, 0.5, 0.75, 1]);
    assert.deepEqual(g.textFillColor, [0.25, 0.5, 0.75, 1]);
    assert.equal(g.textGradient, undefined, 'gradient not stamped when solid fill paints');
  }
});

test('M791 explicit textGradient record paints when no layer list exists', () => {
  const style = normalizeStyle({
    color: [0, 0, 0, 1],
    backgroundClip: 'text',
    textGradient: {
      kind: 'linear',
      angle: 180,
      stops: [
        { offset: 0, color: [1, 0, 0, 1] },
        { offset: 1, color: [0, 0, 1, 1] },
      ],
    },
  });
  assert.ok(style.textGradient, 'normalizeStyle keeps textGradient');
  const plan = planFor(style);
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.equal(glyphs.length, 2);
  const t = 1 / 7;
  assertColorApprox(glyphs[0].color, [1 - t, 0, t, 1], 1e-6, 'gradient glyph');
  assert.ok(glyphs[0].textGradient);
});

test('M791 legacy GRAD_REF gradient paints through glyphs under clip:text', () => {
  const gradTable = [{
    type: 'linear',
    angle: 180,
    stops: [
      { color: { r: 1, g: 1, b: 1, a: 1 }, position: 0 },
      { color: { r: 0.65, g: 0.88, b: 0.36, a: 1 }, position: 1 },
    ],
  }];
  const style = normalizeStyle({
    color: [0, 0, 0, 1],
    backgroundClip: 'text',
    gradRef: { handle: 0 },
  });
  // Direct gradRef object form: buildRenderPlan resolves inline objects via resolveSideRef.
  const style2 = { ...style, gradRef: gradTable[0] };
  const plan = planFor(style2, { sideTables: { gradients: gradTable } });
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.equal(glyphs.length, 2);
  const t = 1 / 7;
  assertColorApprox(glyphs[0].color, [1 + (0.65 - 1) * t, 1 + (0.88 - 1) * t, 1 + (0.36 - 1) * t, 1], 1e-6, 'legacy grad glyph');
  assert.ok(glyphs[0].textGradient, 'legacy gradient stamped on glyph');
  assert.equal(plan.items.some((it) => it.role === 'gradient'), false, 'no gradient quad emitted');
});

test('M791 without clip:text the glyph keeps its color and the gradient paints as a quad', () => {
  const style = normalizeStyle({
    color: [0.1, 0.2, 0.3, 1],
    backgroundLayers: [GRAD_LAYER],
  });
  const plan = planFor(style);
  assert.ok(plan.items.some((it) => it.kind === RENDER_KIND.LINEAR_GRAD), 'gradient quad paints');
  assert.equal(plan.backgroundClipText.length, 0);
  const glyph = plan.items.find((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.ok(glyph);
  assert.deepEqual(glyph.color, [0.1, 0.2, 0.3, 1]);
  assert.equal(glyph.textGradient, undefined);
});

test('M791 clip:text with no gradient source keeps legacy solid behavior (byte-stable)', () => {
  const style = normalizeStyle({
    color: [1, 0, 0, 1],
    backgroundClip: 'text',
    textFillColor: [0, 0, 0, 0],
  });
  const plan = planFor(style);
  const glyph = plan.items.find((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.ok(glyph);
  assert.deepEqual(glyph.color, [0, 0, 0, 0]);
  assert.deepEqual(glyph.textFillColor, [0, 0, 0, 0]);
  assert.equal(glyph.textGradient, undefined);
});

test('M791 pseudo placeholder samples the gradient at the content center', () => {
  const node = el('p', { nodeId: 7911 });
  const plan = buildRenderPlan({
    root: node,
    styleOf: () => null,
    viewport: VP,
    layoutOf: () => ({ x: 0, y: 0, width: 100, height: 40 }),
    pseudoElements: [{
      originNode: node,
      pseudo: '::before',
      content: '"ABC"',
      style: {
        color: [1, 0, 0, 1],
        backgroundClip: 'text',
        fontSize: 20,
        backgroundLayers: [GRAD_LAYER],
      },
      layoutBox: { x: 0, y: 0, w: 60, h: 20 },
    }],
  });
  const placeholder = plan.items.find((it) => it.role === 'pseudo-content');
  assert.ok(placeholder, 'placeholder emitted without a provider');
  // Pseudo box 60x20 at (0,0); content center (30,10) -> vertical t = (10-10)/20 + 0.5 = 0.5.
  assertColorApprox(placeholder.color, [0.825, 0.94, 0.68, 1], 1e-6, 'placeholder gradient color');
  assert.ok(placeholder.textGradient, 'placeholder carries textGradient');
  const mirrored = plan.boxes.find((b) => b.role === 'pseudo-content');
  assert.ok(mirrored);
  assertColorApprox(mirrored.color, [0.825, 0.94, 0.68, 1], 1e-6, 'mirrored placeholder color');
  assert.ok(mirrored.textGradient);
});

test('M791 normalizeBoxExtras omits textGradient; raw-extras merge still resolves it', () => {
  // M791-R2 (rev-m791-r1 p2): normalizeBoxExtras must NOT emit `textGradient` — the strict
  // contracts validator does not declare it, so the field broke strict validation of legitimate
  // normalized output (M775). The merge still reads the raw extras record so the explicit ->
  // extras precedence for the glyph fill keeps working.
  const rawExtras = {
    backgroundClip: 'text',
    textGradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [0, 0, 0, 1] }] },
  };
  const extras = normalizeBoxExtras(rawExtras);
  assert.equal('textGradient' in extras, false, 'normalized extras omit textGradient');
  const merged = normalizeStyle({}, null, rawExtras);
  assert.ok(merged.textGradient);
  assert.equal(merged.textGradient.kind, 'linear');
  const explicit = normalizeStyle({
    textGradient: { kind: 'radial', angle: 0, stops: [{ offset: 0, color: [1, 1, 1, 1] }] },
  }, null, rawExtras);
  assert.equal(explicit.textGradient.kind, 'radial', 'explicit style wins over extras');
  const noExplicit = normalizeStyle({}, null, extras);
  assert.equal(noExplicit.textGradient, null, 'already-normalized extras carry no textGradient');
});

test('M791-R2 normalizeBoxExtras output passes strict contract validation (declared fields)', () => {
  // Regression teeth for the R1 p2: before this, `props` below included `textGradient`
  // unconditionally and validateBoxExtrasRecord(strict) rejected it as undeclared.
  // Re-adding the field to normalizeBoxExtras turns this test red.
  assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({ objectFit: 'fill' }), { strict: true }).ok, true);
  assert.equal(validateBoxExtrasRecord(normalizeBoxExtras({
    backgroundClip: 'text',
    textGradient: { kind: 'linear', angle: 90, stops: [{ offset: 0, color: [0, 0, 0, 1] }] },
  }), { strict: true }).ok, true);
  // Teeth check: the validator still catches genuinely undeclared fields.
  const bad = validateBoxExtrasRecord(
    { ...normalizeBoxExtras({ objectFit: 'fill' }), textGradient: null },
    { strict: true },
  );
  assert.equal(bad.ok, false, 'validator still rejects undeclared textGradient');
  assert.ok(bad.errors.some((e) => e.includes('textGradient')), 'error names the field');
});

test('M791 gradient glyph colors are cloned per item (no aliasing)', () => {
  const style = normalizeStyle({
    color: [0, 0, 0, 1],
    backgroundClip: 'text',
    backgroundLayers: [GRAD_LAYER],
  });
  const plan = planFor(style);
  const glyphs = plan.items.filter((it) => it.kind === RENDER_KIND.GLYPH && it.text === 'AB');
  assert.equal(glyphs.length, 2);
  glyphs[0].textGradient.stops[0].color[0] = 999;
  assert.notEqual(glyphs[1].textGradient.stops[0].color[0], 999, 'sibling glyph gradient unaffected');
  assert.notEqual(plan.backgroundClipText[0].textGradient.stops[0].color[0], 999, 'mirror unaffected');
});
