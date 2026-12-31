// M1393: clash-royale crowns — external CSS `fill: currentColor` must bake an
// opaque rgb paint plus a single alpha, never a translucent `fill="rgba(...)"`
// string, and the renderer's SVG quad tint must apply that alpha exactly once.
//
// Verified renderer contract (pure Node, read from src/):
//  - air-runtime/render-plan.mjs (M764 inline svg emission): one TEXTURE_QUAD
//    role 'svg' per svg with `color: [1, 1, 1, opacity]` where `opacity` is the
//    element's accumulated CSS opacity (the style record's OPACITY slot). The
//    quad tint never carries the fill color.
//  - air-render/shaders.mjs: `vec4 combined = texel * vColor;` then
//    `vec4 outC = toPremul(combined) * covOuter * clipCov;` with
//    `toPremul(c) = vec4(c.rgb * c.a, c.a)`.
//  - air-texture/image-resource-uploader.mjs pins
//    UNPACK_PREMULTIPLY_ALPHA_WEBGL off, so `texel` holds the straight RGBA
//    raster pixels decoded from the serialized SVG.
// Therefore the effective output alpha is texel.a * tint.a, i.e. the paint
// color's alpha is applied once (via fill-opacity) and multiplied by the
// element's CSS opacity — never squared.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createSvgResourceRegistry } from '../../src/air-svg/index.mjs';
import { serializeSvgNode } from '../../src/air-svg/serialize.mjs';
import { StyleResolver } from '../../src/air-style/index.mjs';
import { STYLE_U32, readStyleF32 } from '../air-contracts/oracle/v1-style-contract-oracle.mjs';
import { createVirtualDocument } from '../../src/air-vnode/index.mjs';
import { fakeDecoder } from './helpers.mjs';

const PREFIX = 'data:image/svg+xml;charset=utf-8,';

// Exact CROWN_SVG literal from games/clash-royale/src/main.ts:618: two <path>
// elements with NO fill attribute, relying on CSS inheritance.
const CROWN_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true">'
  + '<path d="M3 18.6 4.3 7.6l4.5 3.7L12 4.3l3.2 7 4.5-3.7L21 18.6H3Z"/>'
  + '<path d="M5.2 20.2h13.6v1.5H5.2z"/></svg>';

// game.css:1321-1323 shapes: `.crown { color: rgba(255, 255, 255, .22) }`,
// `.crown svg { width: 22px; height: 22px; fill: currentColor }`,
// `.crown.filled { color: var(--gold-hi) }`.
const CROWN_RULES = [
  { selector: ':root', declarations: { '--gold-hi': '#f4c44d' } },
  { selector: '.crown', declarations: { color: 'rgba(255, 255, 255, 0.22)' } },
  { selector: '.crown svg', declarations: { width: '22px', height: '22px', fill: 'currentColor' } },
  { selector: '.crown.filled', declarations: { color: 'var(--gold-hi)' } },
];

const CROWN_WHITE = { r: 255, g: 255, b: 255 };
const CROWN_ALPHA = 0.22;
const PANEL = { r: 57, g: 60, b: 55 };

function crownDoc({ markup = CROWN_SVG, className = 'crown', rules = CROWN_RULES } = {}) {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = `<span class="${className}">${markup}</span>`;
  doc.body.appendChild(host);
  const span = host.firstChild;
  const svg = span.firstChild;
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  return { doc, host, span, svg, resolver };
}

function markupOf(dataUrl) {
  assert.ok(dataUrl.startsWith(PREFIX), `expected SVG data URL, got ${dataUrl.slice(0, 40)}`);
  return decodeURIComponent(dataUrl.slice(PREFIX.length));
}

function parseSimple(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  doc.body.appendChild(host);
  return host.firstChild;
}

function firstTag(markup, tagName) {
  const re = new RegExp(`<${tagName}\\b[^>]*>`);
  const m = re.exec(markup);
  return m ? m[0] : null;
}

function tagAttrs(tag) {
  assert.ok(tag, 'tag not found');
  const out = {};
  const re = /([A-Za-z_:][-A-Za-z0-9_:.]*)="([^"]*)"/g;
  let m;
  while ((m = re.exec(tag)) !== null) out[m[1]] = m[2];
  return out;
}

