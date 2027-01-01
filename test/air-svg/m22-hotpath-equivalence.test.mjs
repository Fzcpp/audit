import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { rootEffectiveColor, rootEffectiveFill, rootEffectiveColorAndFill } from '../../src/air-svg/svg-query.mjs';
import { createSvgRasterCache } from '../../src/air-svg/raster-cache.mjs';
import { createSvgResourceRegistry } from '../../src/air-svg/registry.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createInlineCoreAdapter, getInlineCoreAdapterProvider, setInlineCoreAdapterProvider } from '../../src/air-vnode/inline-core-adapter.mjs';
import { parseSvg, makeDoc, fakeDecoder, svgCore } from './helpers.mjs';

const previousInlineProvider = getInlineCoreAdapterProvider();
const inlineCoreAdapter = createInlineCoreAdapter({ exports: svgCore.exports, memory: svgCore.memory });

before(() => {
  setInlineCoreAdapterProvider(inlineCoreAdapter);
});

after(() => {
  setInlineCoreAdapterProvider(previousInlineProvider);
});

// M22 (svg-hotpath-opt): behavior-preservation pins for the hot-path
// optimizations. Each test pairs the observable contract the optimization
// must not change (serialized output, variant keys, decode counts) with
// the reduced-work signal (resolver probe counts, traversal counts).

const SIMPLE = '<svg viewBox="0 0 24 24"><path d="M0 0 L24 24" fill="currentColor"/></svg>';

test('M22 combined root color+fill traversal equals the two independent walks', () => {
  const doc = makeDoc();
  const cases = [
    '<svg viewBox="0 0 24 24" color="#aa0000" fill="currentColor"><path d="M0 0"/></svg>',
    '<svg viewBox="0 0 24 24" fill="rgba(10, 20, 30, 0.4)"><path d="M0 0"/></svg>',
    '<svg viewBox="0 0 24 24"><path d="M0 0"/></svg>',
    '<svg viewBox="0 0 24 24" style="color: var(--paper); fill: var(--ink)" --paper="#111111" --ink="#222222"><path d="M0 0"/></svg>',
  ];
  for (const html of cases) {
    const svg = parseSvg(doc, html);
    const both = rootEffectiveColorAndFill(svg);
    assert.equal(both.color, rootEffectiveColor(svg), html);
    assert.equal(both.fill, rootEffectiveFill(svg), html);
  }
});

test('M22 combined traversal resolves currentColor fill against the same-pass color', () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, '<svg viewBox="0 0 24 24" color="#123456" fill="currentColor"><path d="M0 0"/></svg>');
  assert.deepEqual(rootEffectiveColorAndFill(svg), { color: '#123456', fill: '#123456' });
  const override = rootEffectiveColorAndFill(svg, { colorOverride: '#abcdef' });
  assert.equal(override.fill, '#abcdef');
  assert.equal(override.color, '#123456');
});

test('M22 rasterize with explicit size never probes the CSS width channel', async () => {
  const doc = makeDoc();
  const svg = parseSvg(doc, SIMPLE);
  // Count ONLY the svgCssWidthPxOf probe: the serializer legitimately
  // resolves the root element too, so a plain counting resolver cannot
  // separate the two channels. The probe resolves the node twice (once
  // for the width record read, once more through cssWidthFromRaw on the
  // same raw value is avoided) — observable floor is >= 1 resolveNode
  // calls beyond the serializer's own single root resolution.
  let probes = 0;
  let serializeBaseline = 0;
  const countingResolver = (node) => {
    probes += 1;
    return { width: '300px' };
  };
  // Baseline: one direct serialize resolves the root once.
  probes = 0;
  serializeSvgNode(svg, { width: 20, height: 20, resolveStyle: countingResolver });
  serializeBaseline = probes;
  const cache = createSvgRasterCache({
    decodeImage: async (src, req) => ({ image: 'img', width: req.width, height: req.height }),
  });
  // Explicit size: rasterize adds NO probes beyond serialization's own.
  probes = 0;
  await cache.rasterize(svg, { width: 20, height: 20, resolveStyle: countingResolver });
  assert.equal(probes, serializeBaseline);
  // No explicit size: the CSS width probe runs on top and upscales.
  probes = 0;
  const sized = await cache.rasterize(svg, { resolveStyle: countingResolver });
  assert.ok(probes > serializeBaseline, 'implicit size consults the CSS width channel');
  assert.equal(sized.width, 300);
});

