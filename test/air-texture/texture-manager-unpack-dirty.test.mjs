// M1463: strict recording mock GL for texture-manager / uploader GL-state
// hygiene (extended UNPACK tuple + ambient PIXEL_UNPACK_BUFFER), per-texture
// texParameteri dedup, dirty sub-rect convergence, and pinned budget eviction.
// Pure Node — no browser. The mock models per-unit texture bindings, a
// PIXEL_UNPACK_BUFFER binding, an ambient UNPACK tuple (FLIP_Y=true,
// PREMULTIPLY=true, ALIGNMENT=4, plus ROW_LENGTH/SKIP_*/COLORSPACE) and
// throws when a CPU texImage2D/texSubImage2D runs with a PBO bound or into
// unallocated storage.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createImageResourceUploader } from '../../src/air-texture/image-resource-uploader.mjs';
import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';

const C = Object.freeze({
  TEXTURE_2D: 0x0de1,
  TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_MAG_FILTER: 0x2800,
  TEXTURE_WRAP_S: 0x2802,
  TEXTURE_WRAP_T: 0x2803,
  NEAREST: 0x2600,
  LINEAR: 0x2601,
  NEAREST_MIPMAP_NEAREST: 0x2700,
  LINEAR_MIPMAP_NEAREST: 0x2701,
  NEAREST_MIPMAP_LINEAR: 0x2702,
  LINEAR_MIPMAP_LINEAR: 0x2703,
  CLAMP_TO_EDGE: 0x812f,
  REPEAT: 0x2900,
  MIRRORED_REPEAT: 0x8370,
  SRGB8: 0x8c41,
  SRGB8_ALPHA8: 0x8c43,
  ACTIVE_TEXTURE: 0x84e0,
  TEXTURE_BINDING_2D: 0x8069,
  TEXTURE0: 0x84c0,
  UNPACK_ALIGNMENT: 0x0cf5,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_IMAGE_HEIGHT: 0x806e,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243,
  BROWSER_DEFAULT_WEBGL: 0x9244,
  UNPACK_COLORSPACE_CONVERSION_NONE: 0x9245,
  PIXEL_UNPACK_BUFFER: 0x88ec,
  PIXEL_UNPACK_BUFFER_BINDING: 0x88ef,
  RGBA: 0x1908,
  RGBA8: 0x8058,
  R8: 0x8229,
  RED: 0x1903,
  RGBA32F: 0x8814,
  UNSIGNED_BYTE: 0x1401,
  FLOAT: 0x1406,
  TRIANGLES: 0x0004,
});

const UNPACK_PNAMES = Object.freeze([
  C.UNPACK_FLIP_Y_WEBGL,
  C.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
  C.UNPACK_ALIGNMENT,
  C.UNPACK_SKIP_PIXELS,
  C.UNPACK_SKIP_ROWS,
  C.UNPACK_ROW_LENGTH,
  C.UNPACK_IMAGE_HEIGHT,
  C.UNPACK_COLORSPACE_CONVERSION_WEBGL,
]);

