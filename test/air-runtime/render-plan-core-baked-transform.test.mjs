// M370 AD-baked percent-transform adapter slice tests
// (src/air-runtime/render-plan-core.mjs, M303 Gate B).
//
// Covers:
//   - layout `resolvedTransform` -> appended resolved-matrix row staged through
//     the legacy `air_render_set_transforms` override with BAKED_SHIFT
//     semantics (percent translate on one/both axes, transform-origin,
//     combined non-pure transforms, nested transforms, shared UST1 rows);
//   - parity vs the JS oracle `buildRenderPlan` (items / matrices / instances /
//     batches) for every case;
//   - mutation negatives: dropped baked shift / dropped resolved row / shared
//     appended row / staging order (`set_side_tables` before
//     `set_transforms`) / UST1-only frames never calling `set_transforms`;
//   - fail-closed contract: missing row ref, segment build with baked
//     transforms, invalid UST1 transform rows converted under the override
//     (origin presence mismatch, originZ/perspective), malformed
//     `resolvedTransform` ignored, text and `display: none` ignored.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { StyleResolver, resolveTransformPercentMatrix } from '../../src/air-style/resolver.mjs';
import {
  buildRenderPlan,
  packRenderPlan,
  renderPlanItemToInstanceFields,
} from '../../src/air-runtime/render-plan.mjs';
import {
  RENDER_PLAN_CORE_ERROR,
  RenderPlanCoreError,
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { groupInstances } from '../../src/air-render/batch.mjs';

const V3_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v3/audit_core.wasm', import.meta.url)));
const V2_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v2/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const F32 = Math.fround;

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
const V2_CORE = instantiate(V2_WASM);

function expectCoreError(fn, code, check) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof RenderPlanCoreError, `expected RenderPlanCoreError(${code}), got ${err && err.name}: ${err && err.message}`);
    assert.equal(err.name, 'RenderPlanCoreError');
    assert.equal(err.code, code, `error code ${err.code} != ${code}: ${err.message}`);
    if (check) assert.notEqual(check(err), false, `extra check failed for ${code}: ${err.message}`);
    return true;
  });
}

let nextNodeId = 1;
function resetIds() {
  nextNodeId = 1;
}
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

function makeAdapter(core = V3_CORE) {
  return createRenderPlanCoreAdapter(core);
}

function withAdapters(fn) {
  const v3 = makeAdapter(V3_CORE);
  const v2 = makeAdapter(V2_CORE);
  try {
    return fn({ v3, v2 });
  } finally {
    v3.dispose();
    v2.dispose();
  }
}

function approxEqual(a, b, eps = 1e-6) {
  return Math.abs(a - b) <= eps;
}
function arraysApprox(a, b, eps = 1e-6) {
  if (a === null || a === undefined || b === null || b === undefined) return (a ?? null) === (b ?? null);
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!approxEqual(a[i], b[i], eps)) return false;
  return true;
}

function projectItem(item) {
  return {
    kind: Math.round(item.kind),
    role: item.role,
    nodeId: Math.round(item.nodeId),
    rect: item.rect.map(F32),
    radius: item.radius.map(F32),
    radiusY: item.radiusY ? item.radiusY.map(F32) : null,
    color: item.color.map(F32),
    borderColor: item.borderColor.map(F32),
    borderWidth: F32(item.borderWidth),
    clipRect: item.clipRect ? item.clipRect.map(F32) : null,
    textureRef: item.textureRef === null || item.textureRef === undefined ? null : F32(item.textureRef),
    texOrAtlasPage: Math.round(item.texOrAtlasPage || 0),
    glyphUvs: item.glyphUvs ? item.glyphUvs.map(F32) : null,
    uvRect: item.uvRect ? item.uvRect.map(F32) : null,
    auxHandle: item.role === 'filter' || item.role === 'backdrop-blur' ? item.auxHandle : undefined,
    flags: (item.flags || 0) & ~128,
    opacity: F32(item.opacity),
    extra: item.extra.map(F32),
    borderWidths: item.borderWidths ? item.borderWidths.map(F32) : null,
    aExtra: item.aExtra ? item.aExtra.map(F32) : null,
    borderStyle: item.borderStyle === null || item.borderStyle === undefined ? null : Math.round(item.borderStyle),
    textStroke: item.textStroke
      ? { width: F32(item.textStroke.width), color: item.textStroke.color.map(F32) }
      : null,
  };
}

