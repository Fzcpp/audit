// M268 S2c: text decoration / selection / ellipsis / text-gradient kernel
// plan invariants and fail-closed negatives.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ITEM_OFF,
  NODE_STRIDE_U32,
  SceneBuilder,
  TEXT_META,
  decodeBatchRows,
  decodeItemMatrixRows,
  decodeItemRows,
  decorationDescriptorRow,
  ellipsisDescriptorRow,
  loadKernel,
  runKernelScene,
  selectionDescriptorRow,
  textGradientDescriptorRow,
  textPaintDescriptorRow,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;

async function runScene(builder) {
  const kernel = await kernelPromise;
  const scene = builder.buildJsScene();
  const result = runKernelScene(kernel, scene);
  return { kernel, scene, result };
}

function glyphSpec(x, y, w, h, extra = {}) {
  return {
    rect: [x, y, w, h],
    uvs: [0, 0, 1, 1],
    textureRef: 3,
    ...extra,
  };
}

function assertApprox(actual, expected, tol, label) {
  assert.ok(Math.abs(actual - expected) <= tol, `${label}: ${actual} != ${expected}`);
}

function assertRect(actual, expected, label) {
  assert.equal(actual.length, 4, `${label}: rect length`);
  for (let i = 0; i < 4; i += 1) assertApprox(actual[i], expected[i], 1e-4, `${label}: rect[${i}]`);
}

function assertColor(actual, expected, label) {
  assert.equal(actual.length, 4, `${label}: color length`);
  for (let i = 0; i < 4; i += 1) assertApprox(actual[i], expected[i], 1e-5, `${label}: color[${i}]`);
}

function assertIdentityMatrix(matrixRow, label) {
  assert.deepEqual(matrixRow.matrix, [1, 0, 0, 1, 0, 0], `${label}: matrix`);
  assert.deepEqual(matrixRow.origin, [0, 0], `${label}: origin`);
}

function assertRanges(result, expected, label) {
  assert.deepEqual(Array.from(result.itemInstanceRanges), expected, `${label}: item instance ranges`);
}

function assertBatches(result, expected, label) {
  assert.deepEqual(
    decodeBatchRows(result.batches).map((b) => [b.firstInstance, b.instanceCount, b.kind, b.texturePage]),
    expected,
    `${label}: batches`,
  );
}

function assertNoGradTable(result, label) {
  assert.equal(result.gradTable.present, false, `${label}: grad table absent`);
  assert.equal(result.gradTable.len, 0, `${label}: grad table len`);
  assert.equal(result.gradTable.stopCount, 0, `${label}: grad table stopCount`);
}

test('s2c: text decoration solid underline kernel plan', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const deco = b.addDescriptorRow(decorationDescriptorRow({
    lines: 1,
    style: 0,
    thickness: 2,
    color: [0.1, 0.2, 0.3, 1],
  }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 30, 20],
    textContent: 'AB',
    style: {
      fontSize: 20,
      color: [0.1, 0.2, 0.3, 1],
      textDecoration: { lines: ['underline'], style: 'solid', color: null, thickness: 2, offset: null },
    },
    runs: [{
      text: 'AB',
      rect: [10, 10, 30, 20],
      decorationRef: deco,
      glyphs: [glyphSpec(10, 10, 10, 20), glyphSpec(20, 10, 20, 20)],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assert.equal(result.planVersion, 1);
  assert.equal(result.itemCount, 3);
  assert.equal(result.instanceCount, 3);
  assert.equal(result.batchCount, 2);
  const rows = decodeItemRows(result.items);
  const matrices = decodeItemMatrixRows(result.itemMatrices);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].kind, 5);
  assert.equal(rows[0].role, 3);
  assertRect(rows[0].rect, [10, 10, 10, 20], 'glyph 0');
  assertColor(rows[0].color, [0.1, 0.2, 0.3, 1], 'glyph 0');
  assert.equal(rows[0].texOrAtlasPage, 3);
  assert.deepEqual(rows[0].glyphUvs, [0, 0, 1, 1]);
  assert.equal(rows[0].textMeta, 0);
  assert.equal(rows[1].kind, 5);
  assert.equal(rows[1].role, 3);
  assertRect(rows[1].rect, [20, 10, 20, 20], 'glyph 1');
  assertColor(rows[1].color, [0.1, 0.2, 0.3, 1], 'glyph 1');
  assert.equal(rows[1].textMeta, 0);
  assert.equal(rows[2].kind, 1);
  assert.equal(rows[2].role, 9);
  assert.equal(rows[2].textMeta, TEXT_META.DECORATION | (1 << TEXT_META.DECO_LINE_SHIFT));
  assert.equal(rows[2].textMeta2, 0);
  assert.deepEqual(rows[2].rect, [10, 28, 30, 2]);
  assertColor(rows[2].color, [0.1, 0.2, 0.3, 1], 'underline bar');
  assert.equal(rows[2].opacity, 1);
  assert.equal(rows[2].flags, 0);
  for (let i = 0; i < 3; i += 1) assertIdentityMatrix(matrices[i], `item ${i}`);
  assertRanges(result, [0, 1, 1, 1, 2, 1], 'solid underline');
  assertBatches(result, [[0, 2, 5, 3], [2, 1, 1, 0]], 'solid underline');
  assertNoGradTable(result, 'solid underline');
});

