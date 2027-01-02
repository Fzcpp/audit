// M908 regression: crossy-road modal CJK text blank while menu Latin text
// painted, with drawnGlyphs identical. Root cause was in the air-texture
// upload path, not packing: createTextureManager deduped unit-0 binds from
// its own cache, but the renderer/canvas host rebind unit 0 directly every
// frame (TEXTURE_UNIT_MAIN=0). After the menu frame, the cache still claimed
// the atlas handle was bound; the modal's newly rasterized CJK glyphs were
// then texSubImage2D'd into whichever texture external code had bound last,
// leaving the atlas texture with only the stale menu contents. The upload
// paths (createTexture / updateSubTexture) now verify the live
// TEXTURE_BINDING_2D via getParameter and bind explicitly on mismatch or
// unknown, deduping only when GL confirms the handle is bound.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createMockGL, GL } from './helpers.mjs';

const TEXTURE_BINDING_2D = 0x8069;

// Crossy tutorial modal strings (games/crossy-road/site/game.html):
// eyebrow "新手指南", title "三步，过马路", steps "按住蓄力" / "拖动选方向" /
// "松手起跳", buttons "开始过马路" / "先看看菜单".
const MODAL_TEXT = [
  '新手指南',
  '三步，过马路',
  '按住蓄力',
  '拖动选方向',
  '松手起跳',
  '开始过马路',
  '先看看菜单',
];

// Make the mock answer getParameter(TEXTURE_BINDING_2D) truthfully, like
// real WebGL2 (the shared helper returns null for every other pname).
function patchLiveBinding(gl) {
  const original = gl.getParameter.bind(gl);
  gl.getParameter = function patchedGetParameter(pname) {
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) ?? null;
    return original(pname);
  };
  return gl;
}

function stampCell(data, pageWidth, cellX, cellY, cellW, cellH, ink) {
  for (let row = 0; row < cellH; row += 1) {
    for (let col = 0; col < cellW; col += 1) {
      data[(cellY + row) * pageWidth + (cellX + col)] = ink;
    }
  }
}

function countInk(backing) {
  let count = 0;
  for (const byte of backing) if (byte > 0) count += 1;
  return count;
}

test('M908 CJK modal glyph upload lands in the atlas texture after an external unit-0 rebind', () => {
  const gl = patchLiveBinding(createMockGL());
  const tm = createTextureManager({ gl });
  const W = 256;
  const H = 256;
  const page = new Uint8Array(W * H);

  // Menu frame: Latin glyphs stamped top-left, atlas page texture created.
  stampCell(page, W, 2, 2, 4, 4, 255);
  const atlasTex = tm.createTexture({ width: W, height: H, format: 'r8', data: page });
  const atlasHandle = tm.getTextureHandle(atlasTex);
  assert.equal(countInk(atlasHandle.backing), 16);

  // Between frames the renderer binds an image texture directly on unit 0
  // (TEXTURE_UNIT_MAIN), then the modal opens and its CJK glyphs rasterize
  // into new cells of the same atlas page.
  const imageHandle = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, imageHandle);
  gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 4, 4);
  assert.equal(gl.boundByUnit.get(0), imageHandle);

  const modalChars = MODAL_TEXT.join('');
  let cellX = 32;
  let cellY = 32;
  for (const ch of modalChars) {
    assert.ok(Number.isFinite(ch.codePointAt(0)));
    stampCell(page, W, cellX, cellY, 4, 4, 200);
    cellX += 8;
    if (cellX > W - 16) {
      cellX = 32;
      cellY += 8;
    }
  }

  // Full-page re-upload (what the texture pipeline does on atlas growth)
  // must reach the atlas texture, not the externally bound image texture.
  tm.updateSubTexture(atlasTex, { x: 0, y: 0, width: W, height: H, data: page });

  assert.equal(gl.boundByUnit.get(0), atlasHandle, 'upload rebinds the atlas handle on unit 0');
  assert.equal(countInk(atlasHandle.backing), 16 + modalChars.length * 16);
  assert.equal(atlasHandle.backing[32 * W + 32], 200, 'first modal CJK cell ink present');
  assert.equal(countInk(imageHandle.backing), 0, 'no glyph ink leaked into the image texture');
});

test('M908 update dedups only when GL confirms the handle is still bound', () => {
  const gl = patchLiveBinding(createMockGL());
  const tm = createTextureManager({ gl });
  const W = 64;
  const H = 64;
  const page = new Uint8Array(W * H);
  const tex = tm.createTexture({ width: W, height: H, format: 'r8', data: page });

  const bindsAfterCreate = gl.callsTo('bindTexture').length;
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: page });
  assert.equal(gl.callsTo('bindTexture').length, bindsAfterCreate, 'confirmed-bound upload issues no GL bind');
  assert.equal(tm.getCumulativeStats().suppressedBinds, 1);

  // External rebind invalidates the confirmation: next upload binds again.
  const external = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, external);
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: page });
  assert.equal(gl.boundByUnit.get(0), tm.getTextureHandle(tex));
});

