// M859 DECODEPACKOPT: decodeKernelOutputs allocation-cut parity and freshness
// pins (pure Node, committed audit_core.wasm).
//
// Guards the per-item allocation cut in the render-plan-core decoder:
//   1. `items` decoded from the kernel item words (72 f32 stride) equal a
//      frozen reference decode byte-for-byte (values, field identity, presence
//      of optional fields, array lengths) for a rich fixture with boxes,
//      shadow/border strips, gradient items, group markers, pseudo boxes and
//      glyph/text items with strokes and shadows.
//   2. `itemMatrices` and the per-item `matrix` / `originPx` fields equal the
//      reference matrix decode; `originPx` stays absent when the kernel origin
//      is (0, 0).
//   3. Item A arrays are never aliased to item B arrays, to the source words,
//      or to `itemMatrices[i]`; mutating one item or one decode result never
//      affects another item, a later decode, or the previous decode result.
//   4. plan/drawPlan/packed/drawPacked mirrors stay consistent with the draw
//      map (`drawPlan.items[i] === items[drawItems[i]]`), including the
//      non-identity draw map produced by group markers.
//   5. Empty (zero-item) builds and a larger batch decode cleanly; a
//      windowValid=false timing line is informational only (no wall-clock
//      ceiling assertion).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  createSideTables,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { createRenderPlanCoreAdapter } from '../../src/air-runtime/render-plan-core.mjs';

const WASM = new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
const ITEM_STRIDE = 72;
const MATRIX_STRIDE = 8;
const VP = Object.freeze({ width: 300, height: 200, dpr: 1 });

const sF = new Float32Array(1);
const sU = new Uint32Array(sF.buffer);
function f32Bits(v) {
  sF[0] = Math.fround(v);
  return sU[0] >>> 0;
}

function instantiate() {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(WASM), {});
  return { exports: instance.exports, memory: instance.exports.memory };
}

// The reference semantics of the pre-M859 decode helpers, kept verbatim as a
// test-only oracle over the kernel words the real decode consumed.
const ROLE_NAME_BY_CODE = {
  1: 'background', 2: 'border', 3: 'glyph', 4: 'gradient', 5: 'shadow',
  6: 'backdrop-blur', 7: 'filter', 8: 'pseudo-content', 9: 'text-decoration',
  10: 'selection', 11: 'group-open', 12: 'group-close', 13: 'background-image',
  14: 'image', 15: 'svg',
};
function sliceAt(row, offset, length) {
  const out = new Array(length);
  for (let i = 0; i < length; i += 1) out[i] = row[offset + i];
  return out;
}
function refDecodeItems(itemWords) {
  const count = Math.floor(itemWords.length / ITEM_STRIDE);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const b = i * ITEM_STRIDE;
    const g = (off) => itemWords[b + off];
    const roleCode = Math.round(g(1));
    const item = {
      kind: g(0),
      role: ROLE_NAME_BY_CODE[roleCode] || `role-${roleCode}`,
      roleCode,
      nodeId: g(2),
      rect: sliceAt(itemWords, b + 3, 4),
      radius: sliceAt(itemWords, b + 7, 4),
      radiusY: g(62) ? sliceAt(itemWords, b + 63, 4) : null,
      color: sliceAt(itemWords, b + 11, 4),
      borderColor: sliceAt(itemWords, b + 15, 4),
      borderWidth: g(19),
      clipRect: g(20) ? sliceAt(itemWords, b + 21, 4) : null,
      textureRef: g(67) ? g(25) : null,
      texOrAtlasPage: g(26),
      glyphUvs: g(27) ? sliceAt(itemWords, b + 28, 4) : null,
      uvRect: g(32) ? sliceAt(itemWords, b + 33, 4) : null,
      auxHandle: g(37),
      flags: g(38),
      opacity: g(39),
      extra: sliceAt(itemWords, b + 40, 4),
      borderWidths: g(44) ? sliceAt(itemWords, b + 45, 4) : null,
      aExtra: g(49) ? sliceAt(itemWords, b + 50, 4) : null,
      borderStyle: g(54) ? g(55) : null,
      textStroke: g(56) ? { width: g(57), color: sliceAt(itemWords, b + 58, 4) } : null,
      textMeta: Math.round(g(70)),
      textMeta2: Math.round(g(71)),
    };
    const pcode = Math.round(g(68));
    if (pcode === 1) item.pseudo = '::before';
    else if (pcode === 2) item.pseudo = '::after';
    if (Math.round(g(69)) !== 0) item.placeholder = true;
    out[i] = item;
  }
  return out;
}
function refDecodeMatrices(words) {
  const count = Math.floor(words.length / MATRIX_STRIDE);
  const out = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const b = i * MATRIX_STRIDE;
    out[i] = {
      matrix: sliceAt(words, b, 6),
      origin: sliceAt(words, b + 6, 2),
    };
  }
  return out;
}