function normalizeJsBatch(b) {
  return {
    firstInstance: b.firstInstance,
    instanceCount: b.instanceCount,
    kind: b.kind,
    texturePage: b.texturePage,
    hasGradient: Boolean(b.hasGradient),
    hasClipPath: Boolean(b.hasClipPath),
    byteOffset: b.byteOffset,
    byteLength: b.byteLength,
  };
}

function assertParity(adapter, input, label) {
  const jsPlan = buildRenderPlan(input);
  const jsPacked = packRenderPlan(jsPlan);
  const jsBatches = groupInstances(jsPacked.buffer, jsPacked.instanceCount).batches.map(normalizeJsBatch);
  const out = adapter.buildPlan(input);
  assert.equal(out.itemCount, jsPlan.items.length, `${label}: item count`);
  assert.deepEqual(out.items.map(projectItem), jsPlan.items.map(projectItem), `${label}: item rows`);
  for (let i = 0; i < jsPlan.items.length; i += 1) {
    const fields = renderPlanItemToInstanceFields(jsPlan.items[i]);
    const expectedMatrix = [...fields.aMatLoc1, ...fields.aMatLoc2.slice(0, 2)].map(F32);
    assert.ok(arraysApprox(out.itemMatrices[i].matrix, expectedMatrix), `${label}: item ${i} matrix`);
    if (out.itemMatrices[i].origin[0] !== 0 || out.itemMatrices[i].origin[1] !== 0) {
      assert.ok(arraysApprox(out.itemMatrices[i].origin, fields.aMatLoc2.slice(2, 4).map(F32)), `${label}: item ${i} origin`);
    }
  }
  assert.equal(out.instanceCount, jsPacked.instanceCount, `${label}: instance count`);
  assert.equal(out.instances.length, jsPacked.buffer.length, `${label}: instance buffer length`);
  for (let i = 0; i < out.instances.length; i += 1) {
    assert.ok(approxEqual(out.instances[i], jsPacked.buffer[i], 1e-6), `${label}: instance float ${i} ${out.instances[i]} != ${jsPacked.buffer[i]}`);
  }
  assert.deepEqual(out.batches, jsBatches, `${label}: batches`);
  if (jsPlan.gradTable === null) {
    assert.equal(out.gradTable, null, `${label}: gradTable null`);
  } else {
    assert.ok(out.gradTable, `${label}: gradTable present`);
    assert.equal(out.gradTable.width, jsPlan.gradTable.width, `${label}: gradTable width`);
    assert.equal(out.gradTable.stopCount, jsPlan.gradTable.stopCount, `${label}: gradTable stopCount`);
    assert.equal(out.gradTable.usedTexels, jsPlan.gradTable.usedTexels, `${label}: gradTable usedTexels`);
  }
  assert.equal(out.packed.instanceCount, out.instanceCount, `${label}: packed instanceCount`);
  assert.equal(out.packed.strideFloats, 44);
  assert.equal(out.plan.itemCount, out.items.length);
  assert.equal(out.drawPlan.itemCount, out.drawItemCount);
  return { out, jsPlan, jsPacked, jsBatches };
}

function resolveFixture(root, rules) {
  const resolver = new StyleResolver();
  resolver.setRules(rules);
  const res = resolver.resolveTree(root, { viewport: VP });
  return res;
}

function makeInput(root, res, boxes, extra = {}) {
  return {
    root,
    styleOf: (node) => res.styles.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    viewport: VP,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
    ...extra,
  };
}

// Resolve a node's StyleRecord v2 percent transform row against a box size the
// same way layout step 13b does (`entryFromV2Row` + resolveTransformPercentMatrix).
function resolvedPercentFor(res, node, width, height) {
  const ref = res.stylesV2.get(node)[110] >>> 0;
  const row = res.sideTablesV2.transforms[ref - 1];
  return resolveTransformPercentMatrix({
    matrix: row.matrix,
    pctW: [row.translatePercentX, row.translatePercentCrossY],
    pctH: [row.translatePercentCrossX, row.translatePercentY],
  }, width, height);
}

function singleCardFixture(rules, cardBox, extra = {}) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const res = resolveFixture(root, rules);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, cardBox],
  ]);
  return { root, card, res, boxes, input: makeInput(root, res, boxes, extra) };
}

