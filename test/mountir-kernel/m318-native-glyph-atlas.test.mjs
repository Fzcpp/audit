// M318: native-size glyph atlas pages. The M315 DPR2 vsChrome ink residual
// (0.517 > 0.5 hard gate, worst hud:leftCrownText 22px) came from sampling the
// single 48px atlas cell through the supersampled M315 quad (shape/AA mismatch
// vs Chrome's native hinted raster at fontSize*dpr device px). M318 bakes one
// atlas page per (fontPx = fontSize*dpr) for even integer DPRs and samples it
// 1:1: quad = (cellW-1)/dpr x (cellH-1)/dpr CSS, quad origin on a half-integer
// device pixel, cell center 16 / baseline 53 mapped onto the M315 design glyph
// center and integer baselineY. These tests pin the plan, the parity math, the
// page bake, the glyph-index page encoding, and the legacy fallback.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_BASE_HEIGHT,
  ATLAS_BASE_ROWS,
  ATLAS_COLS,
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  ATLAS_HEIGHT,
  ATLAS_MAX_WIDTH,
  ATLAS_NATIVE_PAGE_MAX,
  ATLAS_PAGE_COLS,
  ATLAS_PAGE_MAX,
  ATLAS_PAGE_ROW_BANDS,
  ATLAS_PAGE_SLOTS,
  ATLAS_RASTER_BASELINE,
  ATLAS_ROWS,
  ATLAS_WIDTH,
  NATIVE_GLYPH_MAX_FONT_PX,
  atlasHeightForNativePages,
  atlasHeightForPlan,
  atlasPageLayout,
  atlasRectUniform,
  atlasRowsForNativePages,
  atlasWidthForNativePages,
  atlasWidthForPlan,
  bakeGlyphsIntoAtlas,
  buildGlyphAtlas,
  collectTextFontSizes,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  decodeAtlasGlyphIndex,
  encodeAtlasGlyphIndex,
  ensureNativeGlyphPages,
  glyphCellOrigin,
  glyphSlotIndex,
  isNativeGlyphPxEligible,
  maxNativePagesForTextureSize,
  nativeAtlasFont,
  nativeGlyphPageForFontSize,
  resolveNativeGlyphPlan,
  WEBGL2_MIN_MAX_TEXTURE_SIZE,
} from '../../prototypes/mountir/text-atlas.mjs';
import {
  computeTextQuadsLocal,
  computeTextSlotGeometry,
  snapKernelGlyphItem,
} from '../../prototypes/mountir/draw-plan.mjs';
import {
  buildDeckCardInstances,
  buildDeckShellInstances,
  buildHudInstances,
  createFullSceneBundle,
} from '../../prototypes/mountir/presets.mjs';
import { normalizeBundle } from '../../prototypes/mountir/template-compiler.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';

function presetTextNodes() {
  const bundle = createFullSceneBundle();
  const out = [];
  const templates = Array.isArray(bundle.templates) ? bundle.templates : Object.values(bundle.templates || {});
  for (const tpl of templates) {
    for (const node of tpl.nodes || []) {
      if (node.kind === 'text' && !node.prototypeTextBlock) out.push({ template: tpl.name, node });
    }
  }
  return out;
}

function makeRecordingCtx() {
  const calls = { fillText: [], measureText: [] };
  const ctx = {
    font: '',
    fillStyle: '',
    textBaseline: '',
    textAlign: '',
    clearRect() {},
    measureText(ch) { calls.measureText.push({ ch, font: ctx.font }); return { width: 10 }; },
    fillText(ch, x, y) { calls.fillText.push({ ch, x, y, font: ctx.font }); },
  };
  return { ctx, calls };
}

test('M318: atlas layout packs full-charset pages two per row band (M333 compact grid)', () => {
  assert.equal(ATLAS_COLS, 16);
  assert.equal(ATLAS_BASE_ROWS, 6);
  assert.equal(ATLAS_PAGE_SLOTS, 96);
  assert.equal(ATLAS_NATIVE_PAGE_MAX, 4);
  // M333: pages are packed in two side-by-side columns (page p at column band
  // p % 2, row band floor(p / 2)) so base + 4 native pages need 1024x1296
  // instead of the 512x2160 stack; both capacity axes stay <= 2048.
  assert.equal(ATLAS_PAGE_COLS, 2);
  assert.equal(ATLAS_PAGE_MAX, 5);
  assert.equal(ATLAS_PAGE_ROW_BANDS, 3);
  assert.equal(ATLAS_ROWS, ATLAS_PAGE_ROW_BANDS * ATLAS_BASE_ROWS);
  assert.equal(ATLAS_ROWS, 18);
  assert.equal(ATLAS_WIDTH, ATLAS_COLS * ATLAS_CELL_W);
  assert.equal(ATLAS_WIDTH, 512);
  assert.equal(ATLAS_MAX_WIDTH, ATLAS_PAGE_COLS * ATLAS_WIDTH);
  assert.equal(ATLAS_MAX_WIDTH, 1024);
  assert.equal(ATLAS_HEIGHT, ATLAS_ROWS * ATLAS_CELL_H);
  assert.equal(ATLAS_HEIGHT, 1296);
  assert.ok(ATLAS_MAX_WIDTH <= WEBGL2_MIN_MAX_TEXTURE_SIZE);
  assert.ok(ATLAS_HEIGHT <= WEBGL2_MIN_MAX_TEXTURE_SIZE);
  // shader (M333): page = floor(g / 96), slot = g - page * 96,
  // pageCol = page % 2, pageRow = floor(page / 2),
  // col = pageCol * 16 + slot % 16, row = pageRow * 6 + floor(slot / 16).
  // Page p slot s must land on its packed page rect, disjoint across pages.
  const pageRects = [];
  for (let p = 0; p <= ATLAS_NATIVE_PAGE_MAX; p += 1) {
    const layout = atlasPageLayout(p);
    assert.equal(layout.colBand, p % ATLAS_PAGE_COLS);
    assert.equal(layout.rowBand, Math.floor(p / ATLAS_PAGE_COLS));
    assert.equal(layout.originX, (p % ATLAS_PAGE_COLS) * ATLAS_WIDTH);
    assert.equal(layout.originY, Math.floor(p / ATLAS_PAGE_COLS) * ATLAS_BASE_HEIGHT);
    pageRects.push([layout.originX, layout.originY, layout.originX + ATLAS_WIDTH, layout.originY + ATLAS_BASE_HEIGHT]);
    for (const slot of [0, 1, 15, 16, 26, 58, 94]) {
      const g = p * ATLAS_PAGE_SLOTS + slot;
      const pid = Math.floor(g / ATLAS_PAGE_SLOTS);
      const s = g - pid * ATLAS_PAGE_SLOTS;
      assert.equal(pid, p);
      assert.equal(s, slot);
      const pageCol = pid % ATLAS_PAGE_COLS;
      const pageRow = Math.floor(pid / ATLAS_PAGE_COLS);
      const col = pageCol * ATLAS_COLS + (s % ATLAS_COLS);
      const row = pageRow * ATLAS_BASE_ROWS + Math.floor(s / ATLAS_COLS);
      const origin = glyphCellOrigin(g);
      assert.equal(origin.col, col);
      assert.equal(origin.row, row);
      assert.equal(origin.x, col * ATLAS_CELL_W);
      assert.equal(origin.y, row * ATLAS_CELL_H);
      assert.ok(origin.x >= layout.originX && origin.x + ATLAS_CELL_W <= layout.originX + ATLAS_WIDTH);
      assert.ok(origin.y >= layout.originY && origin.y + ATLAS_CELL_H <= layout.originY + ATLAS_BASE_HEIGHT);
    }
  }
  for (let a = 0; a < pageRects.length; a += 1) {
    for (let b = a + 1; b < pageRects.length; b += 1) {
      const A = pageRects[a];
      const B = pageRects[b];
      const disjoint = A[2] <= B[0] || B[2] <= A[0] || A[3] <= B[1] || B[3] <= A[1];
      assert.ok(disjoint, `pages ${a} and ${b} overlap`);
    }
  }
  // Base page (page 0) keeps its exact 16x6 cell coordinates: 512x432 atlas.
  assert.deepEqual(glyphCellOrigin(0), { col: 0, row: 0, x: 0, y: 0 });
  assert.deepEqual(glyphCellOrigin(94), { col: 14, row: 5, x: 448, y: 360 });
  assert.equal(encodeAtlasGlyphIndex(0, 16), 16);
  assert.equal(encodeAtlasGlyphIndex(384, 17), 401);
  assert.equal(encodeAtlasGlyphIndex(384, -1), -1);
  assert.equal(decodeAtlasGlyphIndex(401), 17);
  assert.equal(decodeAtlasGlyphIndex(16), 16);
  assert.equal(decodeAtlasGlyphIndex(-1), -1);
});

