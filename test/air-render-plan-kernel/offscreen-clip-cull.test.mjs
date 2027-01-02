// M917: zero-area intersected clip rects (width <= 0 or height <= 0) are
// genuinely empty and must cull offscreen text runs / glyphs instead of
// letting the whole run through. Visible and partially visible text stays.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  GLYPH_STRIDE_U32,
  SceneBuilder,
  decodeItemRows,
  loadKernel,
  runKernelScene,
} from './helpers.mjs';

const kernelPromise = loadKernel();

const ROLE_GLYPH = 3;
const KIND_GLYPH = 5;
const GLYPHS_PER_ROW = 8;
const ROW_HEIGHT = 28;
const ROW_COUNT = 200;
const SCROLLER = [13, 151, 1238, 558];
const VIEWPORT = { width: 1280, height: 800, dpr: 1 };

async function runScene(builder) {
  const kernel = await kernelPromise;
  const scene = builder.buildJsScene();
  const result = runKernelScene(kernel, scene);
  assert.equal(result.status, 0, `build status ${result.status} ${result.protocolError}`);
  const rows = decodeItemRows(result.items);
  const glyphItems = rows.filter((row) => row.kind === KIND_GLYPH && row.role === ROLE_GLYPH);
  return { result, rows, glyphItems };
}

function glyphSpecs(x, y) {
  const glyphs = [];
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    glyphs.push({
      rect: [x + g * 8, y + 6, 8, 16],
      uvs: [0, 0, 1, 1],
      textureRef: 1,
      codePoint: 65 + g,
    });
  }
  return glyphs;
}

function addRow(builder, parent, { index, y, x = 13, width = 1210, nodeBase = 1000 }) {
  const row = builder.addElement({
    nodeId: 10 + index,
    parent,
    rect: [x, y, width, ROW_HEIGHT],
    style: { overflow: 'hidden' },
  });
  const text = `row-${index}`;
  const glyphs = glyphSpecs(x + 7, y + 4);
  builder.addText({
    nodeId: nodeBase + index,
    parent: row,
    rect: [x + 7, y + 4, GLYPHS_PER_ROW * 8, 20],
    textContent: text,
    runs: [{ text, rect: [x + 7, y + 4, GLYPHS_PER_ROW * 8, 20], glyphs }],
  });
  return { row, text, y };
}

function buildScrollerScene({ overflow, viewportScrollY = 0, stretchBottom = false } = {}) {
  const b = new SceneBuilder({ ...VIEWPORT, scrollY: viewportScrollY });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 1280, 800], style: { overflow: 'visible' } });
  const scroller = b.addElement({
    nodeId: 2,
    parent: root,
    rect: SCROLLER,
    style: { overflow },
  });
  const laidOut = [];
  for (let i = 0; i < ROW_COUNT; i += 1) {
    const y = SCROLLER[1] + i * ROW_HEIGHT;
    laidOut.push(addRow(b, scroller, { index: i, y }));
  }
  if (stretchBottom) {
    // A trailing child extends the scroller's subtree extent below the viewport.
    b.addElement({
      nodeId: 9000,
      parent: scroller,
      rect: [13, SCROLLER[1] + ROW_COUNT * ROW_HEIGHT, 1210, 400],
      style: {},
    });
  }
  return { b, root, scroller, laidOut };
}

