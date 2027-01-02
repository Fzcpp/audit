// M1036: glyph atlas upload coordinates (atlas-texture-uploader.mjs) with a
// CPU-backed mock GL. Pure Node, no Chrome. Verifies:
// - texSubImage2D destination (x, y) is the glyph bitmap rect verbatim, so
//   GPU texel (x, y) holds exactly the CPU pixel (x, y) the UV rect points
//   at — glyphs are never shifted/clipped relative to their UVs.
// - rgba8 dirty-rect dedup/shadow copy uses pixel strides (the M1036 stride
//   fix): a second glyph at a different row uploads, an identical re-blit
//   does not (no wrong-row compare/copy desync).
// - uploads pin UNPACK_FLIP_Y_WEBGL=false + ALIGNMENT=1, consistent with
//   the top-origin v0 < v1 UV convention (no v inversion).

import test from 'node:test';
import assert from 'node:assert/strict';
import { createGlyphPageAllocator } from '../../src/air-texture/glyph-page.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createMockGL as createBaseMockGL, GL } from './helpers.mjs';

function createMockGL() {
  const gl = createBaseMockGL();
  gl.TEXTURE_BINDING_2D = 0x8069;
  gl.UNPACK_ROW_LENGTH = 0x0cf2;
  gl.UNPACK_IMAGE_HEIGHT = 0x806e;
  gl.UNPACK_COLORSPACE_CONVERSION_WEBGL = 0x9243;
  gl.BROWSER_DEFAULT_WEBGL = 0x9244;
  gl.PIXEL_UNPACK_BUFFER = 0x88ec;
  gl.PIXEL_UNPACK_BUFFER_BINDING = 0x88ef;
  gl.pixelStore.set(gl.UNPACK_ROW_LENGTH, 0);
  gl.pixelStore.set(gl.UNPACK_IMAGE_HEIGHT, 0);
  gl.pixelStore.set(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
  const enabledCaps = new Set();
  let pboBinding = null;
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    const base = baseGetParameter.call(this, pname);
    if (pname === gl.TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (pname === gl.PIXEL_UNPACK_BUFFER_BINDING) return pboBinding;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return base;
  };
  gl.isEnabled = function isEnabled(cap) {
    gl.calls.push({ method: 'isEnabled', args: [cap], activeUnit: gl.activeUnit });
    return enabledCaps.has(cap);
  };
  gl.enable = function enable(cap) {
    gl.calls.push({ method: 'enable', args: [cap], activeUnit: gl.activeUnit });
    enabledCaps.add(cap);
  };
  gl.disable = function disable(cap) {
    gl.calls.push({ method: 'disable', args: [cap], activeUnit: gl.activeUnit });
    enabledCaps.delete(cap);
  };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    gl.calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit: gl.activeUnit });
    if (target === gl.PIXEL_UNPACK_BUFFER) pboBinding = buffer;
  };
  return gl;
}

function setup(format) {
  const gl = createMockGL();
  const page = createGlyphPageAllocator({ width: 16, height: 16, format });
  const uploader = createGlyphAtlasUploader({ page, gl });
  return { gl, page, uploader };
}

function texelRed(tex, x, y) {
  const bpp = tex.storage.width > 0 && tex.storage.internalformat === GL.R8 ? 1 : 4;
  return tex.backing[y * tex.storage.width * bpp + x * bpp];
}

test('M1036 glyph bitmap uploads land at the UV-rect origin (no shift, no clip)', () => {
  const { gl, page, uploader } = setup('rgba');
  const a = page.alloc({ width: 4, height: 4 }); // (1,1)
  const b = page.alloc({ width: 4, height: 4 }); // (6,1) after 1px gutter
  page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(64).fill(200) });
  page.blit({ x: b.x, y: b.y, width: 4, height: 4, data: new Uint8Array(64).fill(90) });
  uploader.sync();

  const tex = gl.textures[gl.textures.length - 1];
  assert.equal(tex.storage.width, 16);
  assert.equal(tex.storage.height, 16);
  // GPU texels at the exact alloc origins hold the blitted values...
  assert.equal(texelRed(tex, a.x, a.y), 200);
  assert.equal(texelRed(tex, b.x, b.y), 90);
  assert.equal(texelRed(tex, b.x + 3, b.y + 3), 90);
  // ...and the gutter column between them stayed zero on the GPU too.
  assert.equal(texelRed(tex, a.x + 4, a.y), 0, 'gutter column zero on GPU');
  // Sub-uploads (if any beyond the initial full upload) target exact rects.
  for (const up of tex.subUploads) {
    assert.ok(up.x >= 0 && up.y >= 0 && up.x + up.width <= 16 && up.y + up.height <= 16);
  }
});