function allTagAttrs(markup, tagName) {
  return [...markup.matchAll(new RegExp(`<${tagName}\\b[^>]*>`, 'g'))].map((m) => tagAttrs(m[0]));
}

// Parse a serialized SVG paint value into channels + alpha (0..255 / 0..1).
// Returns null for non-color paints (`none`, url(...) references).
function parsePaintColor(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.toLowerCase() === 'none') return null;
  const fn = /^rgba?\(\s*([^()]+)\s*\)$/i.exec(s);
  if (fn) {
    const inner = fn[1];
    const slash = inner.indexOf('/');
    let parts;
    let alphaRaw = null;
    if (slash >= 0) {
      parts = inner.slice(0, slash).trim().split(/[\s,]+/).filter(Boolean);
      alphaRaw = inner.slice(slash + 1).trim();
    } else {
      parts = inner.trim().split(/\s*,\s*|\s+/).filter(Boolean);
      if (parts.length === 4) alphaRaw = parts.pop();
    }
    if (parts.length !== 3) return null;
    const [r, g, b] = parts.map(Number);
    if (![r, g, b].every(Number.isFinite)) return null;
    const a = alphaRaw === null
      ? 1
      : (alphaRaw.endsWith('%') ? Number(alphaRaw.slice(0, -1)) / 100 : Number(alphaRaw));
    if (!Number.isFinite(a)) return null;
    return { r, g, b, a: Math.min(1, Math.max(0, a)) };
  }
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(s);
  if (hex) {
    const h = hex[1];
    const full = h.length <= 4 ? h.split('').map((c) => c + c).join('') : h;
    return {
      r: parseInt(full.slice(0, 2), 16),
      g: parseInt(full.slice(2, 4), 16),
      b: parseInt(full.slice(4, 6), 16),
      a: full.length === 8 ? parseInt(full.slice(6, 8), 16) / 255 : 1,
    };
  }
  return null;
}

// Mirrors the verified renderer math described in the file header: straight
// raster texel (paint color channels, alpha = paint color alpha * fill-opacity)
// multiplied by the render-plan SVG quad tint [1, 1, 1, cssOpacity], then
// premultiplied by the shader. Returns the effective alpha and the composite
// over the panel color.
function renderSvgQuad({ fill, fillOpacity = 1, cssOpacity = 1, panel = PANEL }) {
  // SVG default fill when the root omits fill is opaque black.
  const paint = parsePaintColor(fill) || { r: 0, g: 0, b: 0, a: 1 };
  const texel = {
    r: paint.r / 255,
    g: paint.g / 255,
    b: paint.b / 255,
    a: Math.min(1, Math.max(0, paint.a * fillOpacity)),
  };
  const tint = [1, 1, 1, cssOpacity];
  const combined = {
    r: texel.r * tint[0],
    g: texel.g * tint[1],
    b: texel.b * tint[2],
    a: texel.a * tint[3],
  };
  // shaders.mjs toPremul(combined): rgb * a, alpha unchanged.
  const premul = { r: combined.r * combined.a, g: combined.g * combined.a, b: combined.b * combined.a, a: combined.a };
  const rgb = {
    r: panel.r * (1 - premul.a) + premul.r * 255,
    g: panel.g * (1 - premul.a) + premul.g * 255,
    b: panel.b * (1 - premul.a) + premul.b * 255,
  };
  return { paint, texel, tint, premul, effectiveAlpha: premul.a, rgb };
}

function cssOpacityOf(resolver, svg) {
  const record = resolver.resolveNode(svg);
  assert.ok(record, 'resolver produced a style record');
  const opacity = readStyleF32(record, STYLE_U32.OPACITY);
  assert.ok(Number.isFinite(opacity), 'style record carries a finite opacity');
  return Math.min(1, Math.max(0, opacity));
}

function effectiveAlphaFromRootMarkup(markup, { cssOpacity = 1 } = {}) {
  const root = tagAttrs(firstTag(markup, 'svg'));
  const fillOpacity = root['fill-opacity'] === undefined ? 1 : Number(root['fill-opacity']);
  assert.ok(Number.isFinite(fillOpacity), 'root fill-opacity is numeric');
  return renderSvgQuad({ fill: root.fill, fillOpacity, cssOpacity });
}

