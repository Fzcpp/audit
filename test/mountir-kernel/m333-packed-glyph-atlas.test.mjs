// M333: native glyph atlas pages packed two per row band so base + 4 native
// pages fit the WebGL2 guaranteed minimum MAX_TEXTURE_SIZE 2048 (1024x1296
// instead of 512x2160). Base page keeps its 16x6 = 512x432 coordinates, a
// base-only plan allocates the exact 512x432 atlas, and the shader maps
// page = floor(g / 96) / slot = g - page*96 to the packed grid. These tests
// pin the packed layout, the 2048 plan (4 native pages, 22px native, no
// clamp), the shader/JS addressing parity, the texel-center sampling of every
// page cell, the bake positions and the end-to-end fake-GL mount.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_BASE_HEIGHT,
  ATLAS_BASE_ROWS,
  ATLAS_COLS,
  ATLAS_CELL_H,
  ATLAS_CELL_W,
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
  WEBGL2_MIN_MAX_TEXTURE_SIZE,
  atlasHeightForNativePages,
  atlasHeightForPlan,
  atlasPageLayout,
  atlasRectUniform,
  atlasRowsForNativePages,
  atlasWidthForNativePages,
  atlasWidthForPlan,
  bakeGlyphsIntoAtlas,
  buildGlyphAtlas,
  collectUsedGlyphCodePoints,
  createFallbackGlyphMetrics,
  ensureNativeGlyphPages,
  glyphCellOrigin,
  glyphSlotIndex,
  maxNativePagesForTextureSize,
  nativeAtlasFont,
  nativeGlyphPageForFontSize,
  resolveNativeGlyphPlan,
} from '../../prototypes/mountir/text-atlas.mjs';
import { FRAGMENT_SHADER, VERTEX_SHADER } from '../../prototypes/mountir/shaders.mjs';
import { computeTextSlotGeometry } from '../../prototypes/mountir/draw-plan.mjs';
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

test('M333: two-column page packing fits 5 pages in 1024x1296 and keeps the 512x432 base page', () => {
  assert.equal(ATLAS_COLS, 16);
  assert.equal(ATLAS_BASE_ROWS, 6);
  assert.equal(ATLAS_PAGE_SLOTS, 96);
  assert.equal(ATLAS_PAGE_COLS, 2);
  assert.equal(ATLAS_NATIVE_PAGE_MAX, 4);
  assert.equal(ATLAS_PAGE_MAX, 5);
  assert.equal(ATLAS_PAGE_ROW_BANDS, 3);
  assert.equal(ATLAS_ROWS, 18);
  assert.equal(ATLAS_WIDTH, 512);
  assert.equal(ATLAS_MAX_WIDTH, 1024);
  assert.equal(ATLAS_BASE_HEIGHT, 432);
  assert.equal(ATLAS_HEIGHT, 1296);
  assert.ok(ATLAS_MAX_WIDTH <= WEBGL2_MIN_MAX_TEXTURE_SIZE);
  assert.ok(ATLAS_HEIGHT <= WEBGL2_MIN_MAX_TEXTURE_SIZE);
  assert.equal(WEBGL2_MIN_MAX_TEXTURE_SIZE, 2048);

  // Packed page origins: page p at column band p % 2, row band floor(p / 2).
  const expectedOrigins = [
    [0, 0],
    [512, 0],
    [0, 432],
    [512, 432],
    [0, 864],
  ];
  for (let p = 0; p <= ATLAS_NATIVE_PAGE_MAX; p += 1) {
    const layout = atlasPageLayout(p);
    assert.equal(layout.colBand, p % 2);
    assert.equal(layout.rowBand, Math.floor(p / 2));
    assert.deepEqual([layout.originX, layout.originY], expectedOrigins[p]);
    assert.ok(layout.originX + ATLAS_WIDTH <= ATLAS_MAX_WIDTH);
    assert.ok(layout.originY + ATLAS_BASE_HEIGHT <= ATLAS_HEIGHT);
  }
  // Page rects are pairwise disjoint and stay inside the 1024x1296 capacity.
  for (let a = 0; a <= ATLAS_NATIVE_PAGE_MAX; a += 1) {
    for (let b = a + 1; b <= ATLAS_NATIVE_PAGE_MAX; b += 1) {
      const [ax, ay] = expectedOrigins[a];
      const [bx, by] = expectedOrigins[b];
      const disjoint = ax + ATLAS_WIDTH <= bx || bx + ATLAS_WIDTH <= ax || ay + ATLAS_BASE_HEIGHT <= by || by + ATLAS_BASE_HEIGHT <= ay;
      assert.ok(disjoint, `pages ${a} and ${b} must not overlap`);
    }
  }

  // Dimension helpers per plan maxPageIndex (0 = base only, 4 = base + 4 native).
  assert.equal(atlasRowsForNativePages(0), 6);
  assert.equal(atlasWidthForNativePages(0), 512);
  assert.equal(atlasHeightForNativePages(0), 432);
  assert.equal(atlasRowsForNativePages(1), 6);
  assert.equal(atlasWidthForNativePages(1), 1024);
  assert.equal(atlasHeightForNativePages(1), 432);
  assert.equal(atlasRowsForNativePages(2), 12);
  assert.equal(atlasWidthForNativePages(2), 1024);
  assert.equal(atlasHeightForNativePages(2), 864);
  assert.equal(atlasRowsForNativePages(3), 12);
  assert.equal(atlasHeightForNativePages(3), 864);
  assert.equal(atlasRowsForNativePages(4), 18);
  assert.equal(atlasWidthForNativePages(4), 1024);
  assert.equal(atlasHeightForNativePages(4), 1296);
  assert.equal(atlasHeightForNativePages(99), 1296);
  assert.equal(atlasWidthForNativePages(-1), 512);
  assert.equal(atlasHeightForNativePages(-1), 432);

  // Base page cell coordinates are bit-for-bit the M318 16x6 grid.
  assert.deepEqual(glyphCellOrigin(0), { col: 0, row: 0, x: 0, y: 0 });
  assert.deepEqual(glyphCellOrigin(1), { col: 1, row: 0, x: 32, y: 0 });
  assert.deepEqual(glyphCellOrigin(15), { col: 15, row: 0, x: 480, y: 0 });
  assert.deepEqual(glyphCellOrigin(16), { col: 0, row: 1, x: 0, y: 72 });
  assert.deepEqual(glyphCellOrigin(94), { col: 14, row: 5, x: 448, y: 360 });
});