function styleRow(spec = {}) {
  const bw = spec.bw ?? [0, 0, 0, 0];
  const row = encodeStyleRecordV2({
    display: spec.display ?? 'block',
    opacity: spec.opacity ?? 1,
    zIndex: spec.zIndex ?? 0,
    fontSize: spec.fontSize ?? 16,
    borderTopWidth: bw[0],
    borderRightWidth: bw[1],
    borderBottomWidth: bw[2],
    borderLeftWidth: bw[3],
  });
  row[86] = spec.borderStyle ?? (bw[0] ? 1 : 0);
  row[87] = 0;
  const bg = spec.bg ?? [0, 0, 0, 0];
  const color = spec.color ?? [0, 0, 0, 1];
  const bc = spec.bc ?? [0, 0, 0, 1];
  const radius = spec.radius ?? [0, 0, 0, 0];
  for (let i = 0; i < 4; i += 1) {
    row[89 + i] = f32Bits(bg[i]);
    row[93 + i] = f32Bits(color[i]);
    row[97 + i] = f32Bits(bc[i]);
    row[101 + i] = f32Bits(radius[i]);
  }
  if (spec.gradRef !== undefined) row[108] = spec.gradRef + 1;
  if (spec.shadowRef !== undefined) row[109] = spec.shadowRef + 1;
  if (spec.transformRef !== undefined) row[110] = spec.transformRef + 1;
  if (spec.textExtrasRef !== undefined) row[117] = spec.textExtrasRef + 1;
  if (spec.rev2Raw !== undefined) {
    row[0] = 2;
    row[126] = spec.rev2Raw >>> 0;
  }
  return row;
}

function el(nodeId, parent) {
  const node = {
    nodeType: 1, nodeId, tagName: 'DIV', parentNode: parent, childNodes: [],
    textContent: '', className: '', attributes: {}, style: {}, flags: 0,
  };
  if (parent) parent.childNodes.push(node);
  return node;
}

const ZERO_LEN = { unit: 0, value: 0 };

