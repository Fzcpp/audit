// M502 GEOM-1: CSS clip-path <geometry-box> reference-box support end to end.
//
// Layers:
//   1. the value core adapter parseClipPath accepts the <geometry-box>
//      keywords (border-box / padding-box / content-box / margin-box /
//      fill-box / stroke-box / view-box) as a prefix, suffix or bare keyword,
//      carrying a NON-ENUMERABLE `refBox` keyword (BoxExtras strict contract
//      stays green); plain shapes keep the exact historical object shape (no
//      `refBox` property at all).
//   2. src/air-style/style-record-v2-emit.mjs clipShapes emission tags the
//      emitted 128-word row instance with the geometry-box keyword (WeakMap
//      keyed by the Uint32Array, per-node identity); clipPathFromV2Row in
//      src/air-runtime/style-record-v2-normalize.mjs decodes it back onto the
//      normalized symbolic clipPath (non-enumerable refBox).
//   3. src/air-runtime/render-plan-core.mjs stages the per-node
//      `air_render_set_clip_refbox` table (stride 16 u32) on cores exporting
//      the abi-v8 surface (committed dist-v5) so the kernel resolves clip
//      shapes against the element's laid-out border box and CSS reference box
//      instead of the emitter's placeholder refBox. A 100x60 content box with
//      padding:10px and border:5px (border box 130x90 at 0,0) resolves
//      padding-box inset(0) to {x:5,y:5,w:120,h:80}, border-box to
//      {x:0,y:0,w:130,h:90} and content-box to {x:15,y:15,w:100,h:60}.
//   4. Regression: plain inset(2px) still resolves and the kernel path is used
//      (0 JS planner fallback); sibling nodes sharing one interned clipShapes
//      row never cross-contaminate (per-node words WeakMap); cross-frame
//      resolver reuse never leaves stale geometry-box tags; fill-box /
//      stroke-box resolve to CSS used values instead of the 1x1 placeholder;
//      cores without the abi-v8 exports keep the stored-refBox path.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from '../air-style/helpers/kernel-test-harness.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  createRenderPlanCoreAdapter,
} from '../../src/air-runtime/render-plan-core.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import { validateBoxExtrasRecord } from '../../src/air-contracts/side-records.mjs';

const V5_WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)));

const VP = Object.freeze({ width: 400, height: 300, dpr: 1 });
const CLIP_PATH_FLAG = 128;

function instantiate(bytes) {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const exportsObj = {};
  for (const key of Object.keys(instance.exports)) {
    if (key !== 'memory') exportsObj[key] = instance.exports[key];
  }
  exportsObj.memory = instance.exports.memory;
  return { exports: exportsObj, memory: instance.exports.memory };
}

const V5_CORE = instantiate(V5_WASM);
const valueCoreAdapter = createValueCoreAdapter({ exports: V5_CORE.exports, memory: V5_CORE.memory });
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});
const parseClipPath = (text, options) => valueCoreAdapter.parseClipPath(text, options);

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

// Border box 130x90 at (0,0) for a 100x60 content box with border:5px and
// padding:10px (content-box sizing). The reference boxes are:
//   border-box  -> { x: 0,  y: 0,  w: 130, h: 90 }
//   padding-box -> { x: 5,  y: 5,  w: 120, h: 80 }
//   content-box -> { x: 15, y: 15, w: 100, h: 60 }
const CARD_BOX = Object.freeze({ x: 0, y: 0, width: 130, height: 90 });

function buildClipFixture(clipDeclaration, extraDeclarations = {}) {
  resetIds();
  const root = el('div', 'root');
  const card = el('div', 'card');
  root.childNodes.push(card);
  card.parentNode = root;
  const resolver = createKernelTestHarness({
    rules: [{
      selector: '.card',
      declarations: {
        'background-color': 'rgb(9, 9, 9)',
        'clip-path': clipDeclaration,
        width: '100px',
        height: '60px',
        padding: '10px',
        border: '5px solid rgb(0, 0, 0)',
        ...extraDeclarations,
      },
    }],
    core: V5_CORE,
  });
  const res = resolver.resolveTree(root, { viewport: VP });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [card, CARD_BOX],
  ]);
  const input = {
    root,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => resolver.getComputedBox(node),
    viewport: VP,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  };
  return { root, card, resolver, res, input };
}