test('M22 registry scan computes signatures once and a quiet refresh stays unchanged', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = `${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg>`;
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  doc.flushDirtyBatch({ notify: false });
  const summary = registry.refresh();
  assert.equal(summary.changed, 0);
  assert.equal(summary.added, 0);
  assert.equal(registry.size(), 2);
  // A silent subtree mutation still invalidates exactly once per node.
  const first = host.childNodes[0];
  first.setAttribute('data-m22', 'x');
  const after = registry.refresh();
  assert.equal(after.changed, 1);
  assert.equal(registry.get(first).version, 2);
});

test('M22 dirty batch over one large subtree invalidates each svg once', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = `<section>${SIMPLE}<svg viewBox="0 0 10 10"><circle r="3"/></svg><svg viewBox="0 0 8 8"><rect width="2" height="2"/></svg></section>`;
  doc.body.appendChild(host);
  const fake = fakeDecoder();
  const registry = createSvgResourceRegistry({ doc, decodeImage: fake.decodeImage });
  doc.flushDirtyBatch({ notify: false });
  const [a, b, c] = host.firstChild.childNodes;
  // One record at the section root plus one per svg: every svg invalidates
  // exactly once (version 2), never twice from overlapping records.
  const invalidated = registry.markDirty(host.firstChild);
  assert.equal(invalidated, 3);
  assert.equal(registry.get(a).version, 2);
  assert.equal(registry.get(b).version, 2);
  assert.equal(registry.get(c).version, 2);
});

test('M22 serializer output is unchanged for ordinary attributes (sanitizer shortcut)', () => {
  const doc = makeDoc();
  const svg = parseSvg(
    doc,
    '<svg viewBox="0 0 24 24" id="icon-a" class="hud icon" data-x="1"><path d="M1 2 L3 4" stroke-width="2" transform="translate(1,2) rotate(45)"/></svg>',
  );
  const out = serializeSvgNode(svg, { width: 24, height: 24 });
  assert.match(out, /id="icon-a"/);
  assert.match(out, /class="hud icon"/);
  assert.match(out, /data-x="1"/);
  assert.match(out, /d="M1 2 L3 4"/);
  assert.match(out, /transform="translate\(1,2\) rotate\(45\)"/);
  // The shortcut never admits a token-carrying value.
  const evil = parseSvg(doc, '<svg viewBox="0 0 24 24"><path d="M0 0" data-evil="x url(http://evil.example/a.svg)"/></svg>');
  const evilOut = serializeSvgNode(evil, { width: 24, height: 24 });
  assert.equal(evilOut.includes('evil.example'), false);
});

test('M22 kernel cascade still bakes opacity after the single-walk change', () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="paint-me" d="M0 0 L4 4"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const h = createKernelTestHarness([
    { selector: '.paint-me', declarations: { fill: '#00ff00', opacity: '0.5' } },
  ]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { width: 24, height: 24, resolveStyle: h.kernel });
    assert.match(out, /opacity="0\.5"/);
    assert.match(out, /color="rgb\(0, 0, 0\)"/);
  } finally {
    h.dispose();
  }
});

// StyleRecord v2 has no SVG fill word: a stylesheet `fill` declaration is not
// representable on the kernel-only path (same documented carrier gap as
// m566), so the authored attribute stays. Kept as an honest todo until a
// kernel SVG paint carrier exists.
test('M22 kernel cascade bakes a stylesheet fill declaration', { todo: '内核 SVG 载体缺口：StyleRecord v2 无 SVG fill 槽位（同 m566）' }, () => {
  const doc = makeDoc();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 24 24"><path class="paint-me" d="M0 0 L4 4"/></svg>';
  doc.body.appendChild(host);
  const svg = host.firstChild;
  const h = createKernelTestHarness([
    { selector: '.paint-me', declarations: { fill: '#00ff00', opacity: '0.5' } },
  ]);
  try {
    h.resolveTree(svg, { viewport: { width: 1000, height: 800 } });
    const out = serializeSvgNode(svg, { width: 24, height: 24, resolveStyle: h.kernel });
    assert.match(out, /fill="#00ff00"/);
  } finally {
    h.dispose();
  }
});