test('M318: native page plan is deterministic, ascending, capped at 4 pages, even-DPR only', () => {
  const plan = resolveNativeGlyphPlan({ fontSizes: [24, 16, 18, 20, 22], dpr: 2 });
  assert.equal(plan.ok, true);
  assert.deepEqual([...plan.nativePxSet].sort((a, b) => a - b), [32, 36, 40, 44, 48]);
  // 48px reuses the base page (pageIndex 0 / slotBase 0); the rest get pages 1..4 in ascending fontPx order.
  assert.deepEqual(plan.pageByPx.get(48), { P: 48, pageIndex: 0, slotBase: 0 });
  assert.deepEqual(plan.pageByPx.get(32), { P: 32, pageIndex: 1, slotBase: 96 });
  assert.deepEqual(plan.pageByPx.get(36), { P: 36, pageIndex: 2, slotBase: 192 });
  assert.deepEqual(plan.pageByPx.get(40), { P: 40, pageIndex: 3, slotBase: 288 });
  assert.deepEqual(plan.pageByPx.get(44), { P: 44, pageIndex: 4, slotBase: 384 });
  assert.equal(nativeGlyphPageForFontSize(plan, 16).slotBase, 96);
  assert.equal(nativeGlyphPageForFontSize(plan, 24).slotBase, 0);
  assert.equal(nativeGlyphPageForFontSize(plan, 17), null);

  // Odd / non-integer DPRs cannot land the quad origin on a half device pixel.
  for (const dpr of [1, 1.5, 3, 0, -2, NaN]) {
    const p = resolveNativeGlyphPlan({ fontSizes: [16, 22], dpr });
    assert.equal(p.ok, false, `dpr ${dpr} must stay legacy`);
    assert.equal(p.nativePxSet.size, 0);
  }
  assert.equal(isNativeGlyphPxEligible(32, 2), true);
  assert.equal(isNativeGlyphPxEligible(50, 2), true);
  assert.equal(isNativeGlyphPxEligible(52, 2), false, 'fontPx above NATIVE_GLYPH_MAX_FONT_PX overflows the 32x72 cell');
  assert.equal(NATIVE_GLYPH_MAX_FONT_PX, 50);

  // More than 4 non-48 sizes: the first 4 ascending get pages; later sizes fall back to legacy.
  const capped = resolveNativeGlyphPlan({ fontSizes: [10, 12, 14, 16, 18, 20], dpr: 2 });
  assert.deepEqual([...capped.nativePxSet].sort((a, b) => a - b), [20, 24, 28, 32, 48]);
  assert.equal(nativeGlyphPageForFontSize(capped, 18), null);
  assert.equal(collectTextFontSizes(createFullSceneBundle()).size, 5);
});

test('M318: native slot geometry is 1:1 at even DPR and preserves M315 design centers/baselines', () => {
  const bundle = createFullSceneBundle();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: 2 });
  const legacyMetrics = createFallbackGlyphMetrics();
  const nativeMetrics = { ...legacyMetrics, nativePlan: plan };
  const rasterBaseline = Math.round(ATLAS_CELL_H / 2 + ATLAS_FONT_SIZE * 0.35);
  assert.equal(rasterBaseline, ATLAS_RASTER_BASELINE);
  const nodes = presetTextNodes();
  assert.ok(nodes.length >= 9);
  const frac = (v) => v - Math.floor(v);
  for (const { node } of nodes) {
    const legacy = computeTextSlotGeometry(node, legacyMetrics);
    const native = computeTextSlotGeometry(node, nativeMetrics);
    assert.equal(native.native, true, `${node.id} ${node.fontSize}px native`);
    assert.equal(native.nativeDpr, 2);
    assert.equal(native.quadW, (ATLAS_CELL_W - 1) / 2);
    assert.equal(native.quadH, (ATLAS_CELL_H - 1) / 2);
    assert.equal(native.quadW * 2, ATLAS_CELL_W - 1, 'quad covers cellW-1 device px');
    assert.equal(native.quadH * 2, ATLAS_CELL_H - 1, 'quad covers cellH-1 device px');
    // Design center/baseline preserved exactly (the DOM mirror golden stays identical).
    assert.ok(Math.abs(native.baselineY - legacy.baselineY) < 1e-12, `${node.id} baselineY`);
    assert.ok(Math.abs((native.startY + (rasterBaseline - 0.5) / 2) - legacy.baselineY) < 1e-9, `${node.id} native baseline offset`);
    assert.ok(Math.abs((native.baseX + native.quadW / 2) - (legacy.baseX + legacy.quadW / 2)) < 1e-9, `${node.id} center`);
    for (let i = 0; i < legacy.maxChars; i += 1) {
      assert.ok(Math.abs((native.xs[i] + native.quadW / 2) - (legacy.xs[i] + legacy.quadW / 2)) < 1e-9, `${node.id} slot ${i} center`);
      // Half-integer device origin: exact texel-center sampling through the shader.
      assert.equal(frac(native.xs[i] * 2), 0.5, `${node.id} slot ${i} X0 half-integer`);
    }
    assert.equal(frac(native.startY * 2), 0.5, `${node.id} startY*2 half-integer`);
    assert.equal(native.atlasSlotBase, plan.pageByPx.get(node.fontSize * 2).slotBase);
    // Rendered glyph indexes carry the page slot base.
    const text = node.text || '0';
    const quads = computeTextQuadsLocal(text, native);
    const baseCodes = [];
    for (let ci = 0; ci < text.length && baseCodes.length < legacy.maxChars; ci += 1) {
      const gi = glyphSlotIndex(text.charCodeAt(ci));
      if (gi >= 0) baseCodes.push(gi);
    }
    for (let q = 0; q < quads.quads.length; q += 1) {
      const qu = quads.quads[q];
      assert.ok(Math.abs(qu.rect[1] + (rasterBaseline - 0.5) / 2 - native.baselineY) < 1e-9);
      if (qu.active) assert.equal(qu.glyphIndex, native.atlasSlotBase + baseCodes[q]);
    }
  }
  // 24px at DPR2 reuses the 48px base page (slotBase 0, plain slot index).
  const timer = nodes.find((n) => n.node.id === 'timerText').node;
  const timerGeo = computeTextSlotGeometry(timer, nativeMetrics);
  assert.equal(timerGeo.atlasSlotBase, 0);
  const timerQuads = computeTextQuadsLocal('2:00', timerGeo);
  assert.equal(timerQuads.quads[0].glyphIndex, 0x32 - 0x20);
  // No nativePlan / odd DPR keeps the M315 geometry untouched.
  assert.equal(computeTextSlotGeometry(timer, legacyMetrics).native, undefined);
  const oddPlan = resolveNativeGlyphPlan({ fontSizes: [16, 22], dpr: 1 });
  assert.equal(computeTextSlotGeometry(timer, { ...legacyMetrics, nativePlan: oddPlan }).native, undefined);
});

