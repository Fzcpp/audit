// M296 S2i-0: renderer-boundary parity tests for kernel-derived drawPlan +
// drawPacked driven through the real WebGL2InstancedRenderer (mock GL +
// _repackLegacyPlanItems) against the JS buildRenderPlan/packRenderPlan oracle.
//
// Families covered: text-shadow halo (arbitrary opacity), glyph stroke,
// per-side solid borders, box-shadow (outer + inset), dashed/dotted per-side
// borders, and a leaf clip-path. For each family the test asserts the repack
// trigger set and compares the drawn instance attributes (and clip-table
// upload) byte-for-byte between kernel and JS oracle paths.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { attachResolvedClipPath } from '../../src/air-assembly/clip-path.mjs';
import { buildRenderPlan, packRenderPlan } from '../air-runtime/oracle/render-plan-oracle.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { TEXTURE_UNIT_CLIP } from '../../src/air-render/shaders.mjs';
import { INSTANCE_ATTRIBS } from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2, fetchInstancedAttribute } from './mock-gl.mjs';

const VP = Object.freeze({ width: 800, height: 600, dpr: 1 });
const LOC = Object.fromEntries(INSTANCE_ATTRIBS.map((a) => [a.name, a.location]));
const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}
const V3_CORE = instantiate(V3_WASM);

let nextNodeId = 1;
function el(tag, cls) {
  return {
    nodeType: 1,
    nodeId: nextNodeId++,
    tagName: tag.toUpperCase(),
    parentNode: null,
    childNodes: [],
    textContent: '',
    className: cls || '',
    attributes: {},
    style: {},
    flags: 0,
  };
}
function textNode(text) {
  return {
    nodeType: 3,
    nodeId: nextNodeId++,
    tagName: '#TEXT',
    parentNode: null,
    childNodes: [],
    textContent: text,
    className: '',
    attributes: {},
    style: {},
    flags: 0,
  };
}

