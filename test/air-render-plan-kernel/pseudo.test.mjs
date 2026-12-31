import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ITEM_OFF,
  ITEM_STRIDE_FLOATS,
  NODE_STRIDE_U32,
  STYLE_STRIDE_U32,
  SceneBuilder,
  assertParity,
  decodeItemRows,
  f32Bits,
  fround,
  loadKernel,
  runKernelScene,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const STATUS_OK = 0;
const STATUS_PROTOCOL_ERROR = 2;
const STATUS_UNSUPPORTED_FEATURE = 3;

const PSEUDO_FLAG_DECORATION = 32;
const PSEUDO_FLAG_SELECTION = 64;
const PSEUDO_FLAG_TEXT_GRADIENT = 128;

async function runScene(builder) {
  const kernel = await kernelPromise;
  const scene = builder.buildJsScene();
  const result = runKernelScene(kernel, scene);
  return { kernel, scene, result };
}

test('pseudo: before/after paint order, box paint and opacity parity vs JS oracle', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 2, scrollX: 5, scrollY: 3 });
  const root = b.addElement({
    nodeId: 1,
    rect: [0, 0, 200, 100],
    style: { bgColor: [0.1, 0.1, 0.1, 1] },
  });
  const child = b.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 50, 20],
    style: { bgColor: [0, 1, 0, 1] },
  });
  const before = b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::before',
    rect: [2, 2, 30, 10],
    style: { bgColor: [1, 0, 0, 1], opacity: 0.5 },
  });
  const after = b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::after',
    rect: [40, 40, 30, 10],
    style: { bgColor: [0, 0, 1, 1] },
  });
  assert.ok(before !== child && after !== child);
  const { kernel, scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  assertParity(scene, result, 'pseudo ordering');
  const rows = decodeItemRows(result.items);
  assert.deepEqual(
    rows.map((row) => [row.role, row.pseudo, row.placeholder]),
    [
      [1, 0, 0], // root
      [1, 1, 0], // ::before first
      [1, 0, 0], // real child
      [1, 2, 0], // ::after last
    ],
  );
  // Pseudo opacity = origin opacity * pseudo opacity; origin node id carried.
  assert.equal(rows[1].opacity, 0.5);
  assert.equal(rows[1].nodeId, 1);
  assert.equal(rows[3].nodeId, 1);
  assert.equal(rows[1].color[3], 0.5);
  void kernel;
});

test('pseudo: z-index ordering with generated before/after children matches JS oracle', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 200, 100], style: {} });
  b.addElement({
    nodeId: 2,
    parent: root,
    rect: [10, 10, 50, 20],
    style: { bgColor: [0, 1, 0, 1] },
  });
  b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::before',
    rect: [2, 2, 30, 10],
    style: { bgColor: [1, 0, 0, 1], zIndex: 2 },
  });
  b.addPseudo({
    nodeId: 1,
    parent: root,
    pseudo: '::after',
    rect: [40, 40, 30, 10],
    style: { bgColor: [0, 0, 1, 1], zIndex: -1 },
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo z-index');
  const rows = decodeItemRows(result.items);
  assert.deepEqual(rows.map((row) => row.pseudo), [2, 0, 1]);
});

test('pseudo: placeholder content box, radius and color parity vs JS oracle', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1, scrollX: 0, scrollY: 0 });
  const root = b.addElement({ nodeId: 7, rect: [0, 0, 200, 100], style: {} });
  b.addPseudo({
    nodeId: 7,
    parent: root,
    pseudo: '::before',
    rect: [10, 20, 100, 50],
    content: 'label',
    style: {
      borderWidths: [2, 2, 2, 2],
      borderStyle: 'none',
      borderColor: [0, 0, 0, 0],
      paddingWidths: [3, 4, 5, 6],
      color: [0.2, 0.3, 0.4, 1],
      radius: [6, 6, 6, 6],
      opacity: 0.5,
    },
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo placeholder');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 8);
  assert.equal(rows[0].pseudo, 1);
  assert.equal(rows[0].placeholder, 1);
  assert.deepEqual(rows[0].rect, [18, 25, 86, 38]);
  assert.deepEqual(rows[0].radius, [6, 6, 6, 6]);
  assert.equal(rows[0].color[3], 0.5);
  assert.equal(rows[0].borderWidth, 0);
  assert.equal(rows[0].auxHandle, -1);
});