const AMBIENT_UNPACK = Object.freeze({
  [C.UNPACK_FLIP_Y_WEBGL]: true,
  [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [C.UNPACK_ALIGNMENT]: 4,
  [C.UNPACK_SKIP_PIXELS]: 2,
  [C.UNPACK_SKIP_ROWS]: 1,
  [C.UNPACK_ROW_LENGTH]: 5,
  [C.UNPACK_IMAGE_HEIGHT]: 0,
  [C.UNPACK_COLORSPACE_CONVERSION_WEBGL]: C.UNPACK_COLORSPACE_CONVERSION_NONE,
});

const PINNED_AMBIENT_OFF = Object.freeze({
  [C.UNPACK_FLIP_Y_WEBGL]: false,
  [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  [C.UNPACK_ALIGNMENT]: 1,
  [C.UNPACK_SKIP_PIXELS]: 0,
  [C.UNPACK_SKIP_ROWS]: 0,
  [C.UNPACK_ROW_LENGTH]: 0,
  [C.UNPACK_IMAGE_HEIGHT]: 0,
  [C.UNPACK_COLORSPACE_CONVERSION_WEBGL]: C.BROWSER_DEFAULT_WEBGL,
});

function internalBpp(internalFormat) {
  if (internalFormat === C.R8) return 1;
  if (internalFormat === C.RGBA32F) return 16;
  return 4;
}

function formatBpp(format, type) {
  const channels = format === C.RED ? 1 : 4;
  const elementBytes = type === C.FLOAT ? 4 : 1;
  return channels * elementBytes;
}

function createStrictGL() {
  const calls = [];
  const textures = [];
  const uploads = [];
  const draws = [];
  const violations = [];
  const boundByUnit = new Map();
  const pixelStore = new Map();
  for (const pname of UNPACK_PNAMES) pixelStore.set(pname, AMBIENT_UNPACK[pname]);
  const enabledCaps = new Set();
  let activeUnit = 0;
  let nextHandleId = 1;
  let pboBinding = { pboId: 'ambient-pbo-object' };
  let subImageCallCount = 0;

  function record(method, args) {
    calls.push({ method, args: Array.from(args), activeUnit });
  }

  function readUnpack() {
    return {
      alignment: pixelStore.get(C.UNPACK_ALIGNMENT),
      flipY: pixelStore.get(C.UNPACK_FLIP_Y_WEBGL),
      premultiplyAlpha: pixelStore.get(C.UNPACK_PREMULTIPLY_ALPHA_WEBGL),
      skipPixels: pixelStore.get(C.UNPACK_SKIP_PIXELS),
      skipRows: pixelStore.get(C.UNPACK_SKIP_ROWS),
      rowLength: pixelStore.get(C.UNPACK_ROW_LENGTH),
      imageHeight: pixelStore.get(C.UNPACK_IMAGE_HEIGHT),
      colorspaceConversion: pixelStore.get(C.UNPACK_COLORSPACE_CONVERSION_WEBGL),
    };
  }

  function currentBound() {
    return boundByUnit.get(activeUnit) ?? null;
  }

  function assertPboUnboundDuringCpuUpload(method) {
    if (pboBinding !== null) {
      violations.push(`${method}: PIXEL_UNPACK_BUFFER was bound during CPU upload`);
      throw new Error('mock gl: PIXEL_UNPACK_BUFFER bound during CPU upload');
    }
  }

  const gl = {
    ...C,
    calls,
    textures,
    uploads,
    draws,
    violations,
    boundByUnit,
    pixelStore,
    ambientPbo: pboBinding,
    get activeUnitIndex() { return activeUnit; },
    get pboBinding() { return pboBinding; },
    get subImageCallCount() { return subImageCallCount; },
    callsTo(method) {
      return calls.filter((c) => c.method === method);
    },
    subImageUploads() {
      return uploads.filter((u) => u.method === 'texSubImage2D');
    },
    resetCalls() {
      calls.length = 0;
    },
    resetUploads() {
      uploads.length = 0;
    },
    failNextSubImage: null,

    createTexture() {
      record('createTexture', arguments);
      const handle = {
        handleId: nextHandleId,
        deleted: false,
        storage: null,
        backing: null,
        params: {},
      };
      nextHandleId += 1;
      textures.push(handle);
      return handle;
    },

    deleteTexture(handle) {
      record('deleteTexture', arguments);
      if (!handle) return;
      handle.deleted = true;
      // WebGL semantics: deleting a bound texture reverts that unit's binding.
      for (const [unit, bound] of Array.from(boundByUnit.entries())) {
        if (bound === handle) boundByUnit.set(unit, null);
      }
    },

    getParameter(pname) {
      record('getParameter', arguments);
      if (pname === C.ACTIVE_TEXTURE) return C.TEXTURE0 + activeUnit;
      if (pname === C.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) ?? null;
      if (pname === C.PIXEL_UNPACK_BUFFER_BINDING) return pboBinding;
      if (pixelStore.has(pname)) return pixelStore.get(pname);
      return null;
    },

    activeTexture(unitEnum) {
      record('activeTexture', arguments);
      if (typeof unitEnum !== 'number' || unitEnum < C.TEXTURE0) {
        throw new Error(`mock gl: invalid activeTexture enum ${String(unitEnum)}`);
      }
      activeUnit = unitEnum - C.TEXTURE0;
    },

    bindTexture(target, handle) {
      record('bindTexture', arguments);
      if (target !== C.TEXTURE_2D) throw new Error('mock gl: bindTexture target must be TEXTURE_2D');
      boundByUnit.set(activeUnit, handle ?? null);
    },

    bindBuffer(target, buffer) {
      record('bindBuffer', arguments);
      if (target !== C.PIXEL_UNPACK_BUFFER) {
        throw new Error(`mock gl: unexpected bindBuffer target ${String(target)}`);
      }
      pboBinding = buffer ?? null;
    },

    pixelStorei(pname, value) {
      record('pixelStorei', arguments);
      pixelStore.set(pname, value);
    },

    isEnabled(cap) {
      return enabledCaps.has(cap);
    },

    enable(cap) {
      enabledCaps.add(cap);
    },

    disable(cap) {
      enabledCaps.delete(cap);
    },

    texParameteri(target, pname, value) {
      const bound = currentBound();
      calls.push({
        method: 'texParameteri',
        args: [target, pname, value],
        activeUnit,
        targetHandle: bound,
      });
      if (!bound || bound.deleted) {
        throw new Error('mock gl: texParameteri without a live bound texture');
      }
      bound.params[pname] = value;
    },

    texStorage2D(target, levels, internalFormat, width, height) {
      record('texStorage2D', arguments);
      const bound = currentBound();
      if (!bound || bound.deleted) throw new Error('mock gl: texStorage2D without bound texture');
      if (bound.storage) throw new Error('mock gl: texStorage2D immutable storage re-specification');
      bound.storage = { levels, internalFormat, width, height };
      bound.backing = new Uint8Array(width * height * internalBpp(internalFormat));
    },

    texSubImage2D(target, level, ...rest) {
      subImageCallCount += 1;
      assertPboUnboundDuringCpuUpload('texSubImage2D');
      const bound = currentBound();
      const unpack = readUnpack();
      const activeAtCall = activeUnit;
      const baseArgs = [target, level, ...rest];
      const failMode = gl.failNextSubImage;
      if (failMode) gl.failNextSubImage = null;

      if (!bound || bound.deleted || !bound.storage) {
        const err = new Error('mock gl: texSubImage2D into unallocated texture');
        calls.push({ method: 'texSubImage2D', args: baseArgs, activeUnit: activeAtCall });
        throw err;
      }

      if (rest.length === 5) {
        const [x, y, format, type, source] = rest;
        const upload = {
          method: 'texSubImage2D',
          mode: 'source',
          x, y,
          width: source.width,
          height: source.height,
          format, type,
          activeUnit: activeAtCall,
          unpack,
          pboAtCall: pboBinding,
          byteLength: null,
          pixels: null,
          failed: failMode || null,
        };
        uploads.push(upload);
        calls.push({ method: 'texSubImage2D', args: baseArgs, activeUnit: activeAtCall, upload });
        if (failMode === 'throw') throw new Error('mock gl: injected texSubImage2D throw');
        if (failMode === 'false') return false;
        return undefined;
      }

      if (rest.length !== 7) {
        throw new Error(`mock gl: unexpected texSubImage2D arg count ${rest.length + 2}`);
      }
      const [x, y, width, height, format, type, last] = rest;
      if (!ArrayBuffer.isView(last)) {
        const upload = {
          method: 'texSubImage2D',
          mode: 'source',
          x, y, width, height, format, type,
          activeUnit: activeAtCall,
          unpack,
          pboAtCall: pboBinding,
          byteLength: null,
          pixels: null,
          failed: failMode || null,
        };
        uploads.push(upload);
        calls.push({ method: 'texSubImage2D', args: baseArgs, activeUnit: activeAtCall, upload });
        if (failMode === 'throw') throw new Error('mock gl: injected texSubImage2D throw');
        if (failMode === 'false') return false;
        return undefined;
      }

      const rawBytes = new Uint8Array(last.buffer, last.byteOffset, last.byteLength);
      const srcBpp = formatBpp(format, type);
      const upload = {
        method: 'texSubImage2D',
        mode: 'pixels',
        x, y, width, height, format, type,
        activeUnit: activeAtCall,
        unpack,
        pboAtCall: pboBinding,
        byteLength: rawBytes.length,
        pixels: new Uint8Array(rawBytes),
        failed: failMode || null,
      };
      uploads.push(upload);
      calls.push({ method: 'texSubImage2D', args: baseArgs, activeUnit: activeAtCall, upload });

      if (failMode === 'throw') throw new Error('mock gl: injected texSubImage2D throw');
      if (failMode === 'false') return false;

      // Apply WebGL unpack semantics (row length / skip / alignment) so any
      // wrong unpack pin or wrong rect geometry corrupts the backing grid.
      const rowBytes = width * srcBpp;
      const alignment = unpack.alignment || 1;
      const strideBytes = unpack.rowLength > 0
        ? unpack.rowLength * srcBpp
        : Math.ceil(rowBytes / alignment) * alignment;
      const skipBase = unpack.skipRows * strideBytes + unpack.skipPixels * srcBpp;
      const texBpp = internalBpp(bound.storage.internalFormat);
      const dstStride = bound.storage.width * texBpp;
      for (let row = 0; row < height; row += 1) {
        const srcStart = skipBase + row * strideBytes;
        const dstStart = (y + row) * dstStride + x * texBpp;
        for (let i = 0; i < rowBytes; i += 1) {
          const srcIdx = srcStart + i;
          const dstIdx = dstStart + i;
          if (srcIdx >= 0 && srcIdx < rawBytes.length && dstIdx >= 0 && dstIdx < bound.backing.length) {
            bound.backing[dstIdx] = rawBytes[srcIdx];
          }
        }
      }
      return undefined;
    },

    texImage2D(target, level, ...rest) {
      assertPboUnboundDuringCpuUpload('texImage2D');
      const upload = {
        method: 'texImage2D',
        activeUnit: activeUnit,
        unpack: readUnpack(),
        pboAtCall: pboBinding,
      };
      uploads.push(upload);
      calls.push({ method: 'texImage2D', args: [target, level, ...rest], activeUnit, upload });
    },

    drawArrays(...args) {
      const draw = {
        args,
        activeUnit,
        pboPresent: pboBinding,
        boundUnit0: boundByUnit.get(0) ?? null,
      };
      draws.push(draw);
      calls.push({ method: 'drawArrays', args, activeUnit });
    },
  };

  return gl;
}

function readUnpackOf(gl) {
  const out = {};
  for (const pname of UNPACK_PNAMES) out[pname] = gl.pixelStore.get(pname);
  return out;
}

function captureAmbient(gl) {
  const bindings = [];
  for (let unit = 0; unit < 6; unit += 1) bindings.push(gl.boundByUnit.get(unit) ?? null);
  return {
    activeUnitIndex: gl.activeUnitIndex,
    activeUnitEnum: gl.getParameter(C.ACTIVE_TEXTURE),
    bindings,
    unpack: readUnpackOf(gl),
    pbo: gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING),
  };
}

function assertAmbientIdentical(gl, prior, label) {
  assert.equal(gl.activeUnitIndex, prior.activeUnitIndex, `${label}: active texture unit identical`);
  assert.equal(gl.getParameter(C.ACTIVE_TEXTURE), prior.activeUnitEnum, `${label}: ACTIVE_TEXTURE enum identical`);
  for (let unit = 0; unit < 6; unit += 1) {
    assert.equal(
      gl.boundByUnit.get(unit) ?? null,
      prior.bindings[unit],
      `${label}: unit ${unit} TEXTURE_BINDING_2D identical`,
    );
  }
  for (const pname of UNPACK_PNAMES) {
    assert.equal(
      gl.pixelStore.get(pname),
      prior.unpack[pname],
      `${label}: UNPACK 0x${pname.toString(16)} restored to exact ambient value`,
    );
  }
  assert.equal(
    gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING),
    prior.pbo,
    `${label}: PIXEL_UNPACK_BUFFER binding identical`,
  );
}