test('M318: snapKernelGlyphItem reproduces the prototype native quads and page index', () => {
  const bundle = createFullSceneBundle();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: 2 });
  const gm = { ...createFallbackGlyphMetrics(), nativePlan: plan };
  let checked = 0;
  for (const { node } of presetTextNodes()) {
    const legacy = computeTextSlotGeometry(node, createFallbackGlyphMetrics());
    const native = computeTextSlotGeometry(node, gm);
    const text = node.text || '11';
    const quads = computeTextQuadsLocal(text, native).quads;
    const baseCodes = [];
    for (let ci = 0; ci < text.length && baseCodes.length < legacy.maxChars; ci += 1) {
      const gi = glyphSlotIndex(text.charCodeAt(ci));
      if (gi >= 0) baseCodes.push(gi);
    }
    for (let q = 0; q < legacy.maxChars; q += 1) {
      const legacyRect = [legacy.baseX + q * legacy.stepX, legacy.designStartY, legacy.baseX + q * legacy.stepX + legacy.quadW, legacy.designStartY + legacy.designQuadH];
      const active = quads[q].active;
      const baseSlot = active ? baseCodes[q] : -1;
      const item = { kindLabel: 'glyph', node, localRect: legacyRect.slice(), rect: legacyRect.slice(), glyphIndex: baseSlot, active };
      const snapped = snapKernelGlyphItem(item, gm);
      assert.equal(snapped.localRect[0], quads[q].rect[0], `${node.id} slot ${q} x0`);
      assert.equal(snapped.localRect[1], quads[q].rect[1], `${node.id} slot ${q} y0`);
      assert.equal(snapped.localRect[2], Math.fround(quads[q].rect[2]), `${node.id} slot ${q} x1`);
      assert.equal(snapped.localRect[3], Math.fround(quads[q].rect[3]), `${node.id} slot ${q} y1`);
      assert.equal(snapped.glyphIndex, active ? quads[q].glyphIndex : -1, `${node.id} slot ${q} glyphIndex`);
      if (active) assert.equal(snapped.glyphIndex, native.atlasSlotBase + baseSlot);
      checked += 1;
    }
  }
  assert.ok(checked >= 25, `checked ${checked} native kernel glyph items`);
  // Legacy path (no nativePlan) still uses the M315 baseline snap.
  const legacyGm = createFallbackGlyphMetrics();
  const node = presetTextNodes().find((n) => n.node.id === 'leftCrownText').node;
  const legacyGeo = computeTextSlotGeometry(node, legacyGm);
  const legacyItem = { kindLabel: 'glyph', node, localRect: [legacyGeo.baseX, legacyGeo.designStartY, legacyGeo.baseX + legacyGeo.quadW, legacyGeo.designStartY + legacyGeo.designQuadH], glyphIndex: 16, active: true };
  const legacySnap = snapKernelGlyphItem(legacyItem, legacyGm);
  assert.equal(legacySnap.localRect[1], legacyGeo.startY);
  assert.equal(legacySnap.glyphIndex, 16);
});