test('s2c: decoration styles and lines kernel plan', async () => {
  const styles = [
    ['solid', 0],
    ['double', 1],
    ['dotted', 2],
    ['dashed', 3],
    ['wavy', 4],
  ];
  const lines = [
    ['underline', 1, 1],
    ['overline', 2, 2],
    ['line-through', 4, 3],
  ];
  for (const [lineName, lineMask, lineCode] of lines) {
    for (const [styleName, styleCode] of styles) {
      const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
      const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
      const deco = b.addDescriptorRow(decorationDescriptorRow({
        lines: lineMask,
        style: styleCode,
        color: [1, 0, 0, 1],
      }));
      b.addText({
        nodeId: 2,
        parent: root,
        rect: [10, 10, 10, 20],
        textContent: 'A',
        style: {
          fontSize: 20,
          color: [1, 1, 1, 1],
          textDecoration: {
            lines: [lineName], style: styleName, color: [1, 0, 0, 1], thickness: null, offset: null,
          },
        },
        runs: [{
          text: 'A',
          rect: [10, 10, 10, 20],
          decorationRef: deco,
          glyphs: [glyphSpec(10, 10, 10, 20)],
        }],
      });
      const { result } = await runScene(b);
      assert.equal(result.status, STATUS_OK, `${lineName}/${styleName}`);
      assert.equal(result.planVersion, 1, `${lineName}/${styleName}: plan version`);
      const rows = decodeItemRows(result.items);
      const glyphRows = rows.filter((row) => row.role === 3);
      assert.equal(glyphRows.length, 1, `${lineName}/${styleName}: one glyph`);
      assert.equal(glyphRows[0].kind, 5, `${lineName}/${styleName}: glyph kind`);
      assertRect(glyphRows[0].rect, [10, 10, 10, 20], `${lineName}/${styleName}: glyph rect`);
      assertColor(glyphRows[0].color, [1, 1, 1, 1], `${lineName}/${styleName}: glyph color`);
      const decoRows = rows.filter((row) => row.role === 9);
      assert.ok(decoRows.length > 0, `${lineName}/${styleName}: bars emitted`);
      for (const row of decoRows) {
        assert.equal(
          row.textMeta,
          TEXT_META.DECORATION
            | (lineCode << TEXT_META.DECO_LINE_SHIFT)
            | (styleCode << TEXT_META.DECO_STYLE_SHIFT),
          `${lineName}/${styleName}: meta`,
        );
      }
      // Geometry from the decoration contract: font-size 20, auto thickness
      // max(1, 5% * 20) = 1, auto underline offset 0.1em = 2, baseline 0.8 * 20
      // = 16 below the run top. Overline clamps to the run top; line-through
      // sits at baseline - 0.5 * size.
      const lineY = lineName === 'underline' ? 28 : (lineName === 'overline' ? 10 : 16);
      const expectedRects = {
        solid: [[10, lineY, 10, 1]],
        double: [[10, lineY, 10, 1], [10, lineY + 2, 10, 1]],
        dotted: [[10, lineY, 1, 1], [12, lineY, 1, 1], [14, lineY, 1, 1], [16, lineY, 1, 1], [18, lineY, 1, 1]],
        dashed: [[10, lineY, 7, 1]],
        wavy: [[10, lineY, 10, 1]],
      }[styleName];
      assert.equal(decoRows.length, expectedRects.length, `${lineName}/${styleName}: bar count`);
      for (let i = 0; i < expectedRects.length; i += 1) {
        assert.equal(decoRows[i].kind, 1, `${lineName}/${styleName}: bar ${i} kind`);
        assertRect(decoRows[i].rect, expectedRects[i], `${lineName}/${styleName}: bar ${i}`);
        assertColor(decoRows[i].color, [1, 0, 0, 1], `${lineName}/${styleName}: bar ${i} color`);
        assert.equal(decoRows[i].opacity, 1, `${lineName}/${styleName}: bar ${i} opacity`);
        assert.equal(decoRows[i].flags, 0, `${lineName}/${styleName}: bar ${i} flags`);
      }
      assert.equal(result.itemCount, 1 + expectedRects.length, `${lineName}/${styleName}: item count`);
      assert.equal(result.instanceCount, result.itemCount, `${lineName}/${styleName}: instance count`);
      assert.equal(result.batchCount, 2, `${lineName}/${styleName}: batch count`);
      assertBatches(result, [[0, 1, 5, 3], [1, expectedRects.length, 1, 0]], `${lineName}/${styleName}`);
      assertNoGradTable(result, `${lineName}/${styleName}`);
    }
  }
});