const TEXT_PROVIDER = () => ({
  runs: [{
    text: 'Hi',
    rect: [12, 24, 60, 16],
    color: [1, 1, 1, 1],
    glyphs: [
      { rect: [12, 24, 10, 12], uvs: [0, 0, 0.5, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
      { rect: [22, 24, 10, 12], uvs: [0.5, 0, 1, 0.5], color: [1, 1, 1, 1], textureRef: 2 },
    ],
  }],
});

function withTransformsRow(sideTables, mutate) {
  const transforms = sideTables.transforms.map((row) => ({
    ...row,
    matrix: row.matrix.slice(),
    originX: { ...row.originX },
    originY: { ...row.originY },
    originZ: { ...row.originZ },
    perspective: { ...row.perspective },
  }));
  mutate(transforms);
  return { ...sideTables, transforms };
}

// ---------------------------------------------------------------------------
// Parity: percent translate + BAKED_SHIFT
// ---------------------------------------------------------------------------

test('M370 AD-baked parity: translateX(-50%) appends a resolved-matrix row with BAKED_SHIFT and matches buildRenderPlan', () => {
  const fixture = singleCardFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
  ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] });
  withAdapters(({ v3, v2 }) => {
    for (const adapter of [v3, v2]) {
      const label = `translateX(-50%) abi${adapter.coreAbiVersion}`;
      const { out, jsPlan } = assertParity(adapter, fixture.input, label);
      assert.equal(out.stats.bakedTransformRows, 1, `${label}: baked rows`);
      assert.equal(out.stats.legacyTransformRows, 2, `${label}: base row + appended row`);
      assert.equal(out.stats.legacyTransformOverride, 1, `${label}: override staged`);
      const item = out.items.find((it) => it.role === 'background');
      assert.ok(item, `${label}: background item`);
      // Layout rect is post-bake (x=400); paint rect subtracts baked shift (-100) -> 500.
      assert.ok(arraysApprox(item.rect.slice(0, 2), [500, 20]), `${label}: paint rect uses post-bake layout rect minus shift`);
      assert.ok(arraysApprox(out.itemMatrices[0].matrix, [1, 0, 0, 1, -100, 0]), `${label}: resolved matrix carried`);
      // Mutation teeth: the JS oracle agrees, and a dropped BAKED_SHIFT (rect 400)
      // or dropped resolved matrix (tx 0) would fail these assertions.
      const jsItem = jsPlan.items.find((it) => it.role === 'background');
      assert.ok(arraysApprox(jsItem.rect.slice(0, 2), [500, 20]), `${label}: oracle rect`);
      assert.ok(arraysApprox(jsItem.matrix, [1, 0, 0, 1, -100, 0]), `${label}: oracle matrix`);
      assert.notEqual(item.rect[0], fixture.boxes.get(fixture.card).x, `${label}: baked shift moves paint rect off layout rect`);
    }
  });
});

test('M370 AD-baked parity: translate(-50%,-50%) both axes and transform-origin percent/px preserved', () => {
  const pctOrigin = singleCardFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        transform: 'translate(-50%, -50%)',
        'transform-origin': '25% 75%',
      },
    },
  ], { x: 400, y: 100, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, -40] });
  const pxOrigin = singleCardFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        transform: 'translateX(-50%)',
        'transform-origin': '10px 20px',
      },
    },
  ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] });
  const emOrigin = singleCardFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        transform: 'translateX(-50%)',
        'transform-origin': '2em 1em',
      },
    },
  ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] });
  withAdapters(({ v3 }) => {
    const both = assertParity(v3, pctOrigin.input, 'translate both axes');
    const bothItem = both.out.items.find((it) => it.role === 'background');
    assert.ok(arraysApprox(bothItem.rect.slice(0, 2), [500, 140]), 'both-axis baked shift');
    assert.ok(arraysApprox(both.out.itemMatrices[0].matrix, [1, 0, 0, 1, -100, -40]), 'both-axis matrix');
    assert.ok(arraysApprox(both.out.itemMatrices[0].origin, [50, 60]), 'percent origin resolved against box');
    const px = assertParity(v3, pxOrigin.input, 'px origin');
    assert.ok(arraysApprox(px.out.itemMatrices[0].origin, [10, 20]), 'px origin preserved through legacy row');
    // em/rem/vw/vh origin units (UST1 units 3..9) map to the kernel unresolved
    // origin code 6, matching JS resolveOriginAxisPx returning null -> 0 px.
    const em = assertParity(v3, emOrigin.input, 'em origin unresolved');
    assert.ok(arraysApprox(em.out.itemMatrices[0].origin, [0, 0]), 'unresolved em origin resolves to 0 px');
    assert.ok(arraysApprox(em.out.itemMatrices[0].matrix, [1, 0, 0, 1, -100, 0]), 'em origin keeps the baked matrix');
  });
});