test('M333: 2048 MAX_TEXTURE_SIZE keeps all 4 native pages and 22px native (no clamp)', () => {
  // Capacity limits across the packed two-column layout.
  assert.equal(maxNativePagesForTextureSize(2048), 4);
  assert.equal(maxNativePagesForTextureSize(16384), 4);
  assert.equal(maxNativePagesForTextureSize(1296), 4);
  assert.equal(maxNativePagesForTextureSize(1295), 3);
  assert.equal(maxNativePagesForTextureSize(1024), 3);
  assert.equal(maxNativePagesForTextureSize(1023), 0);
  assert.equal(maxNativePagesForTextureSize(512), 0);
  assert.equal(maxNativePagesForTextureSize(511), -1);
  assert.equal(maxNativePagesForTextureSize(431), -1);
  assert.equal(maxNativePagesForTextureSize(undefined), ATLAS_NATIVE_PAGE_MAX);

  const plan2048 = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 2048 });
  assert.equal(plan2048.ok, true);
  assert.equal(plan2048.maxTextureSize, 2048);
  assert.equal(plan2048.maxPageIndex, 4, '2048 holds base + 4 native pages');
  assert.equal(plan2048.clampedByMaxTextureSize, false);
  assert.deepEqual([...plan2048.nativePxSet].sort((a, b) => a - b), [32, 36, 40, 44, 48]);
  assert.equal(plan2048.pageByPx.get(48).slotBase, 0);
  assert.equal(plan2048.pageByPx.get(32).slotBase, 96);
  assert.equal(plan2048.pageByPx.get(36).slotBase, 192);
  assert.equal(plan2048.pageByPx.get(40).slotBase, 288);
  assert.equal(plan2048.pageByPx.get(44).slotBase, 384);
  // 22px (fontPx 44 at DPR2, the hud:leftCrownText worst sample) stays native.
  const crown22 = nativeGlyphPageForFontSize(plan2048, 22);
  assert.ok(crown22, '22px must not fall back to legacy geometry at 2048');
  assert.equal(crown22.P, 44);
  assert.equal(crown22.slotBase, 384);
  assert.equal(nativeGlyphPageForFontSize(plan2048, 24).slotBase, 0);
  assert.equal(nativeGlyphPageForFontSize(plan2048, 16).slotBase, 96);
  assert.equal(atlasWidthForPlan(plan2048), 1024);
  assert.equal(atlasHeightForPlan(plan2048), 1296);
  assert.ok(atlasWidthForPlan(plan2048) <= 2048 && atlasHeightForPlan(plan2048) <= 2048);

  // The 2048 plan resolves identical text geometry to the unclamped desktop
  // plan for every preset node (22px included), so DPR2 pixels stay on the
  // same 1:1 native quads.
  const gm2048 = { ...createFallbackGlyphMetrics(), nativePlan: plan2048 };
  const planUnlimited = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2 });
  const gmUnlimited = { ...createFallbackGlyphMetrics(), nativePlan: planUnlimited };
  let checked = 0;
  for (const { node } of presetTextNodes()) {
    const a = computeTextSlotGeometry(node, gm2048);
    const b = computeTextSlotGeometry(node, gmUnlimited);
    assert.deepEqual(a, b, `${node.id} ${node.fontSize}px geometry under 2048 matches unclamped`);
    assert.equal(a.native, true, `${node.id} stays native at 2048`);
    assert.equal(a.quadW, (ATLAS_CELL_W - 1) / 2);
    assert.equal(a.quadH, (ATLAS_CELL_H - 1) / 2);
    checked += 1;
  }
  assert.ok(checked >= 9);

  // A 1024 limit still clamps to 3 native pages and 22px falls back to legacy;
  // the clamped atlas is 1024x864, inside both axes of the limit.
  const plan1024 = resolveNativeGlyphPlan({ fontSizes: [16, 18, 20, 22, 24], dpr: 2, maxTextureSize: 1024 });
  assert.equal(plan1024.maxPageIndex, 3);
  assert.equal(plan1024.clampedByMaxTextureSize, true);
  assert.equal(nativeGlyphPageForFontSize(plan1024, 22), null);
  assert.equal(nativeGlyphPageForFontSize(plan1024, 20).slotBase, 288);
  assert.equal(atlasWidthForPlan(plan1024), 1024);
  assert.equal(atlasHeightForPlan(plan1024), 864);
  assert.ok(atlasWidthForPlan(plan1024) <= 1024 && atlasHeightForPlan(plan1024) <= 1024);
});

