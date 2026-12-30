// M268 S2c: text decoration / selection / ellipsis / text-gradient kernel
// parity against the JS render-plan oracle and fail-closed negatives.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ITEM_OFF,
  NODE_STRIDE_U32,
  SceneBuilder,
  TEXT_META,
  assertParity,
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

test('s2c: text decoration solid underline parity vs JS oracle', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'decoration solid underline');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 3);
  assert.equal(rows[2].role, 9);
  assert.equal(rows[2].textMeta, TEXT_META.DECORATION | (1 << TEXT_META.DECO_LINE_SHIFT));
  assert.equal(rows[2].textMeta2, 0);
  assert.deepEqual(rows[2].rect, [10, 28, 30, 2]);
});

test('s2c: decoration styles and lines parity vs JS oracle', async () => {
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
      const { scene, result } = await runScene(b);
      assert.equal(result.status, STATUS_OK, `${lineName}/${styleName}`);
      assertParity(scene, result, `decoration ${lineName}/${styleName}`);
      const rows = decodeItemRows(result.items);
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
    }
  }
});

test('s2c: decoration auto thickness, offset, explicit color and opacity parity', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'decoration opacity/offset');
  const rows = decodeItemRows(result.items);
  const decoRows = rows.filter((row) => row.role === 9);
  assert.equal(decoRows.length, 4, 'underline + overline dashed bars (2 dashes each)');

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
  assertParity(r2.scene, r2.result, 'decoration auto thickness');
});

test('s2c: selection highlights + declared record parity vs JS oracle', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'selection declared record');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 6, '2 merged highlight segments + 4 glyphs');
  assert.equal(rows[0].role, 10);
  assert.equal(rows[0].textMeta, TEXT_META.SELECTION);
  assert.deepEqual(rows[0].rect, [10, 10, 20, 20]);
  assert.deepEqual(rows[1].rect, [40, 10, 10, 20]);
  assert.equal(rows[2].textMeta, TEXT_META.SELECTED);
  assert.equal(rows[5].textMeta, TEXT_META.SELECTED);
  assert.equal(rows[4].textMeta, 0);
});

test('s2c: selection default platform record parity vs JS oracle', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'selection default record');
  const rows = decodeItemRows(result.items);
  assert.equal(rows[0].role, 10);
  assert.deepEqual(rows[0].color.map((v) => Math.fround(v)), [0.2, 0.45, 0.85, 0.45].map((v) => Math.fround(v)));
});

test('s2c: ellipsis probe-descriptor truncation parity vs JS oracle', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'ellipsis probe truncation');
  const rows = decodeItemRows(result.items);
  const glyphRows = rows.filter((row) => row.role === 3);
  assert.equal(glyphRows.length, 3, '2 prefix glyphs + appended ellipsis');
  assert.deepEqual(glyphRows[2].rect, [30, 22, 8, 12]);
  assert.equal(glyphRows[2].textMeta, TEXT_META.ELLIPSIS);
  assert.equal(glyphRows[0].textMeta, TEXT_META.SELECTED | TEXT_META.ELLIPSIS);
  for (const row of glyphRows) {
    assert.notEqual(row.textMeta & TEXT_META.ELLIPSIS, 0, 'truncated run marks every glyph');
  }
  const selRows = rows.filter((row) => row.role === 10);
  assert.equal(selRows.length, 1, 'only prefix glyph 0 selected');
  assert.deepEqual(selRows[0].rect, [10, 20, 10, 20]);
});

test('s2c: ellipsis already-present keep-run and fallthrough parity vs JS oracle', async () => {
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
  assertParity(r1.scene, r1.result, 'ellipsis already-present keep-run');
  const rows1 = decodeItemRows(r1.result.items);
  assert.equal(rows1.filter((row) => row.role === 3).length, 2, 'keep-run appends nothing');
  assert.ok(rows1.filter((row) => row.role === 3).every((row) => (row.textMeta & TEXT_META.ELLIPSIS) !== 0));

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
  assertParity(r2.scene, r2.result, 'ellipsis already-present fallthrough');
  const rows2 = decodeItemRows(r2.result.items);
  const g2 = rows2.filter((row) => row.role === 3);
  assert.equal(g2.length, 1, 'prefix 0 + appended ellipsis');
  assert.deepEqual(g2[0].rect, [10, 20, 10, 20]);
});

test('s2c: ellipsis legacy UV proxy descriptor parity vs JS oracle', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'ellipsis legacy proxy');
});

test('s2c: text gradient fill linear/radial/repeating parity vs JS oracle', async () => {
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
    const { scene, result } = await runScene(b);
    assert.equal(result.status, STATUS_OK, c.name);
    assertParity(scene, result, `text gradient ${c.name}`);
    const rows = decodeItemRows(result.items);
    const glyphRows = rows.filter((row) => row.role === 3);
    assert.equal(glyphRows.length, 2, `${c.name}: 2 glyphs`);
    for (const row of glyphRows) {
      assert.notEqual(row.textMeta & TEXT_META.TEXT_GRADIENT, 0, `${c.name}: gradient flag`);
    }
  }
});

test('s2c: selection foreground overrides sampled gradient fill parity', async () => {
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
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'selection fg over gradient');
  const rows = decodeItemRows(result.items);
  const glyph = rows.find((row) => row.role === 3);
  assert.equal(glyph.textMeta, TEXT_META.SELECTED | TEXT_META.TEXT_GRADIENT);
  assert.deepEqual(glyph.color, [1, 0, 1, 1]);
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