test('M370 AD-baked parity: two elements sharing one UST1 transform row get per-node appended rows; non-baked px row preserved', () => {
  resetIds();
  const root = el('div', 'root');
  const first = el('div', 'card');
  const second = el('div', 'card');
  const plain = el('div', 'plain');
  root.childNodes.push(first, second, plain);
  first.parentNode = root;
  second.parentNode = root;
  plain.parentNode = root;
  const res = resolveFixture(root, [
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
    { selector: '.plain', declarations: { 'background-color': 'rgb(1, 2, 3)', transform: 'translate(10px, 20px)' } },
  ]);
  assert.equal(res.stylesV2.get(first)[110], res.stylesV2.get(second)[110], 'fixture shares one UST1 transform row');
  assert.equal(res.sideTablesV2.transforms.length, 2, 'card row + plain row');
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [first, { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] }],
    [second, { x: 300, y: 120, width: 100, height: 40, resolvedTransform: [1, 0, 0, 1, -50, 0] }],
    [plain, { x: 10, y: 200, width: 50, height: 30 }],
  ]);
  const input = makeInput(root, res, boxes);
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, input, 'shared row');
    assert.equal(out.stats.bakedTransformRows, 2, 'one appended row per baked element');
    assert.equal(out.stats.legacyTransformRows, 4, '2 base rows + 2 appended rows');
    const firstItem = out.items.find((it) => it.nodeId === first.nodeId);
    const secondItem = out.items.find((it) => it.nodeId === second.nodeId);
    const plainItem = out.items.find((it) => it.nodeId === plain.nodeId);
    assert.ok(arraysApprox(firstItem.rect.slice(0, 2), [500, 20]), 'first node shift -100');
    assert.ok(arraysApprox(secondItem.rect.slice(0, 2), [350, 120]), 'second node shift -50');
    assert.ok(arraysApprox(out.itemMatrices[out.items.indexOf(firstItem)].matrix, [1, 0, 0, 1, -100, 0]));
    assert.ok(arraysApprox(out.itemMatrices[out.items.indexOf(secondItem)].matrix, [1, 0, 0, 1, -50, 0]));
    // Mutation teeth: shared appended row would collide the two shifts; dropping
    // the converted base rows would break the non-baked px transform.
    assert.notDeepEqual(firstItem.rect, secondItem.rect);
    assert.ok(arraysApprox(plainItem.rect.slice(0, 2), [10, 200]), 'px transform is not layout-baked');
    assert.ok(arraysApprox(out.itemMatrices[out.items.indexOf(plainItem)].matrix, [1, 0, 0, 1, 10, 20]), 'px base row preserved');
  });
});