function seedAmbient(gl, activeUnitIndex = 3) {
  const unit0Tex = { hostTex: 'ambient-unit0' };
  const activeTex = activeUnitIndex === 0 ? unit0Tex : { hostTex: `ambient-unit${activeUnitIndex}` };
  gl.activeTexture(C.TEXTURE0);
  gl.bindTexture(C.TEXTURE_2D, unit0Tex);
  if (activeUnitIndex !== 0) {
    gl.activeTexture(C.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(C.TEXTURE_2D, activeTex);
  }
  for (const pname of UNPACK_PNAMES) {
    gl.pixelStorei(pname, AMBIENT_UNPACK[pname]);
  }
  gl.bindBuffer(C.PIXEL_UNPACK_BUFFER, gl.ambientPbo);
  return {
    activeUnitIndex,
    activeUnitEnum: C.TEXTURE0 + activeUnitIndex,
    unit0Tex,
    activeTex,
    pbo: gl.ambientPbo,
  };
}

function assertPinnedUpload(upload, label, expect = {}) {
  assert.equal(upload.pboAtCall, null, `${label}: PIXEL_UNPACK_BUFFER unbound during upload`);
  assert.equal(upload.activeUnit, 0, `${label}: upload ran on TEXTURE0`);
  const expected = { ...PINNED_AMBIENT_OFF, ...expect };
  assert.equal(upload.unpack.flipY, expected[C.UNPACK_FLIP_Y_WEBGL], `${label}: FLIP_Y pinned`);
  assert.equal(upload.unpack.premultiplyAlpha, expected[C.UNPACK_PREMULTIPLY_ALPHA_WEBGL], `${label}: PREMULTIPLY pinned`);
  assert.equal(upload.unpack.alignment, expected[C.UNPACK_ALIGNMENT], `${label}: ALIGNMENT pinned`);
  assert.equal(upload.unpack.skipPixels, expected[C.UNPACK_SKIP_PIXELS], `${label}: SKIP_PIXELS pinned`);
  assert.equal(upload.unpack.skipRows, expected[C.UNPACK_SKIP_ROWS], `${label}: SKIP_ROWS pinned`);
  assert.equal(upload.unpack.rowLength, expected[C.UNPACK_ROW_LENGTH], `${label}: ROW_LENGTH pinned`);
  assert.equal(upload.unpack.imageHeight, expected[C.UNPACK_IMAGE_HEIGHT], `${label}: IMAGE_HEIGHT pinned`);
  assert.equal(
    upload.unpack.colorspaceConversion,
    expected[C.UNPACK_COLORSPACE_CONVERSION_WEBGL],
    `${label}: COLORSPACE_CONVERSION pinned`,
  );
}

function fillRef(ref, width, x, y, w, h, value) {
  for (let row = 0; row < h; row += 1) {
    for (let col = 0; col < w; col += 1) {
      ref[(y + row) * width + (x + col)] = value;
    }
  }
}

// ---------------------------------------------------------------------------
// (1) Ambient UNPACK flags, active unit, texture binding and PBO binding are
// byte-identical after EVERY upload path — success and mid-upload throw.
// ---------------------------------------------------------------------------

test('M1463 preserveGLState manager restores ambient UNPACK/active unit/texture binding/PBO after every upload path (success and throw)', () => {
  const gl = createStrictGL();
  const ambient = seedAmbient(gl, 3);
  const tm = createTextureManager({ gl, preserveGLState: true });
  const W = 16;
  const H = 16;

  // createTexture success: full storage allocated first, upload pinned, ambient restored.
  let before = captureAmbient(gl);
  gl.resetCalls();
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H).fill(7) });
  assertAmbientIdentical(gl, before, 'createTexture success');
  const storageIdx = gl.calls.findIndex((c) => c.method === 'texStorage2D');
  const firstSubIdx = gl.calls.findIndex((c) => c.method === 'texSubImage2D');
  assert.ok(storageIdx >= 0 && storageIdx < firstSubIdx, 'texStorage2D full allocation runs before texSubImage2D');
  assert.deepEqual(gl.calls[storageIdx].args, [C.TEXTURE_2D, 1, C.R8, W, H]);
  const createUpload = gl.uploads.at(-1);
  assert.equal(createUpload.mode, 'pixels');
  assert.deepEqual([createUpload.x, createUpload.y, createUpload.width, createUpload.height], [0, 0, W, H]);
  assertPinnedUpload(createUpload, 'createTexture data');
  assert.equal(gl.violations.length, 0, 'no PBO-bound CPU upload violations');
  assert.equal(gl.boundByUnit.get(0), ambient.unit0Tex, 'ambient unit 0 binding restored');
  assert.equal(gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING), ambient.pbo, 'ambient PBO restored');

  // createTexture throw path (texSubImage2D throws mid-upload).
  before = captureAmbient(gl);
  gl.failNextSubImage = 'throw';
  assert.throws(
    () => tm.createTexture({ width: 4, height: 4, format: 'r8', data: new Uint8Array(16) }),
    /injected texSubImage2D throw/,
  );
  assertAmbientIdentical(gl, before, 'createTexture throw');
  assertPinnedUpload(gl.uploads.at(-1), 'createTexture throw attempted upload');
  assert.equal(gl.textures.at(-1).deleted, true, 'failed create rolled back its handle');
  assert.equal(tm.getStats().textures, 1, 'only the first texture remains live');

  // createTexture source upload: explicit flipY option pins FLIP_Y=true, PREMULTIPLY stays false.
  before = captureAmbient(gl);
  tm.createTexture({ width: 4, height: 2, source: { width: 4, height: 2, native: true }, flipY: true });
  assertAmbientIdentical(gl, before, 'createTexture source flipY:true');
  assertPinnedUpload(gl.uploads.at(-1), 'createTexture source flipY:true', {
    [C.UNPACK_FLIP_Y_WEBGL]: true,
    [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  });
  assert.equal(gl.uploads.at(-1).unpack.flipY, true, 'explicit flipY:true reaches the UNPACK pin');

  before = captureAmbient(gl);
  tm.createTexture({ width: 4, height: 2, source: { width: 4, height: 2, native: true }, premultiplyAlpha: true });
  assertAmbientIdentical(gl, before, 'createTexture source premultiplyAlpha:true');
  assertPinnedUpload(gl.uploads.at(-1), 'createTexture source premultiplyAlpha:true', {
    [C.UNPACK_FLIP_Y_WEBGL]: false,
    [C.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  });

  // updateSubTexture immediate success.
  const handle = tm.getTextureHandle(texId);
  before = captureAmbient(gl);
  tm.updateSubTexture(texId, { x: 2, y: 3, width: 3, height: 2, data: new Uint8Array(6).fill(9) });
  assertAmbientIdentical(gl, before, 'updateSubTexture immediate success');
  assertPinnedUpload(gl.uploads.at(-1), 'updateSubTexture immediate');
  assert.deepEqual(Array.from(handle.backing.subarray(3 * W + 2, 3 * W + 5)), [9, 9, 9]);

  // updateSubTexture immediate throw.
  before = captureAmbient(gl);
  gl.failNextSubImage = 'throw';
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4) }),
    /injected texSubImage2D throw/,
  );
  assertAmbientIdentical(gl, before, 'updateSubTexture immediate throw');

  // Deferred queue (no GL) then flush success.
  before = captureAmbient(gl);
  tm.updateSubTexture(texId, { x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(11), defer: true });
  assertAmbientIdentical(gl, before, 'deferred queue issues no GL work');
  tm.updateSubTexture(texId, { x: 12, y: 12, width: 2, height: 2, data: new Uint8Array(4).fill(12), defer: true });
  const uploadsBeforeFlush = gl.uploads.length;
  before = captureAmbient(gl);
  const flushed = tm.flushAtlasUploads();
  assert.ok(flushed.uploaded >= 1, 'flush uploaded deferred rects');
  assertAmbientIdentical(gl, before, 'flushAtlasUploads success');
  const flushUploads = gl.uploads.slice(uploadsBeforeFlush);
  assert.ok(flushUploads.length >= 1);
  for (const up of flushUploads) assertPinnedUpload(up, 'flushAtlasUploads rect');

  // Deferred queue then flush throw (retains pending) and retry success.
  tm.updateSubTexture(texId, { x: 4, y: 4, width: 2, height: 2, data: new Uint8Array(4).fill(13), defer: true });
  before = captureAmbient(gl);
  gl.failNextSubImage = 'throw';
  assert.throws(() => tm.flushAtlasUploads(), /injected texSubImage2D throw/);
  assertAmbientIdentical(gl, before, 'flushAtlasUploads throw');
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'failed flush retains pending rects');
  before = captureAmbient(gl);
  const retry = tm.flushAtlasUploads();
  assert.equal(retry.uploaded, 1, 'retry uploads the retained rect');
  assertAmbientIdentical(gl, before, 'flushAtlasUploads retry');

  // Coalesced full-page update (sparse diff) success, false-return and throw.
  const current = new Uint8Array(handle.backing);
  const next = new Uint8Array(current);
  next[0] = 201;
  next[W * H - 1] = 202;
  const uploadsBeforeCoalesced = gl.uploads.length;
  before = captureAmbient(gl);
  tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: next });
  assertAmbientIdentical(gl, before, 'coalesced full-page update success');
  const coalescedUploads = gl.uploads.slice(uploadsBeforeCoalesced);
  assert.ok(coalescedUploads.length >= 1 && coalescedUploads.length <= 4, 'sparse full-page diff coalesces into <=4 narrow rects');
  for (const up of coalescedUploads) {
    assertPinnedUpload(up, 'coalesced sub-rect');
    assert.ok(up.width < W || up.height < H, 'coalesced rect is narrower than the full page');
  }
  assert.deepEqual(handle.backing, next);

  const nextThrow = new Uint8Array(next);
  nextThrow[1] = 203;
  before = captureAmbient(gl);
  gl.failNextSubImage = 'throw';
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: nextThrow }),
    /injected texSubImage2D throw/,
  );
  assertAmbientIdentical(gl, before, 'coalesced full-page update throw');

  const nextFalse = new Uint8Array(next);
  nextFalse[2] = 204;
  before = captureAmbient(gl);
  gl.failNextSubImage = 'false';
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: nextFalse }),
    /coalesced texSubImage2D returned false/,
  );
  assertAmbientIdentical(gl, before, 'coalesced full-page update false-return');

  assert.equal(gl.violations.length, 0, 'no CPU upload ever ran with a PBO bound');
  tm.destroyAll();
});