function buildRichInput({ cards = 0 } = {}) {
  const root = el(1, null);
  const rows = new Map();
  const boxes = new Map();
  rows.set(root, styleRow({ bg: [0.2, 0.3, 0.4, 1], radius: [4, 4, 4, 4] }));
  boxes.set(root, { x: 0, y: 0, width: 300 + cards * 4, height: 200 });

  const sideTables = createSideTables();
  getStyleRecordV2Interner(sideTables).fontFamilies.set('Arial', 1);
  sideTables.gradients.push({
    kind: 1, angle: { unit: 1, value: 45 }, center: { x: ZERO_LEN, y: ZERO_LEN },
    end: { x: ZERO_LEN, y: ZERO_LEN }, shape: 0, sizeKind: 0, sizeX: ZERO_LEN, sizeY: ZERO_LEN,
    stops: [
      { color: [1, 0, 0, 1], offset: { unit: 2, value: 0 } },
      { color: [0, 0, 1, 1], offset: { unit: 2, value: 100 } },
    ],
  });
  sideTables.shadows.push({
    boxLayers: 1, textLayers: 1, target: 3,
    layers: [
      { blur: 4, color: [0, 0, 0, 0.5], inset: false, offsetX: 2, offsetY: 3, spread: 1 },
      { blur: 3, color: [0, 0, 0, 0.5], inset: false, offsetX: 1, offsetY: 2, spread: 0 },
    ],
  });
  sideTables.transforms.push({
    matrix: [2, 0, 0, 3, 5, 6], originX: { unit: 1, value: 12 }, originY: { unit: 1, value: 8 },
    originZ: ZERO_LEN, translatePercentX: 0, translatePercentY: 0,
    translatePercentCrossX: 0, translatePercentCrossY: 0, perspective: ZERO_LEN,
  });
  sideTables.transforms.push({
    matrix: [1, 0, 0, 1, 4, 5], originX: { unit: 2, value: 50 }, originY: { unit: 2, value: 25 },
    originZ: ZERO_LEN, translatePercentX: 10, translatePercentY: 20,
    translatePercentCrossX: 5, translatePercentCrossY: 2.5, perspective: ZERO_LEN,
  });
  sideTables.textExtras.push({
    hasTextStroke: true, textStrokeWidth: 1.5, textStrokeColor: [0.9, 0.8, 0.1, 1],
    hasTextFillColor: false, textFillColor: [0, 0, 0, 0], fontVariantNumericMask: 0,
    fontFamilyId: 0, fontStyle: 1, whiteSpace: 1, wordBreak: 1, overflowWrap: 1,
    flexBasisKind: 1, flexBasisValue: 0, flexBasisPxTerm: 0,
    borderColors: [[1, 0, 0, 1], [0, 1, 0, 1], [0, 0, 1, 1], [1, 1, 0, 1]],
  });

  const b1 = el(2, root);
  const b2 = el(3, root);
  const b3 = el(4, root);
  const txt = {
    nodeType: 3, nodeId: 5, tagName: '#TEXT', parentNode: b1, childNodes: [],
    textContent: 'Hi', className: '', attributes: {}, style: {}, flags: 0,
  };
  b1.childNodes.push(txt);
  rows.set(b1, styleRow({
    bg: [1, 0, 0, 0.5], gradRef: 0, shadowRef: 0, bw: [2, 3, 4, 5], borderStyle: 1,
    bc: [0.1, 0.2, 0.3, 1], radius: [4, 6, 8, 10], zIndex: 2, opacity: 0.8,
    transformRef: 0, textExtrasRef: 0,
  }));
  rows.set(b2, styleRow({ bg: [0, 1, 0, 1], transformRef: 1, zIndex: -1 }));
  rows.set(b3, styleRow({ bg: [0, 0, 1, 1], zIndex: 1, rev2Raw: 1 | (1 << 5) }));
  rows.set(txt, styleRow({ color: [1, 1, 1, 1], textExtrasRef: 0 }));
  boxes.set(b1, { x: 20, y: 20, width: 120, height: 60 });
  boxes.set(b2, { x: 150, y: 20, width: 80, height: 40 });
  boxes.set(b3, { x: 20, y: 100, width: 80, height: 40 });
  boxes.set(txt, { x: 22, y: 24, width: 90, height: 16 });

  const extras = new Map([
    [b1, {
      textShadow: [{ offsetX: 1, offsetY: 2, blur: 3, color: [0, 0, 0, 0.5] }],
      textStroke: { width: 1.5, color: [0.9, 0.8, 0.1, 1] },
      clipPath: {
        type: 'inset', rect: { x: 0, y: 0, w: 100, h: 50 },
        round: { horizontal: [2, 2, 2, 2], vertical: [2, 2, 2, 2] },
      },
    }],
  ]);

  for (let i = 0; i < cards; i += 1) {
    const card = el(100 + i, root);
    boxes.set(card, { x: 8 + (i % 12) * 24, y: 160 + Math.floor(i / 12) * 8, width: 20, height: 6 });
    rows.set(card, styleRow({
      bg: [0.12 + (i % 5) * 0.05, 0.23, 0.37, 1],
      bc: [0.23, 0.43, 0.65, 1], bw: [1, 1, 1, 1], borderStyle: 1,
      radius: [4, 4, 4, 4], shadowRef: 0, zIndex: i % 11 === 0 ? 2 : 0,
      opacity: i % 7 === 0 ? 0.85 : 1,
    }));
  }

  const input = {
    root,
    viewport: { width: 300 + cards * 4, height: 200, dpr: 1, scrollX: 0, scrollY: 0 },
    styleOf: () => null,
    styleRecordV2Of: (n) => rows.get(n) || null,
    styleRecordV2SideTables: sideTables,
    layoutOf: (n) => boxes.get(n) || null,
    boxExtrasOf: (n) => extras.get(n) || null,
    textRunsProvider: (n) => (n === txt
      ? {
        runs: [{
          text: 'Hi', rect: { x: 22, y: 24, w: 60, h: 16 }, color: [1, 1, 1, 1],
          glyphs: [
            { rect: { x: 22, y: 24, w: 10, h: 12 }, uvs: [0, 0, 0.5, 1], textureRef: 2 },
            {
              rect: { x: 34, y: 24, w: 10, h: 12 }, uvs: [0.5, 0, 1, 1], textureRef: 2,
              textStroke: { width: 1, color: [0, 0, 0, 1] },
            },
          ],
        }],
      }
      : null),
    pseudoElements: [{
      originNode: b1, pseudo: '::before',
      styleRecordV2: styleRow({ bg: [1, 0, 1, 1], fontSize: 20, opacity: 0.5 }),
      layoutBox: { x: 5, y: 5, w: 15, h: 8 }, content: 'B',
    }, {
      originNode: b1, pseudo: '::after',
      styleRecordV2: styleRow({ bg: [0, 1, 1, 1], fontSize: 20, opacity: 0.5 }),
      layoutBox: { x: 20, y: 20, w: 30, h: 10 }, content: 'A',
    }],
  };
  return { input };
}