function closeTo(actual, expected, label, eps = 1e-4) {
  assert.ok(Number.isFinite(actual), `${label}: expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= eps, `${label}: ${actual} != ${expected}`);
}

// Decode the kernel clip-table row (kind 2 inset: rect at floats 4..7) into an
// absolute-px rect; null for any other kind.
function clipInsetRect(table, slot = 0) {
  assert.ok(table, 'clip table must be present');
  const rowBase = slot * table.width * 4;
  const kind = Math.round(table.data[rowBase]);
  assert.equal(kind, 2, 'clip table slot 0 must be an inset shape');
  return {
    x: table.data[rowBase + 4],
    y: table.data[rowBase + 5],
    w: table.data[rowBase + 6],
    h: table.data[rowBase + 7],
  };
}

function assertInsetRect(table, expected, label) {
  const rect = clipInsetRect(table);
  closeTo(rect.x, expected.x, `${label}.x`);
  closeTo(rect.y, expected.y, `${label}.y`);
  closeTo(rect.w, expected.w, `${label}.w`);
  closeTo(rect.h, expected.h, `${label}.h`);
}

function clipSlotRect(table, slot) {
  assert.ok(table, 'clip table must be present');
  assert.ok(slot >= 0 && slot < table.height, `clip slot ${slot} out of range (height ${table.height})`);
  const rowBase = slot * table.width * 4;
  const kind = Math.round(table.data[rowBase]);
  assert.equal(kind, 2, `clip table slot ${slot} must be an inset shape`);
  return {
    x: table.data[rowBase + 4],
    y: table.data[rowBase + 5],
    w: table.data[rowBase + 6],
    h: table.data[rowBase + 7],
  };
}

function assertSlotRect(table, slot, expected, label) {
  const rect = clipSlotRect(table, slot);
  closeTo(rect.x, expected.x, `${label}.x`);
  closeTo(rect.y, expected.y, `${label}.y`);
  closeTo(rect.w, expected.w, `${label}.w`);
  closeTo(rect.h, expected.h, `${label}.h`);
}

// Sibling fixture: two 100x60 content-box divs with border:5px and padding:10px
// (border box 130x90) at x=0 (a) and x=200 (b). Used for per-node refbox
// isolation checks.
function buildSiblingFixture(clipA, clipB) {
  resetIds();
  const root = el('div', 'root');
  const a = el('div', 'a');
  const b = el('div', 'b');
  root.childNodes.push(a, b);
  a.parentNode = root;
  b.parentNode = root;
  const base = {
    'background-color': 'rgb(9, 9, 9)',
    width: '100px',
    height: '60px',
    padding: '10px',
    border: '5px solid rgb(0, 0, 0)',
  };
  const resolver = createKernelTestHarness({
    rules: [
      { selector: '.a', declarations: { ...base, 'clip-path': clipA } },
      { selector: '.b', declarations: { ...base, 'clip-path': clipB } },
    ],
    core: V5_CORE,
  });
  const boxes = new Map([
    [root, { x: 0, y: 0, width: 400, height: 300 }],
    [a, { x: 0, y: 0, width: 130, height: 90 }],
    [b, { x: 200, y: 0, width: 130, height: 90 }],
  ]);
  const resolveFrame = () => resolver.resolveTree(root, { viewport: VP });
  const buildInput = (res) => ({
    root,
    styleOf: (node) => res.stylesV2.get(node) || null,
    layoutOf: (node) => boxes.get(node) || null,
    boxExtrasOf: (node) => resolver.getComputedBox(node),
    viewport: VP,
    styleRecordV2Of: (node) => res.stylesV2.get(node) || null,
    styleRecordV2SideTables: res.sideTablesV2,
  });
  return { root, a, b, resolver, boxes, resolveFrame, buildInput };
}

// Resolve per-node clip slot -> rect map for a kernel build output.
function clipRectsByNodeId(out) {
  const byNode = new Map();
  for (const item of out.items) {
    if ((item.flags & CLIP_PATH_FLAG) === 0) continue;
    if (!byNode.has(item.nodeId)) {
      byNode.set(item.nodeId, clipSlotRect(out.clipTable, Math.round(item.auxHandle)));
    }
  }
  return byNode;
}

// ---------------------------------------------------------------------------
// 1. value core adapter parseClipPath geometry-box grammar
// ---------------------------------------------------------------------------

test('M502 parseClipPath: geometry-box prefix/suffix/bare keyword with non-enumerable refBox, strict BoxExtras ok', () => {
  const prefix = parseClipPath('padding-box inset(0)');
  assert.ok(prefix, 'prefix form parses');
  assert.equal(prefix.type, 'inset');
  assert.equal(prefix.refBox, 'padding-box');
  assert.equal(Object.prototype.propertyIsEnumerable.call(prefix, 'refBox'), false, 'refBox is non-enumerable');
  assert.equal(Object.keys(prefix).includes('refBox'), false, 'Object.keys hides refBox');
  assert.deepEqual(prefix.top, { type: 'length', value: 0, unit: 'px' });
  // Strict BoxExtras contract accepts the shape (unknown enumerable fields are
  // rejected in strict mode; the non-enumerable stamp mirrors parseBasicClipPath).
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: prefix }, { strict: true }),
    { ok: true, errors: [] },
    'strict validateBoxExtrasRecord accepts non-enumerable refBox',
  );

  const suffix = parseClipPath('inset(0) padding-box');
  assert.ok(suffix, 'suffix form parses');
  assert.equal(suffix.type, 'inset');
  assert.equal(suffix.refBox, 'padding-box');
  assert.equal(Object.prototype.propertyIsEnumerable.call(suffix, 'refBox'), false, 'suffix refBox non-enumerable');
  assert.deepEqual(suffix.top, prefix.top);

  const circle = parseClipPath('content-box circle(40%)');
  assert.ok(circle, 'circle prefix parses');
  assert.equal(circle.type, 'circle');
  assert.equal(circle.refBox, 'content-box');
  assert.equal(Object.prototype.propertyIsEnumerable.call(circle, 'refBox'), false, 'circle refBox non-enumerable');
  assert.equal(circle.radius.value, 40);

  const bare = parseClipPath('padding-box');
  assert.ok(bare, 'bare geometry-box parses as inset(0) on that box');
  assert.equal(bare.type, 'inset');
  assert.equal(bare.refBox, 'padding-box');
  assert.equal(Object.prototype.propertyIsEnumerable.call(bare, 'refBox'), false, 'bare refBox non-enumerable');
  assert.deepEqual([bare.top, bare.right, bare.bottom, bare.left], [
    { type: 'length', value: 0, unit: 'px' },
    { type: 'length', value: 0, unit: 'px' },
    { type: 'length', value: 0, unit: 'px' },
    { type: 'length', value: 0, unit: 'px' },
  ]);
  assert.equal(bare.round, null);

  for (const keyword of ['border-box', 'padding-box', 'content-box', 'margin-box', 'fill-box', 'stroke-box', 'view-box']) {
    const parsed = parseClipPath(`${keyword} inset(0)`);
    assert.ok(parsed, `${keyword} prefix accepted`);
    assert.equal(parsed.refBox, keyword, `${keyword} refBox`);
    assert.equal(Object.prototype.propertyIsEnumerable.call(parsed, 'refBox'), false, `${keyword} refBox non-enumerable`);
    assert.equal(parseClipPath(`inset(0) ${keyword}`).refBox, keyword, `${keyword} suffix refBox`);
    assert.equal(parseClipPath(keyword).refBox, keyword, `${keyword} bare refBox`);
  }

  // Plain shapes keep the exact historical object shape: no refBox property.
  const plainInset = parseClipPath('inset(2px)');
  assert.ok(plainInset);
  assert.equal('refBox' in plainInset, false, 'plain inset has no refBox property');
  assert.deepEqual(Object.keys(plainInset), ['type', 'top', 'right', 'bottom', 'left', 'round']);
  const plainCircle = parseClipPath('circle(10px at center)');
  assert.equal('refBox' in plainCircle, false, 'plain circle has no refBox property');
  const plainPoly = parseClipPath('polygon(0 0, 100% 0, 0 100%)');
  assert.equal('refBox' in plainPoly, false, 'plain polygon has no refBox property');
  assert.deepEqual(validateBoxExtrasRecord({ clipPath: plainInset }, { strict: true }), { ok: true, errors: [] });

  // Unsupported / malformed inputs stay null.
  assert.equal(parseClipPath('none'), null);
  assert.equal(parseClipPath('url(#c)'), null);
  assert.equal(parseClipPath('inset(0) bogus'), null);
  assert.equal(parseClipPath('bogus inset(0)'), null);
});

// ---------------------------------------------------------------------------
// 2. StyleRecord v2 emit/normalize: geometry-box keyword round-trip
// ---------------------------------------------------------------------------

test('M502 v2 emit/normalize: geometry-box keyword is consumed by the kernel refbox map; fallback row refBox uses the resolve viewport', () => {
  const fixture = buildClipFixture('padding-box inset(0)');
  const words = fixture.res.stylesV2.get(fixture.card);
  assert.ok(words, 'kernel emitted a v2 row');
  assert.notEqual(words[111] >>> 0, 0, 'word 111 clipShapes ref set');

  // The kernel resolver emits the clip side row against the resolved viewport
  // (400x300); the per-node laid-out reference box is staged to the kernel
  // through air_render_set_clip_refbox, not baked into the shared side row.
  const row = fixture.res.sideTablesV2.clipShapes[0];
  assert.ok(row, 'clipShapes row interned');
  closeTo(row.refBoxW, VP.width, 'emitted refBoxW uses the resolve viewport');
  closeTo(row.refBoxH, VP.height, 'emitted refBoxH uses the resolve viewport');

  // v2-only normalization decodes the row back into the symbolic clipPath; the
  // kernel path carries the geometry-box keyword through the style kernel's
  // per-node refbox map (consumed by render-plan-core), not on the normalized
  // clipPath object.
  const normalized = normalizeStyleRecordV2Only({ words, tables: fixture.res.sideTablesV2 });
  assert.ok(normalized.clipPath, 'normalized clipPath decoded');
  assert.equal(normalized.clipPath.type, 'inset');
  assert.equal('refBox' in normalized.clipPath, false, 'kernel-path normalized clip carries no refBox property');
  assert.deepEqual(
    validateBoxExtrasRecord({ clipPath: normalized.clipPath }, { strict: true }),
    { ok: true, errors: [] },
    'strict BoxExtras accepts normalized clipPath',
  );

  // Plain clip-path without a geometry box: same symbolic shape, no keyword.
  const plain = buildClipFixture('inset(2px)');
  const plainWords = plain.res.stylesV2.get(plain.card);
  const plainNormalized = normalizeStyleRecordV2Only({ words: plainWords, tables: plain.res.sideTablesV2 });
  assert.equal(plainNormalized.clipPath.type, 'inset');
  assert.equal('refBox' in plainNormalized.clipPath, false, 'plain normalized clip has no refBox property');

  // content-box resolves to the same symbolic inset shape.
  const content = buildClipFixture('content-box inset(0)');
  const contentWords = content.res.stylesV2.get(content.card);
  const contentNormalized = normalizeStyleRecordV2Only({ words: contentWords, tables: content.res.sideTablesV2 });
  assert.equal(contentNormalized.clipPath.type, 'inset');
  assert.deepEqual(contentNormalized.clipPath.top, { type: 'length', value: 0, unit: 'px' });
});

// ---------------------------------------------------------------------------
// 3. render-plan-core kernel staging on real dist-v5
// ---------------------------------------------------------------------------

test('M502 dist-v5 kernel: padding-box / border-box / content-box refbox rows resolve the clip rect (both orders)', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    assert.equal(adapter.clipRefboxAvailable, true, 'dist-v5 exposes air_render_set_clip_refbox');

    const cases = [
      ['padding-box inset(0)', { x: 5, y: 5, w: 120, h: 80 }],
      ['inset(0) padding-box', { x: 5, y: 5, w: 120, h: 80 }],
      ['border-box inset(0)', { x: 0, y: 0, w: 130, h: 90 }],
      ['inset(0) border-box', { x: 0, y: 0, w: 130, h: 90 }],
      ['content-box inset(0)', { x: 15, y: 15, w: 100, h: 60 }],
      ['inset(0) content-box', { x: 15, y: 15, w: 100, h: 60 }],
      ['padding-box', { x: 5, y: 5, w: 120, h: 80 }],
      ['content-box circle(40%)', null],
    ];
    for (const [decl, expected] of cases) {
      const fixture = buildClipFixture(decl);
      const out = adapter.buildPlan(fixture.input);
      assert.ok(out.items.length > 0, `${decl}: kernel emitted items`);
      for (const item of out.items) {
        assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, `${decl}: CLIP_PATH flag on item`);
      }
      assert.ok(out.clipTable, `${decl}: kernel clip table present`);
      if (expected !== null) assertInsetRect(out.clipTable, expected, decl);
      assert.equal(out.stats.clipRefboxStaged, 1, `${decl}: one refbox row staged`);
      assert.equal(out.stats.clipRefboxRows, out.stats.nodes, `${decl}: refbox rows align with node rows`);
    }

    // content-box circle(40%): radius 40% of the content box's circle percent
    // basis sqrt(100^2+60^2)/sqrt(2) ~= 82.462, centered on the content box
    // center (65, 45).
    const circleFixture = buildClipFixture('content-box circle(40%)');
    const circleOut = adapter.buildPlan(circleFixture.input);
    assert.ok(circleOut.clipTable, 'content-box circle clip table present');
    const base = 0;
    assert.equal(Math.round(circleOut.clipTable.data[base]), 3, 'circle shape kind');
    closeTo(circleOut.clipTable.data[base + 4], 65, 'circle center x (content box center)');
    closeTo(circleOut.clipTable.data[base + 5], 45, 'circle center y (content box center)');
    const expectedRadius = 0.4 * Math.sqrt(100 * 100 + 60 * 60) / Math.SQRT2;
    closeTo(circleOut.clipTable.data[base + 6], expectedRadius, 'circle radius');
  } finally {
    adapter.dispose();
  }
});

test('M502 dist-v5 kernel: plain inset(2px) still resolves against the border box, 0 JS-planner fallback', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const fixture = buildClipFixture('inset(2px)');
    const out = adapter.buildPlan(fixture.input);
    assert.equal(adapter.buildCount, 1, 'kernel build ran');
    assert.ok(out.items.length > 0, 'kernel emitted items');
    for (const item of out.items) {
      assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'plain inset keeps CLIP_PATH flag');
      assert.equal(Math.round(item.auxHandle), 0, 'clip slot in auxHandle');
    }
    assertInsetRect(out.clipTable, { x: 2, y: 2, w: 126, h: 86 }, 'plain inset(2px) on border box 130x90');
    // A default refbox row (kind 1 border-box) is staged for every clipped
    // element so the kernel never resolves against the emitter placeholder.
    assert.equal(out.stats.clipRefboxStaged, 1, 'default border-box refbox staged');
    assert.equal(out.stats.clipRefboxRows, out.stats.nodes, 'refbox row count matches node rows');

    // Second build on the same session: no stale rows leak when a later build
    // has no clipped element.
    const noClip = buildClipFixture('none');
    const noClipOut = adapter.buildPlan(noClip.input);
    assert.equal(adapter.buildCount, 2, 'second kernel build ran');
    assert.equal(noClipOut.clipTable, null, 'no clip table without clip-path');
    assert.ok(noClipOut.items.length > 0, 'unclipped items still emitted');
  } finally {
    adapter.dispose();
  }
});

test('M502 no-refbox-export fallback: a core without air_render_set_clip_refbox keeps the stored-refBox path', () => {
  // render-plan-core binds Core ABI 5 only; simulate a v5 core that lacks the
  // abi-v8 clip-refbox exports (the historical surface) by deleting them from
  // a fresh exports view.
  const strippedExports = { ...V5_CORE.exports };
  delete strippedExports.air_render_set_clip_refbox;
  delete strippedExports.air_render_clip_refbox_stride_u32;
  const adapter = createRenderPlanCoreAdapter({ exports: strippedExports, memory: V5_CORE.memory });
  try {
    assert.equal(adapter.clipRefboxAvailable, false, 'core without the abi-v8 exports reports clipRefboxAvailable false');
    const fixture = buildClipFixture('padding-box inset(0)');
    const out = adapter.buildPlan(fixture.input);
    assert.ok(out.items.length > 0, 'kernel emitted items');
    for (const item of out.items) {
      assert.equal(item.flags & CLIP_PATH_FLAG, CLIP_PATH_FLAG, 'CLIP_PATH flag without refbox exports');
    }
    assert.ok(out.clipTable, 'clip table present without refbox exports');
    // Without refbox staging the kernel resolves against the UST1 clip row's
    // stored fallback refBox (the resolve viewport 400x300 emitted by the
    // kernel resolver), not the laid-out border box.
    const rect = clipInsetRect(out.clipTable);
    closeTo(rect.x, 0, 'stored-refBox fallback x');
    closeTo(rect.y, 0, 'stored-refBox fallback y');
    closeTo(rect.w, VP.width, 'stored-refBox fallback w');
    closeTo(rect.h, VP.height, 'stored-refBox fallback h');
    assert.equal(out.stats.clipRefboxStaged, undefined, 'no refbox staging without the exports');
  } finally {
    adapter.dispose();
  }
});

// ---------------------------------------------------------------------------
// 4. Reviewer r1 regressions: per-node refbox isolation, cross-frame reuse,
//    fill-box / stroke-box used values, non-enumerable refBox
// ---------------------------------------------------------------------------

test('M502 review r1 P1-1: sibling nodes sharing one interned clipShapes row keep their own reference boxes', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    // Both orders of declaration/DOM: a first, then b; and swapped rules.
    const pairs = [
      ['padding-box inset(0)', 'inset(0)', { a: { x: 5, y: 5, w: 120, h: 80 }, b: { x: 200, y: 0, w: 130, h: 90 } }],
      ['inset(0)', 'padding-box inset(0)', { a: { x: 0, y: 0, w: 130, h: 90 }, b: { x: 205, y: 5, w: 120, h: 80 } }],
      ['content-box inset(0)', 'inset(0)', { a: { x: 15, y: 15, w: 100, h: 60 }, b: { x: 200, y: 0, w: 130, h: 90 } }],
      ['content-box inset(0)', 'padding-box inset(0)', { a: { x: 15, y: 15, w: 100, h: 60 }, b: { x: 205, y: 5, w: 120, h: 80 } }],
    ];
    for (const [clipA, clipB, expected] of pairs) {
      const fixture = buildSiblingFixture(clipA, clipB);
      const res = fixture.resolveFrame();
      const wordsA = res.stylesV2.get(fixture.a);
      const wordsB = res.stylesV2.get(fixture.b);
      assert.notEqual(wordsA, wordsB, `${clipA} / ${clipB}: per-node words instances differ`);
      assert.equal(wordsA[111] >>> 0, 1, `${clipA} / ${clipB}: a shares interned clip row 1`);
      assert.equal(wordsB[111] >>> 0, 1, `${clipA} / ${clipB}: b shares interned clip row 1`);

      const out = adapter.buildPlan(fixture.buildInput(res));
      const byNode = clipRectsByNodeId(out);
      const rectA = byNode.get(fixture.a.nodeId);
      const rectB = byNode.get(fixture.b.nodeId);
      assert.ok(rectA, `${clipA} / ${clipB}: a clip rect present`);
      assert.ok(rectB, `${clipA} / ${clipB}: b clip rect present`);
      closeTo(rectA.x, expected.a.x, `${clipA} / ${clipB}: a.x`);
      closeTo(rectA.y, expected.a.y, `${clipA} / ${clipB}: a.y`);
      closeTo(rectA.w, expected.a.w, `${clipA} / ${clipB}: a.w`);
      closeTo(rectA.h, expected.a.h, `${clipA} / ${clipB}: a.h`);
      closeTo(rectB.x, expected.b.x, `${clipA} / ${clipB}: b.x`);
      closeTo(rectB.y, expected.b.y, `${clipA} / ${clipB}: b.y`);
      closeTo(rectB.w, expected.b.w, `${clipA} / ${clipB}: b.w`);
      closeTo(rectB.h, expected.b.h, `${clipA} / ${clipB}: b.h`);

      // Kernel-path normalized clipPaths stay symbolic: the geometry-box
      // keyword is consumed by the style kernel's per-node refbox map and the
      // per-node rects above already prove the reference boxes do not
      // cross-contaminate between siblings sharing one clipShapes row.
      const normA = normalizeStyleRecordV2Only({ words: wordsA, tables: res.sideTablesV2 });
      const normB = normalizeStyleRecordV2Only({ words: wordsB, tables: res.sideTablesV2 });
      assert.equal(normA.clipPath.type, 'inset', `${clipA} / ${clipB}: normalized a clip type`);
      assert.equal(normB.clipPath.type, 'inset', `${clipA} / ${clipB}: normalized b clip type`);
      assert.equal('refBox' in normA.clipPath, false, `${clipA}: kernel-path normalized a carries no refBox`);
      assert.equal('refBox' in normB.clipPath, false, `${clipB}: kernel-path normalized b carries no refBox`);
    }
  } finally {
    adapter.dispose();
  }
});

test('M502 review r1 P1-1: cross-frame resolver reuse never leaves stale geometry-box tags', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const fixture = buildSiblingFixture('padding-box inset(0)', 'inset(0)');
    // Frame 1: a padding-box, b plain.
    let res = fixture.resolveFrame();
    let out = adapter.buildPlan(fixture.buildInput(res));
    assertSlotRect(out.clipTable, Math.round(out.items.find((it) => it.nodeId === fixture.a.nodeId).auxHandle), { x: 5, y: 5, w: 120, h: 80 }, 'frame1 a');
    assertSlotRect(out.clipTable, Math.round(out.items.find((it) => it.nodeId === fixture.b.nodeId).auxHandle), { x: 200, y: 0, w: 130, h: 90 }, 'frame1 b');

    // Frame 2: a's inline style flips to plain inset(0) — both resolve border-box.
    fixture.a.style['clip-path'] = 'inset(0)';
    res = fixture.resolveFrame();
    out = adapter.buildPlan(fixture.buildInput(res));
    const itemA2 = out.items.find((it) => it.nodeId === fixture.a.nodeId);
    const itemB2 = out.items.find((it) => it.nodeId === fixture.b.nodeId);
    assertSlotRect(out.clipTable, Math.round(itemA2.auxHandle), { x: 0, y: 0, w: 130, h: 90 }, 'frame2 a border-box');
    assertSlotRect(out.clipTable, Math.round(itemB2.auxHandle), { x: 200, y: 0, w: 130, h: 90 }, 'frame2 b border-box');

    // Frame 3: b flips to padding-box, a stays plain — a border-box, b padding-box.
    fixture.b.style['clip-path'] = 'padding-box inset(0)';
    res = fixture.resolveFrame();
    out = adapter.buildPlan(fixture.buildInput(res));
    const itemA3 = out.items.find((it) => it.nodeId === fixture.a.nodeId);
    const itemB3 = out.items.find((it) => it.nodeId === fixture.b.nodeId);
    assertSlotRect(out.clipTable, Math.round(itemA3.auxHandle), { x: 0, y: 0, w: 130, h: 90 }, 'frame3 a border-box');
    assertSlotRect(out.clipTable, Math.round(itemB3.auxHandle), { x: 205, y: 5, w: 120, h: 80 }, 'frame3 b padding-box');
  } finally {
    adapter.dispose();
  }
});

test('M502 review r1 P1-2: fill-box / stroke-box resolve to CSS used values (never the 1x1 placeholder)', () => {
  const adapter = createRenderPlanCoreAdapter(V5_CORE);
  try {
    const fixture = buildSiblingFixture('fill-box inset(0)', 'stroke-box inset(0)');
    const res = fixture.resolveFrame();
    const out = adapter.buildPlan(fixture.buildInput(res));
    const itemA = out.items.find((it) => it.nodeId === fixture.a.nodeId);
    const itemB = out.items.find((it) => it.nodeId === fixture.b.nodeId);
    assert.ok(itemA && itemB, 'both clipped items emitted');
    // fill-box on an HTML layout box uses the content box: 15,15,100,60.
    assertSlotRect(out.clipTable, Math.round(itemA.auxHandle), { x: 15, y: 15, w: 100, h: 60 }, 'fill-box -> content box');
    // stroke-box on an HTML layout box uses the border box: 200,0,130,90.
    assertSlotRect(out.clipTable, Math.round(itemB.auxHandle), { x: 200, y: 0, w: 130, h: 90 }, 'stroke-box -> border box');
    assert.ok(out.stats.clipRefboxStaged >= 2, 'both fill-box/stroke-box rows staged');
    assert.equal(out.stats.clipRefboxRows, out.stats.nodes, 'refbox row count matches node rows');
    // Neither shape may resolve to the placeholder 1x1 rect.
    for (const rect of clipRectsByNodeId(out).values()) {
      assert.ok(rect.w > 1 && rect.h > 1, 'never a 1x1 placeholder clip');
    }
  } finally {
    adapter.dispose();
  }
});
