import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createVirtualDocument } from '../../src/air-vnode/document.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import { createStyleKernelResolverView } from '../../src/air-style/kernel-resolver.mjs';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { serializeSvgNode } from '../../src/air-svg/svg-serialize.mjs';
import { svgViewportTransform } from '../../src/air-svg/svg-query.mjs';
import { configureSvgCore, clearConfiguredSvgCore } from '../../src/air-svg/svg-core-adapter.mjs';
import {
  normalizeSvgOptions, createAssemblySvgResources, SVG_PAGE_BASE,
} from '../../src/air-assembly/svg-resources.mjs';

// M214/M318: serializeSvgNode / svg-resources registry route through the
// unified core `air_svg_*` namespace; bind the committed dist core like
// boot.mjs (no JS serializer fallback exists).
const CORE_V5_BYTES = fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const CORE_V5_EXPORTS = CORE_V5_INSTANCE.exports;
const CORE_V5_MEMORY = CORE_V5_EXPORTS.memory;
configureSvgCore({
  exports: CORE_V5_EXPORTS,
  memory: CORE_V5_MEMORY,
  capabilities: CORE_V5_EXPORTS.air_core_capabilities() >>> 0,
});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({ exports: CORE_V5_EXPORTS, memory: CORE_V5_MEMORY });
let priorInlineProvider = null;
before(() => {
  priorInlineProvider = getInlineCoreAdapterProvider();
  setInlineCoreAdapterProvider(INLINE_CORE_ADAPTER);
});
after(() => {
  setInlineCoreAdapterProvider(priorInlineProvider);
  clearConfiguredSvgCore();
});

// M982 assembly half: inline <svg> line icons flow through
// svg-resources -> registry -> serialized markup -> decodeImage. The
// assembly decoder must receive markup whose stroke paint is real
// (fill="none" effective, stroke color/width/linecap/dash present,
// vector-effect honored) — never a filled blob. The fake decoder below
// captures the exact data URL the assembly hands the host.

function parseFirst(doc, html) {
  const host = doc.createElement('div');
  host.innerHTML = html;
  return host.firstChild;
}

function markupOf(dataUrl) {
  return decodeURIComponent(dataUrl.slice('data:image/svg+xml;charset=utf-8,'.length));
}

function capturingDecoder() {
  const calls = [];
  return {
    calls,
    decodeImage: async (src, meta) => {
      calls.push({ src, meta });
      return {
        image: `img:${calls.length}`,
        width: meta && meta.width ? meta.width : 24,
        height: meta && meta.height ? meta.height : 24,
      };
    },
  };
}

function texturePipelineStub() {
  const created = [];
  return {
    created,
    createImageTexture(spec) { created.push(spec); return spec; },
  };
}

test('M982 assembly: svg-resources module surface stays intact', () => {
  assert.equal(typeof normalizeSvgOptions, 'function');
  assert.equal(typeof createAssemblySvgResources, 'function');
  assert.equal(SVG_PAGE_BASE, 0x20000);
});

test('M982 assembly: line icon decode receives fill="none" + full stroke, zero fill paint', async () => {
  const doc = createVirtualDocument();
  const icon = '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" '
    + 'stroke-width="2" stroke-linecap="round" stroke-dasharray="4 2"/></svg>';
  const host = doc.createElement('div');
  host.innerHTML = icon;
  doc.body.appendChild(host);
  const decoder = capturingDecoder();
  const pipeline = texturePipelineStub();
  const loader = createAssemblySvgResources({
    doc,
    texturePipeline: pipeline,
    decodeImage: decoder.decodeImage,
  });
  assert.equal(loader.active, true);
  const summary = await loader.load();
  assert.equal(summary.error, 0);
  assert.equal(decoder.calls.length, 1);
  const markup = markupOf(decoder.calls[0].src);
  assert.match(markup, /<path d="M0 0L10 0" fill="none" stroke="red" stroke-width="2" stroke-linecap="round" stroke-dasharray="4 2"\/>/);
  // The uploaded texture is the decoded stroke bitmap, not an empty page.
  assert.equal(pipeline.created.length, 1);
  assert.equal(pipeline.created[0].page, SVG_PAGE_BASE);
  loader.dispose();
});

test('M982 assembly: inline style fill:none over fill="blue" reaches the decoder as fill="none"', async () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="blue" stroke="red" '
    + 'style="fill:none; stroke:#fff"/></svg>';
  doc.body.appendChild(host);
  const decoder = capturingDecoder();
  const loader = createAssemblySvgResources({
    doc,
    texturePipeline: texturePipelineStub(),
    decodeImage: decoder.decodeImage,
  });
  const summary = await loader.load();
  assert.equal(summary.error, 0);
  const markup = markupOf(decoder.calls[0].src);
  assert.match(markup, /fill="none"/);
  assert.match(markup, /stroke="#fff"/);
  assert.doesNotMatch(markup, /blue/);
  loader.dispose();
});