test('M917 offscreen rows culled: 200-row overflow:hidden scroller emits only visible rows', async () => {
  const { b, laidOut } = buildScrollerScene({ overflow: 'hidden' });
  const { result, glyphItems } = await runScene(b);

  const textNodeIds = [...new Set(glyphItems.map((row) => row.nodeId))];
  // Rows intersecting y in [151, 709] are indices 0..19 (row 20 starts at 711).
  assert.ok(textNodeIds.length <= 30, `expected only visible rows, got ${textNodeIds.length}`);
  assert.ok(glyphItems.length <= 60 * GLYPHS_PER_ROW, `expected <= 60 visible glyphs, got ${glyphItems.length}`);
  assert.ok(textNodeIds.length < ROW_COUNT / 2, 'culling must drop the majority of rows');
  assert.ok(result.instanceCount < ROW_COUNT * GLYPHS_PER_ROW, 'instance stream must shrink below one per row glyph');
  const fullStreamBytes = ROW_COUNT * GLYPHS_PER_ROW * 44 * 4;
  assert.ok(result.instances.byteLength < fullStreamBytes / 4, 'instance byte length much smaller than full stream');

  // Row 0 starts at the clip top edge (151) and row 19 straddles the bottom
  // edge (709); both partial rows stay. Center row 9 is fully visible.
  assert.ok(textNodeIds.includes(1000), 'first row partially intersecting the top clip edge stays');
  assert.ok(textNodeIds.includes(1019), 'last partially visible row straddling the bottom clip edge stays');
  assert.ok(textNodeIds.includes(1010), 'center row text must remain');
  for (const nodeId of textNodeIds) {
    assert.ok(nodeId >= 1000 && nodeId < 1000 + ROW_COUNT, `unexpected text node ${nodeId}`);
  }
  // Fully visible rows 1..17 fit inside 151..709 and emit all 8 glyphs; row 18
  // (starts at 655, ends 683) is also fully visible.
  for (let i = 1; i <= 18; i += 1) {
    const count = glyphItems.filter((row) => row.nodeId === 1000 + i).length;
    assert.equal(count, GLYPHS_PER_ROW, `fully visible row ${i} keeps every glyph`);
  }
  // Far offscreen rows are gone entirely.
  for (const i of [20, 50, 100, 199]) {
    const emitted = glyphItems.filter((row) => row.nodeId === 1000 + i).length;
    assert.equal(emitted, 0, `offscreen row ${i} must be culled`);
  }
  void laidOut;
});

test('M917 visible center text keeps exact positions and offscreen glyphs in a partial run are dropped', async () => {
  // Partial run at the top edge: glyphs 0..3 above the clip, glyphs 4..7 inside.
  const b = new SceneBuilder({ ...VIEWPORT });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 1280, 800], style: {} });
  const scroller = b.addElement({
    nodeId: 2,
    parent: root,
    rect: [0, 100, 400, 100],
    style: { overflow: 'hidden' },
  });
  const edgeRow = b.addElement({
    nodeId: 3,
    parent: scroller,
    rect: [0, 80, 400, 40],
    style: { overflow: 'hidden' },
  });
  const edgeGlyphs = [];
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    edgeGlyphs.push({
      rect: [10 + g * 10, 80, 8, 16],
      uvs: [0, 0, 1, 1],
      textureRef: 1,
      codePoint: 65 + g,
    });
  }
  b.addText({
    nodeId: 30,
    parent: edgeRow,
    rect: [10, 80, 80, 16],
    textContent: 'edge',
    runs: [{ text: 'edge', rect: [10, 80, 80, 16], glyphs: edgeGlyphs }],
  });
  // Center row fully inside clip.
  const centerRow = b.addElement({
    nodeId: 4,
    parent: scroller,
    rect: [0, 140, 400, 28],
    style: { overflow: 'hidden' },
  });
  const centerGlyphs = [];
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    centerGlyphs.push({
      rect: [12 + g * 9, 146, 8, 16],
      uvs: [0, 0, 1, 1],
      textureRef: 1,
      codePoint: 97 + g,
    });
  }
  b.addText({
    nodeId: 40,
    parent: centerRow,
    rect: [12, 146, 72, 16],
    textContent: 'center',
    runs: [{ text: 'center', rect: [12, 146, 72, 16], glyphs: centerGlyphs }],
  });
  // Fully above the clip.
  addRow(b, scroller, { index: 5, y: -40, x: 0, width: 400, nodeBase: 5000 });

  const { glyphItems } = await runScene(b);
  // Edge row: glyphs at y 80..96 intersect clip y>=100? None (80+16=96 < 100),
  // so the whole edge row is culled by the zero-height row clip check below.
  assert.equal(glyphItems.filter((row) => row.nodeId === 30).length, 0);
  // Center row preserved verbatim.
  const center = glyphItems.filter((row) => row.nodeId === 40);
  assert.equal(center.length, GLYPHS_PER_ROW);
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    assert.deepEqual(Array.from(center[g].rect), centerGlyphs[g].rect);
  }
  // Offscreen row dropped.
  assert.equal(glyphItems.filter((row) => row.nodeId === 5005).length, 0);

  // Now shift the edge row so half the glyphs straddle the clip top edge.
  const b2 = new SceneBuilder({ ...VIEWPORT });
  const root2 = b2.addElement({ nodeId: 1, rect: [0, 0, 1280, 800], style: {} });
  const scroller2 = b2.addElement({
    nodeId: 2,
    parent: root2,
    rect: [0, 100, 400, 100],
    style: { overflow: 'hidden' },
  });
  const straddle = b2.addElement({
    nodeId: 3,
    parent: scroller2,
    rect: [0, 95, 400, 40],
    style: { overflow: 'hidden' },
  });
  const straddleGlyphs = [];
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    straddleGlyphs.push({
      rect: [10 + g * 10, 90 + g * 4, 8, 12],
      uvs: [0, 0, 1, 1],
      textureRef: 1,
      codePoint: 65 + g,
    });
  }
  b2.addText({
    nodeId: 31,
    parent: straddle,
    rect: [10, 90, 80, 40],
    textContent: 'straddle',
    runs: [{ text: 'straddle', rect: [10, 90, 80, 40], glyphs: straddleGlyphs }],
  });
  const second = await runScene(b2);
  const straddleItems = second.glyphItems.filter((row) => row.nodeId === 31);
  // Glyph 0 spans y 90..102 (intersects clip y>=100) -> kept; glyphs placed
  // fully above (y+12 <= 100) are dropped; those starting below 100 kept.
  const keptCodes = straddleItems.map((row) => row.rect);
  assert.ok(straddleItems.length > 0, 'partially visible run must emit its intersecting glyphs');
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    const [x, y, w, h] = straddleGlyphs[g].rect;
    const intersects = y < 100 + 100 && y + h > 100;
    const found = keptCodes.some((r) => r[0] === x && r[1] === y && r[2] === w && r[3] === h);
    assert.equal(found, intersects, `straddle glyph ${g} retained iff it intersects clip`);
  }
});