test('pseudo: placeholder content string forms and empty/keyword content parity', async () => {
  const b = new SceneBuilder({ width: 200, height: 100, dpr: 1 });
  const root = b.addElement({ nodeId: 3, rect: [0, 0, 200, 100], style: {} });
  // CSS string literal sequence decodes to non-empty text; counter()/attr()
  // keywords and 'none' produce no text (no placeholder for 'none').
  b.addPseudo({
    nodeId: 3,
    parent: root,
    pseudo: '::before',
    rect: [0, 0, 40, 10],
    content: '"a""b"',
    style: { color: [1, 1, 1, 1] },
  });
  b.addPseudo({
    nodeId: 3,
    parent: root,
    pseudo: '::after',
    rect: [50, 0, 40, 10],
    content: '"counter(x)"',
    style: { color: [1, 1, 1, 1] },
  });
  // display:none pseudo with content paints nothing (and skips flags).
  b.addPseudo({
    nodeId: 3,
    parent: root,
    pseudo: '::after',
    rect: [100, 0, 40, 10],
    content: 'hidden',
    style: { display: 'none', color: [1, 1, 1, 1] },
    flags: PSEUDO_FLAG_DECORATION | PSEUDO_FLAG_SELECTION,
  });
  // Empty / keyword content emits no placeholder.
  b.addPseudo({
    nodeId: 3,
    parent: root,
    pseudo: '::after',
    rect: [140, 0, 40, 10],
    content: 'none',
    style: { color: [1, 1, 1, 1] },
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo content strings');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.role, row.placeholder, row.pseudo]), [
    [8, 1, 1],
    [8, 1, 2],
  ]);
});