test('M370 AD-baked parity: nested percent transforms and non-pure combined transforms', () => {
  resetIds();
  const root = el('div', 'root');
  const parent = el('div', 'card');
  const child = el('div', 'inner');
  root.childNodes.push(parent);
  parent.parentNode = root;
  parent.childNodes.push(child);
  child.parentNode = parent;
  const res = resolveFixture(root, [
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
    { selector: '.inner', declarations: { 'background-color': 'rgb(1, 2, 3)', transform: 'translateY(-50%)' } },
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [parent, { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] }],
    [child, { x: 400, y: 30, width: 50, height: 20, resolvedTransform: [1, 0, 0, 1, 0, -10] }],
  ]);
  const nestedInput = makeInput(root, res, boxes);

  const combined = singleCardFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        transform: 'rotate(10deg) translateX(50%)',
      },
    },
  ], { x: 400, y: 20, width: 200, height: 80 });
  const resolvedRotate = resolvedPercentFor(combined.res, combined.card, 200, 80);
  combined.boxes.set(combined.card, {
    x: 400, y: 20, width: 200, height: 80, resolvedTransform: resolvedRotate,
  });
  combined.input = makeInput(combined.root, combined.res, combined.boxes);

  const scaled = singleCardFixture([
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        transform: 'scale(2) translateX(50%)',
      },
    },
  ], { x: 400, y: 20, width: 200, height: 80 });
  const resolvedScale = resolvedPercentFor(scaled.res, scaled.card, 200, 80);
  assert.deepEqual(resolvedScale, [2, 0, 0, 2, 200, 0]);
  scaled.boxes.set(scaled.card, {
    x: 400, y: 20, width: 200, height: 80, resolvedTransform: resolvedScale,
  });
  scaled.input = makeInput(scaled.root, scaled.res, scaled.boxes);

  withAdapters(({ v3 }) => {
    const nested = assertParity(v3, nestedInput, 'nested percent transforms');
    assert.equal(nested.out.stats.bakedTransformRows, 2);
    const parentItem = nested.out.items.find((it) => it.nodeId === parent.nodeId);
    const childItem = nested.out.items.find((it) => it.nodeId === child.nodeId);
    assert.ok(arraysApprox(parentItem.rect.slice(0, 2), [500, 20]), 'parent baked shift -100');
    assert.ok(arraysApprox(childItem.rect.slice(0, 2), [400, 40]), 'child baked shift -10 on y');

    const rot = assertParity(v3, combined.input, 'rotate+translate percent');
    assert.equal(rot.out.stats.bakedTransformRows, 1);
    const rotItem = rot.out.items.find((it) => it.role === 'background');
    assert.ok(arraysApprox(rotItem.rect.slice(0, 2), [400, 20]), 'non-pure transform never bakes a shift');
    assert.ok(arraysApprox(rot.out.itemMatrices[0].matrix, resolvedRotate.map(F32)), 'resolved non-pure matrix staged');
    assert.ok(!arraysApprox(rot.out.itemMatrices[0].matrix, [1, 0, 0, 1, 0, 0]), 'mutation teeth: matrix is not identity');

    const sc = assertParity(v3, scaled.input, 'scale+translate percent');
    const scItem = sc.out.items.find((it) => it.role === 'background');
    assert.ok(arraysApprox(scItem.rect.slice(0, 2), [400, 20]), 'scale transform never bakes a shift');
    assert.ok(arraysApprox(sc.out.itemMatrices[0].matrix, [2, 0, 0, 2, 200, 0]), 'resolved scale matrix staged');
  });
});

test('M370 AD-baked: text node resolvedTransform is ignored; shared-row text keeps identity matrix', () => {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  const text = textNode('Hi');
  root.childNodes.push(card);
  card.parentNode = root;
  card.childNodes.push(text);
  text.parentNode = card;
  const res = resolveFixture(root, [
    {
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        color: 'rgb(255, 255, 255)',
        transform: 'translateX(-50%)',
      },
    },
  ]);
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] }],
    [text, { x: 400, y: 20, width: 60, height: 16, resolvedTransform: [1, 0, 0, 1, 999, 999] }],
  ]);
  const input = makeInput(root, res, boxes, { textRunsProvider: TEXT_PROVIDER });
  withAdapters(({ v3 }) => {
    const { out } = assertParity(v3, input, 'text node resolvedTransform ignored');
    assert.equal(out.stats.bakedTransformRows, 1, 'text node resolvedTransform does not append a row');
    const glyphItems = out.items.filter((it) => it.role === 'glyph');
    assert.ok(glyphItems.length >= 2, 'text glyph items emitted');
    for (const glyph of glyphItems) {
      assert.ok(arraysApprox(glyph.matrix, [1, 0, 0, 1, 0, 0]), 'glyph matrix stays identity');
      assert.ok(glyph.rect[0] !== 999 && glyph.rect[1] !== 999, 'glyph rect ignores the text node layout resolvedTransform');
    }
    assert.ok(arraysApprox(glyphItems[0].rect.slice(0, 2), [12, 24]), 'glyph rect from text provider');
  });
});