test('M917 overflow:visible baseline emits every row unchanged (no clip => no cull)', async () => {
  const { b } = buildScrollerScene({ overflow: 'visible' });
  const { glyphItems, result } = await runScene(b);
  assert.equal(glyphItems.length, ROW_COUNT * GLYPHS_PER_ROW, 'all 200 rows emit 8 glyphs each when unclipped');
  const textNodeIds = new Set(glyphItems.map((row) => row.nodeId));
  assert.equal(textNodeIds.size, ROW_COUNT);
  assert.ok(result.instances.byteLength >= ROW_COUNT * GLYPHS_PER_ROW * 44, 'unclipped instance stream keeps full size');
  // Bottom row (fully offscreen) keeps exact glyph geometry when no clip applies.
  const last = glyphItems.filter((row) => row.nodeId === 1000 + ROW_COUNT - 1);
  assert.equal(last.length, GLYPHS_PER_ROW);
  const y = SCROLLER[1] + (ROW_COUNT - 1) * ROW_HEIGHT;
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    assert.deepEqual(Array.from(last[g].rect), [20 + g * 8, y + 10, 8, 16]);
  }
});

test('M917 sticky-style overlay and sibling elements inside the viewport stay while scroller rows cull', async () => {
  const b = new SceneBuilder({ ...VIEWPORT });
  const root = b.addElement({ nodeId: 1, rect: [0, 0, 1280, 800], style: {} });
  const scroller = b.addElement({
    nodeId: 2,
    parent: root,
    rect: SCROLLER,
    style: { overflow: 'hidden' },
  });
  for (let i = 0; i < ROW_COUNT; i += 1) {
    addRow(b, scroller, { index: i, y: SCROLLER[1] + i * ROW_HEIGHT });
  }
  // A sticky header overlaps the scroller top inside the viewport.
  const header = b.addElement({
    nodeId: 700,
    parent: root,
    rect: [13, 60, 1238, 40],
    style: { bgColor: [0.1, 0.1, 0.1, 1] },
  });
  const headerTextGlyphs = glyphSpecs(20, 70);
  b.addText({
    nodeId: 701,
    parent: header,
    rect: [20, 70, 64, 20],
    textContent: 'header',
    runs: [{ text: 'header', rect: [20, 70, 64, 20], glyphs: headerTextGlyphs }],
  });
  const { glyphItems, rows } = await runScene(b);
  const headerGlyphs = glyphItems.filter((row) => row.nodeId === 701);
  assert.equal(headerGlyphs.length, GLYPHS_PER_ROW, 'viewport overlay header text emitted');
  for (let g = 0; g < GLYPHS_PER_ROW; g += 1) {
    assert.deepEqual(Array.from(headerGlyphs[g].rect), headerTextGlyphs[g].rect);
  }
  assert.ok(rows.some((row) => row.nodeId === 700 && row.kind === 1), 'header background box emitted');
  const scrollerTextNodes = new Set(
    glyphItems.filter((row) => row.nodeId >= 1000 && row.nodeId < 1000 + ROW_COUNT).map((row) => row.nodeId),
  );
  assert.ok(scrollerTextNodes.size <= 30, `scroller rows still culled, got ${scrollerTextNodes.size}`);
});