function buildScene({ rules, text = false, extrasFor = null, cardBox = { x: 10, y: 20, width: 100, height: 40 } }) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  let textNodeObj = null;
  if (text) {
    textNodeObj = textNode('Hi');
    card.childNodes.push(textNodeObj);
    textNodeObj.parentNode = card;
  }
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 800, height: 600 }],
    [card, cardBox],
  ]);
  if (textNodeObj) boxes.set(textNodeObj, { x: 12, y: 24, width: 60, height: 16 });
  const input = {
    root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    viewport: VP,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  if (textNodeObj) {
    input.textRunsProvider = () => ({
      runs: [{
        text: 'Hi',
        rect: [12, 24, 60, 16],
        glyphs: [
          { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
          { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
        ],
      }],
    });
  }
  if (extrasFor) {
    input.boxExtrasOf = (node) => extrasFor(resolver, node, boxes.get(node));
  }
  return { root, card, textNode: textNodeObj, resolver, res, boxes, input };
}

// Drives one plan+packed through a fresh mock-GL renderer, capturing repack
// call count, drawn instance attributes and clip-table texture uploads.
function drawViaRenderer(plan, packed) {
  const gl = createMockGL2();
  const uploads = [];
  const origUpload = gl.texSubImage2D;
  gl.texSubImage2D = function captureUpload(...args) {
    const unit = gl.state.textureUnits.get(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
    const tex = unit ? (unit[gl.TEXTURE_2D] || null) : null;
    const [, , xoffset, yoffset, width, height, , , pixels] = args;
    uploads.push({
      tex,
      xoffset,
      yoffset,
      width,
      height,
      data: pixels instanceof Float32Array ? pixels.slice() : null,
    });
    return origUpload.apply(this, args);
  };
  const texture = gl.createTexture();
  const textures = new Array(8).fill(texture);
  const renderer = createWebGL2Renderer({ gl, width: VP.width, height: VP.height, textures });
  let repackCalls = 0;
  const originalRepack = renderer._repackLegacyPlanItems.bind(renderer);
  renderer._repackLegacyPlanItems = (...args) => {
    repackCalls += 1;
    return originalRepack(...args);
  };
  const drawInput = {
    ...plan,
    instances: packed.buffer,
    count: packed.instanceCount,
    instanceCount: packed.instanceCount,
    gradTable: plan.gradTable || packed.gradTable || null,
    clipTable: plan.clipTable || packed.clipTable || null,
  };
  const stats = renderer.drawPlan(drawInput, packed, { viewport: VP });
  const draws = gl.state.draws.filter((d) => d.type === 'drawArraysInstanced');
  const instances = [];
  for (const draw of draws) {
    for (let i = 0; i < draw.instances; i += 1) {
      const attrs = {};
      for (const name of Object.keys(LOC)) {
        const value = fetchInstancedAttribute(draw, LOC[name], i);
        attrs[name] = value ? Array.from(value) : null;
      }
      instances.push(attrs);
    }
  }
  const clipUploads = uploads.filter((u) => u.data && u.tex && u.width > 0);
  return {
    renderer,
    gl,
    repackCalls,
    stats,
    draws: draws.length,
    instances,
    clipUploads,
  };
}

function assertInstanceParity(actual, expected, label) {
  assert.equal(actual.instances.length, expected.instances.length, `${label}: drawn instance count`);
  for (let i = 0; i < expected.instances.length; i += 1) {
    for (const name of Object.keys(LOC)) {
      const a = actual.instances[i][name];
      const e = expected.instances[i][name];
      assert.deepEqual(a, e, `${label}: instance ${i} ${name}`);
    }
  }
}

function assertClipUploadParity(actual, expected, label) {
  assert.equal(actual.clipUploads.length > 0, expected.clipUploads.length > 0, `${label}: clip table upload presence`);
  if (expected.clipUploads.length === 0) return;
  const a = actual.clipUploads[actual.clipUploads.length - 1];
  const e = expected.clipUploads[expected.clipUploads.length - 1];
  assert.equal(a.width, e.width, `${label}: clip table width`);
  assert.equal(a.height, e.height, `${label}: clip table height`);
  // Kernel clip tables carry the compact used rows while the JS clip table
  // builder pads its backing capacity to a power of two; compare the shared
  // used-row prefix (width * height * 4 floats per row).
  const compared = Math.min(a.data.length, e.data.length);
  assert.ok(compared >= a.width * a.height * 4, `${label}: clip table payload covers the used rows`);
  for (let i = 0; i < compared; i += 1) {
    assert.ok(Math.abs(a.data[i] - e.data[i]) <= 1e-6, `${label}: clip table float ${i}: ${a.data[i]} != ${e.data[i]}`);
  }
}

function assertDirectRepackParity(js, kernel, label) {
  const jsRepacked = js.renderer._repackLegacyPlanItems(js.plan.items, js.plan.gradTable || null, js.plan.clipTable || null, null);
  const kernelRepacked = kernel.renderer._repackLegacyPlanItems(
    kernel.plan.items,
    kernel.plan.gradTable || null,
    kernel.plan.clipTable || null,
    null,
  );
  assert.equal(kernelRepacked.instanceCount, jsRepacked.instanceCount, `${label}: direct repack instance count`);
  const length = jsRepacked.instanceCount * 44;
  for (let i = 0; i < length; i += 1) {
    assert.equal(kernelRepacked.data[i], jsRepacked.data[i], `${label}: direct repack float ${i}`);
  }
}

function runBoundaryFixture(adapter, { rules, text = false, extrasFor = null, cardBox = undefined }) {
  const scene = buildScene({ rules, text, extrasFor, ...(cardBox ? { cardBox } : {}) });
  const jsPlan = buildRenderPlan(scene.input);
  const jsPacked = packRenderPlan(jsPlan);
  const out = adapter.buildPlan(scene.input);
  const js = drawViaRenderer(jsPlan, jsPacked);
  js.plan = jsPlan;
  const kernel = drawViaRenderer(out.drawPlan, out.drawPacked);
  kernel.plan = out.drawPlan;
  return { scene, jsPlan, jsPacked, out, js, kernel };
}

function withAdapter(fn) {
  const adapter = createRenderPlanCoreAdapter(V3_CORE);
  try {
    return fn(adapter);
  } finally {
    adapter.dispose();
  }
}

test('M296 S2i-0 boundary: halo repack parity through real _repackLegacyPlanItems at arbitrary opacity', () => {
  withAdapter((adapter) => {
    const r = runBoundaryFixture(adapter, {
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          color: 'rgb(255, 255, 255)',
          opacity: '0.8',
          'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)',
        },
      }],
      text: true,
    });
    assert.equal(r.js.repackCalls, 1, 'halo: JS oracle enters repack');
    assert.equal(r.kernel.repackCalls, 1, 'halo: kernel-derived drawPlan enters repack');
    assert.equal(r.jsPlan.items.length, 3, 'halo: background + 2 glyph base items');
    assert.equal(r.js.instances.length, 51, 'halo: 1 background + 2 glyphs x (24 taps + fill) = 51 instances');
    assert.equal(r.kernel.instances.length, r.js.instances.length, 'halo: expanded count parity');
    assertInstanceParity(r.kernel, r.js, 'halo');
    assertDirectRepackParity(r.js, r.kernel, 'halo');
  });
});