test('M370 AD-baked: display:none element with resolvedTransform is ignored and emits nothing', () => {
  const noRow = singleCardFixture([
    { selector: '.card', declarations: { display: 'none', 'background-color': 'rgb(9, 9, 9)' } },
  ], { x: 10, y: 20, width: 100, height: 40, resolvedTransform: [1, 0, 0, 1, 10, 0] });
  const withRow = singleCardFixture([
    {
      selector: '.card',
      declarations: { display: 'none', 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' },
    },
  ], { x: 10, y: 20, width: 100, height: 40, resolvedTransform: [1, 0, 0, 1, -50, 0] });
  withAdapters(({ v3 }) => {
    for (const [fixture, label] of [[noRow, 'display none without row'], [withRow, 'display none with row']]) {
      const { out } = assertParity(v3, fixture.input, label);
      assert.equal(out.itemCount, 0, `${label}: no items`);
      assert.equal(out.stats.bakedTransformRows, 0, `${label}: display none is not baked`);
      assert.equal(out.stats.legacyTransformOverride, 0, `${label}: UST1 path stays active`);
    }
  });
});

// ---------------------------------------------------------------------------
// UST1-only path and staging order
// ---------------------------------------------------------------------------

test('M370 AD-baked: frames without baked elements keep the UST1 path and never call set_transforms; baked frames stage side tables first', () => {
  const plain = singleCardFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
  ], { x: 400, y: 20, width: 200, height: 80 });
  const baked = singleCardFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
  ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] });

  const calls = [];
  const spyExports = {
    ...V3_CORE.exports,
    air_render_set_side_tables: (...args) => {
      calls.push({ fn: 'side', words: args[2] });
      return V3_CORE.exports.air_render_set_side_tables(...args);
    },
    air_render_set_transforms: (...args) => {
      calls.push({ fn: 'transforms', words: args[2] });
      return V3_CORE.exports.air_render_set_transforms(...args);
    },
  };
  const adapter = createRenderPlanCoreAdapter({ exports: spyExports, memory: V3_CORE.memory });
  try {
    // Plain frame: UST1 path only, no override call.
    const plainOut = assertParity(adapter, plain.input, 'plain frame');
    assert.equal(plainOut.out.stats.legacyTransformOverride, 0);
    assert.equal(plainOut.out.stats.bakedTransformRows, 0);
    assert.equal(calls.filter((c) => c.fn === 'transforms').length, 0, 'plain frame never calls set_transforms');
    assert.equal(calls.filter((c) => c.fn === 'side').length, 1, 'plain frame calls set_side_tables');

    // Baked frame: set_side_tables must precede set_transforms (set_side_tables
    // clears any legacy override), with rows = legacyTransformRows * 20 words.
    calls.length = 0;
    const bakedOut = assertParity(adapter, baked.input, 'baked frame');
    assert.equal(bakedOut.out.stats.legacyTransformOverride, 1);
    const sideIndex = calls.findIndex((c) => c.fn === 'side');
    const transformsIndex = calls.findIndex((c) => c.fn === 'transforms');
    assert.ok(sideIndex >= 0 && transformsIndex >= 0, 'both staging calls issued');
    assert.ok(sideIndex < transformsIndex, 'set_side_tables must run before set_transforms');
    assert.equal(calls[transformsIndex].words, bakedOut.out.stats.legacyTransformRows * 20, 'legacy table stride 20');

    // Plain frame after a baked frame resets the session to the UST1 path.
    calls.length = 0;
    const resetOut = assertParity(adapter, plain.input, 'plain frame after baked');
    assert.equal(resetOut.out.stats.legacyTransformOverride, 0);
    assert.equal(calls.filter((c) => c.fn === 'transforms').length, 0, 'reset frame does not call set_transforms');
    assert.equal(calls.filter((c) => c.fn === 'side').length, 1, 'reset frame clears the legacy override via set_side_tables');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// Fail-closed and malformed inputs
// ---------------------------------------------------------------------------

test('M370 AD-baked fail-closed: painted resolvedTransform without a transform row ref', () => {
  const fixture = singleCardFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)' } },
  ], { x: 10, y: 20, width: 100, height: 40, resolvedTransform: [1, 0, 0, 1, 10, 0] });
  withAdapters(({ v3, v2 }) => {
    for (const adapter of [v3, v2]) {
      expectCoreError(
        () => adapter.buildPlan(fixture.input),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
        (err) => err.reason === 'resolved-transform-without-row' && err.nodeId === fixture.card.nodeId,
      );
    }
  });
});