test('M1463 default manager keeps the pinned legacy unit-0 binding contract while restoring UNPACK/active/PBO on uploads and draw-hook flush', () => {
  const gl = createStrictGL();
  const ambient = seedAmbient(gl, 2);
  const tm = createTextureManager({ gl, autoFlushOnDraw: true });
  let before = captureAmbient(gl);
  const texId = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64).fill(1) });
  const handle = tm.getTextureHandle(texId);
  // Legacy M908 contract: the uploaded texture stays bound on unit 0.
  assert.equal(gl.boundByUnit.get(0), handle, 'default manager leaves target bound on unit 0');
  assert.equal(gl.activeUnitIndex, ambient.activeUnitIndex, 'active unit restored');
  for (const pname of UNPACK_PNAMES) {
    assert.equal(gl.pixelStore.get(pname), AMBIENT_UNPACK[pname], `ambient UNPACK 0x${pname.toString(16)} restored`);
  }
  assert.equal(gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING), ambient.pbo, 'ambient PBO restored');
  assertPinnedUpload(gl.uploads.at(-1), 'default manager create');

  // Rebind ambient host texture on unit 0, queue a deferred patch, then draw:
  // the opt-in draw hook flushes and restores unit 0 + UNPACK + PBO before the draw.
  gl.activeTexture(C.TEXTURE0);
  gl.bindTexture(C.TEXTURE_2D, ambient.unit0Tex);
  gl.activeTexture(C.TEXTURE0 + 2);
  tm.updateSubTexture(texId, { x: 2, y: 2, width: 2, height: 2, data: new Uint8Array(4).fill(77), defer: true });
  const uploadsBeforeDraw = gl.uploads.length;
  before = captureAmbient(gl);
  gl.drawArrays(C.TRIANGLES, 0, 3);
  assertAmbientIdentical(gl, before, 'draw-hook flush');
  const flushUploads = gl.uploads.slice(uploadsBeforeDraw);
  assert.equal(flushUploads.length, 1, 'draw hook flushed exactly one deferred rect');
  assertPinnedUpload(flushUploads[0], 'draw-hook rect');
  const draw = gl.draws.at(-1);
  assert.equal(draw.boundUnit0, ambient.unit0Tex, 'real draw sampled the caller-bound unit-0 texture');
  assert.equal(draw.pboPresent, ambient.pbo, 'ambient PBO restored before the real draw ran');
  assert.equal(draw.activeUnit, before.activeUnitIndex, 'active unit restored before the real draw ran');
  assert.equal(handle.backing[2 * 8 + 2], 77, 'deferred pixel landed on the atlas');
  assert.equal(gl.violations.length, 0);
  tm.destroyAll();
});

// ---------------------------------------------------------------------------
// (2) CPU pixel uploads never run while PIXEL_UNPACK_BUFFER is bound, across
// image-resource-uploader and atlas-texture-uploader paths.
// ---------------------------------------------------------------------------