test('M1393 crown: fill: currentColor serializes opaque white fill plus one fill-opacity alpha', () => {
  const { svg, resolver } = crownDoc();
  const out = serializeSvgNode(svg, { resolveStyle: resolver });

  assert.doesNotMatch(out, /currentColor/i);
  assert.doesNotMatch(out, /fill="rgba\(/);

  const root = tagAttrs(firstTag(out, 'svg'));
  const fill = parsePaintColor(root.fill);
  assert.ok(fill, 'root declares a concrete fill attribute');
  assert.equal(fill.r, CROWN_WHITE.r);
  assert.equal(fill.g, CROWN_WHITE.g);
  assert.equal(fill.b, CROWN_WHITE.b);
  assert.equal(fill.a, 1, 'fill value itself is opaque rgb(), not translucent rgba()');
  assert.equal(Number(root['fill-opacity']), CROWN_ALPHA);

  // Paths carry no fill of their own: they inherit the root fill and the root
  // fill-opacity, so the crown paints white at alpha 0.22 exactly once.
  const paths = allTagAttrs(out, 'path');
  assert.equal(paths.length, 2);
  for (const path of paths) {
    assert.equal(path.fill, undefined, 'crown paths inherit the root fill');
    assert.equal(path['fill-opacity'], undefined, 'crown paths inherit the root fill-opacity');
  }
});

test('M1393 crown: registry raster markup bakes white RGB and effective alpha ~= 0.22 once (not 0.048)', async () => {
  const { doc, svg, resolver } = crownDoc();
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({
    doc,
    decodeImage: fake.decodeImage,
    resolveStyle: resolver,
  });
  doc.flushDirtyBatch({ notify: false });

  const resource = await registry.ensure(svg);
  assert.equal(fake.calls.length, 1);
  const markup = markupOf(fake.calls[0]);
  assert.equal(resource.src, registry.get(svg).key);

  const root = tagAttrs(firstTag(markup, 'svg'));
  const fill = parsePaintColor(root.fill);
  assert.ok(fill, 'raster markup root declares a concrete fill');
  assert.deepEqual(
    { r: fill.r, g: fill.g, b: fill.b, a: fill.a },
    { r: 255, g: 255, b: 255, a: 1 },
    'raster paint is opaque white rgb (not black default, not rgba)',
  );
  assert.doesNotMatch(markup, /fill="rgba\(/);

  const cssOpacity = cssOpacityOf(resolver, svg);
  assert.equal(cssOpacity, 1, '.crown has no CSS opacity: SVG quad tint alpha is 1');
  const rendered = effectiveAlphaFromRootMarkup(markup, { cssOpacity });
  assert.equal(rendered.texel.r, 1);
  assert.equal(rendered.texel.g, 1);
  assert.equal(rendered.texel.b, 1);
  assert.equal(rendered.tint[3], 1);
  // Effective alpha is color.a ONCE (texel.a * tint.a = 0.22 * 1).
  assert.ok(
    Math.abs(rendered.effectiveAlpha / CROWN_ALPHA - 1) <= 0.02,
    `effective alpha ratio ${rendered.effectiveAlpha / CROWN_ALPHA} should be ~1`,
  );
  assert.ok(
    Math.abs(rendered.effectiveAlpha - CROWN_ALPHA) <= 0.02,
    `effective alpha ${rendered.effectiveAlpha} should be ~0.22`,
  );
  // The historical double-alpha failure (0.22 * 0.22 = 0.0484) must not occur.
  assert.ok(
    Math.abs(rendered.effectiveAlpha - CROWN_ALPHA * CROWN_ALPHA) > 0.05,
    'alpha must not be applied twice (0.22^2 = 0.0484)',
  );

  // Composite over the panel (57, 60, 55): an opaque-white crown at 22%
  // lifts the panel by ~(255 - panel) * 0.22 (~43 luminance), not 0.048.
  const panelAvg = (PANEL.r + PANEL.g + PANEL.b) / 3;
  const outAvg = (rendered.rgb.r + rendered.rgb.g + rendered.rgb.b) / 3;
  const expectedLift = (255 - panelAvg) * CROWN_ALPHA;
  assert.ok(Math.abs((outAvg - panelAvg) - expectedLift) <= 2, `lifted by ${outAvg - panelAvg}`);
  assert.ok(outAvg - panelAvg > 30, 'crown silhouette is clearly visible over the panel');
  registry.dispose();
});

test('M1393 crown: paint alpha composes with a child CSS fill-opacity once', () => {
  const HALF = '<svg viewBox="0 0 24 24" aria-hidden="true">'
    + '<path class="half" d="M0 0"/><path d="M1 1"/></svg>';
  const { svg, resolver } = crownDoc({
    markup: HALF,
    rules: [
      ...CROWN_RULES,
      { selector: '.crown .half', declarations: { 'fill-opacity': '0.5' } },
    ],
  });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  const root = tagAttrs(firstTag(out, 'svg'));
  // Root: color alpha 0.22 * root CSS fill-opacity default 1 = 0.22 baked.
  assert.equal(parsePaintColor(root.fill).a, 1);
  assert.equal(Number(root['fill-opacity']), CROWN_ALPHA);
  // Child inherits the translucent fill and multiplies its own CSS
  // fill-opacity: 0.22 * 0.5 = 0.11 (not 0.22 and not 0.22 * 0.22).
  const [half, inherited] = allTagAttrs(out, 'path');
  assert.ok(Math.abs(Number(half['fill-opacity']) - CROWN_ALPHA * 0.5) < 1e-6);
  const cssOpacity = cssOpacityOf(resolver, svg);
  assert.equal(cssOpacity, 1);
  const halfRender = renderSvgQuad({
    fill: half.fill === undefined ? root.fill : half.fill,
    fillOpacity: Number(half['fill-opacity']),
    cssOpacity,
  });
  assert.ok(Math.abs(halfRender.effectiveAlpha - CROWN_ALPHA * 0.5) <= 0.01);
  assert.equal(inherited['fill-opacity'], undefined);
  const inheritedRender = renderSvgQuad({
    fill: inherited.fill === undefined ? root.fill : inherited.fill,
    fillOpacity: Number(root['fill-opacity']),
    cssOpacity,
  });
  assert.ok(Math.abs(inheritedRender.effectiveAlpha - CROWN_ALPHA) <= 0.01);
});

test('M1393 crown: variant cache keys carry resolved fill RGB and differ per fill color', async () => {
  const dim = crownDoc();
  const bright = crownDoc({ className: 'crown filled' });
  const fakeDim = fakeDecoder();
  const fakeBright = fakeDecoder();
  const regDim = createSvgResourceRegistry({
    doc: dim.doc,
    decodeImage: fakeDim.decodeImage,
    resolveStyle: dim.resolver,
  });
  const regBright = createSvgResourceRegistry({
    doc: bright.doc,
    decodeImage: fakeBright.decodeImage,
    resolveStyle: bright.resolver,
  });

  const resDim = await regDim.ensure(dim.svg);
  const resBright = await regBright.ensure(bright.svg);
  assert.notEqual(resDim.src, resBright.src);
  // The dim crown key carries the resolved white RGB and the baked alpha.
  assert.match(regDim.get(dim.svg).key, /255%2C%20255%2C%20255/);
  assert.match(regDim.get(dim.svg).key, /0\.22/);
  // The filled crown key carries the gold RGB from --gold-hi.
  assert.match(regBright.get(bright.svg).key, /244%2C%20196%2C%2077/);
  assert.doesNotMatch(regBright.get(bright.svg).key, /255%2C%20255%2C%20255/);

  const dimMarkup = markupOf(fakeDim.calls[0]);
  const brightMarkup = markupOf(fakeBright.calls[0]);
  const dimRoot = tagAttrs(firstTag(dimMarkup, 'svg'));
  const brightRoot = tagAttrs(firstTag(brightMarkup, 'svg'));
  assert.deepEqual(parsePaintColor(dimRoot.fill), { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(Number(dimRoot['fill-opacity']), CROWN_ALPHA);
  assert.deepEqual(parsePaintColor(brightRoot.fill), { r: 244, g: 196, b: 77, a: 1 });
  assert.equal(brightRoot['fill-opacity'], undefined, 'opaque gold fill needs no fill-opacity');

  // Same node, explicit color variants: distinct fill colors get distinct
  // keys; alpha-only differences also get distinct keys because the alpha is
  // baked into the raster's fill-opacity (key stays consistent with the bake).
  const dimAlpha = await regDim.ensure(dim.svg, { color: 'rgba(255, 255, 255, 0.22)' });
  const halfAlpha = await regDim.ensure(dim.svg, { color: 'rgba(255, 255, 255, 0.5)' });
  const goldVariant = await regDim.ensure(dim.svg, { color: '#f4c44d' });
  assert.notEqual(dimAlpha.src, halfAlpha.src);
  assert.notEqual(dimAlpha.src, goldVariant.src);
  assert.notEqual(halfAlpha.src, goldVariant.src);
  const markups = fakeDim.calls.map(markupOf);
  const decodedHalf = markups.find((m) => /fill-opacity="0\.5"/.test(m));
  assert.ok(decodedHalf, 'alpha 0.5 variant bakes fill-opacity="0.5"');
  assert.equal(parsePaintColor(tagAttrs(firstTag(decodedHalf, 'svg')).fill).a, 1);
  const decodedGold = markups.find((m) => /f4c44d/.test(m));
  assert.ok(decodedGold, 'gold variant carries #f4c44d in serialized output');
  regDim.dispose();
  regBright.dispose();
});

test('M1393 crown: direct CSS fill colors (not currentColor) also key and bake distinctly', async () => {
  const directFillDoc = (fillValue) => crownDoc({
    rules: [
      { selector: '.crown svg', declarations: { fill: fillValue } },
    ],
  });
  const a = directFillDoc('rgba(255, 255, 255, 0.22)');
  const b = directFillDoc('rgba(255, 255, 255, 0.5)');
  const fakeA = fakeDecoder();
  const fakeB = fakeDecoder();
  const regA = createSvgResourceRegistry({ doc: a.doc, decodeImage: fakeA.decodeImage, resolveStyle: a.resolver });
  const regB = createSvgResourceRegistry({ doc: b.doc, decodeImage: fakeB.decodeImage, resolveStyle: b.resolver });
  const resA = await regA.ensure(a.svg);
  const resB = await regB.ensure(b.svg);
  assert.notEqual(resA.src, resB.src);
  assert.match(regA.get(a.svg).key, /\|f=rgba\(255%2C%20255%2C%20255%2C%200\.22\)/);
  assert.match(regB.get(b.svg).key, /\|f=rgba\(255%2C%20255%2C%20255%2C%200\.5\)/);
  const markupA = markupOf(fakeA.calls[0]);
  const markupB = markupOf(fakeB.calls[0]);
  const rootA = tagAttrs(firstTag(markupA, 'svg'));
  const rootB = tagAttrs(firstTag(markupB, 'svg'));
  assert.deepEqual(parsePaintColor(rootA.fill), { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(Number(rootA['fill-opacity']), CROWN_ALPHA);
  assert.deepEqual(parsePaintColor(rootB.fill), { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(Number(rootB['fill-opacity']), 0.5);
  regA.dispose();
  regB.dispose();
});

test('M1393 explicit path fill="#ff0000" overrides root inherited fill and cancels its baked alpha', () => {
  const EXPLICIT = '<svg viewBox="0 0 24 24">'
    + '<path d="M0 0" fill="#ff0000"/>'
    + '<path d="M1 1"/>'
    + '<path d="M2 2" fill="currentColor"/></svg>';
  const { svg, resolver } = crownDoc({ markup: EXPLICIT });
  const out = serializeSvgNode(svg, { resolveStyle: resolver });
  const root = tagAttrs(firstTag(out, 'svg'));
  assert.deepEqual(parsePaintColor(root.fill), { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(Number(root['fill-opacity']), CROWN_ALPHA);

  const [explicit, inherited, ownCurrent] = allTagAttrs(out, 'path');
  // Explicit red keeps its own fill and resets the inherited synthetic alpha
  // to its own opaque fill-opacity (color alpha is not inherited with fill).
  assert.equal(explicit.fill, '#ff0000');
  assert.equal(Number(explicit['fill-opacity']), 1);
  const redPaint = parsePaintColor(explicit.fill);
  assert.deepEqual(redPaint, { r: 255, g: 0, b: 0, a: 1 });
  const redRender = renderSvgQuad({ fill: explicit.fill, fillOpacity: Number(explicit['fill-opacity']) });
  assert.equal(redRender.effectiveAlpha, 1, 'explicit red path stays opaque, not 0.22');
  // A path without fill inherits the root white fill at 0.22.
  assert.equal(inherited.fill, undefined);
  assert.equal(inherited['fill-opacity'], undefined);
  const inheritedRender = renderSvgQuad({
    fill: root.fill,
    fillOpacity: Number(root['fill-opacity']),
  });
  assert.ok(Math.abs(inheritedRender.effectiveAlpha - CROWN_ALPHA) <= 0.02);
  // A path with fill="currentColor" bakes the same opaque white; it inherits
  // the root's 0.22 fill-opacity without re-applying alpha.
  assert.deepEqual(parsePaintColor(ownCurrent.fill), { r: 255, g: 255, b: 255, a: 1 });
  assert.equal(ownCurrent['fill-opacity'], undefined);
  const currentRender = renderSvgQuad({
    fill: ownCurrent.fill,
    fillOpacity: Number(root['fill-opacity']),
  });
  assert.ok(Math.abs(currentRender.effectiveAlpha - CROWN_ALPHA) <= 0.02);

  // Resolver-driven explicit fill on a child path behaves the same way.
  const byRule = crownDoc({
    markup: '<svg viewBox="0 0 24 24"><path class="icon" d="M0 0"/><path d="M1 1"/></svg>',
    rules: [
      ...CROWN_RULES,
      { selector: '.crown .icon', declarations: { fill: '#ff0000' } },
    ],
  });
  const ruleOut = serializeSvgNode(byRule.svg, { resolveStyle: byRule.resolver });
  const [ruleRed, ruleInherited] = allTagAttrs(ruleOut, 'path');
  assert.equal(ruleRed.fill, '#ff0000');
  assert.equal(Number(ruleRed['fill-opacity']), 1);
  assert.equal(ruleInherited.fill, undefined);
});

test('M1393 default black fill stays when the root declares no fill in any context', () => {
  // Bare crown markup: no resolver, no color context, no fill declaration.
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = CROWN_SVG;
  doc.body.appendChild(host);
  const bareSvg = host.firstChild;
  const bareOut = serializeSvgNode(bareSvg);
  const bareRoot = tagAttrs(firstTag(bareOut, 'svg'));
  assert.equal(bareRoot.fill, undefined, 'no fill injected without a fill declaration');
  assert.equal(bareRoot['fill-opacity'], undefined);
  const bareRender = renderSvgQuad({ fill: bareRoot.fill });
  assert.deepEqual(
    { r: bareRender.paint.r, g: bareRender.paint.g, b: bareRender.paint.b, a: bareRender.effectiveAlpha },
    { r: 0, g: 0, b: 0, a: 1 },
    'SVG spec default black fill remains',
  );
  // Existing default-black contract: currentColor with no color context bakes
  // to opaque black (#000000).
  const doc2 = createVirtualDocument();
  const svg2 = parseSimple(doc2, '<svg viewBox="0 0 24 24"><path d="M0 0" fill="currentColor"/></svg>');
  const out2 = serializeSvgNode(svg2);
  assert.match(out2, /<path d="M0 0" fill="#000000"\/>/);
  // A color declaration alone (no fill rule) does not synthesize a fill.
  const colorOnly = crownDoc({
    rules: [{ selector: '.crown', declarations: { color: 'rgba(255, 255, 255, 0.22)' } }],
  });
  const colorOnlyOut = serializeSvgNode(colorOnly.svg, { resolveStyle: colorOnly.resolver });
  const colorOnlyRoot = tagAttrs(firstTag(colorOnlyOut, 'svg'));
  assert.equal(colorOnlyRoot.fill, undefined);
  assert.equal(colorOnlyRoot['fill-opacity'], undefined);
  assert.match(colorOnlyOut, /color="rgba\(255, 255, 255, 0\.22\)"/);
});

test('M1393 default-black registry key keeps the historic shape (no fill segment)', () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = CROWN_SVG;
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  const entry = registry.get(svg);
  assert.equal(entry.color, '');
  assert.match(entry.key, /^svg:n\d+:24x24@1\|\|v1$/);
  assert.doesNotMatch(entry.key, /\|f=/);
  registry.dispose();
});