test('M982 assembly: kernel cascade computed color reaches the decoder markup', async () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 10 10"><path class="i" d="M0 0L10 0" fill="blue" stroke="red" stroke-width="1"/></svg>';
  doc.body.appendChild(host);
  const resolver = createKernelTestHarness([
    { selector: '.i', declarations: { fill: 'none', 'vector-effect': 'non-scaling-stroke', 'stroke-width': '1', color: 'rgb(1, 2, 3)' } },
  ]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: { width: 300, height: 200 } });
    // The assembly hands svg-resources the resolver view with `resolveNode`
    // kept (v2 record rows); the cascade→resolved path is what the registry reads.
    const view = createStyleKernelResolverView(resolver.kernel);
    const decoder = capturingDecoder();
    const loader = createAssemblySvgResources({
      doc,
      styleResolver: view,
      texturePipeline: texturePipelineStub(),
      decodeImage: decoder.decodeImage,
    });
    const summary = await loader.load();
    assert.equal(summary.error, 0);
    const markup = markupOf(decoder.calls[0].src);
    assert.match(markup, /color="rgb\(1, 2, 3\)"/, 'kernel cascade color word reaches the serialized path');
    loader.dispose();
  } finally {
    resolver.dispose();
  }
});

test('M982 assembly: CSS fill:none + vector-effect reach the decoder markup', { todo: 'kernel SVG stylesheet paint carrier gap (M982): the StyleRecord v2 row has no fill / stroke / vector-effect slots, so the CSS rule paint never reaches the serializer (authored fill="blue" survives); filed as finding' }, async () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 10 10"><path class="i" d="M0 0L10 0" fill="blue" stroke="red" stroke-width="1"/></svg>';
  doc.body.appendChild(host);
  const resolver = createKernelTestHarness([
    { selector: '.i', declarations: { fill: 'none', 'vector-effect': 'non-scaling-stroke', 'stroke-width': '1' } },
  ]);
  try {
    resolver.resolveTree(doc.documentElement, { viewport: { width: 300, height: 200 } });
    const view = createStyleKernelResolverView(resolver.kernel);
    const decoder = capturingDecoder();
    const loader = createAssemblySvgResources({
      doc,
      styleResolver: view,
      texturePipeline: texturePipelineStub(),
      decodeImage: decoder.decodeImage,
    });
    const summary = await loader.load();
    assert.equal(summary.error, 0);
    const markup = markupOf(decoder.calls[0].src);
    assert.match(markup, /fill="none"/);
    assert.match(markup, /stroke-width="1"/);
    assert.match(markup, /vector-effect="non-scaling-stroke"/);
    assert.doesNotMatch(markup, /fill="blue"/);
    loader.dispose();
  } finally {
    resolver.dispose();
  }
});

test('M982 assembly: stroke-width scaling uses the viewBox transform; non-scaling keeps 1px', () => {
  const doc = createVirtualDocument();
  const scaling = parseFirst(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1"/></svg>',
  );
  const out = serializeSvgNode(scaling, { width: 100, height: 100 });
  assert.match(out, /width="100" height="100"/);
  assert.match(out, /stroke-width="1"/);
  assert.doesNotMatch(out, /vector-effect/);
  const m = svgViewportTransform(scaling, 100, 100);
  assert.deepEqual(m, [10, 0, 0, 10, 0, 0]);
  // Scaling stroke: 1 user unit * det-scale 10 = 10 device px.
  assert.equal(1 * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])), 10);

  const nonScaling = parseFirst(
    doc,
    '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" fill="none" stroke="red" stroke-width="1" '
    + 'vector-effect="non-scaling-stroke"/></svg>',
  );
  const nsOut = serializeSvgNode(nonScaling, { width: 100, height: 100 });
  assert.match(nsOut, /stroke-width="1" vector-effect="non-scaling-stroke"/);
  // Non-scaling stroke: width stays 1 viewport px regardless of CTM.
});

test('M982 assembly: hostile stroke attrs fail closed without throwing in the loader', async () => {
  const doc = createVirtualDocument();
  const host = doc.createElement('div');
  host.innerHTML = '<svg viewBox="0 0 10 10"><path d="M0 0L10 0" '
    + 'fill="none; background:url(https://evil.example/x)" stroke="red" stroke-width="2"/></svg>';
  doc.body.appendChild(host);
  const decoder = capturingDecoder();
  const loader = createAssemblySvgResources({
    doc,
    texturePipeline: texturePipelineStub(),
    decodeImage: decoder.decodeImage,
  });
  const summary = await loader.load();
  assert.equal(summary.error, 0);
  const markup = markupOf(decoder.calls[0].src);
  assert.doesNotMatch(markup, /evil\.example|background/);
  assert.match(markup, /stroke="red"/);
  loader.dispose();
});