test('M1463 image-resource-uploader never uploads with a PBO bound and restores full ambient state across native/pixel create, update and throw', () => {
  const gl = createStrictGL();
  const ambient = seedAmbient(gl, 3);
  const tm = createTextureManager({ gl });
  const image = { native: 'hero', width: 4, height: 2 };
  const pixelData = new Uint8Array(4 * 2 * 4).fill(60);
  const docEntries = {
    'hero.png': { image, width: 4, height: 2, src: 'hero.png' },
    'px.png': { data: pixelData, width: 4, height: 2, src: 'px.png' },
  };
  const doc = {
    imageCache: new Map(Object.entries(docEntries)),
    getDecodedImage(src) { return docEntries[String(src)] ?? null; },
  };
  const uploader = createImageResourceUploader({ textureManager: tm, doc });

  let before = captureAmbient(gl);
  uploader.upload('hero.png');
  assertAmbientIdentical(gl, before, 'uploader native create');
  assertPinnedUpload(gl.uploads.at(-1), 'uploader native create');
  assert.equal(gl.boundByUnit.get(0), ambient.unit0Tex, 'unit 0 host texture restored after uploader create');

  before = captureAmbient(gl);
  uploader.upload('px.png');
  assertAmbientIdentical(gl, before, 'uploader pixel-data create');
  const pixelCreateUploads = gl.uploads.slice(-1);
  assertPinnedUpload(pixelCreateUploads[0], 'uploader pixel-data create');
  const texId = uploader.getEntry('px.png').texId;

  // In-place updateSubTexture path.
  docEntries['px.png'].data = new Uint8Array(4 * 2 * 4).fill(120);
  docEntries['px.png'].version = 1;
  before = captureAmbient(gl);
  uploader.upload('px.png');
  assertAmbientIdentical(gl, before, 'uploader in-place update');
  assertPinnedUpload(gl.uploads.at(-1), 'uploader in-place update');
  assert.equal(uploader.getEntry('px.png').texId, texId, 'in-place update reuses the same texture');

  // Throwing upload still restores the full ambient state (incl. PBO).
  const page = uploader.getEntry('px.png').page;
  before = captureAmbient(gl);
  gl.failNextSubImage = 'throw';
  assert.throws(() => uploader.updateImageTexture(page), /injected texSubImage2D throw/);
  assertAmbientIdentical(gl, before, 'uploader throw path');
  assert.equal(uploader.has('px.png'), false, 'failed update failed closed');
  assert.equal(gl.violations.length, 0, 'no CPU upload ran while PBO was bound');
  assert.equal(gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING), ambient.pbo);
});

test('M1463 atlas-texture-uploader never uploads with a PBO bound and draw-hook flush restores full ambient state; direct flush restores UNPACK/active/PBO', () => {
  const gl = createStrictGL();
  const ambient = seedAmbient(gl, 2);
  const page = { width: 16, height: 16, format: 'r8', pageIndex: 0, data: new Uint8Array(16 * 16).fill(10) };
  const uploader = createGlyphAtlasUploader({ page, gl });

  // Direct flush: pins uploads, unpacks ambient; documented contract leaves
  // unit 0 bound to the last uploaded atlas, but restores ACTIVE_TEXTURE,
  // UNPACK tuple and PBO binding exactly.
  let before = captureAmbient(gl);
  uploader.sync();
  assert.ok(gl.uploads.length >= 1, 'initial page create uploaded through GL');
  for (const up of gl.uploads) assertPinnedUpload(up, 'atlas initial create');
  assert.equal(gl.activeUnitIndex, ambient.activeUnitIndex, 'direct flush restores active unit');
  for (const pname of UNPACK_PNAMES) {
    assert.equal(gl.pixelStore.get(pname), AMBIENT_UNPACK[pname], `direct flush restores UNPACK 0x${pname.toString(16)}`);
  }
  assert.equal(gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING), ambient.pbo, 'direct flush restores ambient PBO');
  for (const up of gl.uploads) assert.equal(up.pboAtCall, null, 'atlas create upload ran with PBO unbound');

  // Draw-hook flush: re-seed ambient unit-0 host binding, dirty a small rect,
  // then draw. The hook must restore unit 0, active unit, UNPACK tuple and PBO
  // before the real draw runs.
  gl.activeTexture(C.TEXTURE0);
  gl.bindTexture(C.TEXTURE_2D, ambient.unit0Tex);
  gl.activeTexture(C.TEXTURE0 + 2);
  page.data[5] = 99;
  uploader.markDirty(0, { x: 5, y: 0, w: 1, h: 1 });
  const uploadsBeforeDraw = gl.uploads.length;
  before = captureAmbient(gl);
  gl.drawArrays(C.TRIANGLES, 0, 3);
  assertAmbientIdentical(gl, before, 'atlas draw-hook flush');
  const flushUploads = gl.uploads.slice(uploadsBeforeDraw);
  assert.equal(flushUploads.length, 1, 'draw hook flushed one narrow dirty rect');
  assertPinnedUpload(flushUploads[0], 'atlas draw-hook dirty rect');
  assert.deepEqual([flushUploads[0].x, flushUploads[0].y, flushUploads[0].width, flushUploads[0].height], [5, 0, 1, 1]);
  const draw = gl.draws.at(-1);
  assert.equal(draw.boundUnit0, ambient.unit0Tex, 'real draw sampled the caller-bound unit-0 texture');
  assert.equal(draw.pboPresent, ambient.pbo, 'ambient PBO restored before the real draw ran');
  assert.equal(uploader.getTexture(0).backing[5], 99, 'dirty pixel reached the atlas texture');

  // Direct flush throw path restores active unit, UNPACK and PBO exactly.
  page.data[6] = 123;
  uploader.markDirty(0, { x: 6, y: 0, w: 1, h: 1 });
  before = captureAmbient(gl);
  gl.failNextSubImage = 'throw';
  assert.throws(() => uploader.flush(), /injected texSubImage2D throw/);
  assert.equal(gl.activeUnitIndex, before.activeUnitIndex, 'throwing direct flush restores active unit');
  assert.deepEqual(readUnpackOf(gl), before.unpack, 'throwing direct flush restores UNPACK tuple');
  assert.equal(gl.getParameter(C.PIXEL_UNPACK_BUFFER_BINDING), before.pbo, 'throwing direct flush restores PBO binding');
  assert.equal(gl.violations.length, 0, 'no atlas CPU upload ever ran while PBO was bound');
  uploader.destroyAll();
});

// ---------------------------------------------------------------------------
// (3) Per-texture texParameteri dedup + bind-before-param targeting.
// ---------------------------------------------------------------------------