test('M917 zero-height self overflow keeps depth-1 subtree_extent rescue but culls depth-2 children', async () => {
  // Depth-1 (root html) with overflow:hidden and height 0: subtree_extent
  // rescue widens the clip to cover its descendants, so the child survives.
  const rescued = new SceneBuilder({ ...VIEWPORT });
  const root = rescued.addElement({
    nodeId: 1,
    rect: [0, 0, 800, 0],
    style: { overflow: 'hidden' },
  });
  const child = rescued.addElement({ nodeId: 2, parent: root, rect: [0, 0, 800, 100], style: {} });
  const rescuedGlyphs = glyphSpecs(10, 10);
  rescued.addText({
    nodeId: 3,
    parent: child,
    rect: [10, 10, 64, 20],
    textContent: 'rescued',
    runs: [{ text: 'rescued', rect: [10, 10, 64, 20], glyphs: rescuedGlyphs }],
  });
  const first = await runScene(rescued);
  assert.equal(first.glyphItems.filter((row) => row.nodeId === 3).length, GLYPHS_PER_ROW, 'depth-1 rescue keeps visible subtree text');

  // Depth-2 element (root -> wrapper -> collapser) with overflow:hidden and
  // height 0 has an empty padding box, intersects the ancestor clip to zero
  // height, and culls its children (no subtree_extent rescue beyond depth 1).
  const culled = new SceneBuilder({ ...VIEWPORT });
  const root2 = culled.addElement({ nodeId: 1, rect: [0, 0, 800, 600], style: {} });
  const wrapper = culled.addElement({ nodeId: 5, parent: root2, rect: [0, 100, 400, 60], style: {} });
  const collapser = culled.addElement({
    nodeId: 2,
    parent: wrapper,
    rect: [0, 100, 400, 0],
    style: { overflow: 'hidden' },
  });
  const inner = culled.addElement({ nodeId: 3, parent: collapser, rect: [0, 100, 400, 60], style: {} });
  const innerGlyphs = glyphSpecs(10, 110);
  culled.addText({
    nodeId: 4,
    parent: inner,
    rect: [10, 110, 64, 20],
    textContent: 'collapsed',
    runs: [{ text: 'collapsed', rect: [10, 110, 64, 20], glyphs: innerGlyphs }],
  });
  const second = await runScene(culled);
  assert.equal(second.glyphItems.filter((row) => row.nodeId === 4).length, 0, 'zero-height depth-2 clip culls descendant glyphs');
  assert.equal(second.result.itemCount, 0, 'nothing painted inside a zero-area clip');
  assert.equal(GLYPH_STRIDE_U32, 20);
});