test('s2c: decoration auto thickness, offset, explicit color and opacity kernel plan', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const deco = b.addDescriptorRow(decorationDescriptorRow({
    lines: 1 | 2,
    style: 3,
    thickness: 3,
    offset: 1.5,
    color: [1, 0, 0, 1],
  }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 20, 20],
    textContent: 'A',
    style: {
      fontSize: 20,
      color: [1, 1, 1, 1],
      opacity: 0.5,
      textDecoration: {
        lines: ['underline', 'overline'], style: 'dashed', color: [1, 0, 0, 1], thickness: 3, offset: 1.5,
      },
    },
    runs: [{
      text: 'A',
      rect: [10, 10, 20, 20],
      decorationRef: deco,
      glyphs: [glyphSpec(10, 10, 20, 20)],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assert.equal(result.planVersion, 1);
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 5, '1 glyph + 2 underline dashes + 2 overline dashes');
  assert.equal(rows[0].kind, 5);
  assert.equal(rows[0].role, 3);
  assertRect(rows[0].rect, [10, 10, 20, 20], 'glyph');
  assertColor(rows[0].color, [1, 1, 1, 0.5], 'glyph opacity folded into alpha');
  assert.equal(rows[0].opacity, 0.5);
  assert.equal(rows[0].textMeta, 0);
  const decoRows = rows.filter((row) => row.role === 9);
  assert.equal(decoRows.length, 4, 'underline + overline dashed bars (2 dashes each)');
  // Explicit thickness 3, offset 1.5: underline at baseline 26 + 1.5 = 27.5;
  // overline clamps to the run top 10. Dash = max(2 * 3, 0.35 * 20) = 7;
  // second dash starts at 10 + 2 * 7 = 24 and clamps to the 30px run edge.
  const expectedBars = [
    { rect: [10, 27.5, 7, 3], meta: TEXT_META.DECORATION | (1 << TEXT_META.DECO_LINE_SHIFT) | (3 << TEXT_META.DECO_STYLE_SHIFT) },
    { rect: [24, 27.5, 6, 3], meta: TEXT_META.DECORATION | (1 << TEXT_META.DECO_LINE_SHIFT) | (3 << TEXT_META.DECO_STYLE_SHIFT) },
    { rect: [10, 10, 7, 3], meta: TEXT_META.DECORATION | (2 << TEXT_META.DECO_LINE_SHIFT) | (3 << TEXT_META.DECO_STYLE_SHIFT) },
    { rect: [24, 10, 6, 3], meta: TEXT_META.DECORATION | (2 << TEXT_META.DECO_LINE_SHIFT) | (3 << TEXT_META.DECO_STYLE_SHIFT) },
  ];
  for (let i = 0; i < expectedBars.length; i += 1) {
    assert.equal(decoRows[i].kind, 1, `bar ${i} kind`);
    assertRect(decoRows[i].rect, expectedBars[i].rect, `bar ${i}`);
    assertColor(decoRows[i].color, [1, 0, 0, 0.5], `bar ${i} opacity folded into alpha`);
    assert.equal(decoRows[i].opacity, 0.5, `bar ${i} opacity`);
    assert.equal(decoRows[i].textMeta, expectedBars[i].meta, `bar ${i} meta`);
  }
  assertRanges(result, [0, 1, 1, 1, 2, 1, 3, 1, 4, 1], 'dashed bars');
  assertBatches(result, [[0, 1, 5, 3], [1, 4, 1, 0]], 'dashed bars');
  assertNoGradTable(result, 'dashed bars');

  // Auto thickness/offset without explicit fields.
  const b2 = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root2 = b2.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const deco2 = b2.addDescriptorRow(decorationDescriptorRow({
    lines: 1,
    style: 0,
    color: [0.25, 0.5, 0.75, 0.8],
  }));
  b2.addText({
    nodeId: 2,
    parent: root2,
    rect: [10, 10, 10, 20],
    textContent: 'A',
    style: {
      fontSize: 20,
      color: [0.25, 0.5, 0.75, 0.8],
      textDecoration: { lines: ['underline'], style: 'solid', color: null, thickness: null, offset: null },
    },
    runs: [{
      text: 'A',
      rect: [10, 10, 10, 20],
      decorationRef: deco2,
      glyphs: [glyphSpec(10, 10, 10, 20)],
    }],
  });
  const r2 = await runScene(b2);
  assert.equal(r2.result.status, STATUS_OK);
  const rows2 = decodeItemRows(r2.result.items);
  assert.equal(rows2.length, 2, 'glyph + auto underline bar');
  assert.equal(rows2[0].kind, 5);
  assert.equal(rows2[0].role, 3);
  assertRect(rows2[0].rect, [10, 10, 10, 20], 'auto glyph');
  assertColor(rows2[0].color, [0.25, 0.5, 0.75, 0.8], 'auto glyph color');
  assert.equal(rows2[1].kind, 1);
  assert.equal(rows2[1].role, 9);
  assertRect(rows2[1].rect, [10, 28, 10, 1], 'auto thickness 1 and offset 2');
  assertColor(rows2[1].color, [0.25, 0.5, 0.75, 0.8], 'auto bar color');
  assert.equal(rows2[1].textMeta, TEXT_META.DECORATION | (1 << TEXT_META.DECO_LINE_SHIFT));
  assert.equal(rows2[1].opacity, 1);
  assertRanges(r2.result, [0, 1, 1, 1], 'auto underline');
  assertBatches(r2.result, [[0, 1, 5, 3], [1, 1, 1, 0]], 'auto underline');
  assertNoGradTable(r2.result, 'auto underline');
});

test('s2c: selection highlights + declared record kernel plan', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const sel = b.addDescriptorRow(selectionDescriptorRow({
    backgroundColor: [0, 0, 1, 0.5],
    color: [1, 1, 1, 1],
  }));
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ selectionRef: sel }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 40, 20],
    textContent: 'ABCD',
    style: {
      fontSize: 16,
      color: [0.2, 0.2, 0.2, 1],
      selectionStyle: { backgroundColor: [0, 0, 1, 0.5], color: [1, 1, 1, 1] },
    },
    textPaintRef: paint,
    runs: [{
      text: 'ABCD',
      rect: [10, 10, 40, 20],
      glyphs: [
        glyphSpec(10, 10, 10, 20, { selected: true }),
        glyphSpec(20, 10, 10, 20, { selected: true }),
        glyphSpec(30, 10, 10, 20),
        glyphSpec(40, 10, 10, 20, { selected: true }),
      ],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assert.equal(result.planVersion, 1);
  const rows = decodeItemRows(result.items);
  const matrices = decodeItemMatrixRows(result.itemMatrices);
  assert.equal(rows.length, 6, '2 merged highlight segments + 4 glyphs');
  assert.equal(rows[0].role, 10);
  assert.equal(rows[0].kind, 1);
  assert.equal(rows[0].textMeta, TEXT_META.SELECTION);
  assert.deepEqual(rows[0].rect, [10, 10, 20, 20]);
  assert.deepEqual(rows[1].rect, [40, 10, 10, 20]);
  assert.equal(rows[1].role, 10);
  assert.equal(rows[1].kind, 1);
  assert.equal(rows[1].textMeta, TEXT_META.SELECTION);
  assertColor(rows[0].color, [0, 0, 1, 0.5], 'selection highlight 0');
  assertColor(rows[1].color, [0, 0, 1, 0.5], 'selection highlight 1');
  assert.equal(rows[2].textMeta, TEXT_META.SELECTED);
  assert.equal(rows[5].textMeta, TEXT_META.SELECTED);
  assert.equal(rows[4].textMeta, 0);
  // Selected glyphs take the declared foreground; the unselected glyph keeps
  // the authored text color.
  assert.equal(rows[2].kind, 5);
  assertColor(rows[2].color, [1, 1, 1, 1], 'selected glyph 0');
  assertColor(rows[3].color, [1, 1, 1, 1], 'selected glyph 1');
  assertColor(rows[4].color, [0.2, 0.2, 0.2, 1], 'unselected glyph 2');
  assertColor(rows[5].color, [1, 1, 1, 1], 'selected glyph 3');
  assertRect(rows[2].rect, [10, 10, 10, 20], 'glyph 0');
  assertRect(rows[3].rect, [20, 10, 10, 20], 'glyph 1');
  assertRect(rows[4].rect, [30, 10, 10, 20], 'glyph 2');
  assertRect(rows[5].rect, [40, 10, 10, 20], 'glyph 3');
  for (let i = 0; i < rows.length; i += 1) assertIdentityMatrix(matrices[i], `item ${i}`);
  assertRanges(result, [0, 1, 1, 1, 2, 1, 3, 1, 4, 1, 5, 1], 'selection declared');
  assertBatches(result, [[0, 2, 1, 0], [2, 4, 5, 3]], 'selection declared');
  assertNoGradTable(result, 'selection declared');
});