test('M296 S2i-0 boundary: glyph stroke repack parity through real _repackLegacyPlanItems', () => {
  withAdapter((adapter) => {
    const r = runBoundaryFixture(adapter, {
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          color: 'rgb(255, 255, 255)',
          '-webkit-text-stroke': '1px rgb(0, 0, 0)',
        },
      }],
      text: true,
    });
    assert.equal(r.js.repackCalls, 1, 'stroke: JS oracle enters repack');
    assert.equal(r.kernel.repackCalls, 1, 'stroke: kernel-derived drawPlan enters repack');
    assert.ok(r.js.instances.length > r.jsPlan.items.length, 'stroke: stroke split expands glyphs');
    assert.equal(r.kernel.instances.length, r.js.instances.length, 'stroke: expanded count parity');
    assertInstanceParity(r.kernel, r.js, 'stroke');
    assertDirectRepackParity(r.js, r.kernel, 'stroke');
  });
});

test('M296 S2i-0 boundary: per-side solid border repack parity through real _repackLegacyPlanItems', () => {
  withAdapter((adapter) => {
    const r = runBoundaryFixture(adapter, {
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-top': '3px solid rgb(255, 0, 0)',
          'border-left': '1px solid rgb(0, 255, 0)',
        },
      }],
    });
    assert.equal(r.js.repackCalls, 1, 'per-side: JS oracle enters repack');
    assert.equal(r.kernel.repackCalls, 1, 'per-side: kernel-derived drawPlan enters repack');
    assert.equal(r.js.instances.length, 3, 'per-side: fill + top strip + left strip instances');
    assert.equal(r.kernel.instances.length, r.js.instances.length, 'per-side: strip count parity');
    assertInstanceParity(r.kernel, r.js, 'per-side');
    assertDirectRepackParity(r.js, r.kernel, 'per-side');
  });
});

test('M296 S2i-0 boundary: box-shadow (outer + inset) direct draw parity through real renderer', () => {
  withAdapter((adapter) => {
    const r = runBoundaryFixture(adapter, {
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'box-shadow': '2px 3px 4px rgb(0, 0, 0), inset 1px 1px 2px rgb(255, 0, 0)',
        },
      }],
    });
    assert.equal(r.js.repackCalls, 0, 'box-shadow: JS oracle stays direct');
    assert.equal(r.kernel.repackCalls, 0, 'box-shadow: kernel-derived drawPlan stays direct');
    assert.equal(r.jsPlan.items.filter((item) => item.role === 'shadow').length, 2, 'box-shadow: two shadow items');
    assert.equal(r.kernel.instances.length, 3, 'box-shadow: shadow + background + inset shadow instances');
    assertInstanceParity(r.kernel, r.js, 'box-shadow');
  });
});

test('M296 S2i-0 boundary: dashed/dotted per-side border direct draw parity through real renderer', () => {
  withAdapter((adapter) => {
    const r = runBoundaryFixture(adapter, {
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'border-top': '2px dashed rgb(255, 0, 0)',
          'border-left': '3px dotted rgb(0, 255, 0)',
        },
      }],
    });
    assert.equal(r.js.repackCalls, 0, 'dashed: JS oracle stays direct');
    assert.equal(r.kernel.repackCalls, 0, 'dashed: kernel-derived drawPlan stays direct');
    assert.equal(r.kernel.instances.length, 1, 'dashed: single border item');
    assertInstanceParity(r.kernel, r.js, 'dashed');
  });
});

test('M296 S2i-0 boundary: leaf clip-path draw parity (kernel clip table vs JS resolvedClipPath repack)', () => {
  withAdapter((adapter) => {
    // The card sits at the layout origin so the resolver clip-shape row's
    // reference box (box-relative) and the production absolute resolved clip
    // geometry describe the same layout-frame polygon.
    const r = runBoundaryFixture(adapter, {
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'clip-path': 'polygon(0px 0px, 100px 0px, 100px 40px, 0px 40px)',
        },
      }],
      cardBox: { x: 0, y: 0, width: 100, height: 40 },
      extrasFor: (resolver, node, box) => {
        if (node.className !== 'card') return null;
        const base = resolver.getBoxExtras(node);
        return base ? attachResolvedClipPath(base, box, { viewport: VP }) : null;
      },
    });
    assert.equal(r.js.repackCalls, 1, 'leaf-clip: JS oracle repacks resolvedClipPath through clip table');
    assert.equal(r.kernel.repackCalls, 0, 'leaf-clip: kernel draw item already carries CLIP_PATH + clip slot');
    assert.equal(r.kernel.instances.length, 1);
    assert.equal(r.kernel.instances[0].aParams[3], 128, 'leaf-clip: CLIP_PATH flag on drawn instance');
    assert.equal(r.kernel.instances[0].aParams[2], 0, 'leaf-clip: clip slot 0');
    assertInstanceParity(r.kernel, r.js, 'leaf-clip');
    assertClipUploadParity(r.kernel, r.js, 'leaf-clip');
  });
});