test('pseudo: origin opacity accumulation, display:none and fallback layout box parity', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({
    nodeId: 4,
    rect: [0, 0, 200, 100],
    style: { bgColor: [0.2, 0.2, 0.2, 1], opacity: 0.5 },
  });
  // ::before with no layoutBox falls back to the origin layout rect.
  b.addPseudo({
    nodeId: 4,
    parent: root,
    pseudo: '::before',
    rect: null,
    content: 'x',
    style: { color: [1, 0, 0, 1], paddingWidths: [2, 2, 2, 2], opacity: 0.5 },
  });
  // Zero-size layout box paints nothing.
  b.addPseudo({
    nodeId: 4,
    parent: root,
    pseudo: '::after',
    rect: [10, 10, 0, 10],
    content: 'zero',
    style: { bgColor: [0, 0, 1, 1], color: [0, 0, 1, 1] },
  });
  // display:none origin skips its pseudo-elements entirely.
  const hidden = b.addElement({
    nodeId: 5,
    parent: root,
    rect: [10, 10, 40, 20],
    style: { display: 'none', bgColor: [0, 1, 0, 1] },
  });
  b.addPseudo({
    nodeId: 5,
    parent: hidden,
    pseudo: '::before',
    rect: [10, 10, 40, 20],
    style: { bgColor: [0, 1, 0, 1] },
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo opacity/fallback');
  const rows = decodeItemRows(result.items);
  // root box + ::before placeholder only.
  assert.deepEqual(rows.map((row) => [row.role, row.pseudo, row.placeholder]), [
    [1, 0, 0],
    [8, 1, 1],
  ]);
  // Placeholder content rect = origin rect [0,0,200,100] inset by padding 2;
  // opacity = origin 0.5 * pseudo 0.5 = 0.25.
  assert.deepEqual(rows[1].rect, [2, 2, 196, 96]);
  assert.equal(rows[1].opacity, 0.25);
  assert.equal(rows[1].color[3], 0.25);
});

test('pseudo: content glyph runs with transform, stroke and pseudo matrix parity', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 2, scrollX: 0, scrollY: 0 });
  const root = b.addElement({ nodeId: 6, rect: [0, 0, 200, 100], style: {} });
  const handle = b.addTransform({
    matrix: [1, 0, 0, 1, 5, 0],
    pctW: [10, 0],
    pctH: [0, 0],
    origin: 'center',
  });
  b.addPseudo({
    nodeId: 6,
    parent: root,
    pseudo: '::after',
    rect: [10, 10, 80, 20],
    content: 'AB',
    style: {
      color: [0.25, 0.5, 0.75, 1],
      transformRef: handle,
      transformOrigin: 'center',
      opacity: 0.8,
    },
    runs: [
      {
        rect: [10, 10, 80, 20],
        color: [1, 1, 1, 1],
        glyphs: [
          { rect: [12, 12, 8, 12], uvs: [0, 0, 0.5, 1], textureRef: 1 },
          {
            rect: [20, 12, 8, 12],
            uvs: [0.5, 0, 1, 1],
            color: [1, 0.5, 0.25, 1],
            stroke: { width: 1, color: [0, 0, 0, 1] },
          },
        ],
      },
    ],
  });
  const { scene, result } = await runScene(b);
  assert.equal(result.status, STATUS_OK);
  void scene;
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.kind, row.role, row.pseudo, row.placeholder]), [
    [5, 3, 2, 0],
    [5, 3, 2, 0],
  ]);
  assert.equal(rows[0].nodeId, 6);
  assert.equal(rows[0].opacity, fround(0.8));
  assert.equal(rows[0].color[3], fround(0.8));
  assert.deepEqual(rows[1].color, [1, 0.5, 0.25, fround(0.8)]);
  assert.deepEqual(rows[1].textStroke, { width: 1, color: [0, 0, 0, fround(0.8)] });
  // Pseudo local matrix carries the resolved tx (5 + 10% of 80 = 13) and
  // GLYPH items keep zero origin slots.
  assert.deepEqual(Array.from(result.itemMatrices.slice(0, 8)), [1, 0, 0, 1, 13, 0, 0, 0]);
  assert.deepEqual(Array.from(result.itemMatrices.slice(8, 16)), [1, 0, 0, 1, 13, 0, 0, 0]);

  // abi-v7 glyph stroke split: the stroked glyph (visible fill + paintable
  // stroke) expands to [hollow stroke copy, fill]; the unstroked glyph stays
  // 1:1, so 2 items produce 3 instances with contiguous ranges.
  assert.equal(result.instanceCount, 3);
  assert.deepEqual(Array.from(result.itemInstanceRanges), [0, 1, 1, 2]);
  const inst = (i) => Array.from(result.instances.slice(i * 44, (i + 1) * 44));
  const i0 = inst(0);
  assert.deepEqual(i0.slice(0, 4), [12, 12, 8, 12]);
  assert.deepEqual(i0.slice(4, 12), [1, 0, 0, 1, 13, 0, 0, 0]);
  assert.deepEqual(i0.slice(16, 20), [1, 1, 1, fround(0.8)]);
  assert.equal(i0[20], 5);
  assert.equal(i0[21], 1);
  assert.equal(i0[23], 0, 'unstroked glyph has no flags');
  assert.deepEqual(i0.slice(36, 40), [0, 0, 0.5, 1]);
  const hollow = inst(1);
  assert.deepEqual(hollow.slice(0, 4), [20, 12, 8, 12]);
  assert.deepEqual(hollow.slice(4, 12), [1, 0, 0, 1, 13, 0, 0, 0]);
  assert.deepEqual(hollow.slice(16, 20), [0, 0, 0, 0], 'hollow copy clears the fill color');
  assert.equal(hollow[20], 5);
  assert.equal(hollow[21], 0);
  assert.equal(hollow[23], 64, 'hollow copy carries GLYPH_STROKE');
  assert.deepEqual(hollow.slice(24, 28), [1, 1, 0, 0], 'stroke width + sdfRadius 1.0');
  assert.deepEqual(hollow.slice(28, 32), [0, 0, 0, fround(0.8)], 'stroke color');
  assert.deepEqual(hollow.slice(36, 40), [0.5, 0, 1, 1]);
  const fill = inst(2);
  assert.deepEqual(fill.slice(0, 4), [20, 12, 8, 12]);
  assert.deepEqual(fill.slice(16, 20), [1, 0.5, 0.25, fround(0.8)]);
  assert.equal(fill[23], 64);
  assert.deepEqual(fill.slice(24, 28), [1, 1, 0, 0]);
  assert.deepEqual(fill.slice(28, 32), [0, 0, 0, fround(0.8)]);
  assert.deepEqual(fill.slice(36, 40), [0.5, 0, 1, 1]);
  // Batches group by texture page over the expanded stream: glyph 0 on page 1,
  // the two stroked instances on page 0.
  assert.equal(result.batchCount, 2);
  const batchRows = [];
  for (let i = 0; i < result.batchCount; i += 1) {
    batchRows.push(Array.from(result.batches.slice(i * 8, (i + 1) * 8)));
  }
  assert.deepEqual(
    batchRows,
    [
      [0, 1, 5, 1, 0, 0, 0, 176],
      [1, 2, 5, 0, 0, 0, 176, 352],
    ],
  );
});