const REF_FIELDS = [
  'kind', 'role', 'roleCode', 'nodeId', 'rect', 'radius', 'radiusY', 'color',
  'borderColor', 'borderWidth', 'clipRect', 'textureRef', 'texOrAtlasPage',
  'glyphUvs', 'uvRect', 'auxHandle', 'flags', 'opacity', 'extra',
  'borderWidths', 'aExtra', 'borderStyle', 'textStroke', 'textMeta', 'textMeta2',
  'pseudo', 'placeholder',
];

function projectDecoderFields(item) {
  const out = {};
  for (const key of REF_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(item, key)) out[key] = item[key];
  }
  return out;
}

function expectDecoderParity(result) {
  const refItems = refDecodeItems(result.itemWords);
  const refMatrices = refDecodeMatrices(result.itemMatrixWords);
  assert.equal(result.items.length, refItems.length, 'decoded item count matches item words');
  assert.equal(result.itemMatrices.length, refMatrices.length, 'decoded matrix count matches matrix words');
  for (let i = 0; i < refItems.length; i += 1) {
    const actual = result.items[i];
    assert.deepEqual(projectDecoderFields(actual), refItems[i], `item ${i} decoder fields`);
    const m = refMatrices[i];
    assert.deepEqual(actual.matrix, m.matrix, `item ${i} matrix`);
    if (m.origin[0] !== 0 || m.origin[1] !== 0) {
      assert.deepEqual(actual.originPx, m.origin, `item ${i} originPx`);
    } else {
      assert.equal(actual.originPx, undefined, `item ${i} originPx absent for zero origin`);
    }
    assert.notEqual(actual.matrix, m.matrix, `item ${i} matrix is a fresh array`);
    assert.deepEqual(result.itemMatrices[i], m, `itemMatrices[${i}] row`);
  }
}

test('M859: decoded items/matrices match the reference decode semantics on a rich fixture', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const { input } = buildRichInput();
    const res = adapter.buildPlan(input);
    assert.equal(res.ok, true);
    assert.ok(res.itemCount > 5, 'rich fixture emits items');
    expectDecoderParity(res);

    const countOf = (role) => res.items.filter((item) => item.role === role).length;
    assert.ok(countOf('background') >= 4, 'background boxes decoded');
    assert.ok(countOf('border') >= 1, 'border item decoded');
    assert.ok(countOf('shadow') >= 1, 'shadow item decoded');
    assert.ok(countOf('gradient') >= 1, 'gradient item decoded');
    assert.ok(countOf('glyph') >= 2, 'glyph items decoded');
    assert.ok(countOf('pseudo-content') >= 1, 'pseudo-content placeholder decoded');
    assert.ok(countOf('group-open') >= 1 && countOf('group-close') >= 1, 'group markers decoded');

    const border = res.items.find((item) => item.role === 'border');
    assert.deepEqual(border.borderWidths, [2, 3, 4, 5], 'per-side border widths decoded');
    const transformed = res.items.find((item) => item.originPx && item.matrix[0] === 2);
    assert.ok(transformed, 'transformed item with origin decoded');
    assert.deepEqual(transformed.matrix, [2, 0, 0, 3, 5, 6], 'transformed matrix values');
    assert.deepEqual(transformed.originPx, [12, 8], 'transformed originPx');
    const percentOrigin = res.items.find((item) => item.originPx && item.matrix[4] === 14);
    assert.ok(percentOrigin, 'percent-origin transformed item decoded');
    assert.deepEqual(percentOrigin.originPx, [40, 10], 'percent origin resolves to px');
    const stroked = res.items.find((item) => item.textStroke && item.textStroke.width === 1);
    assert.ok(stroked, 'glyph with per-glyph textStroke decoded');
    assert.ok(Array.isArray(stroked.textShadow) && stroked.textShadow.length >= 1, 'glyph text shadow reattached');
    const glyphItem = res.items.find((item) => item.role === 'glyph');
    assert.ok(glyphItem.textStroke && glyphItem.textStroke.width === 1.5, 'glyph text stroke decoded');
    const placeholder = res.items.find((item) => item.role === 'pseudo-content' && item.pseudo === '::after');
    assert.ok(placeholder, '::after pseudo content placeholder decoded');
    assert.equal(placeholder.placeholder, true, 'pseudo content placeholder flag');
    assert.equal(placeholder.text, 'A', 'pseudo content reattached text');
    const placeholderBefore = res.items.find((item) => item.role === 'pseudo-content' && item.pseudo === '::before');
    assert.ok(placeholderBefore, '::before pseudo content placeholder decoded');
    assert.equal(placeholderBefore.text, 'B', '::before pseudo content reattached text');
    assert.equal(res.clipTable, null, 'clip table absent without clip-shaped composite items');
  } finally {
    adapter.dispose();
  }
});