test('M318: ensureNativeGlyphPages bakes native pages at the device font and lazy bake uploads page cells', () => {
  const bundle = createFullSceneBundle();
  const norm = normalizeBundle(bundle);
  const instances = [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
  const used = [...collectUsedGlyphCodePoints(norm, instances)];
  assert.equal(used.length, 11, 'preset subset is the 11 digits/punctuation glyphs');
  const { ctx, calls } = makeRecordingCtx();
  const metrics = {
    ...createFallbackGlyphMetrics(),
    nativeDpr: 2,
    atlasCtx: ctx,
    atlasCanvas: {},
  };
  const plan = ensureNativeGlyphPages(metrics, { bundle: norm, instancesData: instances });
  assert.equal(plan.ok, true);
  assert.equal(metrics.nativePagesState.pages.size, 4, '16/18/20/22px get pages; 24px reuses the 48px base page');
  // 4 pages x 11 used glyphs, zero measureText (advances stay on the 48px base bake),
  // each fillText at its page cell center (col*32+16, row*72+53) with `bold Ppx`.
  assert.equal(calls.measureText.length, 0, 'native page bake must not re-measure advances');
  assert.equal(calls.fillText.length, 4 * used.length);
  const pageByFont = new Map(calls.fillText.map((c) => [c.font, c]));
  assert.ok(pageByFont.has(nativeAtlasFont(32)));
  assert.ok(pageByFont.has(nativeAtlasFont(36)));
  assert.ok(pageByFont.has(nativeAtlasFont(40)));
  assert.ok(pageByFont.has(nativeAtlasFont(44)));
  assert.ok(!pageByFont.has(nativeAtlasFont(48)), 'base 48px page is not re-baked');
  for (const page of metrics.nativePagesState.pages.values()) {
    const font = nativeAtlasFont(page.P);
    const pageCalls = calls.fillText.filter((c) => c.font === font);
    assert.equal(pageCalls.length, used.length, `page P=${page.P} baked every used glyph`);
    for (const call of pageCalls) {
      const slot = glyphSlotIndex(call.ch.charCodeAt(0));
      // M333: page p is packed at column band p % 2, row band floor(p / 2).
      const col = (page.pageIndex % ATLAS_PAGE_COLS) * ATLAS_COLS + (slot % ATLAS_COLS);
      const row = Math.floor(page.pageIndex / ATLAS_PAGE_COLS) * ATLAS_BASE_ROWS + Math.floor(slot / ATLAS_COLS);
      assert.equal(call.x, col * ATLAS_CELL_W + ATLAS_CELL_W / 2);
      assert.equal(call.y, row * ATLAS_CELL_H + ATLAS_RASTER_BASELINE);
      assert.equal(page.baked[slot], 1);
    }
  }
  // Idempotent second call: nothing new to fill.
  const before = calls.fillText.length;
  ensureNativeGlyphPages(metrics, { bundle: norm, instancesData: instances });
  assert.equal(calls.fillText.length, before, 'second ensureNativeGlyphPages bakes nothing');
  assert.equal(metrics.nativePagesState.nativeFillTextCalls, 4 * used.length);

  // Lazy bake (updateSlot -> bakeGlyphsIntoAtlas) fills the new glyph on the base
  // page AND every native page. bakedSlots stays the logical base-slot contract
  // (one code-point slot per glyph, M262/M300 counter contract); the native page
  // cells are returned separately as pageCells for mountir's sub-upload queue.
  calls.fillText.length = 0;
  const lazy = bakeGlyphsIntoAtlas(ctx, metrics, [0x5a]); // 'Z', not in the preset subset
  const baseSlot = 0x5a - 0x20;
  assert.deepEqual(lazy.bakedSlots, [baseSlot], 'bakedSlots are logical base slots, one per glyph');
  assert.deepEqual(
    lazy.pageCells.slice().sort((a, b) => a - b),
    [96 + baseSlot, 192 + baseSlot, 288 + baseSlot, 384 + baseSlot].sort((a, b) => a - b),
    'pageCells carry the page-addressed cells for upload',
  );
  for (const page of metrics.nativePagesState.pages.values()) {
    assert.equal(page.baked[baseSlot], 1, `lazy glyph marked baked on page P=${page.P}`);
  }
  const lazyNativeCalls = calls.fillText.filter((c) => c.font !== null && /^bold (32|36|40|44)px/.test(c.font));
  assert.equal(lazyNativeCalls.length, 4, 'one native fillText per page for the lazy glyph');
  // Without a native state the bake path returns only the base slot (legacy contract).
  const plain = makeRecordingCtx();
  const plainMetrics = createFallbackGlyphMetrics();
  const r = bakeGlyphsIntoAtlas(plain.ctx, plainMetrics, [0x5a]);
  assert.deepEqual(r.bakedSlots, [baseSlot]);
  assert.deepEqual(r.pageCells, []);
});

test('M318: prototype mount at DPR2 writes page-addressed AUX0 while logical boxes keep code-point slots', async () => {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  let lastCtx = null;
  class FakeCtx {
    constructor() {
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
      lastCtx = this;
    }
    measureText() { return { width: 12 }; }
    fillText() {}
    clearRect() {}
  }
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    getContext(kind) { return kind === '2d' ? (lastCtx || new FakeCtx()) : null; },
  });
  globalThis.CanvasRenderingContext2D = FakeCtx;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 2;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  try {
    const page = createMountIRPageApi({ kernelMode: 'prototype', headless: true, canvas: makeCanvas() });
    const instances = [
      ...buildDeckShellInstances(),
      ...buildDeckCardInstances({ count: 22 }),
      ...buildHudInstances({ handCount: 5 }),
    ];
    const res = page.mountIR(createFullSceneBundle(), instances);
    assert.equal(res.ok, true);
    const plan = page.drawPlan.glyphMetrics.nativePlan;
    assert.equal(plan.ok, true);
    assert.equal(page.drawPlan.glyphMetrics.nativePagesState.pages.size, 4);
    // M333: the DPR2 preset plan needs 4 native pages packed two per row band
    // (base + 4 pages = 18 rows, 1024x1296).
    assert.equal(page.glyphAtlasState.canvas.width, ATLAS_MAX_WIDTH, 'DPR2 plan allocates both page columns');
    assert.equal(page.glyphAtlasState.canvas.height, ATLAS_HEIGHT, 'DPR2 plan allocates all planned pages');
    assert.equal(res.info.kernelPathEvidence.glyphAtlasHeight, ATLAS_HEIGHT);
    assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePageCount, 4);
    assert.equal(plan.pageByPx.get(24 * 2).slotBase, 0, '24px reuses the 48px base page');
    assert.equal(plan.pageByPx.get(22 * 2).slotBase, 384, '22px is native page 4');
    assert.equal(plan.pageByPx.get(16 * 2).slotBase, 96, '16px is native page 1');

    const findBinding = (key, name) => {
      const comp = page.drawPlan.components.find((c) => c.key === key);
      assert.ok(comp, `component ${key}`);
      return { comp, binding: comp.bindings.get(name) };
    };
    // Read AUX0 via the binding's precomputed float offsets (glyphFloatOffsets[i] is the
    // absolute float index of slot i's AUX0 field).
    const aux0Of = (binding, i) => page.drawPlan.pool.slotF32[binding.glyphFloatOffsets[i]];
    const { binding: crown } = findBinding('hud', 'leftCrowns');
    const crownSlot0 = glyphSlotIndex('0'.charCodeAt(0));
    assert.equal(crown.geometry.native, true);
    assert.equal(crown.geometry.atlasSlotBase, 384);
    assert.equal(aux0Of(crown, 0), 384 + crownSlot0, 'pool AUX0 carries page-encoded glyph index');
    const crownBox = page.drawPlan.getLogicalBoxes('hud').find((b) => b.poolSlot === crown.quadPoolSlots[0]);
    assert.equal(crownBox.glyphIndex, crownSlot0, 'logical box reports the code-point slot');
    assert.equal(crownBox.atlasGlyphIndex, 384 + crownSlot0);
    assert.ok(Math.abs(crownBox.rect[2] - crownBox.rect[0] - 15.5) < 1e-4, 'native quad width 15.5 CSS px');
    assert.ok(Math.abs(crownBox.rect[3] - crownBox.rect[1] - 35.5) < 1e-4, 'native quad height 35.5 CSS px');

    const { binding: timer } = findBinding('hud', 'timer');
    assert.equal(timer.geometry.atlasSlotBase, 0);
    assert.equal(aux0Of(timer, 0), glyphSlotIndex('2'.charCodeAt(0)), '48px base page uses the plain slot index');
    const timerBox = page.drawPlan.getLogicalBoxes('hud').find((b) => b.poolSlot === timer.quadPoolSlots[0]);
    assert.equal(timerBox.glyphIndex, glyphSlotIndex('2'.charCodeAt(0)));
    assert.equal(timerBox.atlasGlyphIndex, undefined, 'base-page boxes disclose no separate atlas index');

    const { binding: level } = findBinding('hand-0', 'level');
    assert.equal(level.geometry.atlasSlotBase, 96);
    const levelSlot0 = glyphSlotIndex('1'.charCodeAt(0));
    assert.equal(aux0Of(level, 0), 96 + levelSlot0);
    const levelBox = page.drawPlan.getLogicalBoxes('hand-0').find((b) => b.poolSlot === level.quadPoolSlots[0]);
    assert.equal(levelBox.glyphIndex, levelSlot0);
    assert.equal(levelBox.atlasGlyphIndex, 96 + levelSlot0);

    // Expected-box oracle stays consistent with the decoded logical boxes.
    for (const comp of page.drawPlan.components) {
      const slotBoxes = page.drawPlan.getLogicalBoxes(comp.key).filter((b) => b.kind === 'glyph');
      for (const b of slotBoxes) {
        assert.ok(b.glyphIndex >= -1 && b.glyphIndex < ATLAS_GLYPH_COUNT);
        if (b.atlasGlyphIndex !== undefined) {
          assert.equal(decodeAtlasGlyphIndex(b.atlasGlyphIndex), b.glyphIndex);
        }
      }
    }

    // M318-R1 P2-3: a lazily baked glyph counts once as a glyph (logical base
    // slot); its native page cells are disclosed separately and queue for upload.
    assert.equal(page.glyphAtlasState.lazyBakedGlyphCount, 0);
    const lazyResult = page.updateSlot('hand-0', 'level', 'ZZ');
    const zSlot = glyphSlotIndex('Z'.charCodeAt(0));
    assert.deepEqual([...lazyResult.glyphAtlasLazyBakedSlots], [zSlot], 'one logical base slot per new glyph');
    assert.deepEqual([...lazyResult.glyphAtlasLazyBakedPageCells].slice().sort((a, b) => a - b), [96 + zSlot, 192 + zSlot, 288 + zSlot, 384 + zSlot]);
    assert.equal(page.glyphAtlasState.lazyBakedGlyphCount, 1, 'lazyBakedGlyphCount counts glyphs, not page cells');
    assert.deepEqual(page.glyphAtlasState.lastLazyBake.bakedSlots, [zSlot]);
    assert.equal(page.glyphAtlasState.lastLazyBake.pageCells.length, 4);
    assert.equal(page.glyphAtlasState.pendingUploadSlots.length, 5, 'base slot + 4 native page cells queued for sub-upload');
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe;
    else globalThis.__mountIRMeasureTextProbe = prev.probe;
  }
});


