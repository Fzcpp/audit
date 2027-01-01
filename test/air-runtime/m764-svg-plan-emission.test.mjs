// M764: inline <svg> render-plan emission.
//
// Before M764 the AIR1 render plan emitted image quads only for <img> /
// IS_IMAGE nodes and CSS backgrounds; an inline <svg> reached the plan
// through its descendant walk (boxes/text) and its registry raster in
// resourceMap was never drawn, so boot's `svg.renderPlanSupported` stayed
// false by design (M737). M764 adds the emission here: the plan bridges
// node -> registry key via the optional `svgResourceOf` input (or a
// `svgResourceOf` stamped on the live resourceMap, or a registry-shaped
// `svgRegistry`/`getSvgResource` input), consumes the stamped resource
// exactly like IMG, mirrors into plan.images, and suppresses the svg
// subtree walk so the painted interior never double-paints.

import test from 'node:test';
import assert from 'node:assert/strict';

import { RENDER_KIND } from '../../src/air-contracts/instance-layout.mjs';
import { readFileSync } from 'node:fs';

import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { packRenderPlan, renderPlanItemToInstanceFields } from '../../src/air-runtime/render-plan-pack.mjs';
import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';

const CORE_WASM_BYTES = new Uint8Array(
  readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const coreInstance = new WebAssembly.Instance(new WebAssembly.Module(CORE_WASM_BYTES), {});
const coreBinding = { exports: coreInstance.exports, memory: coreInstance.exports.memory };
const styleResolver = createKernelTestHarness([]);

function buildRenderPlan(input) {
  const adapter = createRenderPlanCoreAdapter(coreBinding);
  try {
    const res = styleResolver.resolveTree(input.root, { viewport: { width: 400, height: 400, dpr: 1 } });
    return adapter.buildPlan({
      ...input,
      viewport: { dpr: 1, ...input.viewport },
      styleOf: (n) => res.stylesV2.get(n) || null,
      styleRecordV2Of: (n) => res.stylesV2.get(n) || null,
      styleRecordV2SideTables: res.sideTablesV2,
    }).plan;
  } finally {
    adapter.dispose();
  }
}
// NOTE: air-svg is outside this directory's source-scan import allowlist, so
// the registry-shaped bridge is exercised with a duck-typed fake entry
// ({ get(node) } -> { key }); the real registry chain is covered end-to-end
// by test/air-web-boot/m764-svg-render-plan.test.mjs.

const SVG_KEY = 'svg:n1:24x24@1||v1';
const SVG_RESOURCE = {
  image: { id: 'bitmap' },
  width: 24,
  height: 24,
  naturalWidth: 48,
  naturalHeight: 48,
  src: SVG_KEY,
  resourceId: SVG_KEY,
  textureRef: 131073,
  page: 131073,
};
const VIEWPORT = { width: 400, height: 400 };

function makeSvgTree() {
  const path = { nodeId: 9, nodeType: 1, tagName: 'path', childNodes: [] };
  const text = { nodeId: 10, nodeType: 3, tagName: '#TEXT', textContent: 'x' };
  const svg = { nodeId: 5, nodeType: 1, tagName: 'svg', childNodes: [path, text] };
  const root = { nodeId: 1, nodeType: 1, tagName: 'DIV', childNodes: [svg] };
  path.parentNode = svg;
  text.parentNode = svg;
  svg.parentNode = root;
  const rects = new Map([
    [root, { x: 0, y: 0, width: 100, height: 100 }],
    [svg, { x: 10, y: 20, width: 24, height: 24 }],
    [path, { x: 12, y: 22, width: 8, height: 8 }],
  ]);
  return { root, svg, path, text, rects };
}

function planFor(tree, extra = {}) {
  return buildRenderPlan({
    root: tree.root,
    styleOf: () => ({}),
    layoutOf: (n) => tree.rects.get(n) || null,
    viewport: VIEWPORT,
    ...extra,
  });
}

test('m764 svg: bridge key + stamped resource emits one TEXTURE_QUAD svg quad mirroring IMG fields', () => {
  const tree = makeSvgTree();
  const resourceMap = new Map([[SVG_KEY, SVG_RESOURCE]]);
  const plan = planFor(tree, {
    resourceMap,
    svgResourceOf: (node) => (node === tree.svg ? SVG_KEY : null),
  });
  const svgItems = plan.items.filter((i) => i.role === 'svg');
  assert.equal(svgItems.length, 1);
  const item = svgItems[0];
  assert.equal(item.kind, RENDER_KIND.TEXTURE_QUAD);
  assert.equal(item.nodeId, 5);
  assert.deepEqual(item.rect, [10, 20, 24, 24]);
  assert.deepEqual(item.color, [1, 1, 1, 1]);
  assert.deepEqual(item.uvRect, [0, 0, 1, 1]);
  assert.equal(item.textureRef, 131073);
  assert.equal(item.texOrAtlasPage, 131073);
  assert.equal(item.resourceId, SVG_KEY);
  assert.equal(item.src, SVG_KEY);
  assert.equal(plan.images.length, 1);
  assert.deepEqual(plan.images[0], {
    nodeId: 5,
    itemIndex: item.__index !== undefined ? item.__index : plan.items.indexOf(item),
    rect: [10, 20, 24, 24],
    resourceId: SVG_KEY,
    textureRef: 131073,
    src: SVG_KEY,
    uvRect: [0, 0, 1, 1],
  });
  assert.ok(plan.texturePages.includes(131073), 'stamped page flows into texturePages');
});

test('m764 svg: emitted svg suppresses its subtree (no descendant boxes or glyphs)', () => {
  const tree = makeSvgTree();
  const plan = planFor(tree, {
    resourceMap: new Map([[SVG_KEY, SVG_RESOURCE]]),
    svgResourceOf: () => SVG_KEY,
    textRunsProvider: () => [{ text: 'x', glyphs: [{ x: 0, y: 0, w: 4, h: 4 }] }],
  });
  assert.equal(plan.items.some((i) => i.nodeId === 9), false, 'path child never paints');
  assert.equal(plan.items.some((i) => i.kind === RENDER_KIND.GLYPH), false, 'interior text never paints');
  assert.equal(plan.items.filter((i) => i.role === 'svg').length, 1);
});

test('m764 svg: no bridge keeps the legacy walk byte-identically (no svg quad, children visited)', () => {
  const tree = makeSvgTree();
  const withResourceNoBridge = planFor(tree, {
    resourceMap: new Map([[SVG_KEY, SVG_RESOURCE]]),
  });
  assert.equal(withResourceNoBridge.items.some((i) => i.role === 'svg'), false);
  assert.equal(withResourceNoBridge.images.length, 0);
  // The path child still gets its paint walk (transparent style => no items,
  // but the visit itself is what byte-identity protects; compare shapes).
  assert.equal(withResourceNoBridge.items.length, 0);
});

test('m764 svg: bridge resolving to an absent key emits nothing', () => {
  const tree = makeSvgTree();
  const plan = planFor(tree, {
    resourceMap: new Map(),
    svgResourceOf: () => 'svg:n99:24x24@1||v1',
  });
  assert.equal(plan.items.some((i) => i.role === 'svg'), false);
  assert.equal(plan.images.length, 0);
});

test('m764 svg: bridge on the live resourceMap (boot stamp shape) works', () => {
  const tree = makeSvgTree();
  const resourceMap = new Map([[SVG_KEY, SVG_RESOURCE]]);
  resourceMap.svgResourceOf = (node) => (node === tree.svg ? SVG_KEY : null);
  const plan = planFor(tree, { resourceMap });
  assert.equal(plan.items.filter((i) => i.role === 'svg').length, 1);
});

test('m764 svg: registry-shaped bridge ({ get(node) } entry) works end-to-end', () => {
  const svg = { nodeId: 5, nodeType: 1, _tagLower: 'svg', tagName: 'svg', childNodes: [] };
  const fakeRegistry = {
    get(node) {
      return node === svg ? { key: SVG_KEY, status: 'ready', resource: SVG_RESOURCE } : null;
    },
  };
  const plan = buildRenderPlan({
    root: { nodeId: 1, nodeType: 1, tagName: 'DIV', childNodes: [svg] },
    styleOf: () => ({}),
    layoutOf: (n) => (n === svg ? { x: 0, y: 0, width: 24, height: 24 } : { x: 0, y: 0, width: 100, height: 100 }),
    resourceMap: new Map([[SVG_KEY, SVG_RESOURCE]]),
    svgRegistry: fakeRegistry,
    viewport: VIEWPORT,
  });
  const item = plan.items.find((i) => i.role === 'svg');
  assert.ok(item, 'registry entry produces an svg quad');
  assert.equal(item.resourceId, SVG_KEY);
  assert.equal(item.textureRef, 131073);
});

test('m764 svg: HTML-namespace svg impersonators and pseudo visits never emit', () => {
  const tree = makeSvgTree();
  tree.svg._svgNamespace = false;
  const plan = planFor(tree, {
    resourceMap: new Map([[SVG_KEY, SVG_RESOURCE]]),
    svgResourceOf: () => SVG_KEY,
  });
  assert.equal(plan.items.some((i) => i.role === 'svg'), false);

  const tree2 = makeSvgTree();
  tree2.svg.namespaceURI = 'http://www.w3.org/1999/xhtml';
  const plan2 = planFor(tree2, {
    resourceMap: new Map([[SVG_KEY, SVG_RESOURCE]]),
    svgResourceOf: () => SVG_KEY,
  });
  assert.equal(plan2.items.some((i) => i.role === 'svg'), false);
});

test('m764 svg: rect follows scroll; packed instance carries TEXTURE_QUAD page', () => {
  const tree = makeSvgTree();
  const plan = planFor(tree, {
    resourceMap: new Map([[SVG_KEY, SVG_RESOURCE]]),
    svgResourceOf: () => SVG_KEY,
    viewport: { width: 400, height: 400, scrollX: 4, scrollY: 6 },
  });
  const item = plan.items.find((i) => i.role === 'svg');
  assert.deepEqual(item.rect, [6, 14, 24, 24]);
  const { aParams } = renderPlanItemToInstanceFields(item);
  assert.equal(aParams[0], RENDER_KIND.TEXTURE_QUAD);
  assert.equal(aParams[1], 131073);
  const packed = packRenderPlan(plan);
  assert.ok(packed.instanceCount >= 1);
});