test('M859: composite clip shape and filter-state reattach paths stay intact', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const { input } = buildRichInput();
    // Attach one backdrop-filter with a clip shape on the b2-like node (nodeId 3).
    const b3 = input.root.childNodes[2];
    const row = input.styleRecordV2Of(b3);
    const withRefs = row.slice();
    withRefs[111] = 1;
    withRefs[113] = 1;
    input.styleRecordV2Of = ((base) => (n) => (n === b3 ? withRefs : base(n)))(input.styleRecordV2Of);
    const axis = { kind: 0, keyword: 0, unit: 0, value: 0 };
    input.styleRecordV2SideTables.backdropFilters.push({
      steps: [{
        kind: 1, value: 4, resourceId: 0, shadowRef: 0, offsetX: 2, offsetY: 3, blur: 4, color: [0, 0, 1, 1],
      }],
    });
    input.styleRecordV2SideTables.clipShapes.push({
      kind: 2, fillRule: 0, points: [],
      insetTop: { unit: 1, value: 5 }, insetRight: { unit: 1, value: 5 },
      insetBottom: { unit: 1, value: 5 }, insetLeft: { unit: 1, value: 5 },
      roundHorizontal: [], roundVertical: [], radius: axis, radiusX: axis, radiusY: axis,
      positionX: axis, positionY: axis, refBoxX: 0, refBoxY: 0, refBoxW: 100, refBoxH: 80,
    });
    const extras = (n) => (n === b3
      ? {
        backdropFilter: [{ type: 'blur', value: { value: 4, unit: 'px' } }],
        clipPath: {
          type: 'inset', rect: { x: 0, y: 0, w: 60, h: 30 },
          round: { horizontal: [2, 2, 2, 2], vertical: [2, 2, 2, 2] },
        },
      }
      : null);
    input.boxExtrasOf = extras;

    const res = adapter.buildPlan(input);
    expectDecoderParity(res);
    const composite = res.items.find((item) => item.role === 'backdrop-blur');
    assert.ok(composite, 'backdrop blur composite item decoded');
    assert.equal((composite.flags & 128) !== 0, true, 'CLIP_PATH_FLAG set on composite item');
    assert.ok(composite.resolvedClipPath, 'clip shape decoded from the clip table');
    assert.equal(composite.resolvedClipPath.type, 'inset', 'clip shape type');
    assert.equal(composite.resolvedClipPath.rect.length, 4, 'clip shape rect length');
    assert.ok(res.clipTable && res.clipTable.height >= 1, 'clip table materialized');
    assert.equal(res.plan.backdropBlurs.length, 1, 'backdropBlurs mirror materialized');
  } finally {
    adapter.dispose();
  }
});