test('s2c: selection default platform record kernel plan', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 10, 20],
    textContent: 'A',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1] },
    runs: [{
      text: 'A',
      rect: [10, 10, 10, 20],
      glyphs: [glyphSpec(10, 10, 10, 20, { selected: true })],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assert.equal(result.planVersion, 1);
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2, 'default highlight + glyph');
  assert.equal(rows[0].role, 10);
  assert.equal(rows[0].kind, 1);
  assert.equal(rows[0].textMeta, TEXT_META.SELECTION);
  assert.deepEqual(rows[0].rect, [10, 10, 10, 20]);
  assert.equal(rows[0].opacity, 1);
  assert.equal(rows[0].flags, 0);
  assert.deepEqual(rows[0].color.map((v) => Math.fround(v)), [0.2, 0.45, 0.85, 0.45].map((v) => Math.fround(v)));
  assert.equal(rows[1].kind, 5);
  assert.equal(rows[1].role, 3);
  assert.deepEqual(rows[1].rect, [10, 10, 10, 20]);
  assertColor(rows[1].color, [0.2, 0.2, 0.2, 1], 'unrecolored default selection glyph');
  assert.equal(rows[1].textMeta, TEXT_META.SELECTED);
  assertRanges(result, [0, 1, 1, 1], 'selection default');
  assertBatches(result, [[0, 1, 1, 0], [1, 1, 5, 3]], 'selection default');
  assertNoGradTable(result, 'selection default');
});