test('pseudo: all glyphs clipped emits no placeholder; zero-glyph runs emit placeholder parity', async () => {
  const b = new SceneBuilder({ width: 100, height: 100, dpr: 1 });
  const root = b.addElement({
    nodeId: 11,
    rect: [0, 0, 10, 10],
    style: { overflow: 'hidden' },
  });
  b.addPseudo({
    nodeId: 11,
    parent: root,
    pseudo: '::before',
    rect: [0, 0, 10, 10],
    content: 'x',
    style: { color: [1, 1, 1, 1] },
    runs: [
      {
        rect: [100, 100, 20, 20],
        glyphs: [{ rect: [100, 100, 20, 20], uvs: [0, 0, 1, 1], textureRef: 1 }],
      },
    ],
  });
  b.addPseudo({
    nodeId: 11,
    parent: root,
    pseudo: '::after',
    rect: [0, 0, 10, 10],
    content: 'label',
    style: { color: [0.5, 0.5, 0.5, 1] },
    runs: [{ rect: [0, 0, 10, 10], glyphs: [] }],
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo clipped/zero glyphs');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, 8);
  assert.equal(rows[0].placeholder, 1);
  assert.equal(rows[0].pseudo, 2);
});

test('pseudo: extra descriptor clip intersects origin clip parity vs JS oracle', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({
    nodeId: 12,
    rect: [0, 0, 100, 100],
    style: { overflow: 'hidden' },
  });
  b.addPseudo({
    nodeId: 12,
    parent: root,
    pseudo: '::before',
    rect: [-10, -10, 120, 120],
    style: { bgColor: [1, 0, 0, 1] },
    extraClip: [0, 0, 50, 50],
  });
  // ::after placeholder culled by its extra clip.
  b.addPseudo({
    nodeId: 12,
    parent: root,
    pseudo: '::after',
    rect: [0, 0, 20, 20],
    content: 'culled',
    style: { color: [1, 1, 1, 1] },
    extraClip: [200, 200, 10, 10],
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo extra clip');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].pseudo, 1);
  assert.deepEqual(rows[0].rect, [-10, -10, 120, 120]);
  assert.deepEqual(rows[0].clipRect, [0, 0, 50, 50]);
});

test('pseudo: transform baked shift ignored and origin resolved against pseudo box parity', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 13, rect: [0, 0, 200, 100], style: {} });
  const handle = b.addTransform({
    matrix: [1, 0, 0, 1, 10, 0],
    pctW: [10, 0],
    pctH: [0, 0],
    origin: 'right 50%',
    bakedShift: [10, 0],
  });
  b.addPseudo({
    nodeId: 13,
    parent: root,
    pseudo: '::before',
    rect: [10, 10, 80, 20],
    style: { bgColor: [1, 0, 0, 1], transformRef: handle, transformOrigin: 'right 50%' },
  });
  // Placeholder with the same transform resolves its origin against the content box.
  b.addPseudo({
    nodeId: 13,
    parent: root,
    pseudo: '::after',
    rect: [120, 10, 80, 20],
    content: 'p',
    style: {
      color: [1, 1, 1, 1],
      paddingWidths: [5, 5, 5, 5],
      transformRef: handle,
      transformOrigin: 'right 50%',
    },
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo baked shift/origin');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 2);
  // Box rect is not shifted by the baked translation; matrix tx = 10 + 10% * 80 = 18.
  assert.deepEqual(rows[0].rect, [10, 10, 80, 20]);
  assert.deepEqual(Array.from(result.itemMatrices.slice(0, 8)), [1, 0, 0, 1, 18, 0, 80, 10]);
  // Placeholder rect = content box [125, 15, 70, 10]; origin right/center of the
  // content box = [70, 5].
  assert.equal(rows[1].role, 8);
  assert.deepEqual(rows[1].rect, [125, 15, 70, 10]);
  assert.deepEqual(Array.from(result.itemMatrices.slice(8, 16)), [1, 0, 0, 1, 18, 0, 70, 5]);
});

test('pseudo: legacy gradient box paint parity vs JS oracle', async () => {
  const b = new SceneBuilder({ width: 300, height: 200, dpr: 1 });
  const root = b.addElement({ nodeId: 14, rect: [0, 0, 200, 100], style: {} });
  const grad = b.addGradient({
    kind: 'linear',
    angle: 90,
    stops: [
      [0, [1, 0, 0, 1]],
      [1, [0, 0, 1, 1]],
    ],
  });
  b.addPseudo({
    nodeId: 14,
    parent: root,
    pseudo: '::before',
    rect: [10, 10, 80, 20],
    style: { gradRef: grad },
  });
  const { scene, result } = await runScene(b);
  assertParity(scene, result, 'pseudo gradient');
  const rows = decodeItemRows(result.items);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 2);
  assert.equal(rows[0].role, 4);
  assert.equal(rows[0].pseudo, 1);
  assert.equal(rows[0].auxHandle, 0);
});

test('pseudo: unsupported subcases fail closed with typed feature codes and cleared outputs', async () => {
  const kernel = await kernelPromise;
  const runWithFlags = (flags) => {
    const b = new SceneBuilder({ width: 100, height: 100, dpr: 1 });
    const root = b.addElement({ nodeId: 21, rect: [0, 0, 100, 100], style: {} });
    b.addPseudo({
      nodeId: 21,
      parent: root,
      pseudo: '::before',
      rect: [0, 0, 40, 10],
      content: 'x',
      style: { bgColor: [1, 0, 0, 1], color: [1, 1, 1, 1] },
      flags,
    });
    const scene = b.buildJsScene();
    return runKernelScene(kernel, scene);
  };
  for (const [flags, feature] of [
    [PSEUDO_FLAG_DECORATION, 25],
    [PSEUDO_FLAG_SELECTION, 26],
    [PSEUDO_FLAG_TEXT_GRADIENT, 27],
  ]) {
    const result = runWithFlags(flags);
    assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE, `flags ${flags}: status`);
    assert.equal(result.unsupportedFeature, feature, `flags ${flags}: feature`);
    assert.equal(result.unsupportedNode, 21, `flags ${flags}: node`);
    assert.equal(result.itemCount, 0);
    assert.equal(result.instanceCount, 0);
    assert.equal(result.batchCount, 0);
    assert.equal(result.planVersion, 0);
  }

  // Non-px padding unit on the pseudo style row fails closed with feature 28
  // when the content box is needed (placeholder path).
  const b = new SceneBuilder({ width: 100, height: 100, dpr: 1 });
  const root = b.addElement({ nodeId: 22, rect: [0, 0, 100, 100], style: {} });
  const pseudo = b.addPseudo({
    nodeId: 22,
    parent: root,
    pseudo: '::before',
    rect: [0, 0, 40, 10],
    content: 'x',
    style: { color: [1, 1, 1, 1] },
  });
  const scene = b.buildJsScene();
  const tables = { ...scene.tables, styles: Uint32Array.from(scene.tables.styles) };
  const styleRow = b.nodes[pseudo].styleRow;
  tables.styles[styleRow * STYLE_STRIDE_U32 + 27] = 2; // percent padding unit
  tables.styles[styleRow * STYLE_STRIDE_U32 + 28] = f32Bits(10);
  const result = runKernelScene(kernel, { ...scene, tables });
  assert.equal(result.status, STATUS_UNSUPPORTED_FEATURE);
  assert.equal(result.unsupportedFeature, 28);
  assert.equal(result.unsupportedNode, 22);
  assert.equal(result.itemCount, 0);
});