test('M333: shader page mapping matches glyphCellOrigin for every packed glyph index', () => {
  // The vertex shader must carry the packed-page decode derived from the atlas
  // constants (not the old mod 16 / floor 16 stack grid).
  for (const fragment of [
    'float g = a_aux0.x;',
    'float gPos = max(g, 0.0);',
    'float page = floor(gPos / 96.0);',
    'float slot = gPos - page * 96.0;',
    'float pageRow = floor(page / 2.0);',
    'float pageCol = page - pageRow * 2.0;',
    'float col = pageCol * 16.0 + mod(slot, 16.0);',
    'float row = pageRow * 6.0 + floor(slot / 16.0);',
  ]) {
    assert.ok(VERTEX_SHADER.includes(fragment), `shader must contain ${fragment}`);
  }
  assert.equal(VERTEX_SHADER.includes('mod(max(g, 0.0), 16.0)'), false, 'old stacked-page addressing is gone');
  // Inactive glyph quads (glyphIndex -1) must still reach the fragment discard:
  // v_glyph stays the raw a_aux0.x, never the clamped UV address.
  assert.ok(VERTEX_SHADER.includes('v_glyph = g;'));
  assert.ok(FRAGMENT_SHADER.includes('if (v_glyph < -0.5) discard;'));

  // JS mirror of the GLSL math for every page*96 + slot address (0..479).
  for (let g = 0; g < ATLAS_PAGE_MAX * ATLAS_PAGE_SLOTS; g += 1) {
    const page = Math.floor(g / 96);
    const slot = g - page * 96;
    const pageRow = Math.floor(page / 2);
    const pageCol = page - pageRow * 2;
    const col = pageCol * 16 + (slot % 16);
    const row = pageRow * 6 + Math.floor(slot / 16);
    const origin = glyphCellOrigin(g);
    assert.equal(origin.col, col, `g=${g} col`);
    assert.equal(origin.row, row, `g=${g} row`);
    assert.equal(origin.x, col * ATLAS_CELL_W, `g=${g} x`);
    assert.equal(origin.y, row * ATLAS_CELL_H, `g=${g} y`);
    const pageLayout = atlasPageLayout(page);
    assert.ok(origin.x >= pageLayout.originX && origin.x + ATLAS_CELL_W <= pageLayout.originX + ATLAS_WIDTH);
    assert.ok(origin.y >= pageLayout.originY && origin.y + ATLAS_CELL_H <= pageLayout.originY + ATLAS_BASE_HEIGHT);
  }

  // Non-glyph primModes do not consume v_uv: the fragment shader declares v_uv
  // and samples the glyph atlas only in primMode 5; the vector SDF branches stay intact.
  const fragmentUvRefs = (FRAGMENT_SHADER.match(/\bv_uv\b/g) || []).length;
  assert.equal(fragmentUvRefs, 2, 'v_uv is declared once and consumed only by glyph primMode 5');
  assert.equal((FRAGMENT_SHADER.match(/texture\(u_glyphTex, v_uv\)/g) || []).length, 1);
  assert.ok(FRAGMENT_SHADER.includes('in vec2 v_uv;'));
  assert.ok(FRAGMENT_SHADER.includes('if (primMode == 5)'));
  assert.ok(FRAGMENT_SHADER.includes('texture(u_glyphTex, v_uv).a'));
  assert.ok(FRAGMENT_SHADER.includes('primMode == 0') && FRAGMENT_SHADER.includes('primMode == 1') && FRAGMENT_SHADER.includes('primMode == 2'));
  assert.ok(VERTEX_SHADER.includes('bool glyphPrim = abs(mod(a_mat_t_opacity_prim.w, 256.0) - 5.0) < 0.5;'));
  assert.ok(VERTEX_SHADER.includes('if (!glyphPrim && axisAligned)'));
});