test('M318-R1: atlas height follows the native page plan and clamps to MAX_TEXTURE_SIZE', () => {
  assert.equal(ATLAS_BASE_HEIGHT, ATLAS_BASE_ROWS * ATLAS_CELL_H);
  assert.equal(ATLAS_BASE_HEIGHT, 432);
  assert.equal(ATLAS_HEIGHT, ATLAS_ROWS * ATLAS_CELL_H);
  assert.equal(atlasRowsForNativePages(0), ATLAS_BASE_ROWS);
  assert.equal(atlasHeightForNativePages(0), ATLAS_BASE_HEIGHT);
  assert.equal(atlasHeightForNativePages(4), ATLAS_HEIGHT);
  assert.equal(atlasHeightForNativePages(99), ATLAS_HEIGHT);
  assert.equal(atlasHeightForNativePages(-1), ATLAS_BASE_HEIGHT);

  // DPR1 / odd DPR: no native page, base-only plan (exact M315 512x432 footprint).
  const odd = resolveNativeGlyphPlan({ fontSizes: [16, 22], dpr: 1, maxTextureSize: 2048 });
  assert.equal(odd.ok, false);
  assert.equal(odd.maxPageIndex, 0);
  assert.equal(atlasHeightForPlan(odd), ATLAS_BASE_HEIGHT);

  // Even DPR with only 24px (fontPx 48): the 48px base page is the native page (index 0).
  const baseOnly = resolveNativeGlyphPlan({ fontSizes: [24], dpr: 2 });
  assert.equal(baseOnly.ok, true);
  assert.equal(baseOnly.maxPageIndex, 0);
  assert.equal(atlasHeightForPlan(baseOnly), ATLAS_BASE_HEIGHT);

  // Full preset plan on a desktop GL limit: base + 4 native pages = 18 packed
  // rows (1024x1296), unclamped.
  const full = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 16384 });
  assert.equal(full.maxPageIndex, 4);
  assert.equal(full.clampedByMaxTextureSize, false);
  assert.equal(atlasHeightForPlan(full), ATLAS_HEIGHT);
  assert.equal(atlasWidthForPlan(full), ATLAS_MAX_WIDTH);
  assert.equal(atlasHeightForPlan(full), 1296);
  assert.equal(atlasWidthForPlan(full), 1024);
  assert.ok(atlasHeightForPlan(full) <= 2048 && atlasWidthForPlan(full) <= 2048);

  // M333: the 2-column packing (1024x1296) fits the WebGL2 guaranteed minimum
  // MAX_TEXTURE_SIZE 2048 on both axes, so all 4 native pages stay available and
  // 22px keeps its native page (no legacy fallback, no clamp).
  assert.equal(maxNativePagesForTextureSize(2048), 4);
  assert.equal(maxNativePagesForTextureSize(2160), 4);
  assert.equal(maxNativePagesForTextureSize(16384), 4);
  assert.equal(maxNativePagesForTextureSize(512), 0);
  assert.equal(maxNativePagesForTextureSize(511), -1);
  assert.equal(maxNativePagesForTextureSize(undefined), ATLAS_NATIVE_PAGE_MAX);
  const atMin = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 2048 });
  assert.equal(atMin.ok, true);
  assert.equal(atMin.maxPageIndex, 4);
  assert.equal(atMin.clampedByMaxTextureSize, false);
  assert.equal(atMin.maxTextureSize, 2048);
  assert.equal(atlasHeightForPlan(atMin), ATLAS_HEIGHT);
  assert.equal(atlasWidthForPlan(atMin), ATLAS_MAX_WIDTH);
  assert.ok(atlasHeightForPlan(atMin) <= 2048 && atlasWidthForPlan(atMin) <= 2048);
  assert.equal(nativeGlyphPageForFontSize(atMin, 16).slotBase, 96);
  assert.equal(nativeGlyphPageForFontSize(atMin, 20).slotBase, 288);
  assert.equal(nativeGlyphPageForFontSize(atMin, 22).slotBase, 384, '22px keeps its native page at 2048');
  assert.equal(nativeGlyphPageForFontSize(atMin, 24).slotBase, 0, '48px base page still fits');

  // M333: a 1024 limit fits only two page row bands (2 columns x 2 bands = 4
  // pages): the plan clamps to 3 native pages (1024x864 <= 1024) and 22px falls
  // back to legacy geometry while 16/18/20px and the 24px base page stay native.
  assert.equal(maxNativePagesForTextureSize(1024), 3);
  assert.equal(maxNativePagesForTextureSize(1296), 4);
  assert.equal(maxNativePagesForTextureSize(1295), 3);
  const clamped = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 1024 });
  assert.equal(clamped.ok, true);
  assert.equal(clamped.maxPageIndex, 3);
  assert.equal(clamped.clampedByMaxTextureSize, true);
  assert.equal(clamped.maxTextureSize, 1024);
  assert.equal(atlasHeightForPlan(clamped), 12 * ATLAS_CELL_H);
  assert.equal(atlasWidthForPlan(clamped), ATLAS_MAX_WIDTH);
  assert.ok(atlasHeightForPlan(clamped) <= 1024 && atlasWidthForPlan(clamped) <= 1024);
  assert.equal(nativeGlyphPageForFontSize(clamped, 16).slotBase, 96);
  assert.equal(nativeGlyphPageForFontSize(clamped, 20).slotBase, 288);
  assert.equal(nativeGlyphPageForFontSize(clamped, 22), null, 'clamped size falls back to legacy geometry');
  assert.equal(nativeGlyphPageForFontSize(clamped, 24).slotBase, 0, '48px base page still fits');
  // A limit that cannot even hold the base page disables native pages entirely.
  const tooSmall = resolveNativeGlyphPlan({ fontSizes: [16, 22], dpr: 2, maxTextureSize: 300 });
  assert.equal(tooSmall.ok, false);
  assert.equal(tooSmall.disabledReason, 'max-texture-size');
  assert.equal(atlasHeightForPlan(tooSmall), ATLAS_BASE_HEIGHT);
});