test('M908 explicit bind with minimal GL query surface and fail-closed throwing getParameter', () => {
  // Minimal GL query surface reporting null for TEXTURE_BINDING_2D: live
  // binding cannot confirm the handle, so uploads must bind explicitly.
  const gl = patchLiveBinding(createMockGL());
  const enabledCaps = new Set();
  gl.isEnabled = (cap) => enabledCaps.has(cap);
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => (pname === TEXTURE_BINDING_2D ? null : baseGetParameter(pname));
  const tm = createTextureManager({ gl });
  const W = 32;
  const H = 32;
  const page = new Uint8Array(W * H);
  const tex = tm.createTexture({ width: W, height: H, format: 'r8', data: page });
  const handle = tm.getTextureHandle(tex);

  const external = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, external);
  gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, 4, 4);

  stampCell(page, W, 4, 4, 4, 4, 255);
  tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: page });
  assert.equal(countInk(handle.backing), 16);
  assert.equal(gl.boundByUnit.get(0), handle);

  // ADR-037: a throwing getParameter fails closed with typed cause and never uploads.
  const boom = new Error('getParameter boom');
  gl.getParameter = () => { throw boom; };
  stampCell(page, W, 12, 12, 4, 4, 255);
  assert.throws(
    () => tm.updateSubTexture(tex, { x: 0, y: 0, width: W, height: H, data: page }),
    (err) => {
      let cur = err;
      while (cur) {
        if (cur === boom) return true;
        cur = cur.cause;
      }
      return false;
    },
  );
  assert.equal(countInk(handle.backing), 16, 'no upload performed after getParameter failure');
});

test('M908 createTexture binds its own storage even after external unit-0 rebinds', () => {
  const gl = patchLiveBinding(createMockGL());
  const tm = createTextureManager({ gl });
  const external = gl.createTexture();
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, external);

  const page = new Uint8Array(64 * 64);
  stampCell(page, 64, 2, 2, 4, 4, 255);
  const tex = tm.createTexture({ width: 64, height: 64, format: 'r8', data: page });
  const handle = tm.getTextureHandle(tex);
  assert.equal(handle.storage.width, 64, 'storage allocated on the new texture, not the external one');
  assert.equal(countInk(handle.backing), 16);
  assert.equal(external.storage, null, 'external texture never received storage/upload');
});

test('M908 glyph-page allocator packs CJK-sized cells without overlap and blits round-trip', () => {
  // 19px modal text rasterizes to 23x23 cells (ceil(19) + 2*padding).
  const page = createGlyphPageAllocator({ width: 256, height: 256, format: 'r8' });
  const rects = [];
  const modalChars = [...new Set(MODAL_TEXT.join(''))];
  for (const ch of modalChars) {
    const rect = page.alloc({ width: 23, height: 23 });
    assert.ok(rect, `cell for U+${ch.codePointAt(0).toString(16)} allocated`);
    rects.push(rect);
    const ink = 40 + (ch.codePointAt(0) % 200);
    const cell = new Uint8Array(23 * 23).fill(ink);
    page.blit({ x: rect.x, y: rect.y, width: 23, height: 23, data: cell });
  }
  // No two cells overlap.
  for (let i = 0; i < rects.length; i += 1) {
    for (let j = i + 1; j < rects.length; j += 1) {
      const a = rects[i];
      const b = rects[j];
      const overlap = a.x < b.x + 23 && b.x < a.x + 23 && a.y < b.y + 23 && b.y < a.y + 23;
      assert.equal(overlap, false, `cells ${i} and ${j} overlap`);
    }
  }
  // Each cell's ink survived blitting isolated at its allocated origin.
  const pixels = page.getPixels();
  rects.forEach((rect, index) => {
    const ch = modalChars[index];
    const ink = 40 + (ch.codePointAt(0) % 200);
    assert.equal(pixels[rect.y * 256 + rect.x], ink);
    assert.equal(pixels[(rect.y + 22) * 256 + rect.x + 22], ink);
  });
  assert.ok(page.getStats().allocated >= modalChars.length);
});

test('M908 glyph-page allocator reports overflow instead of throwing for a full page', () => {
  const page = createGlyphPageAllocator({ width: 32, height: 32, format: 'r8' });
  assert.ok(page.alloc({ width: 23, height: 23 }));
  assert.equal(page.alloc({ width: 23, height: 23 }), null);
  assert.ok(page.getStats().failedAllocs >= 1);
});