test('M333: u_atlasRect maps every page cell to exact texel centers in its packed page rect', () => {
  const cellW = ATLAS_CELL_W;
  const cellH = ATLAS_CELL_H;
  const checkTexels = (pageIndex, slot, width, height, rect) => {
    const g = pageIndex * ATLAS_PAGE_SLOTS + slot;
    const origin = glyphCellOrigin(g);
    const uv0x = origin.col * rect[0] + rect[2];
    const uv1x = (origin.col + 1) * rect[0] - rect[2];
    const uv0y = origin.row * rect[1] + rect[3];
    const uv1y = (origin.row + 1) * rect[1] - rect[3];
    assert.ok(Math.abs(uv0x * width - (origin.x + 0.5)) < 1e-9, `g=${g} u0`);
    assert.ok(Math.abs(uv1x * width - (origin.x + cellW - 0.5)) < 1e-9, `g=${g} u1`);
    assert.ok(Math.abs(uv0y * height - (origin.y + 0.5)) < 1e-9, `g=${g} v0`);
    assert.ok(Math.abs(uv1y * height - (origin.y + cellH - 0.5)) < 1e-9, `g=${g} v1`);
    return [origin.x + 0.5, origin.y + 0.5, origin.x + cellW - 0.5, origin.y + cellH - 0.5];
  };

  const baseRect = atlasRectUniform(ATLAS_WIDTH, ATLAS_BASE_HEIGHT);
  const fullRect = atlasRectUniform(ATLAS_MAX_WIDTH, ATLAS_HEIGHT);
  for (let p = 0; p < ATLAS_PAGE_MAX; p += 1) {
    for (const slot of [0, 1, 18, 47, 48, 94]) {
      const fullTexels = checkTexels(p, slot, ATLAS_MAX_WIDTH, ATLAS_HEIGHT, fullRect);
      if (p === 0) {
        // Base-page cells sample the exact same absolute texel coordinates in the
        // 512x432 DPR1 atlas and the 1024x1296 capacity atlas.
        const baseTexels = checkTexels(0, slot, ATLAS_WIDTH, ATLAS_BASE_HEIGHT, baseRect);
        assert.deepEqual(baseTexels, fullTexels);
      } else {
        // Native page cells land inside the page's packed rect and never overlap
        // the base page (0..511, 0..431).
        const layout = atlasPageLayout(p);
        assert.ok(fullTexels[0] > layout.originX && fullTexels[2] < layout.originX + ATLAS_WIDTH);
        assert.ok(fullTexels[1] > layout.originY && fullTexels[3] < layout.originY + ATLAS_BASE_HEIGHT);
      }
    }
  }
});