test('M318-R1: u_atlasRect follows the dynamic dims; buildGlyphAtlas allocates only planned pages', () => {
  const base = atlasRectUniform(ATLAS_WIDTH, ATLAS_BASE_HEIGHT);
  // M333: the full capacity atlas is two page columns wide (1024x1296).
  const full = atlasRectUniform(ATLAS_MAX_WIDTH, ATLAS_HEIGHT);
  assert.deepEqual(base, [ATLAS_CELL_W / ATLAS_WIDTH, ATLAS_CELL_H / ATLAS_BASE_HEIGHT, 0.5 / ATLAS_WIDTH, 0.5 / ATLAS_BASE_HEIGHT]);
  assert.deepEqual(full, [ATLAS_CELL_W / ATLAS_MAX_WIDTH, ATLAS_CELL_H / ATLAS_HEIGHT, 0.5 / ATLAS_MAX_WIDTH, 0.5 / ATLAS_HEIGHT]);
  // Cell texel-center mapping is dimension-independent: cell (col, row) maps to
  // the same texel coordinates in the 512x432 DPR1 atlas and the 1024x1296
  // capacity atlas, so DPR1/DPR2 sampling is unchanged by the packed dimensions.
  for (let row = 0; row < ATLAS_BASE_ROWS; row += 1) {
    const expectedY0 = row * ATLAS_CELL_H + 0.5;
    const expectedY1 = (row + 1) * ATLAS_CELL_H - 0.5;
    for (const [rect, height] of [[base, ATLAS_BASE_HEIGHT], [full, ATLAS_HEIGHT]]) {
      assert.ok(Math.abs((row * rect[1] + rect[3]) * height - expectedY0) < 1e-9);
      assert.ok(Math.abs(((row + 1) * rect[1] - rect[3]) * height - expectedY1) < 1e-9);
    }
  }
  for (let col = 0; col < ATLAS_COLS; col += 1) {
    const expectedX0 = col * ATLAS_CELL_W + 0.5;
    const expectedX1 = (col + 1) * ATLAS_CELL_W - 0.5;
    for (const [rect, width] of [[base, ATLAS_WIDTH], [full, ATLAS_MAX_WIDTH]]) {
      assert.ok(Math.abs((col * rect[0] + rect[2]) * width - expectedX0) < 1e-9);
      assert.ok(Math.abs(((col + 1) * rect[0] - rect[2]) * width - expectedX1) < 1e-9);
    }
  }

  const prevDocument = globalThis.document;
  const makeCtx = () => ({
    font: '', fillStyle: '', textBaseline: '', textAlign: '',
    clears: [], fills: [],
    clearRect(x, y, w, h) { this.clears.push([x, y, w, h]); },
    fillText(ch, x, y) { this.fills.push([ch, x, y]); },
    measureText() { return { width: 12 }; },
  });
  globalThis.document = {
    createElement(tag) {
      const canvas = {
        tag, width: 0, height: 0, ctx: null,
        getContext(kind) {
          if (kind !== '2d') return null;
          if (!this.ctx) this.ctx = makeCtx();
          return this.ctx;
        },
      };
      return canvas;
    },
  };
  try {
    const dpr1 = buildGlyphAtlas(new Set(['1', '2']), { nativePlan: resolveNativeGlyphPlan({ fontSizes: [16, 22, 24], dpr: 1 }) });
    assert.equal(dpr1.canvas.width, ATLAS_WIDTH);
    assert.equal(dpr1.canvas.height, ATLAS_BASE_HEIGHT, 'DPR1 pays only the 432-row base page');
    assert.deepEqual(dpr1.canvas.ctx.clears[0], [0, 0, ATLAS_WIDTH, ATLAS_BASE_HEIGHT]);
    assert.equal(dpr1.metrics.atlasRows, ATLAS_BASE_ROWS);
    assert.equal(dpr1.metrics.atlasHeight, ATLAS_BASE_HEIGHT);

    const fullPlan = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 16384 });
    const dpr2 = buildGlyphAtlas(new Set(['1', '2']), { nativePlan: fullPlan });
    assert.equal(dpr2.canvas.width, ATLAS_MAX_WIDTH, 'M333: two page columns are allocated for native pages');
    assert.equal(dpr2.canvas.height, ATLAS_HEIGHT);
    assert.ok(dpr2.canvas.width <= 2048 && dpr2.canvas.height <= 2048);
    assert.equal(dpr2.metrics.atlasWidth, ATLAS_MAX_WIDTH);
    assert.equal(dpr2.metrics.atlasRows, ATLAS_ROWS);
    assert.equal(dpr2.metrics.precomputedNativePlan, fullPlan);

    // M333: at the WebGL2 minimum 2048 the full 5-page plan still allocates the
    // 1024x1296 capacity atlas (no clamp, 22px native keeps its page).
    const minPlan = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: WEBGL2_MIN_MAX_TEXTURE_SIZE });
    assert.equal(minPlan.maxPageIndex, 4);
    assert.equal(minPlan.clampedByMaxTextureSize, false);
    const minBuilt = buildGlyphAtlas(new Set(['1', '2']), { nativePlan: minPlan });
    assert.equal(minBuilt.canvas.width, ATLAS_MAX_WIDTH);
    assert.equal(minBuilt.canvas.height, ATLAS_HEIGHT);
    assert.ok(minBuilt.canvas.width <= 2048 && minBuilt.canvas.height <= 2048);
    assert.equal(minBuilt.metrics.atlasRows, ATLAS_ROWS);

    // A 1024 limit fits 4 pages (2 columns x 2 row bands) => 1024x864, 3 native pages.
    const clampedPlan = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 1024 });
    const clamped = buildGlyphAtlas(new Set(['1', '2']), { nativePlan: clampedPlan });
    assert.equal(clamped.canvas.width, ATLAS_MAX_WIDTH);
    assert.equal(clamped.canvas.height, 12 * ATLAS_CELL_H);
    assert.ok(clamped.canvas.height <= 1024 && clamped.canvas.width <= 1024);
    assert.equal(clamped.metrics.atlasRows, 12);
  } finally {
    if (prevDocument === undefined) delete globalThis.document;
    else globalThis.document = prevDocument;
  }
});