test('M1463 texParameteri cache dedups redundant re-applies, issues only changed params and always binds the intended texture first', () => {
  const gl = createStrictGL();
  seedAmbient(gl, 0);
  const tm = createTextureManager({ gl });

  const a = tm.createTexture({ width: 4, height: 4 });
  const hA = tm.getTextureHandle(a);
  let paramCalls = gl.callsTo('texParameteri');
  assert.equal(paramCalls.length, 4, 'initial create issues exactly MIN/MAG/WRAP_S/WRAP_T once');
  for (const call of paramCalls) {
    assert.equal(call.targetHandle, hA, 'param targeted the freshly bound texture');
    assert.equal(call.activeUnit, 0, 'params issued on unit 0');
  }
  assert.equal(hA.params[C.TEXTURE_MIN_FILTER], C.LINEAR);
  assert.equal(hA.params[C.TEXTURE_MAG_FILTER], C.LINEAR);
  assert.equal(hA.params[C.TEXTURE_WRAP_S], C.CLAMP_TO_EDGE);
  assert.equal(hA.params[C.TEXTURE_WRAP_T], C.CLAMP_TO_EDGE);

  const b = tm.createTexture({ width: 4, height: 4, filter: 'nearest', wrap: 'repeat' });
  const hB = tm.getTextureHandle(b);
  paramCalls = gl.callsTo('texParameteri').slice(4);
  assert.equal(paramCalls.length, 4);
  for (const call of paramCalls) {
    assert.equal(call.targetHandle, hB, 'second texture params targeted its own handle (bind-before-param)');
    assert.equal(call.activeUnit, 0);
  }
  assert.equal(hB.params[C.TEXTURE_MIN_FILTER], C.NEAREST);
  assert.equal(hB.params[C.TEXTURE_MAG_FILTER], C.NEAREST);
  assert.equal(hB.params[C.TEXTURE_WRAP_S], C.REPEAT);
  assert.equal(hB.params[C.TEXTURE_WRAP_T], C.REPEAT);

  // N redundant re-applies with unchanged params: zero redundant texParameteri.
  gl.resetCalls();
  gl.resetUploads();
  const issuedBefore = tm.getCumulativeStats().texParameteriIssued;
  for (let i = 0; i < 6; i += 1) {
    assert.deepEqual(tm.applyTextureParams(a), { issued: 0, suppressed: 4 });
  }
  assert.equal(tm.getCumulativeStats().texParameteriIssued, issuedBefore, 'redundant applies issue zero texParameteri');
  assert.equal(gl.callsTo('texParameteri').length, 0);

  // Changing one param issues only the changed param against the bound texture.
  const r1 = tm.applyTextureParams(a, { minFilter: 'nearest' });
  assert.deepEqual(r1, { issued: 1, suppressed: 3 });
  let calls = gl.callsTo('texParameteri');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [C.TEXTURE_2D, C.TEXTURE_MIN_FILTER, C.NEAREST]);
  assert.equal(calls[0].targetHandle, hA, 'changed param targeted texture A after binding it');
  assert.equal(calls[0].activeUnit, 0);
  assert.equal(hA.params[C.TEXTURE_MIN_FILTER], C.NEAREST);
  assert.equal(hA.params[C.TEXTURE_MAG_FILTER], C.LINEAR);
  assert.equal(hB.params[C.TEXTURE_MIN_FILTER], C.NEAREST, 'texture B params untouched');
  assert.equal(hB.params[C.TEXTURE_MAG_FILTER], C.NEAREST, 'texture B params untouched');

  // Same override again is fully suppressed.
  assert.deepEqual(tm.applyTextureParams(a, { minFilter: 'nearest' }), { issued: 0, suppressed: 4 });

  // Changing two more params issues exactly those two.
  gl.resetCalls();
  const r2 = tm.applyTextureParams(a, { magFilter: 'nearest', wrapS: 'repeat' });
  assert.deepEqual(r2, { issued: 2, suppressed: 2 });
  calls = gl.callsTo('texParameteri');
  assert.equal(calls.length, 2);
  assert.deepEqual(
    calls.map((c) => c.args[1]).sort((x, y) => x - y),
    [C.TEXTURE_MAG_FILTER, C.TEXTURE_WRAP_S].sort((x, y) => x - y),
  );
  for (const call of calls) {
    assert.equal(call.targetHandle, hA);
    assert.equal(call.activeUnit, 0);
  }
  assert.equal(hA.params[C.TEXTURE_MAG_FILTER], C.NEAREST);
  assert.equal(hA.params[C.TEXTURE_WRAP_S], C.REPEAT);
  assert.equal(hA.params[C.TEXTURE_WRAP_T], C.CLAMP_TO_EDGE, 'untouched axis keeps its value');

  // Invalid overrides throw before mutating anything or issuing params.
  gl.resetCalls();
  assert.throws(() => tm.applyTextureParams(a, { filter: 'mipmap' }), /unsupported/);
  assert.throws(() => tm.applyTextureParams(a, { wrapS: 'mirror' }), /unsupported/);
  assert.throws(() => tm.applyTextureParams(a, { minFilter: 'linear-mipmap-linear' }), /mipmap/);
  assert.equal(gl.callsTo('texParameteri').length, 0);
  assert.equal(tm.getTextureInfo(a).minFilter, 'nearest');
  assert.equal(tm.getTextureInfo(a).magFilter, 'nearest');
  assert.equal(tm.getTextureInfo(a).wrapS, 'repeat');
  assert.equal(tm.getTextureInfo(a).wrapT, 'clamp');

  // Context loss clears the cache: next apply re-issues all four to A.
  tm.onContextLost();
  gl.resetCalls();
  assert.deepEqual(tm.applyTextureParams(a), { issued: 4, suppressed: 0 });
  calls = gl.callsTo('texParameteri');
  assert.equal(calls.length, 4);
  for (const call of calls) assert.equal(call.targetHandle, hA);

  // Delete/recreate of a keyed texture never hits the stale param cache.
  const k1 = tm.createTexture({ key: 'keyed', width: 2, height: 2, filter: 'nearest' });
  const k1Handle = tm.getTextureHandle(k1);
  assert.equal(k1Handle.params[C.TEXTURE_MIN_FILTER], C.NEAREST);
  tm.release(k1);
  gl.resetCalls();
  const k2 = tm.createTexture({ key: 'keyed', width: 2, height: 2, filter: 'nearest' });
  const k2Handle = tm.getTextureHandle(k2);
  assert.notEqual(k2, k1);
  assert.notEqual(k2Handle, k1Handle);
  calls = gl.callsTo('texParameteri');
  assert.equal(calls.length, 4, 'recreated handle re-issues full param set');
  for (const call of calls) assert.equal(call.targetHandle, k2Handle);

  // External texture bound on unit 0: params always target the manager texture, never the external handle.
  const external = { external: true, params: {} };
  gl.activeTexture(C.TEXTURE0);
  gl.bindTexture(C.TEXTURE_2D, external);
  gl.resetCalls();
  const r3 = tm.applyTextureParams(a, { wrapT: 'repeat' });
  assert.deepEqual(r3, { issued: 1, suppressed: 3 });
  calls = gl.callsTo('texParameteri');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [C.TEXTURE_2D, C.TEXTURE_WRAP_T, C.REPEAT]);
  assert.equal(calls[0].targetHandle, hA, 'manager bound its own texture before setting params');
  assert.deepEqual(external.params, {}, 'external caller-owned texture never received params');
  assert.equal(hA.params[C.TEXTURE_WRAP_T], C.REPEAT);
});

// ---------------------------------------------------------------------------
// (4) Dirty sub-rect convergence: narrow rects, pixel-exact placement, full
// allocation first, merge waste cap, >60% full-page escalation.
// ---------------------------------------------------------------------------