test('pseudo: protocol negatives fail closed with stable codes', async () => {
  const kernel = await kernelPromise;
  const baseScene = (pseudo, extra = {}) => {
    const b = new SceneBuilder({ width: 100, height: 100, dpr: 1 });
    const root = b.addElement({ nodeId: 31, rect: [0, 0, 100, 100], style: {} });
    if (extra.withChild) {
      b.addElement({ nodeId: 32, parent: root, rect: [0, 0, 10, 10], style: { bgColor: [0, 1, 0, 1] } });
    }
    const pseudoIndex = b.addPseudo({
      nodeId: 31,
      parent: root,
      pseudo,
      rect: [0, 0, 20, 20],
      style: { bgColor: [1, 0, 0, 1] },
    });
    const scene = b.buildJsScene();
    return { b, scene, pseudoIndex };
  };

  // Pseudo code bits cleared -> pseudo-code-invalid.
  {
    const { scene, pseudoIndex } = baseScene('::before');
    const tables = { ...scene.tables, nodes: Uint32Array.from(scene.tables.nodes) };
    const base = pseudoIndex * NODE_STRIDE_U32;
    tables.nodes[base + 7] &= ~(0b11 << 1);
    const result = runKernelScene(kernel, { ...scene, tables });
    assert.equal(result.status, STATUS_PROTOCOL_ERROR);
    assert.equal(result.protocolError, 'pseudo-code-invalid');
    assert.equal(result.itemCount, 0);
  }
  // Pseudo not listed in the origin children CSR -> pseudo-not-in-origin-children.
  {
    const { scene } = baseScene('::before');
    const tables = { ...scene.tables, nodes: Uint32Array.from(scene.tables.nodes) };
    tables.nodes[2] = 0; // root child_count = 0
    const result = runKernelScene(kernel, { ...scene, tables });
    assert.equal(result.status, STATUS_PROTOCOL_ERROR);
    assert.equal(result.protocolError, 'pseudo-not-in-origin-children');
  }
  // Origin node id mismatch -> pseudo-origin-node-id-mismatch.
  {
    const { scene, pseudoIndex } = baseScene('::before');
    const tables = { ...scene.tables, nodes: Uint32Array.from(scene.tables.nodes) };
    tables.nodes[pseudoIndex * NODE_STRIDE_U32 + 3] = 999;
    const result = runKernelScene(kernel, { ...scene, tables });
    assert.equal(result.status, STATUS_PROTOCOL_ERROR);
    assert.equal(result.protocolError, 'pseudo-origin-node-id-mismatch');
  }
  // ::after listed before a real child -> pseudo-child-order-invalid.
  {
    const { scene } = baseScene('::after', { withChild: true });
    const tables = { ...scene.tables, children: Uint32Array.from(scene.tables.children) };
    assert.equal(tables.children.length, 2); // [child, pseudo] is the valid order
    const tmp = tables.children[0];
    tables.children[0] = tables.children[1];
    tables.children[1] = tmp;
    const result = runKernelScene(kernel, { ...scene, tables });
    assert.equal(result.status, STATUS_PROTOCOL_ERROR);
    assert.equal(result.protocolError, 'pseudo-child-order-invalid');
  }
});