test('s2c: ellipsis probe-descriptor truncation kernel plan', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  b.ellipsisProbe = {
    advance: 10,
    w: 8,
    h: 12,
    yRel: 2,
    uvs: [0, 0, 1, 1],
    textureRef: 3,
    color: [1, 0, 0, 1],
  };
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const ell = b.addDescriptorRow(ellipsisDescriptorRow({
    rightEdge: 45,
    advance: 10,
    yRel: 2,
    w: 8,
    h: 12,
    uvs: [0, 0, 1, 1],
    textureRef: 3,
    color: [1, 0, 0, 1],
  }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 20, 40, 20],
    textContent: 'ABCD',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1], whiteSpace: 'nowrap' },
    layoutExtra: { ellipsis: true, contentW: 35, contentX: 10 },
    runs: [{
      text: 'ABCD',
      rect: [10, 20, 40, 20],
      ellipsisRef: ell,
      glyphs: [
        glyphSpec(10, 20, 10, 20, { selected: true }),
        glyphSpec(20, 20, 10, 20),
        glyphSpec(30, 20, 10, 20, { selected: true }),
        glyphSpec(40, 20, 10, 20),
      ],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assert.equal(result.planVersion, 1);
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 4, '1 selection highlight + 2 prefix glyphs + ellipsis glyph');
  const glyphRows = rows.filter((row) => row.role === 3);
  assert.equal(glyphRows.length, 3, '2 prefix glyphs + appended ellipsis');
  assert.deepEqual(glyphRows[2].rect, [30, 22, 8, 12]);
  assert.equal(glyphRows[2].textMeta, TEXT_META.ELLIPSIS);
  assert.equal(glyphRows[0].textMeta, TEXT_META.SELECTED | TEXT_META.ELLIPSIS);
  for (const row of glyphRows) {
    assert.notEqual(row.textMeta & TEXT_META.ELLIPSIS, 0, 'truncated run marks every glyph');
  }
  assert.equal(glyphRows[0].kind, 5);
  assert.equal(glyphRows[1].kind, 5);
  assert.equal(glyphRows[2].kind, 5);
  assertRect(glyphRows[0].rect, [10, 20, 10, 20], 'prefix glyph 0');
  assertRect(glyphRows[1].rect, [20, 20, 10, 20], 'prefix glyph 1');
  assertColor(glyphRows[0].color, [0.2, 0.2, 0.2, 1], 'prefix glyph 0');
  assertColor(glyphRows[1].color, [0.2, 0.2, 0.2, 1], 'prefix glyph 1');
  assertColor(glyphRows[2].color, [1, 0, 0, 1], 'ellipsis descriptor color');
  assert.equal(glyphRows[2].texOrAtlasPage, 3);
  assert.deepEqual(glyphRows[2].glyphUvs, [0, 0, 1, 1]);
  const selRows = rows.filter((row) => row.role === 10);
  assert.equal(selRows.length, 1, 'only prefix glyph 0 selected');
  assert.equal(selRows[0].kind, 1);
  assert.equal(selRows[0].textMeta, TEXT_META.SELECTION);
  assert.deepEqual(selRows[0].rect, [10, 20, 10, 20]);
  assertColor(selRows[0].color, [0.2, 0.45, 0.85, 0.45], 'default selection background');
  assertRanges(result, [0, 1, 1, 1, 2, 1, 3, 1], 'ellipsis truncation');
  assertBatches(result, [[0, 1, 1, 0], [1, 3, 5, 3]], 'ellipsis truncation');
  assertNoGradTable(result, 'ellipsis truncation');
});

test('s2c: ellipsis already-present keep-run and fallthrough kernel plan', async () => {
  // Keep-run branch: last glyph is U+2026 and ends within the edge.
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  b.ellipsisProbe = { advance: 10, w: 8, h: 12, uvs: [0, 0, 1, 1], textureRef: 3 };
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const ell = b.addDescriptorRow(ellipsisDescriptorRow({
    rightEdge: 50,
    advance: 10,
    already: true,
    w: 10,
    h: 20,
    uvs: [0, 0, 1, 1],
    textureRef: 3,
  }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 20, 20, 20],
    textContent: 'A…',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1], whiteSpace: 'nowrap' },
    layoutExtra: { ellipsis: true, contentW: 40, contentX: 10 },
    runs: [{
      text: 'A…',
      rect: [10, 20, 20, 20],
      ellipsisRef: ell,
      glyphs: [
        glyphSpec(10, 20, 10, 20),
        glyphSpec(20, 20, 10, 20, { codePoint: 0x2026 }),
      ],
    }],
  });
  const r1 = await runScene(b);
  assert.equal(r1.result.status, STATUS_OK);
  assert.equal(r1.result.planVersion, 1);
  const rows1 = decodeItemRows(r1.result.items);
  assert.equal(rows1.length, 2, 'keep-run keeps both glyphs');
  assert.equal(rows1.filter((row) => row.role === 3).length, 2, 'keep-run appends nothing');
  assert.ok(rows1.filter((row) => row.role === 3).every((row) => (row.textMeta & TEXT_META.ELLIPSIS) !== 0));
  assert.equal(rows1[0].kind, 5);
  assert.equal(rows1[1].kind, 5);
  assertRect(rows1[0].rect, [10, 20, 10, 20], 'keep-run glyph 0');
  assertRect(rows1[1].rect, [20, 20, 10, 20], 'keep-run glyph 1');
  assertColor(rows1[0].color, [0.2, 0.2, 0.2, 1], 'keep-run glyph 0');
  assertColor(rows1[1].color, [0.2, 0.2, 0.2, 1], 'keep-run glyph 1');
  assert.equal(rows1.filter((row) => row.role === 10).length, 0, 'no selection highlight');
  assertRanges(r1.result, [0, 1, 1, 1], 'keep-run');
  assertBatches(r1.result, [[0, 2, 5, 3]], 'keep-run');
  assertNoGradTable(r1.result, 'keep-run');

  // Fallthrough branch: penEnd past the edge -> truncation with the same descriptor.
  const b2 = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  b2.ellipsisProbe = { advance: 10, w: 8, h: 12, uvs: [0, 0, 1, 1], textureRef: 3 };
  const root2 = b2.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const ell2 = b2.addDescriptorRow(ellipsisDescriptorRow({
    rightEdge: 25,
    advance: 10,
    already: true,
    w: 10,
    h: 20,
    uvs: [0, 0, 1, 1],
    textureRef: 3,
  }));
  b2.addText({
    nodeId: 2,
    parent: root2,
    rect: [10, 20, 20, 20],
    textContent: 'A…',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1], whiteSpace: 'nowrap' },
    layoutExtra: { ellipsis: true, contentW: 15, contentX: 10 },
    runs: [{
      text: 'A…',
      rect: [10, 20, 20, 20],
      ellipsisRef: ell2,
      glyphs: [
        glyphSpec(10, 20, 10, 20),
        glyphSpec(20, 20, 10, 20, { codePoint: 0x2026 }),
      ],
    }],
  });
  const r2 = await runScene(b2);
  assert.equal(r2.result.status, STATUS_OK);
  assert.equal(r2.result.planVersion, 1);
  const rows2 = decodeItemRows(r2.result.items);
  const g2 = rows2.filter((row) => row.role === 3);
  assert.equal(g2.length, 1, 'prefix 0 + appended ellipsis');
  assert.deepEqual(g2[0].rect, [10, 20, 10, 20]);
  assert.equal(g2[0].kind, 5);
  assert.equal(g2[0].textMeta, TEXT_META.ELLIPSIS);
  assertColor(g2[0].color, [0.2, 0.2, 0.2, 1], 'fallthrough glyph');
  assert.equal(rows2.filter((row) => row.role === 10).length, 0, 'no selection highlight');
  assertRanges(r2.result, [0, 1], 'fallthrough');
  assertBatches(r2.result, [[0, 1, 5, 3]], 'fallthrough');
  assertNoGradTable(r2.result, 'fallthrough');
});