test('M1463 dirty sub-rect uploads stay narrow, place pixels exactly against a reference grid and allocate full storage first', () => {
  const gl = createStrictGL();
  seedAmbient(gl, 0);
  const tm = createTextureManager({ gl });
  const W = 64;
  const H = 64;

  gl.resetCalls();
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  const handle = tm.getTextureHandle(texId);
  const ref = new Uint8Array(W * H);

  // Initial allocation always allocates full immutable storage first.
  const storageIdx = gl.calls.findIndex((c) => c.method === 'texStorage2D');
  const firstSubIdx = gl.calls.findIndex((c) => c.method === 'texSubImage2D');
  assert.ok(storageIdx >= 0 && storageIdx < firstSubIdx, 'full texStorage2D precedes first texSubImage2D');
  assert.deepEqual(gl.calls[storageIdx].args, [C.TEXTURE_2D, 1, C.R8, W, H]);
  assert.equal(gl.calls.filter((c) => c.method === 'texImage2D').length, 0, 'never texImage2D (immutable storage)');
  assert.deepEqual(handle.backing, ref, 'fresh texture backing is zeroed full-size grid');

  // Deferred small far-apart updates -> narrow coalesced rects.
  gl.resetCalls();
  gl.resetUploads();
  const deferredPatches = [
    { x: 2, y: 3, w: 4, h: 3, v: 11 },
    { x: 40, y: 50, w: 5, h: 4, v: 22 },
    { x: 20, y: 10, w: 2, h: 2, v: 33 },
  ];
  for (const p of deferredPatches) {
    tm.updateSubTexture(texId, {
      x: p.x, y: p.y, width: p.w, height: p.h,
      data: new Uint8Array(p.w * p.h).fill(p.v),
      defer: true,
    });
    fillRef(ref, W, p.x, p.y, p.w, p.h, p.v);
  }
  assert.equal(gl.callsTo('texSubImage2D').length, 0, 'deferred updates issue zero immediate GL uploads');
  const flushed = tm.flushAtlasUploads();
  assert.ok(flushed.uploaded >= 1 && flushed.uploaded <= 4, `coalesced into <=4 transfers (got ${flushed.uploaded})`);
  const subs = gl.subImageUploads();
  assert.equal(subs.length, flushed.uploaded);
  let uploadedArea = 0;
  for (const up of subs) {
    uploadedArea += up.width * up.height;
    assertPinnedUpload(up, 'deferred dirty rect');
    assert.ok(up.width < W || up.height < H, `narrow sub-rect (${up.width}x${up.height}) not full page`);
    assert.equal(up.pixels.length, up.width * up.height, 'pixel payload is tightly packed (w*h bytes)');
    assert.equal(up.byteLength, up.width * up.height, 'tightly packed 1-byte-per-pixel payload');
  }
  assert.ok(uploadedArea < 0.2 * W * H, `small deferred patches upload a narrow area (${uploadedArea} < ${0.2 * W * H})`);
  assert.deepEqual(handle.backing, ref, 'deferred sub-rect uploads reproduce reference grid pixel-for-pixel');

  // Immediate small patches (overlapping earlier updates) stay narrow too.
  gl.resetUploads();
  const immediatePatches = [
    { x: 3, y: 4, w: 4, h: 3, v: 44 },
    { x: 30, y: 30, w: 3, h: 2, v: 55 },
  ];
  for (const p of immediatePatches) {
    tm.updateSubTexture(texId, { x: p.x, y: p.y, width: p.w, height: p.h, data: new Uint8Array(p.w * p.h).fill(p.v) });
    fillRef(ref, W, p.x, p.y, p.w, p.h, p.v);
    const up = gl.uploads.at(-1);
    assert.equal(up.width, p.w);
    assert.equal(up.height, p.h);
    assert.equal(up.x, p.x);
    assert.equal(up.y, p.y);
    assertPinnedUpload(up, 'immediate dirty rect');
  }
  assert.deepEqual(handle.backing, ref, 'immediate sub-rect uploads reproduce reference grid pixel-for-pixel');

  // Adjacent/overlapping dirty rects merge within the 1.5x area cap into one upload.
  gl.resetCalls();
  gl.resetUploads();
  const adjA = { x: 10, y: 40, w: 4, h: 4, v: 61 };
  const adjB = { x: 13, y: 40, w: 4, h: 4, v: 62 };
  tm.updateSubTexture(texId, { x: adjA.x, y: adjA.y, width: adjA.w, height: adjA.h, data: new Uint8Array(16).fill(61), defer: true });
  tm.updateSubTexture(texId, { x: adjB.x, y: adjB.y, width: adjB.w, height: adjB.h, data: new Uint8Array(16).fill(62), defer: true });
  fillRef(ref, W, adjA.x, adjA.y, adjA.w, adjA.h, 61);
  fillRef(ref, W, adjB.x, adjB.y, adjB.w, adjB.h, 62);
  const mergedFlush = tm.flushAtlasUploads();
  assert.equal(mergedFlush.uploaded, 1, 'overlapping/adjacent rects merge into one transfer');
  const mergedUp = gl.subImageUploads()[0];
  assert.equal(mergedUp.width * mergedUp.height <= 1.5 * (16 + 16), true, 'merged rect respects 1.5x area cap');
  assert.deepEqual(handle.backing, ref, 'merged rect upload is pixel-exact');

  // Far-apart rects whose union bbox exceeds the 1.5x cap stay separate.
  gl.resetUploads();
  const farA = { x: 1, y: 60, w: 2, h: 2, v: 71 };
  const farB = { x: 60, y: 1, w: 2, h: 2, v: 72 };
  tm.updateSubTexture(texId, { x: farA.x, y: farA.y, width: farA.w, height: farA.h, data: new Uint8Array(4).fill(71), defer: true });
  tm.updateSubTexture(texId, { x: farB.x, y: farB.y, width: farB.w, height: farB.h, data: new Uint8Array(4).fill(72), defer: true });
  fillRef(ref, W, farA.x, farA.y, farA.w, farA.h, 71);
  fillRef(ref, W, farB.x, farB.y, farB.w, farB.h, 72);
  const farFlush = tm.flushAtlasUploads();
  assert.equal(farFlush.uploaded, 2, 'far-apart tiny rects stay separate (waste cap respected)');
  const farSubs = gl.subImageUploads();
  assert.deepEqual(
    farSubs.map((u) => [u.width, u.height]).sort((x, y) => (x[0] * x[1]) - (y[0] * y[1])),
    [[2, 2], [2, 2]],
  );
  assert.deepEqual(handle.backing, ref, 'separate far rects uploaded pixel-exactly');

  // Sparse full-page immediate update coalesces into narrow sub-rects.
  gl.resetCalls();
  gl.resetUploads();
  const sparse = new Uint8Array(ref);
  sparse[5 * W + 5] = 181;
  sparse[50 * W + 55] = 182;
  tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: sparse });
  const sparseUploads = gl.subImageUploads();
  assert.ok(sparseUploads.length >= 1 && sparseUploads.length <= 4, 'sparse full-page diff coalesces into <=4 rects');
  let sparseArea = 0;
  for (const up of sparseUploads) {
    sparseArea += up.width * up.height;
    assert.ok(up.width < W || up.height < H, 'sparse coalesced rect is narrower than full page');
    assertPinnedUpload(up, 'sparse coalesced rect');
  }
  assert.ok(sparseArea < 0.05 * W * H, 'sparse coalesced area is tiny');
  assert.deepEqual(handle.backing, sparse, 'sparse coalesced upload is pixel-exact');
  ref.set(sparse);

  // >50% immediate delta (also >60%) falls back to a single full-page upload.
  gl.resetUploads();
  const large = new Uint8Array(W * H).fill(88);
  tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: large });
  const largeUploads = gl.subImageUploads();
  assert.equal(largeUploads.length, 1, 'large delta is one full-page transfer');
  assert.deepEqual([largeUploads[0].x, largeUploads[0].y, largeUploads[0].width, largeUploads[0].height], [0, 0, W, H]);
  assert.deepEqual(handle.backing, large, 'full-page fallback pixel-exact');
  ref.set(large);

  // Deferred dirty area > 60% of the page escalates to a single full-page transfer.
  gl.resetUploads();
  // Two 20x64 vertical strips separated by a 24px gap: coalescing keeps them
  // separate (union ratio 1.6 > 1.5) but their summed area is 62.5% > 60%.
  const stripA = new Uint8Array(20 * 64).fill(101);
  const stripB = new Uint8Array(20 * 64).fill(102);
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 20, height: 64, data: stripA, defer: true });
  tm.updateSubTexture(texId, { x: 44, y: 0, width: 20, height: 64, data: stripB, defer: true });
  fillRef(ref, W, 0, 0, 20, 64, 101);
  fillRef(ref, W, 44, 0, 20, 64, 102);
  const escalated = tm.flushAtlasUploads();
  const escalatedUploads = gl.subImageUploads();
  assert.equal(escalated.uploaded, 1, 'dirty area above threshold escalates to one transfer');
  assert.equal(escalatedUploads.length, 1);
  assert.deepEqual(
    [escalatedUploads[0].x, escalatedUploads[0].y, escalatedUploads[0].width, escalatedUploads[0].height],
    [0, 0, W, H],
    'escalated transfer covers the full page',
  );
  assert.equal(escalatedUploads[0].byteLength, W * H);
  assert.deepEqual(handle.backing, ref, 'escalated full-page upload is pixel-exact');
  assert.equal(gl.violations.length, 0);

  // Full storage allocation failure: never a partial texSubImage2D into unallocated storage.
  const gl2 = createStrictGL();
  seedAmbient(gl2, 0);
  const tm2 = createTextureManager({ gl: gl2 });
  gl2.texStorage2D = function failingStorage() {
    throw new Error('mock gl: texStorage2D failure');
  };
  assert.throws(
    () => tm2.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) }),
    /texStorage2D failure/,
  );
  assert.equal(gl2.subImageUploads().length, 0, 'no texSubImage2D into an unallocated texture');
  assert.equal(gl2.textures.length, 1);
  assert.equal(gl2.textures[0].deleted, true, 'failed create rolled back the handle');
  assert.equal(tm2.getStats().textures, 0);
  assert.equal(tm2.getStats().totalTextureBytes, 0);
  tm.destroyAll();
  tm2.destroyAll();
});