test('M859: item arrays are not aliased across items, matrices, words, or successive decodes', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const { input } = buildRichInput({ cards: 24 });
    const first = adapter.buildPlan(input);
    const second = adapter.buildPlan(input);
    expectDecoderParity(first);
    expectDecoderParity(second);

    // Within one decode: every returned array/object field of two items is distinct.
    for (let i = 0; i < first.items.length; i += 1) {
      const a = first.items[i];
      const b = first.items[(i + 1) % first.items.length];
      assert.notEqual(a, b, 'item objects are distinct');
      assert.notEqual(a.rect, a.radius, 'item rect and radius are distinct arrays');
      assert.notEqual(a.color, a.borderColor, 'color and borderColor distinct');
      assert.notEqual(a.matrix, b.matrix, 'item matrix arrays are not shared');
      if (a.originPx) assert.notEqual(a.originPx, b.originPx, 'item originPx arrays are not shared');
      assert.notEqual(a.matrix, first.itemMatrices[i].matrix, 'item.matrix is not itemMatrices[i].matrix');
      assert.notEqual(a.rect, first.itemMatrices[i].origin, 'item.rect is not matrix origin');
      // Mutating item i must not leak into item j, into itemMatrices, or into itemWords.
      const other = first.items[i === 0 ? 1 : 0];
      const otherRect = other.rect.slice();
      const savedMatrix = a.matrix.slice();
      const wordsSnapshot = first.itemWords.slice();
      a.rect[0] = -987654;
      a.matrix[0] = -12345;
      if (a.borderWidths) a.borderWidths[0] = -42;
      assert.deepEqual(other.rect, otherRect, `mutating item ${i} leaves other item rect unchanged`);
      assert.equal(a.matrix[0], -12345);
      assert.notEqual(first.itemMatrices[i].matrix[0], -12345, `item ${i} mutation leaves itemMatrices untouched`);
      assert.deepEqual(first.itemWords, wordsSnapshot, 'source itemWords are never mutated by item mutation');
      // Restore for the remaining checks below.
      a.rect[0] = refDecodeItems(wordsSnapshot)[i].rect[0];
      a.matrix[0] = savedMatrix[0];
    }

    // Cross-decode independence: second result must be untouched by first mutations.
    expectDecoderParity(second);
    assert.notEqual(first.items[0], second.items[0], 'item objects are fresh per build');
    assert.notEqual(first.items[0].rect, second.items[0].rect, 'item rect arrays are fresh per build');
    assert.notEqual(first.items[0].matrix, second.items[0].matrix, 'item matrix arrays are fresh per build');
    assert.notEqual(first.itemMatrices[0].matrix, second.itemMatrices[0].matrix, 'itemMatrices rows are fresh per build');
    assert.notEqual(first.itemWords, second.itemWords, 'itemWords buffers are fresh per build');
  } finally {
    adapter.dispose();
  }
});

test('M859: non-identity draw map, packed/drawPacked streams, and plan mirrors stay consistent', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const { input } = buildRichInput({ cards: 16 });
    const res = adapter.buildPlan(input);
    expectDecoderParity(res);
    const drawItems = Array.from(res.drawItems);
    assert.notEqual(drawItems.length, res.items.length, 'group markers make draw map non-identity');
    assert.notEqual(res.drawPlan, res.plan, 'non-identity draw map builds a separate drawPlan');
    assert.equal(res.drawPlan.items.length, drawItems.length, 'drawPlan item count equals draw map length');
    for (let d = 0; d < drawItems.length; d += 1) {
      assert.equal(res.drawPlan.items[d], res.items[drawItems[d]], `drawPlan.items[${d}] is items[drawItems[${d}]]`);
    }
    assert.equal(res.drawPlan.itemCount, drawItems.length, 'drawPlan.itemCount matches draw list');
    assert.equal(res.drawItemCount, drawItems.length, 'result drawItemCount matches draw list');
    assert.equal(res.plan.itemCount, res.items.length, 'plan.itemCount matches full items');
    assert.equal(res.plan.items, res.items, 'plan.items and result.items share the same item list');

    assert.equal(res.packed.buffer, res.instances, 'packed buffer is the kernel-expanded instance stream');
    assert.equal(res.packed.instanceCount, res.instanceCount, 'packed instanceCount');
    assert.equal(res.packed.byteLength, res.instances.length * 4, 'packed byteLength');
    assert.equal(res.drawPacked.strideFloats, 44, 'drawPacked stride');
    assert.equal(res.drawPacked.byteLength, res.drawPacked.buffer.length * 4, 'drawPacked byteLength');
    assert.equal(res.drawPacked.floatLength, res.drawPacked.buffer.length, 'drawPacked floatLength');
    // Every draw item's instance range is copied into drawPacked in draw-map order.
    let expectedDrawOffset = 0;
    const ranges = res.itemInstanceRanges;
    let totalDrawInstances = 0;
    for (let d = 0; d < drawItems.length; d += 1) {
      const src = drawItems[d];
      const start = ranges[src * 2] >>> 0;
      const count = ranges[src * 2 + 1] >>> 0;
      assert.deepEqual(
        Array.from(res.drawPacked.buffer.slice(expectedDrawOffset * 44, (expectedDrawOffset + count) * 44)),
        Array.from(res.packed.buffer.slice(start * 44, (start + count) * 44)),
        `drawPacked range ${d} matches packed range for source item ${src}`,
      );
      expectedDrawOffset += count;
      totalDrawInstances += count;
    }
    assert.equal(res.drawPacked.instanceCount, totalDrawInstances, 'drawPacked instanceCount equals summed draw ranges');
    assert.equal(res.drawPacked.buffer.length, totalDrawInstances * 44, 'drawPacked buffer length matches summed draw ranges');
    assert.ok(res.drawPacked.instanceCount < res.instanceCount, 'draw map drops group marker instances');
    assert.equal(res.drawPacked.instanceRanges === undefined, true);
    // packed.batches matches decoded batches.
    assert.deepEqual(res.packed.batches, res.batches, 'packed.batches aliases result.batches');
    assert.equal(res.batches.length * 8, res.batchWords.length, 'batch word stride');
    for (let i = 0; i < res.batches.length; i += 1) {
      const b = res.batches[i];
      assert.equal(b.firstInstance, res.batchWords[i * 8], 'batch firstInstance');
      assert.equal(b.instanceCount, res.batchWords[i * 8 + 1], 'batch instanceCount');
      assert.equal(typeof b.hasGradient, 'boolean', 'batch hasGradient boolean');
      assert.equal(typeof b.hasClipPath, 'boolean', 'batch hasClipPath boolean');
    }
  } finally {
    adapter.dispose();
  }
});