test('M333: native page bake writes into the packed page rects and lazy cells stay inside 1024x1296', () => {
  const bundle = createFullSceneBundle();
  const norm = normalizeBundle(bundle);
  const instances = [
    ...buildDeckShellInstances(),
    ...buildDeckCardInstances({ count: 22 }),
    ...buildHudInstances({ handCount: 5 }),
  ];
  const used = [...collectUsedGlyphCodePoints(norm, instances)];
  assert.equal(used.length, 11);
  const { ctx, calls } = makeRecordingCtx();
  const metrics = {
    ...createFallbackGlyphMetrics(),
    nativeDpr: 2,
    atlasCtx: ctx,
    atlasCanvas: {},
  };
  const plan = ensureNativeGlyphPages(metrics, { bundle: norm, instancesData: instances });
  assert.equal(plan.ok, true);
  assert.equal(metrics.nativePagesState.pages.size, 4);
  assert.equal(calls.measureText.length, 0);
  assert.equal(calls.fillText.length, 4 * used.length);

  for (const page of metrics.nativePagesState.pages.values()) {
    const layout = atlasPageLayout(page.pageIndex);
    const pageCalls = calls.fillText.filter((c) => c.font === nativeAtlasFont(page.P));
    assert.equal(pageCalls.length, used.length);
    for (const call of pageCalls) {
      const slot = glyphSlotIndex(call.ch.charCodeAt(0));
      const expectedX = layout.originX + (slot % ATLAS_COLS) * ATLAS_CELL_W + ATLAS_CELL_W / 2;
      const expectedY = layout.originY + Math.floor(slot / ATLAS_COLS) * ATLAS_CELL_H + ATLAS_RASTER_BASELINE;
      assert.equal(call.x, expectedX, `P=${page.P} slot ${slot} x in packed page rect`);
      assert.equal(call.y, expectedY, `P=${page.P} slot ${slot} y in packed page rect`);
      assert.ok(call.x >= layout.originX && call.x < layout.originX + ATLAS_WIDTH);
      assert.ok(call.y >= layout.originY && call.y < layout.originY + ATLAS_BASE_HEIGHT);
    }
  }
  // 32px page 1 lives in the right column (x >= 512), 36px page 2 in row band 1
  // (y >= 432), 40px page 3 in band (1, 1), 44px page 4 in band (2, 0) (y >= 864).
  const callsOfFont = (px) => calls.fillText.filter((c) => c.font === nativeAtlasFont(px));
  assert.ok(callsOfFont(32).every((c) => c.x >= 512 && c.y < 432));
  assert.ok(callsOfFont(36).every((c) => c.x < 512 && c.y >= 432 && c.y < 864));
  assert.ok(callsOfFont(40).every((c) => c.x >= 512 && c.y >= 432 && c.y < 864));
  assert.ok(callsOfFont(44).every((c) => c.x < 512 && c.y >= 864));

  // Base 48px page bake stays on the unchanged 16x6 grid (slot 94 = col 14, row 5).
  const baseCalls = [];
  const baseCtx = {
    font: '', fillStyle: '', textBaseline: '', textAlign: '',
    measureText() { return { width: 10 }; },
    fillText(ch, x, y) { baseCalls.push({ ch, x, y }); },
  };
  bakeGlyphsIntoAtlas(baseCtx, createFallbackGlyphMetrics(), [0x7e]);
  assert.equal(baseCalls.length, 1);
  assert.equal(baseCalls[0].x, 14 * ATLAS_CELL_W + ATLAS_CELL_W / 2);
  assert.equal(baseCalls[0].y, 5 * ATLAS_CELL_H + ATLAS_RASTER_BASELINE);

  // Lazy glyph: page cells for all four native pages decode inside 1024x1296.
  calls.fillText.length = 0;
  const lazy = bakeGlyphsIntoAtlas(ctx, metrics, [0x5a]);
  const zSlot = 0x5a - 0x20;
  assert.deepEqual(lazy.bakedSlots, [zSlot]);
  assert.deepEqual(lazy.pageCells.slice().sort((a, b) => a - b), [96 + zSlot, 192 + zSlot, 288 + zSlot, 384 + zSlot].sort((a, b) => a - b));
  for (const cell of lazy.pageCells) {
    const origin = glyphCellOrigin(cell);
    assert.ok(origin.x >= 0 && origin.x + ATLAS_CELL_W <= ATLAS_MAX_WIDTH, `cell ${cell} inside 1024 width`);
    assert.ok(origin.y >= 0 && origin.y + ATLAS_CELL_H <= ATLAS_HEIGHT, `cell ${cell} inside 1296 height`);
  }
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

function makeFakeGl(maxTextureSize) {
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

test('M333: DPR2 fake-GL mount at MAX_TEXTURE_SIZE 2048 uploads 1024x1296 with 22px native', () => {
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
  const aux0Of = (page, binding, i) => page.drawPlan.pool.slotF32[binding.glyphFloatOffsets[i]];

  const gl = makeFakeGl(2048);
  withFakeDomGl(gl, 2, (makeCanvas) => {
    const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
    assert.equal(page.renderer.maxTextureSize, 2048);
    const res = page.mountIR(bundle, instances);
    assert.equal(res.ok, true);
    const plan = page.drawPlan.glyphMetrics.nativePlan;
    assert.equal(plan.maxPageIndex, 4);
    assert.equal(plan.clampedByMaxTextureSize, false);
    assert.equal(page.drawPlan.glyphMetrics.nativePagesState.pages.size, 4);
    const atlasCanvas = page.glyphAtlasState.canvas;
    assert.equal(atlasCanvas.width, 1024);
    assert.equal(atlasCanvas.height, 1296);
    assert.ok(atlasCanvas.width <= 2048 && atlasCanvas.height <= 2048);
    assert.equal(res.info.kernelPathEvidence.glyphAtlasWidth, 1024);
    assert.equal(res.info.kernelPathEvidence.glyphAtlasHeight, 1296);
    assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePageCount, 4);
    assert.equal(res.info.kernelPathEvidence.glyphAtlasMaxTextureSize, 2048);
    assert.equal(res.info.kernelPathEvidence.glyphAtlasNativePlanClampedByMaxTextureSize, false);

    // 22px hud:leftCrownText keeps native page 4 geometry at 2048; 24px timer
    // stays on the base page; 16px hand level stays on page 1.
    const crowns = findBinding(page, 'hud', 'leftCrowns');
    assert.equal(crowns.geometry.native, true, '22px native at 2048');
    assert.equal(crowns.geometry.atlasSlotBase, 384);
    const crownSlot0 = glyphSlotIndex('0'.charCodeAt(0));
    assert.equal(aux0Of(page, crowns, 0), 384 + crownSlot0);
    const crownBox = page.drawPlan.getLogicalBoxes('hud').find((b) => b.poolSlot === crowns.quadPoolSlots[0]);
    assert.equal(crownBox.glyphIndex, crownSlot0);
    assert.equal(crownBox.atlasGlyphIndex, 384 + crownSlot0);
    assert.ok(Math.abs(crownBox.rect[2] - crownBox.rect[0] - 15.5) < 1e-4);
    assert.ok(Math.abs(crownBox.rect[3] - crownBox.rect[1] - 35.5) < 1e-4);

    const timer = findBinding(page, 'hud', 'timer');
    assert.equal(timer.geometry.atlasSlotBase, 0);
    const level = findBinding(page, 'hand-0', 'level');
    assert.equal(level.geometry.native, true);
    assert.equal(level.geometry.atlasSlotBase, 96);

    // u_atlasRect matches the uploaded 1024x1296 canvas.
    const rectCalls = gl.calls.uniform4f.filter((c) => c.loc === 'u_atlasRect');
    assert.ok(rectCalls.length >= 1);
    assert.deepEqual(rectCalls.at(-1).v, atlasRectUniform(1024, 1296));
    // The full atlas upload passed the 1024x1296 canvas to texImage2D.
    const fullUploads = gl.calls.texImage2D.filter((args) => args[args.length - 1] === atlasCanvas);
    assert.ok(fullUploads.length >= 1, 'glyph atlas canvas uploaded');
    assert.equal(fullUploads.at(-1)[0], GUARD_GL.TEXTURE_2D);
  });

  // DPR1 remains the exact 512x432 base page.
  const gl1 = makeFakeGl(2048);
  withFakeDomGl(gl1, 1, (makeCanvas) => {
    const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: makeCanvas() });
    const res = page.mountIR(bundle, instances);
    assert.equal(res.ok, true);
    assert.equal(page.glyphAtlasState.canvas.width, 512);
    assert.equal(page.glyphAtlasState.canvas.height, 432);
    assert.equal(page.drawPlan.glyphMetrics.nativePlan, undefined);
    const rectCalls = gl1.calls.uniform4f.filter((c) => c.loc === 'u_atlasRect');
    assert.deepEqual(rectCalls.at(-1).v, atlasRectUniform(512, 432));
  });
});