test('M370 AD-baked fail-closed: segment builds with baked transforms keep STAGING_UNSUPPORTED_BAKED_TRANSFORM', () => {
  const fixture = singleCardFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
  ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] });
  const v3 = makeAdapter(V3_CORE);
  try {
    expectCoreError(
      () => v3.buildFromSegments(fixture.input, { stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3 }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_BAKED_TRANSFORM,
      (err) => err.nodeId === fixture.card.nodeId && err.detail === 'segment-build',
    );
    expectCoreError(
      () => v3.buildPlan({
        ...fixture.input,
        segments: { stylesSegmentId: 1, nodesSegmentId: 2, childrenSegmentId: 3 },
      }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_BAKED_TRANSFORM,
      (err) => err.detail === 'segment-build',
    );
  } finally {
    v3.dispose();
  }
});

test('M370 AD-baked fail-closed: invalid UST1 transform rows fail pre-scan when the legacy override is active', () => {
  const base = singleCardFixture([
    { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
  ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: [1, 0, 0, 1, -100, 0] });

  const cases = [
    ['origin presence mismatch', (rows) => {
      rows[0].originX = { unit: 0, value: 0, pxTerm: 0 };
      rows[0].originY = { unit: 2, value: 50, pxTerm: 0 };
    }, 'transform-origin-invalid'],
    ['originZ non-zero', (rows) => {
      rows[0].originZ = { unit: 2, value: 10, pxTerm: 0 };
    }, 'transform-3d-unsupported'],
    ['perspective non-zero', (rows) => {
      rows[0].perspective = { unit: 2, value: 10, pxTerm: 0 };
    }, 'transform-3d-unsupported'],
  ];
  withAdapters(({ v3 }) => {
    for (const [label, mutate, reason] of cases) {
      const sideTables = withTransformsRow(base.res.sideTablesV2, mutate);
      expectCoreError(
        () => v3.buildPlan({ ...base.input, styleRecordV2SideTables: sideTables }),
        RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
        (err) => err.reason === reason,
      );
    }
    // Unreferenced invalid rows also fail closed: the legacy override replaces
    // the whole table, so every converted row must satisfy the UST1 checks.
    const unreferenced = withTransformsRow(base.res.sideTablesV2, (rows) => {
      rows.push({
        matrix: [1, 0, 0, 1, 0, 0],
        originX: { unit: 2, value: 50, pxTerm: 0 },
        originY: { unit: 2, value: 50, pxTerm: 0 },
        originZ: { unit: 2, value: 10, pxTerm: 0 },
        perspective: { unit: 0, value: 0, pxTerm: 0 },
        translatePercentX: 0,
        translatePercentY: 0,
        translatePercentCrossX: 0,
        translatePercentCrossY: 0,
      });
    });
    expectCoreError(
      () => v3.buildPlan({ ...base.input, styleRecordV2SideTables: unreferenced }),
      RENDER_PLAN_CORE_ERROR.STAGING_UNSUPPORTED_STYLE,
      (err) => err.reason === 'transform-3d-unsupported',
    );
  });
});

test('M370 AD-baked: malformed resolvedTransform values are ignored and fall back to the UST1 path', () => {
  const malformedValues = [
    [1, 0, Number.NaN, 1, 10, 0],
    [1, 0, 0, 1, 10],
    { foo: 1 },
    'not-a-matrix',
  ];
  withAdapters(({ v3 }) => {
    for (const bad of malformedValues) {
      const fixture = singleCardFixture([
        { selector: '.card', declarations: { 'background-color': 'rgb(9, 9, 9)', transform: 'translateX(-50%)' } },
      ], { x: 400, y: 20, width: 200, height: 80, resolvedTransform: bad });
      const { out } = assertParity(v3, fixture.input, `malformed resolvedTransform ${String(bad)}`);
      assert.equal(out.stats.bakedTransformRows, 0, 'malformed value never appends a baked row');
      assert.equal(out.stats.legacyTransformOverride, 0, 'malformed value keeps the UST1 path');
      const item = out.items.find((it) => it.role === 'background');
      assert.ok(arraysApprox(item.rect.slice(0, 2), [400, 20]), 'no baked shift applied');
      assert.ok(arraysApprox(out.itemMatrices[0].matrix, [1, 0, 0, 1, -100, 0]), 'UST1 percent resolution preserved');
    }
  });
});