test('M859: text-run mirror, boxes/backdrop mirrors and pseudo reattachment decode from the rich fixture', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const { input } = buildRichInput({ cards: 8 });
    const res = adapter.buildPlan(input);
    expectDecoderParity(res);
    // Text runs mirror: one run per painted text node, indexed to the first glyph item.
    assert.equal(res.plan.textRuns.length, 1, 'one text run mirrored');
    const run = res.plan.textRuns[0];
    assert.equal(run.source, 'air');
    assert.equal(run.nodeId, 5);
    assert.equal(run.text, 'Hi');
    assert.equal(run.glyphCount, 2);
    assert.equal(res.items[run.instanceIndex].role, 'glyph', 'text run instanceIndex points at a glyph item');
    assert.equal(res.items[run.instanceIndex].nodeId, 5);
    // Boxes mirror: every background/border/pseudo-content item materializes a box with fresh arrays.
    const boxItems = res.items.filter((item) => item.kind === 1
      && (item.role === 'background' || item.role === 'border' || item.role === 'pseudo-content'));
    assert.equal(res.plan.boxes.length, boxItems.length, 'one box mirror per box item');
    for (let i = 0; i < res.plan.boxes.length; i += 1) {
      const box = res.plan.boxes[i];
      const item = boxItems[i];
      assert.equal(box.role, item.role);
      assert.equal(box.nodeId, item.nodeId);
      assert.notEqual(box.rect, item.rect, 'box mirror rect is a fresh array');
      assert.notEqual(box.radius, item.radius, 'box mirror radius is a fresh array');
      assert.notEqual(box.color, item.color, 'box mirror color is a fresh array');
      assert.notEqual(box.borderColor, item.borderColor, 'box mirror borderColor is a fresh array');
      assert.deepEqual(box.rect, item.rect);
    }
    const boxPseudo = res.plan.boxes.find((box) => box.role === 'pseudo-content' && box.pseudo === '::after');
    assert.ok(boxPseudo, '::after pseudo content box mirror present');
    assert.equal(boxPseudo.placeholder, true);
    assert.equal(boxPseudo.text, 'A');
    const boxPseudoBefore = res.plan.boxes.find((box) => box.role === 'pseudo-content' && box.pseudo === '::before');
    assert.ok(boxPseudoBefore, '::before pseudo content box mirror present');
    assert.equal(boxPseudoBefore.text, 'B');
    const boxBgBefore = res.plan.boxes.find((box) => box.role === 'background' && box.pseudo === '::before');
    assert.ok(boxBgBefore, 'pseudo ::before background box mirror present');
    // Background layers empty without bg-layer rows.
    assert.deepEqual(res.plan.backgroundLayers, [], 'no background layers without bg-layer rows');
    assert.deepEqual(res.plan.images, [], 'no images without image rows');
    assert.deepEqual(res.plan.filters, [], 'no filter items in base fixture');
    assert.deepEqual(res.plan.backdropBlurs, [], 'no backdrop items in base fixture');
    // Texture pages cover every finite page value.
    for (const item of res.items) {
      const page = Number.isFinite(item.texOrAtlasPage) ? Math.max(0, Math.trunc(item.texOrAtlasPage)) : 0;
      assert.ok(res.plan.texturePages.includes(page), `texturePages includes page ${page}`);
    }
  } finally {
    adapter.dispose();
  }
});