test('M318-R1: snapKernelGlyphItem is idempotent on already page-addressed native items', () => {
  const bundle = createFullSceneBundle();
  const plan = resolveNativeGlyphPlan({ fontSizes: [...collectTextFontSizes(bundle)], dpr: 2 });
  const gm = { ...createFallbackGlyphMetrics(), nativePlan: plan };
  const legacyGm = createFallbackGlyphMetrics();
  let checked = 0;
  for (const { node } of presetTextNodes()) {
    const legacy = computeTextSlotGeometry(node, legacyGm);
    const native = computeTextSlotGeometry(node, gm);
    if (!native.native) continue;
    const text = node.text || '11';
    const quads = computeTextQuadsLocal(text, native).quads;
    const baseCodes = [];
    for (let ci = 0; ci < text.length && baseCodes.length < legacy.maxChars; ci += 1) {
      const gi = glyphSlotIndex(text.charCodeAt(ci));
      if (gi >= 0) baseCodes.push(gi);
    }
    for (let q = 0; q < legacy.maxChars; q += 1) {
      const legacyRect = [legacy.baseX + q * legacy.stepX, legacy.designStartY, legacy.baseX + q * legacy.stepX + legacy.quadW, legacy.designStartY + legacy.designQuadH];
      const active = quads[q].active;
      const baseSlot = active ? baseCodes[q] : -1;
      const item = { kindLabel: 'glyph', node, localRect: legacyRect.slice(), rect: legacyRect.slice(), glyphIndex: baseSlot, active };
      const once = snapKernelGlyphItem(item, gm);
      const twice = snapKernelGlyphItem(once, gm);
      assert.equal(twice, once, `${node.id} slot ${q}: second snap returns the same item unchanged`);
      assert.equal(twice.glyphIndex, once.glyphIndex, `${node.id} slot ${q}: page index is not double-encoded`);
      if (active) {
        assert.equal(once.glyphIndex, native.atlasSlotBase + baseSlot);
        // M333: page-addressed indexes range over page*ATLAS_PAGE_SLOTS + slot
        // for the 5 packed pages (4 native + base), not a linear 30-row grid.
        assert.ok(once.glyphIndex < ATLAS_PAGE_MAX * ATLAS_PAGE_SLOTS, 'page index stays inside the packed page capacity');
        assert.equal(decodeAtlasGlyphIndex(once.glyphIndex), baseSlot);
      } else {
        assert.equal(once.glyphIndex, -1);
      }
      checked += 1;
    }
  }
  assert.ok(checked >= 25, `checked ${checked} native kernel glyph items`);
});

const GUARD_GL = {
  TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1,
  ACTIVE_TEXTURE: 0x84e0, TEXTURE_BINDING_2D: 0x8069,
  RGBA: 0x1908, RGBA8: 0x8058, RGBA32F: 0x8814, UNSIGNED_BYTE: 0x1401, FLOAT: 0x1406,
  VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b20,
  COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
  ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8, ELEMENT_ARRAY_BUFFER: 0x8893,
  TRIANGLE_STRIP: 0x0005, TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600, LINEAR: 0x2601, CLAMP_TO_EDGE: 0x812f,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241, UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_ALIGNMENT: 0x0cf5,
  VENDOR: 0x1f00, RENDERER: 0x1f01, VERSION: 0x1f02, SHADING_LANGUAGE_VERSION: 0x8b8c,
  DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, STENCIL_TEST: 0x0b90, BLEND: 0x0be2, SCISSOR_TEST: 0x0c11,
  SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, ONE: 1, COLOR_BUFFER_BIT: 0x4000,
  MAX_TEXTURE_SIZE: 0x0d33, FRAMEBUFFER_COMPLETE: 0x8cd5,
};

function makeGuardFakeGl(maxTextureSize) {
  const calls = { uniform4f: [], texImage2D: [], texSubImage2D: [] };
  let nextId = 1;
  let activeUnit = GUARD_GL.TEXTURE0;
  const boundByUnit = new Map();
  return {
    ...GUARD_GL,
    calls,
    activeTexture(unit) { activeUnit = unit; },
    getParameter(pname) {
      if (pname === GUARD_GL.ACTIVE_TEXTURE) return activeUnit;
      if (pname === GUARD_GL.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) || null;
      if (pname === GUARD_GL.MAX_TEXTURE_SIZE) return maxTextureSize;
      if (pname === GUARD_GL.COMPILE_STATUS || pname === GUARD_GL.LINK_STATUS) return true;
      if (pname === GUARD_GL.VENDOR) return 'fake-vendor';
      if (pname === GUARD_GL.RENDERER) return 'fake-renderer';
      if (pname === GUARD_GL.VERSION) return 'WebGL 2.0 (fake)';
      if (pname === GUARD_GL.SHADING_LANGUAGE_VERSION) return 'WebGL GLSL ES 3.00 (fake)';
      return 0;
    },
    bindTexture(target, tex) { boundByUnit.set(activeUnit, tex); },
    texImage2D(...args) { calls.texImage2D.push(args); },
    texSubImage2D(...args) { calls.texSubImage2D.push(args); },
    pixelStorei() {}, viewport() {}, disable() {}, enable() {}, blendFuncSeparate() {}, colorMask() {},
    clearColor() {}, clear() {}, scissor() {},
    useProgram() {}, uniform1f() {}, uniform1i() {}, uniform2f() {},
    uniform4f(loc, x, y, z, w) { calls.uniform4f.push({ loc, v: [x, y, z, w] }); },
    createShader() { return { _id: nextId++ }; },
    shaderSource() {}, compileShader() {}, getShaderParameter() { return true; }, getShaderInfoLog() { return ''; }, deleteShader() {},
    createProgram() { return { _id: nextId++ }; },
    attachShader() {}, linkProgram() {}, getProgramParameter() { return true; }, getProgramInfoLog() { return ''; },
    getUniformLocation(prog, name) { return name; },
    createBuffer() { return { _id: nextId++ }; },
    bindBuffer() {}, bufferData() {}, bufferSubData() {},
    createVertexArray() { return { _id: nextId++ }; },
    bindVertexArray() {}, enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    createTexture() { return { _id: nextId++ }; },
    texParameteri() {},
    bindFramebuffer() {}, createFramebuffer() { return { _id: nextId++ }; },
    framebufferTexture2D() {}, checkFramebufferStatus() { return GUARD_GL.FRAMEBUFFER_COMPLETE; },
    createRenderbuffer() { return { _id: nextId++ }; },
    renderbufferStorage() {}, framebufferRenderbuffer() {},
    createQuery() { return { _id: nextId++ }; },
    beginQuery() {}, endQuery() {}, getQueryParameter() { return true; }, deleteQuery() {},
    finish() {}, drawArraysInstanced() {},
    getExtension() { return null; },
  };
}

function withFakeDomGl(gl, dpr, fn) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCtx {
    constructor(canvas) {
      this.canvas = canvas;
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
    }
    measureText() { return { width: 10 }; }
    fillText() {}
    clearRect() {}
    drawImage() {}
  }
  const makeCanvas = () => ({
    width: 0,
    height: 0,
    style: {},
    _ctx: null,
    getContext(kind) {
      if (kind === '2d') {
        if (!this._ctx) this._ctx = new FakeCtx(this);
        return this._ctx;
      }
      if (kind === 'webgl2') return gl;
      return null;
    },
  });
  globalThis.CanvasRenderingContext2D = FakeCtx;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = dpr;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  try {
    return fn(makeCanvas);
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe;
    else globalThis.__mountIRMeasureTextProbe = prev.probe;
  }
}