test('s2c: ellipsis legacy UV proxy descriptor kernel plan', async () => {
  // No probe (provider returns null for the synthetic node): JS legacy proxy
  // picks the first glyph whose cell passes the edge; adapter stages that
  // glyph as the descriptor.
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const ell = b.addDescriptorRow(ellipsisDescriptorRow({
    rightEdge: 25,
    advance: 10,
    yRel: 0,
    w: 10,
    h: 20,
    uvs: [0, 0, 1, 1],
    textureRef: 3,
    color: [0.9, 0.8, 0.7, 1],
  }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 20, 20, 20],
    textContent: 'AB',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1], whiteSpace: 'nowrap' },
    layoutExtra: { ellipsis: true, contentW: 15, contentX: 10 },
    runs: [{
      text: 'AB',
      rect: [10, 20, 20, 20],
      ellipsisRef: ell,
      glyphs: [
        glyphSpec(10, 20, 10, 20),
        glyphSpec(20, 20, 10, 20, { color: [0.9, 0.8, 0.7, 1] }),
      ],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assert.equal(result.planVersion, 1);
  const rows = decodeItemRows(result.items);
  const matrices = decodeItemMatrixRows(result.itemMatrices);
  assert.equal(rows.length, 1, 'legacy proxy stages a single ellipsis glyph');
  assert.equal(rows[0].kind, 5);
  assert.equal(rows[0].role, 3);
  assertRect(rows[0].rect, [10, 20, 10, 20], 'legacy proxy glyph');
  assertColor(rows[0].color, [0.9, 0.8, 0.7, 1], 'legacy proxy color');
  assert.equal(rows[0].texOrAtlasPage, 3);
  assert.deepEqual(rows[0].glyphUvs, [0, 0, 1, 1]);
  assert.equal(rows[0].textMeta, TEXT_META.ELLIPSIS);
  assert.equal(rows[0].textMeta2, 0);
  assertIdentityMatrix(matrices[0], 'legacy proxy item');
  assertRanges(result, [0, 1], 'legacy proxy');
  assertBatches(result, [[0, 1, 5, 3]], 'legacy proxy');
  assertNoGradTable(result, 'legacy proxy');
});

test('s2c: text gradient fill linear/radial/repeating kernel plan', async () => {
  const linearStops = [
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ];
  const cases = [
    {
      name: 'linear',
      textGradient: { kind: 'linear', angle: 90, stops: linearStops },
      desc: { radial: false, repeating: false, angle: 90, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    },
    {
      name: 'radial',
      textGradient: { kind: 'radial', stops: linearStops },
      desc: { radial: true, repeating: false, angle: 0, stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]] },
    },
    {
      name: 'repeating',
      textGradient: {
        kind: 'linear',
        angle: 90,
        repeating: true,
        stops: [{ offset: 0, color: [1, 1, 1, 1] }, { offset: 0.5, color: [0, 0, 0, 1] }],
      },
      desc: {
        radial: false,
        repeating: true,
        angle: 90,
        stops: [[0, [1, 1, 1, 1]], [0.5, [0, 0, 0, 1]]],
      },
    },
  ];
  for (const c of cases) {
    const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
    const root = b.addElement({
      nodeId: 1,
      rect: [0, 0, 100, 20],
      style: { backgroundClip: 'text', textGradient: c.textGradient },
    });
    const grad = b.addDescriptorRow(textGradientDescriptorRow({
      ...c.desc,
      frame: [0, 0, 100, 20],
    }));
    const paint = b.addDescriptorRow(textPaintDescriptorRow({ gradientRef: grad }));
    b.addText({
      nodeId: 2,
      parent: root,
      rect: [10, 0, 70, 20],
      textContent: 'AB',
      style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1] },
      textPaintRef: paint,
      runs: [{
        text: 'AB',
        rect: [10, 0, 70, 20],
        glyphs: [glyphSpec(10, 0, 10, 20), glyphSpec(60, 0, 10, 20)],
      }],
    });
    const { result } = await runScene(b);
    assert.equal(result.status, STATUS_OK, c.name);
    const rows = decodeItemRows(result.items);
    const glyphRows = rows.filter((row) => row.role === 3);
    assert.equal(glyphRows.length, 2, `${c.name}: 2 glyphs`);
    assert.equal(result.instanceCount, 2, `${c.name}: one expanded instance per glyph`);
    assert.deepEqual(Array.from(result.itemInstanceRanges), [0, 1, 1, 1], `${c.name}: 1:1 ranges`);
    for (const row of glyphRows) {
      assert.notEqual(row.textMeta & TEXT_META.TEXT_GRADIENT, 0, `${c.name}: gradient flag`);
    }
    const inst = (i) => Array.from(result.instances.slice(i * 44, (i + 1) * 44));
    // abi-v7 glyph gradient fill: the packed geometry frame is the glyph rect
    // (posSize) per the kernel/JS plan-item contract; aRadius carries
    // [stopBase, stopCount, mode, 0], aColor the gradient geometry, aParams
    // the GLYPH_GRADIENT_FILL (256) + optional GRADIENT_REPEAT (8) bits.
    const expected = {
      linear: {
        // linear frame = glyph rect: cx = x + w/2 (15 / 65), cy = 10,
        // angle 90, len = |w sin90| + |h cos90| = 10.
        aColor: [[15, 10, 90, 10], [65, 10, 90, 10]],
        aRadius: [0, 2, 0, 0],
        flags: 256,
      },
      radial: {
        // farthest-corner ellipse on the 10x20 glyph rect: rx = 5*sqrt2,
        // ry = 10*sqrt2, centered at [x + 5, 10].
        aColor: [
          [15, 10, 7.071067810058594, 14.142135620117188],
          [65, 10, 7.071067810058594, 14.142135620117188],
        ],
        aRadius: [0, 2, 1, 0],
        flags: 256,
      },
      repeating: {
        aColor: [[15, 10, 90, 10], [65, 10, 90, 10]],
        aRadius: [0, 2, 0, 0],
        flags: 264,
      },
    }[c.name];
    for (let i = 0; i < 2; i += 1) {
      const row = inst(i);
      assert.deepEqual(row.slice(0, 4), [i === 0 ? 10 : 60, 0, 10, 20], `${c.name}: glyph ${i} rect`);
      assert.deepEqual(row.slice(12, 16), expected.aRadius, `${c.name}: glyph ${i} gradient radius slots`);
      assert.deepEqual(row.slice(16, 20), expected.aColor[i], `${c.name}: glyph ${i} gradient geometry`);
      assert.equal(row[20], 5, `${c.name}: glyph ${i} kind`);
      assert.equal(row[21], 3, `${c.name}: glyph ${i} texture page`);
      assert.equal(row[23], expected.flags, `${c.name}: glyph ${i} flags`);
      assert.deepEqual(row.slice(36, 40), [0, 0, 1, 1], `${c.name}: glyph ${i} UVs`);
    }
    // Gradient table holds the two text-gradient stops (alpha 1); width 16
    // texels, 2 used texels per stop.
    assert.equal(result.gradTable.present, true, `${c.name}: grad table present`);
    assert.equal(result.gradTable.width, 16, `${c.name}: grad table width`);
    assert.equal(result.gradTable.stopCount, 2, `${c.name}: grad table stopCount`);
    assert.equal(result.gradTable.usedTexels, 4, `${c.name}: grad table usedTexels`);
    assert.equal(result.gradTable.len, 64, `${c.name}: grad table len`);
    const expectedStops = c.name === 'repeating'
      ? [1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 1, 0.5, 0, 0, 0]
      : [1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0];
    assert.deepEqual(Array.from(result.gradTable.data.slice(0, 16)), expectedStops, `${c.name}: grad table stops`);
    assert.equal(result.batchCount, 1, `${c.name}: one merged glyph batch`);
    assert.deepEqual(Array.from(result.batches), [0, 2, 5, 3, 1, 0, 0, 352], `${c.name}: batch row`);
  }
});