test('M859: empty (zero-item) build and zero-item decode stay consistent', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const root = el(1, null);
    const hidden = el(2, root);
    const rows = new Map([
      [root, styleRow({ display: 'none', opacity: 1 })],
      [hidden, styleRow({ display: 'block', opacity: 1 })],
    ]);
    const boxes = new Map([
      [root, { x: 0, y: 0, width: 100, height: 80 }],
      [hidden, { x: 0, y: 0, width: 50, height: 40 }],
    ]);
    const res = adapter.buildPlan({
      root,
      viewport: VP,
      styleOf: () => null,
      styleRecordV2Of: (n) => rows.get(n) || null,
      styleRecordV2SideTables: createSideTables(),
      layoutOf: (n) => boxes.get(n) || null,
    });
    assert.equal(res.itemCount, 0);
    assert.deepEqual(res.items, []);
    assert.equal(res.itemWords.length, 0);
    assert.equal(res.itemMatrixWords.length, 0);
    assert.deepEqual(res.itemMatrices, []);
    assert.equal(res.drawItems.length, 0);
    assert.deepEqual(res.batches, []);
    assert.equal(res.batchWords.length, 0);
    assert.equal(res.instanceCount, 0);
    assert.equal(res.instances.length, 0);
    assert.equal(res.drawPacked.instanceCount, 0);
    assert.equal(res.drawPlan, res.plan, 'empty draw map is identity (plan and drawPlan same object)');
    assert.equal(res.plan.itemCount, 0);
    assert.deepEqual(res.plan.items, []);
    assert.deepEqual(res.plan.boxes, []);
    assert.deepEqual(res.plan.textRuns, []);
    assert.deepEqual(res.plan.texturePages, []);
    assert.equal(res.plan.viewport.width, VP.width);
    assert.equal(res.plan.viewport.height, VP.height);
    assert.equal(res.itemInstanceRangeCount, 0);
    assert.equal(res.itemInstanceRanges.length, 0);
    expectDecoderParity(res);
  } finally {
    adapter.dispose();
  }
});

test('M859: large batch decode parity and non-flaky timing smoke (informational windowValid=false)', () => {
  const core = instantiate();
  const adapter = createRenderPlanCoreAdapter(core);
  try {
    const { input } = buildRichInput({ cards: 4200 });
    const warm = adapter.buildPlan(input);
    assert.ok(warm.itemCount > 4000, `large fixture emits many items (got ${warm.itemCount})`);
    const itemCount = warm.itemCount;
    const totalDecodeItems = itemCount;
    // Reference parity on the large batch.
    expectDecoderParity(warm);

    // Informational microbenchmark only: log timings without asserting tight wall-clock ceilings.
    const a = adapter.buildPlan(input);
    let t0 = process.hrtime.bigint();
    for (let i = 0; i < 5; i += 1) adapter.buildPlan(input);
    const buildMs = Number(process.hrtime.bigint() - t0) / 1e6 / 5;
    t0 = process.hrtime.bigint();
    for (let i = 0; i < 10; i += 1) adapter.buildPlan(input);
    const buildMs2 = Number(process.hrtime.bigint() - t0) / 1e6 / 10;
    console.log(
      `[M859 microbenchmark windowValid=false] items=${itemCount} buildPlanAvgMs=${buildMs.toFixed(2)} buildPlanAvg2Ms=${buildMs2.toFixed(2)}`,
    );

    // Freshness across this repeated sequence: `a` must still match reference
    // except for the rect field we did not touch above.
    expectDecoderParity(a);
    assert.equal(a.items.length, totalDecodeItems);
    assert.notEqual(a, warm);
    assert.notEqual(a.items[0], warm.items[0]);
    assert.notEqual(a.items[0].matrix, warm.items[0].matrix);
    a.items[0].matrix[0] = 9999;
    a.items[0].rect[0] = 9999;
    assert.notEqual(warm.items[0].matrix[0], 9999, 'large batch item A mutation never touches earlier frame');
    assert.notEqual(warm.items[1].rect[0], 9999, 'large batch item A mutation never touches item B');
  } finally {
    adapter.dispose();
  }
});
