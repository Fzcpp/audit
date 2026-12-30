// M296 S2i-0: render-plan core adapter halo alpha f64 reattach + outline /
// formControl dormancy pins.
//
// Covers:
//   - text-shadow layer alpha recomputed in f64 from the staged raw shadow row
//     + staged accumulated glyph opacity (byte-identical halo expansion vs the
//     JS oracle at arbitrary opacity; the kernel text-shadow table's f32 alpha
//     stays as the documented fallback);
//   - outline rejection (existing pre-scan) and native form-control dormancy
//     (no row channel / production carrier -> fail closed pre-scan; resolver
//     declarations produce no kernel form-control/outline items).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { buildRenderPlan } from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  createRenderPlanCoreAdapter,
  preparePlanInput,
} from '../../src/air-runtime/render-plan-core.mjs';
import {
  ClipShapeTableBuilder,
  GradientTableBuilder,
  expandShadowSpecs,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });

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

function makeAdapter() {
  return createRenderPlanCoreAdapter(V3_CORE);
}

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err && err.name === 'RenderPlanCoreError', `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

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

function buildScene({ rules, elements = [], text = null, textRect = [12, 24, 60, 16] }) {
  nextNodeId = 1;
  const root = el('div', 'root');
  const boxes = new Map([[root, { x: 0, y: 0, width: 400, height: 300 }]]);
  const nodes = { root };
  let parent = root;
  for (const cls of elements) {
    const node = el('div', cls);
    parent.childNodes.push(node);
    node.parentNode = parent;
    boxes.set(node, { x: 10, y: 20, width: 100, height: 40 });
    nodes[cls] = node;
    parent = node;
  }
  let textNodeObj = null;
  if (text !== null) {
    textNodeObj = textNode(text);
    parent.childNodes.push(textNodeObj);
    textNodeObj.parentNode = parent;
    boxes.set(textNodeObj, { x: textRect[0], y: textRect[1], width: textRect[2], height: textRect[3] });
  }
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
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
        text,
        rect: textRect,
        glyphs: [
          { rect: [textRect[0], textRect[1], 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
          { rect: [textRect[0] + 10, textRect[1], 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
        ],
      }],
    });
  }
  return { root, nodes, textNode: textNodeObj, resolver, res, boxes, input };
}

// Mirrors WebGL2InstancedRenderer._repackLegacyPlanItems (batch expander +
// seeded gradient table + fresh clip table) without touching the renderer.
function repackItems(items, gradTable) {
  const expansions = items.map((item) => expandShadowSpecs(item));
  let expandedCount = 0;
  for (const expansion of expansions) expandedCount += expansion.length;
  const buffer = new Float32Array(expandedCount * INSTANCE_STRIDE_FLOATS);
  const gradBuilder = new GradientTableBuilder();
  gradBuilder.reset();
  if (gradTable) gradBuilder.seedFromTable(gradTable);
  const clipBuilder = new ClipShapeTableBuilder();
  clipBuilder.reset();
  let writeIndex = 0;
  for (const expansion of expansions) {
    for (const spec of expansion) {
      writeRenderInstance(buffer, writeIndex, spec, gradBuilder, clipBuilder);
      writeIndex += 1;
    }
  }
  return { buffer, instanceCount: writeIndex };
}

function assertRepackByteIdentical(actual, expected, label) {
  assert.equal(actual.instanceCount, expected.instanceCount, `${label}: expanded instance count`);
  assert.equal(actual.buffer.length, expected.buffer.length, `${label}: expanded buffer length`);
  let differing = 0;
  let first = '';
  for (let i = 0; i < expected.buffer.length; i += 1) {
    if (actual.buffer[i] !== expected.buffer[i]) {
      differing += 1;
      if (!first) first = `float ${i}: ${actual.buffer[i]} != ${expected.buffer[i]}`;
    }
  }
  assert.equal(differing, 0, `${label}: ${differing} differing floats (${first})`);
}

// ---------------------------------------------------------------------------
// Halo alpha f64 recompute on reattach
// ---------------------------------------------------------------------------

test('M296 S2i-0: arbitrary-opacity text-shadow halo reattaches layer alpha in f64 and repacks byte-identically', () => {
  const cases = [
    {
      label: 'opacity 0.8 x layer alpha 0.75 (M281 G5)',
      declarations: { color: 'rgb(255, 255, 255)', opacity: '0.8', 'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.75)' },
    },
    {
      label: 'opacity 0.7 x layer alpha 0.3',
      declarations: { color: 'rgb(255, 255, 255)', opacity: '0.7', 'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.3)' },
    },
    {
      label: 'opacity 0.45 x two layers (glow + hard drop)',
      declarations: {
        color: 'rgb(255, 255, 255)',
        opacity: '0.45',
        'text-shadow': '0 0 12px rgba(255, 176, 58, 0.33), 2px 4px 0 rgba(0, 0, 0, 0.6)',
      },
    },
  ];
  const adapter = makeAdapter();
  try {
    for (const { label, declarations } of cases) {
      const scene = buildScene({
        rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', ...declarations } }],
        elements: ['card'],
        text: 'Hi',
      });
      const jsPlan = buildRenderPlan(scene.input);
      const out = adapter.buildPlan(scene.input);
      const jsGlyph = jsPlan.items.find((item) => item.role === 'glyph');
      const kernelGlyph = out.drawPlan.items.find((item) => item.role === 'glyph');
      assert.ok(Array.isArray(jsGlyph.textShadow) && jsGlyph.textShadow.length > 0, `${label}: JS oracle attaches textShadow`);
      assert.ok(Array.isArray(kernelGlyph.textShadow), `${label}: kernel item reattaches textShadow`);
      assert.deepEqual(kernelGlyph.textShadow, jsGlyph.textShadow, `${label}: reattached layers equal JS oracle (f64 alpha + raw layer values)`);

      // Sensitivity pin: the kernel text-shadow table carries f32-rounded
      // alpha, so at least one layer differs from the f64 oracle value — the
      // deepEqual above proves the adapter recomputed it rather than copying
      // the table.
      const glyphIndex = out.items.indexOf(kernelGlyph);
      const rowCount = Math.floor(out.textShadows.length / 8);
      let tableAlphas = null;
      for (let i = 0; i < rowCount; i += 1) {
        if (Math.round(out.textShadows[i * 8]) === glyphIndex) {
          if (!tableAlphas) tableAlphas = [];
          tableAlphas.push(out.textShadows[i * 8 + 7]);
        }
      }
      assert.ok(tableAlphas && tableAlphas.length === jsGlyph.textShadow.length, `${label}: kernel table rows present`);
      let tableDiffers = false;
      for (let i = 0; i < tableAlphas.length; i += 1) {
        if (tableAlphas[i] !== jsGlyph.textShadow[i].color[3]) tableDiffers = true;
      }
      assert.equal(tableDiffers, true, `${label}: kernel table f32 alpha differs from the f64 oracle (pin) ` + JSON.stringify(tableAlphas));

      const jsRepack = repackItems(jsPlan.items, jsPlan.gradTable);
      const kernelRepack = repackItems(out.drawPlan.items, out.drawPlan.gradTable);
      assertRepackByteIdentical(kernelRepack, jsRepack, label);
    }
  } finally {
    adapter.dispose();
  }
});

test('M296 S2i-0: inherited text-shadow from an ancestor with child opacity stays byte-identical', () => {
  const scene = buildScene({
    rules: [
      { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', color: 'rgb(255, 255, 255)', 'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.3)' } },
      { selector: '.inner', declarations: { opacity: '0.7' } },
    ],
    elements: ['card', 'inner'],
    text: 'Hi',
  });
  const adapter = makeAdapter();
  try {
    const jsPlan = buildRenderPlan(scene.input);
    const out = adapter.buildPlan(scene.input);
    const jsGlyphs = jsPlan.items.filter((item) => item.role === 'glyph');
    const kernelGlyphs = out.drawPlan.items.filter((item) => item.role === 'glyph');
    assert.equal(kernelGlyphs.length, jsGlyphs.length);
    for (let i = 0; i < jsGlyphs.length; i += 1) {
      assert.deepEqual(kernelGlyphs[i].textShadow, jsGlyphs[i].textShadow, `glyph ${i}: inherited halo layers`);
    }
    assertRepackByteIdentical(repackItems(out.drawPlan.items, out.drawPlan.gradTable), repackItems(jsPlan.items, jsPlan.gradTable), 'inherited halo + child opacity');
  } finally {
    adapter.dispose();
  }
});

test('M296 S2i-0: preparePlanInput exposes f64 accumulated opacity + raw staged shadow layers per node', () => {
  const scene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', color: 'rgb(255, 255, 255)', opacity: '0.7', 'text-shadow': '1px 2px 3px rgba(5, 6, 7, 0.3)' } }],
    elements: ['card'],
    text: 'Hi',
  });
  const prepared = preparePlanInput(scene.input, { coreAbiVersion: 3 });
  assert.ok(prepared.nodeTextShadowMeta instanceof Map, 'nodeTextShadowMeta map staged');
  const meta = prepared.nodeTextShadowMeta.get(scene.textNode.nodeId);
  assert.ok(meta && Array.isArray(meta.layers), 'text node carries staged shadow meta');
  assert.equal(meta.opacity, Math.fround(0.7), 'accumulated opacity matches the resolver f32 style opacity in f64');
  assert.equal(meta.layers.length, 1);
  assert.equal(meta.layers[0].color[3], 0.3, 'raw f64 shadow row alpha survives staging (not f32-rounded)');
  assert.notEqual(Math.fround(0.3), 0.3, 'pin: raw alpha is not f32-representable');
  assert.equal(meta.layers[0].x, 1);
  assert.equal(meta.layers[0].y, 2);
  assert.equal(meta.layers[0].blur, 3);
});

// ---------------------------------------------------------------------------
// Outline rejection + form-control dormancy pins
// ---------------------------------------------------------------------------

test('M296 S2i-0: outline declarations still fail closed pre-scan (extras and plain raw style)', () => {
  const scene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
    elements: ['card'],
  });
  const adapter = makeAdapter();
  try {
    expectCoreError(
      () => adapter.buildPlan({ ...scene.input, boxExtrasOf: (node) => (node === scene.nodes.card ? { outline: '1px solid rgb(255, 0, 0)' } : null) }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'outline' && err.nodeId === scene.nodes.card.nodeId,
    );
    expectCoreError(
      () => adapter.buildPlan({
        ...scene.input,
        styleOf: (node) => (node === scene.nodes.card ? { bgColor: [0.1, 0.1, 0.1, 1], outline: '2px solid rgb(0, 0, 255)' } : null),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'outline' && err.nodeId === scene.nodes.card.nodeId,
    );
  } finally {
    adapter.dispose();
  }
});

test('M296 S2i-0: native form-control declarations fail closed pre-scan (extras and plain raw style)', () => {
  const scene = buildScene({
    rules: [{ selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } }],
    elements: ['card'],
  });
  const adapter = makeAdapter();
  try {
    const extrasCases = [
      { formControl: { kind: 'checkbox', checked: true } },
      { formControls: [{ kind: 'radio' }] },
      { formControlKind: 'range' },
      { formControlMode: 1 },
      { formFraction: 0.5 },
      { accentColor: [1, 0, 0, 1] },
      { checked: false },
      { indeterminate: true },
    ];
    for (const extras of extrasCases) {
      expectCoreError(
        () => adapter.buildPlan({ ...scene.input, boxExtrasOf: (node) => (node === scene.nodes.card ? extras : null) }),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
        (err) => err.field === 'formControl' && err.nodeId === scene.nodes.card.nodeId,
      );
    }
    expectCoreError(
      () => adapter.buildPlan({
        ...scene.input,
        styleOf: (node) => (node === scene.nodes.card ? { bgColor: [0.1, 0.1, 0.1, 1], formControl: { kind: 'radio', checked: true } } : null),
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_LEGACY_EXTRAS,
      (err) => err.field === 'formControl' && err.nodeId === scene.nodes.card.nodeId,
    );
  } finally {
    adapter.dispose();
  }
});

test('M296 S2i-0: form-control and outline stay dormant on resolver-produced styles (no kernel role items)', () => {
  const adapter = makeAdapter();
  try {
    // Resolver records carry no native form-control channel; CSS
    // accent-color / outline declarations are not folded into a staged row
    // slot, so a plain resolver style builds without a carrier and emits no
    // form-control / outline role items.
    const accent = buildScene({
      rules: [{
        selector: '.card',
        declarations: {
          'background-color': 'rgb(9, 9, 9)',
          'accent-color': 'rgb(255, 0, 0)',
          outline: '2px solid rgb(0, 0, 255)',
        },
      }],
      elements: ['card'],
    });
    const out = adapter.buildPlan(accent.input);
    assert.equal(out.ok, true);
    assert.equal(out.items.some((item) => item.role === 'form-control'), false, 'no form-control items emitted');
    assert.equal(out.items.some((item) => item.role === 'outline'), false, 'no outline items emitted');
    const extras = accent.resolver.getBoxExtras(accent.nodes.card);
    if (extras && typeof extras === 'object') {
      assert.equal(Object.prototype.hasOwnProperty.call(extras, 'formControl'), false, 'resolver box extras carry no formControl carrier');
    }
    const styleRecord = accent.res.styles.get(accent.nodes.card);
    assert.equal(styleRecord.formControl, undefined, 'resolver style record exposes no formControl field');
  } finally {
    adapter.dispose();
  }
});