test('s2c: selection foreground overrides sampled gradient fill kernel plan', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 100, 20],
    style: {
      backgroundClip: 'text',
      textGradient: {
        kind: 'linear',
        angle: 90,
        stops: [{ offset: 0, color: [1, 0, 0, 1] }, { offset: 1, color: [0, 0, 1, 1] }],
      },
    },
  });
  const sel = b.addDescriptorRow(selectionDescriptorRow({
    backgroundColor: [0, 1, 0, 0.25],
    color: [1, 0, 1, 1],
  }));
  const grad = b.addDescriptorRow(textGradientDescriptorRow({
    radial: false,
    repeating: false,
    angle: 90,
    frame: [0, 0, 100, 20],
    stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  }));
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ selectionRef: sel, gradientRef: grad }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 0, 10, 20],
    textContent: 'A',
    style: {
      fontSize: 16,
      color: [0.2, 0.2, 0.2, 1],
      selectionStyle: { backgroundColor: [0, 1, 0, 0.25], color: [1, 0, 1, 1] },
    },
    textPaintRef: paint,
    runs: [{
      text: 'A',
      rect: [10, 0, 10, 20],
      glyphs: [glyphSpec(10, 0, 10, 20, { selected: true })],
    }],
  });
  const { result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2, 'selection highlight box + glyph');
  assert.equal(rows[0].role, 10);
  assert.deepEqual(rows[0].rect, [10, 0, 10, 20]);
  assert.deepEqual(rows[0].color, [0, 1, 0, 0.25]);
  assert.equal(rows[0].textMeta, TEXT_META.SELECTION);
  const glyph = rows.find((row) => row.role === 3);
  assert.equal(glyph.textMeta, TEXT_META.SELECTED | TEXT_META.TEXT_GRADIENT);
  // Selection foreground color overrides the sampled gradient fill color.
  assert.deepEqual(glyph.color, [1, 0, 1, 1]);
  // Both items are 1:1 instances: selection BOX (kind 1, page 0) then GLYPH
  // (kind 5, page 3) with the gradient-fill slots.
  assert.equal(result.instanceCount, 2);
  assert.deepEqual(Array.from(result.itemInstanceRanges), [0, 1, 1, 1]);
  const inst = (i) => Array.from(result.instances.slice(i * 44, (i + 1) * 44));
  const box = inst(0);
  assert.deepEqual(box.slice(0, 4), [10, 0, 10, 20]);
  assert.deepEqual(box.slice(16, 20), [0, 1, 0, 0.25]);
  assert.deepEqual(box.slice(20, 24), [1, 0, -1, 0], 'selection BOX params: kind 1, page 0, aux -1, flags 0');
  assert.deepEqual(box.slice(36, 40), [0, 0, 1, 1]);
  const g = inst(1);
  assert.deepEqual(g.slice(0, 4), [10, 0, 10, 20]);
  assert.deepEqual(g.slice(12, 16), [0, 2, 0, 0], 'aRadius = [stopBase 0, stopCount 2, linear mode 0, 0]');
  assert.deepEqual(g.slice(16, 20), [15, 10, 90, 10], 'linear geometry frame = glyph rect [10,0,10,20]');
  assert.deepEqual(g.slice(20, 24), [5, 3, -1, 256], 'GLYPH on page 3 with GLYPH_GRADIENT_FILL');
  assert.deepEqual(g.slice(36, 40), [0, 0, 1, 1]);
  assert.equal(result.batchCount, 2);
  assert.deepEqual(Array.from(result.batches), [
    0, 1, 1, 0, 0, 0, 0, 176,
    1, 1, 5, 3, 1, 0, 176, 176,
  ]);
  assert.equal(result.gradTable.present, true);
  assert.equal(result.gradTable.stopCount, 2);
  assert.deepEqual(Array.from(result.gradTable.data.slice(0, 16)), [
    1, 0, 0, 1, 0, 0, 0, 0,
    0, 0, 1, 1, 1, 0, 0, 0,
  ]);
});