test('M318-R1: MAX_TEXTURE_SIZE guard clamps native pages, sizes the atlas and updates u_atlasRect', () => {
  const bundle = createFullSceneBundle();
  const instances = [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
  const findBinding = (page, key, name) => {
    const comp = page.drawPlan.components.find((c) => c.key === key);
    assert.ok(comp, `component ${key}`);
    return comp.bindings.get(name);
  };

  // WebGL2 guaranteed minimum MAX_TEXTURE_SIZE = 2048: M333 packs the 5 pages
  // into 1024x1296 (both axes <= 2048), so all 4 native pages stay available —
  // 22px keeps its native page (no legacy fallback, no clamp) — and u_atlasRect
  // follows the 1024x1296 canvas.
  {
    const gl = makeGuardFakeGl(2048);
    withFakeDomGl(gl, 2, (makeCanvas) => {
      const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
      assert.equal(page.renderer.maxTextureSize, 2048);
      const res = page.mountIR(bundle, instances);
      assert.equal(res.ok, true);
      const plan = page.drawPlan.glyphMetrics.nativePlan;
      assert.equal(plan.maxTextureSize, 2048);
      assert.equal(plan.maxPageIndex, 4, 'base + 4 native pages fit 2048 with 2-column packing');
      assert.equal(plan.clampedByMaxTextureSize, false);
      assert.equal(page.drawPlan.glyphMetrics.nativePagesState.pages.size, 4);
      assert.equal(page.glyphAtlasState.canvas.width, ATLAS_MAX_WIDTH);
      assert.equal(page.glyphAtlasState.canvas.height, ATLAS_HEIGHT);
      assert.ok(page.glyphAtlasState.canvas.width <= 2048 && page.glyphAtlasState.canvas.height <= 2048);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasWidth, ATLAS_MAX_WIDTH);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasHeight, ATLAS_HEIGHT);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePageCount, 4);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasMaxTextureSize, 2048);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePlanClampedByMaxTextureSize, false);
      const crowns = findBinding(page, 'hud', 'leftCrowns');
      assert.equal(crowns.geometry.native, true, '22px stays native at 2048');
      assert.equal(crowns.geometry.atlasSlotBase, 384, '22px is native page 4');
      const level = findBinding(page, 'hand-0', 'level');
      assert.equal(level.geometry.native, true, '16px stays on its native page');
      assert.equal(level.geometry.atlasSlotBase, 96);
      const rectCalls = gl.calls.uniform4f.filter((c) => c.loc === 'u_atlasRect');
      assert.ok(rectCalls.length >= 1);
      assert.deepEqual(rectCalls.at(-1).v, atlasRectUniform(ATLAS_MAX_WIDTH, ATLAS_HEIGHT));
    });
  }

  // M333 clamp coverage: a 1024 limit fits 4 pages (1024x864) => 3 native pages,
  // 16/18/20px stay native and 22px falls back to legacy geometry.
  {
    const gl = makeGuardFakeGl(1024);
    withFakeDomGl(gl, 2, (makeCanvas) => {
      const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
      const res = page.mountIR(bundle, instances);
      assert.equal(res.ok, true);
      const plan = page.drawPlan.glyphMetrics.nativePlan;
      assert.equal(plan.maxPageIndex, 3, 'base + 3 native pages fit 1024');
      assert.equal(plan.clampedByMaxTextureSize, true);
      assert.equal(page.drawPlan.glyphMetrics.nativePagesState.pages.size, 3);
      assert.equal(page.glyphAtlasState.canvas.width, ATLAS_MAX_WIDTH);
      assert.equal(page.glyphAtlasState.canvas.height, 12 * ATLAS_CELL_H);
      assert.ok(page.glyphAtlasState.canvas.width <= 1024 && page.glyphAtlasState.canvas.height <= 1024);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasHeight, 12 * ATLAS_CELL_H);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePageCount, 3);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePlanClampedByMaxTextureSize, true);
      assert.equal(findBinding(page, 'hud', 'leftCrowns').geometry.native, undefined, '22px falls back to legacy geometry');
      const level = findBinding(page, 'hand-0', 'level');
      assert.equal(level.geometry.native, true, '16px stays on its native page');
      assert.equal(level.geometry.atlasSlotBase, 96);
      const rectCalls = gl.calls.uniform4f.filter((c) => c.loc === 'u_atlasRect');
      assert.ok(rectCalls.length >= 1);
      assert.deepEqual(rectCalls.at(-1).v, atlasRectUniform(ATLAS_MAX_WIDTH, 12 * ATLAS_CELL_H));
    });
  }

  // DPR1: base-only 512x432 atlas (M315/M318-R1 footprint, byte-identical), legacy geometry, 432px u_atlasRect.
  {
    const gl = makeGuardFakeGl(2048);
    withFakeDomGl(gl, 1, (makeCanvas) => {
      const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
      const res = page.mountIR(bundle, instances);
      assert.equal(res.ok, true);
      assert.equal(page.glyphAtlasState.canvas.width, ATLAS_WIDTH);
      assert.equal(page.glyphAtlasState.canvas.height, ATLAS_BASE_HEIGHT);
      assert.equal(page.drawPlan.glyphMetrics.nativePlan, undefined, 'odd DPR leaves geometry metrics legacy');
      assert.equal(page.glyphAtlasState.nativePlan.ok, false);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasHeight, ATLAS_BASE_HEIGHT);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePageCount, 0);
      assert.equal(findBinding(page, 'hud', 'leftCrowns').geometry.native, undefined);
      const rectCalls = gl.calls.uniform4f.filter((c) => c.loc === 'u_atlasRect');
      assert.ok(rectCalls.length >= 1);
      assert.deepEqual(rectCalls.at(-1).v, atlasRectUniform(ATLAS_WIDTH, ATLAS_BASE_HEIGHT));
    });
  }

  // Live renderer whose MAX_TEXTURE_SIZE could not be read (0/null): fail safe
  // to the WebGL2 guaranteed minimum 2048, where the packed 1024x1296 fulfils
  // the full 4-native-page plan unclamped.
  {
    assert.equal(WEBGL2_MIN_MAX_TEXTURE_SIZE, 2048);
    const gl = makeGuardFakeGl(0);
    withFakeDomGl(gl, 2, (makeCanvas) => {
      const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
      assert.equal(page.renderer.maxTextureSize, null, 'unreadable GL limit stays null on the renderer');
      const res = page.mountIR(bundle, instances);
      assert.equal(res.ok, true);
      assert.equal(page.glyphAtlasState.maxTextureSize, WEBGL2_MIN_MAX_TEXTURE_SIZE);
      assert.equal(page.drawPlan.glyphMetrics.nativePlan.maxPageIndex, 4);
      assert.equal(page.drawPlan.glyphMetrics.nativePlan.clampedByMaxTextureSize, false);
      assert.equal(page.glyphAtlasState.canvas.width, ATLAS_MAX_WIDTH);
      assert.equal(page.glyphAtlasState.canvas.height, ATLAS_HEIGHT);
    });
  }

  // Desktop GL limit: full 4 native pages (1024x1296 packed) and the matching u_atlasRect.
  {
    const gl = makeGuardFakeGl(16384);
    withFakeDomGl(gl, 2, (makeCanvas) => {
      const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
      const res = page.mountIR(bundle, instances);
      assert.equal(res.ok, true);
      const plan = page.drawPlan.glyphMetrics.nativePlan;
      assert.equal(plan.maxPageIndex, 4);
      assert.equal(plan.clampedByMaxTextureSize, false);
      assert.equal(page.glyphAtlasState.canvas.width, ATLAS_MAX_WIDTH);
      assert.equal(page.glyphAtlasState.canvas.height, ATLAS_HEIGHT);
      assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePlanClampedByMaxTextureSize, false);
      const rectCalls = gl.calls.uniform4f.filter((c) => c.loc === 'u_atlasRect');
      assert.ok(rectCalls.length >= 1);
      assert.deepEqual(rectCalls.at(-1).v, atlasRectUniform(ATLAS_MAX_WIDTH, ATLAS_HEIGHT));
    });
  }
});