// ---------------------------------------------------------------------------
// (5) Budget eviction respects pinned textures and cleans handles safely.
// ---------------------------------------------------------------------------

test('M1463 budget eviction never evicts pinned or live textures; unpin releases the pin and evicted handles/caches are cleaned', () => {
  const gl = createStrictGL();
  seedAmbient(gl, 0);
  const PAGE = 16 * 16 * 4; // 1024 bytes
  const tm = createTextureManager({ gl, maxTextureBytes: 4 * PAGE });

  const a = tm.createTexture({ width: 16, height: 16 });
  const b = tm.createTexture({ width: 16, height: 16 });
  const c = tm.createTexture({ width: 16, height: 16 });
  const d = tm.createTexture({ width: 16, height: 16 });
  assert.equal(tm.getBudgetStats().totalTextureBytes, 4 * PAGE);

  // All four live (refCount>=1): budget eviction refuses and nothing is evicted.
  assert.throws(() => tm.createTexture({ width: 16, height: 16 }), /budget exceeded/);
  for (const id of [a, b, c, d]) assert.equal(tm.has(id), true, 'live texture never evicted');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 0);
  assert.equal(tm.getCumulativeStats().budgetRejections, 1);

  // Park zero-ref records; pin b.
  assert.equal(tm.pin(b), true, 'pin returns true for a live texture');
  assert.equal(tm.releaseToZero(a), true);
  assert.equal(tm.releaseToZero(b), true);
  assert.equal(tm.releaseToZero(c), true);

  // Creating e evicts the oldest UNPINNED zero-ref texture (a); pinned b survives.
  const e = tm.createTexture({ width: 16, height: 16 });
  assert.equal(tm.has(a), false, 'oldest unpinned zero-ref texture evicted');
  assert.equal(tm.has(b), true, 'pinned zero-ref texture never evicted');
  assert.equal(tm.has(c), true, 'newer unpinned zero-ref texture untouched');
  assert.equal(tm.has(d), true, 'live texture untouched');
  assert.equal(tm.has(e), true);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 1);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 4 * PAGE);

  // Creating f evicts c (unpinned) and still keeps pinned b.
  const f = tm.createTexture({ width: 16, height: 16 });
  assert.equal(tm.has(c), false, 'next unpinned zero-ref texture evicted');
  assert.equal(tm.has(b), true, 'pinned texture still alive');
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 2);

  // Only pinned b is parked now; live d/e/f fill the budget -> hard reject, b intact.
  assert.throws(() => tm.createTexture({ width: 16, height: 16 }), /budget exceeded/);
  assert.equal(tm.has(b), true, 'pinned parked texture survives budget rejection');
  assert.equal(tm.getCumulativeStats().budgetRejections, 2);
  assert.equal(tm.evictUnusedTexture(), null, 'evictUnusedTexture never picks a pinned texture');
  assert.equal(tm.has(b), true);

  // Unpin makes b evictable again.
  assert.equal(tm.unpin(b), true);
  assert.equal(tm.unpin(b), false, 'second unpin reports nothing removed');
  const g = tm.createTexture({ width: 16, height: 16 });
  assert.equal(tm.has(b), false, 'unpinned parked texture evicted under budget pressure');
  assert.equal(tm.has(g), true);
  assert.equal(tm.getAtlasDirtyStats().evictedTextures, 3);
  assert.equal(tm.getBudgetStats().totalTextureBytes, 4 * PAGE);
  assert.equal(tm.getStats().textures, 4);

  // Evicting a currently bound texture deletes its handle, clears the bind
  // cache and binds the replacement cleanly (no stale binding to a deleted handle).
  const gl2 = createStrictGL();
  seedAmbient(gl2, 0);
  const tm2 = createTextureManager({ gl: gl2, maxTextureBytes: PAGE });
  const p = tm2.createTexture({ width: 16, height: 16 });
  const pH = tm2.getTextureHandle(p);
  tm2.bindTexture(p, 0);
  assert.equal(gl2.boundByUnit.get(0), pH);
  gl2.resetCalls();
  assert.equal(tm2.releaseToZero(p), true);
  const q = tm2.createTexture({ width: 16, height: 16 });
  const qH = tm2.getTextureHandle(q);
  assert.equal(tm2.has(p), false, 'bound zero-ref texture evicted');
  assert.equal(pH.deleted, true, 'evicted GL handle deleted');
  assert.equal(gl2.boundByUnit.get(0), qH, 'replacement texture bound on unit 0');
  assert.equal(tm2.getStats().boundTexId, q, 'bind cache points to the live replacement');
  assert.equal(tm2.getStats().textures, 1);
  assert.equal(tm2.getStats().totalTextureBytes, PAGE);
  assert.equal(tm2.getAtlasDirtyStats().evictedTextures, 1);
  assert.equal(tm2.getCumulativeStats().budgetRejections, 0);
  assert.equal(qH.deleted, false);

  // Pinned texture's handle survives; pending-upload texture is also not evicted.
  const gl3 = createStrictGL();
  seedAmbient(gl3, 0);
  const tm3 = createTextureManager({ gl: gl3, maxTextureBytes: 2 * PAGE });
  const pending = tm3.createTexture({ width: 16, height: 16 });
  const pinned = tm3.createTexture({ width: 16, height: 16 });
  tm3.updateSubTexture(pending, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(16).fill(5), defer: true });
  tm3.releaseToZero(pending);
  tm3.pin(pinned);
  tm3.releaseToZero(pinned);
  assert.throws(() => tm3.createTexture({ width: 16, height: 16 }), /budget exceeded/);
  assert.equal(tm3.has(pending), true, 'pending-upload texture not evicted');
  assert.equal(tm3.has(pinned), true, 'pinned texture not evicted');
  assert.equal(tm3.evictUnusedTexture(), null, 'nothing evictable while pending+pinned remain');
  tm3.destroyAll();
  tm.destroyAll();
  tm2.destroyAll();
});