test('s2c: kernel fails closed with feature 29 for >22 gradient stops and typed protocol errors', async () => {
  const kernel = await kernelPromise;
  // >22 stops: descriptor stopCount 23 -> status 3 feature 29 node 2.
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 100, 20], style: {} });
  const badGrad = textGradientDescriptorRow({
    frame: [0, 0, 100, 20],
    stops: [[0, [1, 0, 0, 1]], [1, [0, 0, 1, 1]]],
  });
  badGrad[12] = 23;
  const grad = b.addDescriptorRow(badGrad);
  const paint = b.addDescriptorRow(textPaintDescriptorRow({ gradientRef: grad }));
  b.addText({
    nodeId: 2,
    parent: root,
    rect: [10, 0, 10, 20],
    textContent: 'A',
    style: { fontSize: 16, color: [0.2, 0.2, 0.2, 1] },
    textPaintRef: paint,
    runs: [{ text: 'A', rect: [10, 0, 10, 20], glyphs: [glyphSpec(10, 0, 10, 20)] }],
  });
  const scene = b.buildJsScene();
  const result = runKernelScene(kernel, scene);
  assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(result.unsupportedFeature, 29);
  assert.equal(result.unsupportedNode, 2);
  assert.equal(result.itemCount, 0);

  // Protocol negatives: text-node-flags-invalid, text-meta-ref-out-of-range,
  // run-meta-reserved-nonzero, ellipsis-run-rect-missing.
  const b2 = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root2 = b2.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  b2.addText({
    nodeId: 2,
    parent: root2,
    rect: [10, 10, 10, 20],
    textContent: 'A',
    style: { fontSize: 16 },
    runs: [{ text: 'A', rect: [10, 10, 10, 20], glyphs: [glyphSpec(10, 10, 10, 20)] }],
  });
  const scene2 = b2.buildJsScene();
  const nodeOff = NODE_STRIDE_U32;
  scene2.tables.nodes[nodeOff + 7] = 1 | 2;
  const r2 = runKernelScene(kernel, scene2);
  assert.equal(r2.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r2.protocolError, 'text-node-flags-invalid');

  const b3 = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root3 = b3.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  const ell = b3.addDescriptorRow(ellipsisDescriptorRow({ rightEdge: 35, advance: 10 }));
  b3.addText({
    nodeId: 2,
    parent: root3,
    rect: [10, 10, 10, 20],
    textContent: 'A',
    style: { fontSize: 16 },
    runs: [{ text: 'A', rect: [10, 10, 10, 20], ellipsisRef: ell, glyphs: [glyphSpec(10, 10, 10, 20)] }],
  });
  const scene3 = b3.buildJsScene();
  // Clear the run rect flag (bit 2 of run word 6).
  scene3.tables.runs[6] &= ~4;
  const r3 = runKernelScene(kernel, scene3);
  assert.equal(r3.status, STATUS_PROTOCOL_ERROR);
  assert.equal(r3.protocolError, 'ellipsis-run-rect-missing');
});