test('M1036 rgba8 second glyph uploads; identical re-blit is deduped (stride fix)', () => {
  const { gl, page, uploader } = setup('rgba');
  const a = page.alloc({ width: 4, height: 4 });
  const b = page.alloc({ width: 4, height: 4 });
  page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(64).fill(200) });
  uploader.sync();
  const tex = gl.textures[gl.textures.length - 1];
  const uploadsAfterFirst = tex.subUploads.length;

  // Second glyph, same row, different ink: must upload (a stride-confused
  // shadow compare previously compared against the wrong row's bytes).
  page.blit({ x: b.x, y: b.y, width: 4, height: 4, data: new Uint8Array(64).fill(90) });
  const second = uploader.sync();
  assert.equal(second.textureUploads, 1, 'changed second glyph uploads once');
  assert.equal(texelRed(tex, b.x, b.y), 90);
  assert.ok(tex.subUploads.length > uploadsAfterFirst);

  // Identical re-blit of the same rect: shadow says unchanged -> zero GL uploads.
  page.blit({ x: b.x, y: b.y, width: 4, height: 4, data: new Uint8Array(64).fill(90) });
  const dup = uploader.sync();
  assert.equal(dup.textureUploads, 0, 'identical bytes deduped');

  // Changing ONLY the second glyph again (first glyph bytes untouched)
  // uploads and lands at b's rect, leaving a intact.
  page.blit({ x: b.x, y: b.y, width: 4, height: 4, data: new Uint8Array(64).fill(33) });
  uploader.sync();
  assert.equal(texelRed(tex, b.x, b.y), 33);
  assert.equal(texelRed(tex, a.x, a.y), 200, 'neighbor glyph untouched');
});

test('M1036 dirty rect for a glyph on a later row uploads at that row (y not swapped)', () => {
  const { gl, page, uploader } = setup('rgba');
  const first = page.alloc({ width: 14, height: 4 }); // row 1
  page.blit({ x: first.x, y: first.y, width: 14, height: 4, data: new Uint8Array(14 * 4 * 4).fill(50) });
  uploader.sync();
  const second = page.alloc({ width: 14, height: 4 }); // wraps to next row
  assert.ok(second.y > first.y, 'second glyph wrapped to a new row');
  page.blit({ x: second.x, y: second.y, width: 14, height: 4, data: new Uint8Array(14 * 4 * 4).fill(180) });
  const res = uploader.sync();
  assert.equal(res.textureUploads, 1);
  const tex = gl.textures[gl.textures.length - 1];
  assert.equal(texelRed(tex, second.x, second.y), 180, 'ink at the wrapped row origin');
  assert.equal(texelRed(tex, first.x, first.y), 50, 'first row untouched');
  assert.equal(texelRed(tex, second.x, second.y - 1), 0, 'row gutter above stays zero');
});

test('M1036 uploads pin FLIP_Y=false and ALIGNMENT=1 (top-origin v convention)', () => {
  const { gl, page, uploader } = setup('r8');
  const a = page.alloc({ width: 4, height: 4 });
  page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(16).fill(255) });
  uploader.sync();
  page.blit({ x: a.x, y: a.y, width: 4, height: 4, data: new Uint8Array(16).fill(10) });
  uploader.sync();
  const tex = gl.textures[gl.textures.length - 1];
  assert.ok(tex.subUploads.length >= 2);
  for (const up of tex.subUploads) {
    assert.equal(up.unpack.flipY, false, 'no FLIP_Y: CPU row 0 is GL v=0');
    assert.equal(up.unpack.alignment, 1, 'tightly packed rows');
    assert.equal(up.unpack.skipPixels, 0);
    assert.equal(up.unpack.skipRows, 0);
  }
  // Glyph texture is linear-filtered + clamp-to-edge (wrap must never
  // sample the opposite page edge at a border glyph).
  const wrapT = tex.params[GL.TEXTURE_WRAP_T];
  const wrapS = tex.params[GL.TEXTURE_WRAP_S];
  assert.equal(wrapS, GL.CLAMP_TO_EDGE);
  assert.equal(wrapT, GL.CLAMP_TO_EDGE);
});

test('M1036 edge glyph (last column) uploads inside page bounds, border stays zero', () => {
  const { gl, page, uploader } = setup('rgba');
  // Fill row 1 with glyphs until the last alloc hugs the right border.
  let last = null;
  for (let i = 0; i < 16; i += 1) {
    const s = page.alloc({ width: 2, height: 2 });
    if (!s) break;
    last = s;
    page.blit({ x: s.x, y: s.y, width: 2, height: 2, data: new Uint8Array(16).fill(60 + i) });
  }
  assert.ok(last && last.x + 2 <= 15, 'last glyph keeps >= 1px right border');
  uploader.sync();
  const tex = gl.textures[gl.textures.length - 1];
  assert.ok(texelRed(tex, last.x, last.y) > 0);
  assert.equal(texelRed(tex, 15, last.y), 0, 'right border column zero on GPU');
  assert.equal(texelRed(tex, last.x, 0), 0, 'top border row zero on GPU');
});
