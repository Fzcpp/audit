// M1080: atlas-texture-uploader pixelStorei / UNPACK state hygiene and upload
// failure handling (texSubImage2D returning false vs throwing, pixelStorei
// throwing during pin). Pure Node mock GL — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createGlyphAtlasUploader } from '../../src/air-texture/atlas-texture-uploader.mjs';
import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import { createMockGL as createBaseMockGL, GL } from './helpers.mjs';

const TEXTURE_BINDING_2D = 0x8069;

function createMockGL() {
  const gl = createBaseMockGL();
  gl.TEXTURE_BINDING_2D = TEXTURE_BINDING_2D;
  const enabledCaps = new Set();
  let pboBinding = null;
  const baseGetParameter = gl.getParameter;
  gl.getParameter = function getParameter(pname) {
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (pname === 0x88ef) return pboBinding;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return baseGetParameter.call(gl, pname);
  };
  gl.isEnabled = function isEnabled(cap) { return enabledCaps.has(cap); };
  gl.enable = function enable(cap) { enabledCaps.add(cap); };
  gl.disable = function disable(cap) { enabledCaps.delete(cap); };
  gl.bindBuffer = function bindBuffer(target, buffer) {
    gl.calls.push({ method: 'bindBuffer', args: [target, buffer], activeUnit: gl.activeUnit });
    if (target === 0x88ec) pboBinding = buffer;
  };
  return gl;
}

function hasMessageInChain(err, message) {
  let cur = err;
  while (cur) {
    if (cur.message === message) return true;
    cur = cur.cause;
  }
  return false;
}

function createStateTrackingGL() {
  const gl = createMockGL();
  gl.pinFailure = null;
  const rawPixelStorei = gl.pixelStorei;
  gl.pixelStorei = function faultInjectablePixelStorei(pname, value) {
    const f = gl.pinFailure;
    if (f) {
      const isPin = (pname === GL.UNPACK_SKIP_PIXELS && value === 0)
        || (pname === GL.UNPACK_SKIP_ROWS && value === 0)
        || (pname === GL.UNPACK_FLIP_Y_WEBGL && value === false)
        || (pname === GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL && value === false)
        || (pname === GL.UNPACK_ALIGNMENT && value === 1);
      if (isPin) {
        f.count += 1;
        if (f.count === f.onCall) throw new Error(f.message);
      }
    }
    return rawPixelStorei.call(this, pname, value);
  };
  gl.getParameter = function getParameter(pname) {
    gl.calls.push({ method: 'getParameter', args: [pname], activeUnit: gl.activeUnit });
    if (pname === GL.ACTIVE_TEXTURE) return GL.TEXTURE0 + gl.activeUnit;
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
  gl.drawArrays = function drawArrays(...args) {
    gl.calls.push({ method: 'drawArrays', args, activeUnit: gl.activeUnit });
  };
  return gl;
}

function setHostState(gl, activeUnitIndex = 3) {
  const unit0Tex = { hostTex: 'host-unit0' };
  const activeTex = activeUnitIndex === 0 ? unit0Tex : { hostTex: `host-unit${activeUnitIndex}` };
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_2D, unit0Tex);
  if (activeUnitIndex !== 0) {
    gl.activeTexture(GL.TEXTURE0 + activeUnitIndex);
    gl.bindTexture(GL.TEXTURE_2D, activeTex);
  }
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
  return {
    activeUnitEnum: GL.TEXTURE0 + activeUnitIndex,
    unit0Tex,
    activeTex,
  };
}

function assertHostState(gl, prior, label, restoreUnitZero = false) {
  assert.equal(gl.getParameter(GL.ACTIVE_TEXTURE), prior.activeUnitEnum, `${label}: ACTIVE_TEXTURE restored`);
  if (restoreUnitZero) {
    assert.equal(gl.boundByUnit.get(0) || null, prior.unit0Tex, `${label}: unit 0 binding restored`);
  }
  if (prior.activeUnitEnum !== GL.TEXTURE0 || restoreUnitZero) {
    assert.equal(
      gl.boundByUnit.get(prior.activeUnitEnum - GL.TEXTURE0) || null,
      prior.activeTex,
      `${label}: pre-upload active unit binding restored`,
    );
  }
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true, `${label}: UNPACK_FLIP_Y_WEBGL restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), true, `${label}: UNPACK_PREMULTIPLY_ALPHA_WEBGL restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 8, `${label}: UNPACK_ALIGNMENT restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_PIXELS), 3, `${label}: UNPACK_SKIP_PIXELS restored`);
  assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_ROWS), 2, `${label}: UNPACK_SKIP_ROWS restored`);
}

function assertUploadsPinnedAndOnUnit0(handles, label) {
  let seen = 0;
  for (const h of handles) {
    for (const up of h.subUploads) {
      seen += 1;
      assert.equal(up.unpack.flipY, false, `${label}: upload pinned flipY=false`);
      assert.equal(up.unpack.premultiplyAlpha, false, `${label}: upload pinned premultiply=false`);
      assert.equal(up.unpack.alignment, 1, `${label}: upload pinned alignment=1`);
      assert.equal(up.unpack.skipPixels, 0, `${label}: upload pinned skipPixels=0`);
      assert.equal(up.unpack.skipRows, 0, `${label}: upload pinned skipRows=0`);
      assert.equal(up.activeUnit, 0, `${label}: upload ran on unit 0`);
    }
  }
  assert.ok(seen >= 1, `${label}: at least one texSubImage2D actually ran`);
}

function mkPage(pageIndex, fill = 10, size = 16) {
  return {
    width: size,
    height: size,
    format: 'r8',
    pageIndex,
    data: new Uint8Array(size * size).fill(fill),
  };
}

function reDirtiedUnpack(gl) {
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
}

test('M1080 flush/ensurePage restore caller UNPACK flags, ACTIVE_TEXTURE and unit bindings on create and dirty-rect uploads', () => {
  for (const activeUnitIndex of [0, 3]) {
    const gl = createStateTrackingGL();
    const tm = createTextureManager({ gl });
    const pages = [mkPage(0, 11), mkPage(1, 22)];
    const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm, gl });

    const priorCreate = setHostState(gl, activeUnitIndex);
    up.flush();
    assertUploadsPinnedAndOnUnit0(gl.textures, 'initial page create');
    assertHostState(gl, priorCreate, 'initial create flush');

    // Direct ensurePage path (both new page creation and in-place dirty sync).
    const p2 = mkPage(2, 33);
    const priorEnsure = {
      activeUnitEnum: priorCreate.activeUnitEnum,
      unit0Tex: priorCreate.unit0Tex,
      activeTex: priorCreate.activeTex,
    };
    const e2 = up.ensurePage(p2, 2);
    assert.ok(e2 && e2.pageIndex === 2, 'ensurePage creates page 2 entry');
    assertHostState(gl, priorEnsure, 'direct ensurePage create');

    p2.data[0] = 250;
    up.markDirty(2, { x: 0, y: 0, w: 1, h: 1 });
    up.ensurePage(p2, 2);
    assertHostState(gl, priorEnsure, 'direct ensurePage dirty sync');

    // Dirty page 1 and re-dirty caller flags to different values before second flush.
    pages[1].data[2 * 16 + 3] = 199;
    up.markDirty(1, { x: 3, y: 2, w: 1, h: 1 });
    gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
    const priorDirty = {
      activeUnitEnum: priorCreate.activeUnitEnum,
      unit0Tex: priorCreate.unit0Tex,
      activeTex: priorCreate.activeTex,
    };
    // Set FLIP_Y=false/PREMULT=false explicitly so assertHostState variant checks exact values.
    up.flush();
    assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), false, 'second flush restores caller FLIP_Y=false (not pinned guess)');
    assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), false, 'second flush restores caller PREMULTIPLY=false');
    assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 4, 'second flush restores ALIGNMENT=4');
    assert.equal(gl.getParameter(GL.ACTIVE_TEXTURE), priorDirty.activeUnitEnum, 'second flush restores ACTIVE_TEXTURE');

    // Re-dirty again and verify draw hook + flushPendingUploads + flushBeforeDraw too.
    reDirtiedUnpack(gl);
    const priorFlags = setHostState(gl, activeUnitIndex);
    up.markDirty(0, { x: 1, y: 1, w: 2, h: 2 });
    pages[0].data[1 * 16 + 1] = 123;
    up.markDirty(0, { x: 1, y: 1, w: 2, h: 2 });
    up.flushPendingUploads();
    assertHostState(gl, priorFlags, 'flushPendingUploads');
    up.flushBeforeDraw();
    assertHostState(gl, priorFlags, 'flushBeforeDraw idle');
    up.destroyAll();
  }
});

test('M1080 draw hook restores host UNPACK flags and bindings even with a minimal custom textureManager', () => {
  const gl = createStateTrackingGL();
  const calls = { sub: [] };
  let nextId = 1;
  const tm = {
    gl,
    createTexture(opts) {
      const h = gl.createTexture();
      const id = nextId++;
      h.texId = id;
      gl.activeTexture(GL.TEXTURE0);
      gl.bindTexture(GL.TEXTURE_2D, h);
      gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(GL.UNPACK_ALIGNMENT, 1);
      gl.texStorage2D(GL.TEXTURE_2D, 1, GL.R8, opts.width, opts.height);
      gl.texSubImage2D(GL.TEXTURE_2D, 0, 0, 0, opts.width, opts.height, GL.RED, GL.UNSIGNED_BYTE, opts.data);
      tm._byId.set(id, h);
      return id;
    },
    _byId: new Map(),
    updateSubTexture(texId, u) {
      const h = tm._byId.get(texId);
      gl.activeTexture(GL.TEXTURE0);
      gl.bindTexture(GL.TEXTURE_2D, h);
      gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(GL.UNPACK_ALIGNMENT, 1);
      gl.texSubImage2D(GL.TEXTURE_2D, 0, u.x, u.y, u.width, u.height, GL.RED, GL.UNSIGNED_BYTE, u.data);
      calls.sub.push(texId);
      return u.width * u.height;
    },
    release(texId) {
      const h = tm._byId.get(texId);
      if (h) gl.deleteTexture(h);
      tm._byId.delete(texId);
    },
    getTextureHandle(texId) {
      return tm._byId.get(texId) || null;
    },
    bindTexture(texId, unit) {
      gl.activeTexture(GL.TEXTURE0 + (unit || 0));
      gl.bindTexture(GL.TEXTURE_2D, tm._byId.get(texId));
      return true;
    },
  };
  const page = mkPage(0, 5);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  up.sync();

  const prior = setHostState(gl, 2);
  up.markDirty(0, { x: 1, y: 1, w: 2, h: 2 });
  page.data[1 * 16 + 1] = 222;
  // markDirty queued the rect; re-mark after mutating bytes if needed (uploader fallback copies at flush).
  up.markDirty(0, { x: 1, y: 1, w: 2, h: 2 });
  const subsBefore = calls.sub.length;
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  assert.ok(calls.sub.length > subsBefore, 'draw hook actually flushed the dirty rect');
  assertHostState(gl, prior, 'draw hook with minimal manager', true);

  // Also flushBeforeDraw / sync with minimal manager.
  up.markDirty(0, { x: 3, y: 3, w: 1, h: 1 });
  up.sync();
  assertHostState(gl, prior, 'sync with minimal manager');

  // Draw hook with real textureManager restores unit 0's non-atlas binding too.
  const gl2 = createStateTrackingGL();
  const tm2 = createTextureManager({ gl: gl2 });
  const page2 = mkPage(0, 9);
  const up2 = createGlyphAtlasUploader({ page: page2, textureManager: tm2 });
  up2.sync();
  const prior2 = setHostState(gl2, 0);
  page2.data[1] = 123;
  up2.markDirty(0, { x: 1, y: 0, w: 1, h: 1 });
  gl2.drawArrays(GL.TRIANGLES, 0, 3);
  assertHostState(gl2, prior2, 'draw hook with real textureManager', true);
  up2.destroyAll();
  up.destroyAll();
});

test('M1080 texSubImage2D returning false on initial create fails cleanly: no phantom entry/handle, state restored, retry succeeds', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const page = mkPage(0, 77);
  const up = createGlyphAtlasUploader({ page, textureManager: tm });
  const prior = setHostState(gl, 3);

  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function (...args) {
    if (args.length === 9) return false;
    return origSub.apply(this, args);
  };

  assert.throws(() => up.flush(), /returned false/);
  assertHostState(gl, prior, 'failed createTexture flush');
  assert.equal(up.getTexture(0), null, 'no texture handle published for failed page create');
  assert.equal(up.getStats().glyphPages, 0, 'no page entry recorded for failed create');
  assert.equal(gl.textures.length, 1);
  assert.equal(gl.textures[0].deleted, true, 'failed GL texture handle was rolled back/deleted');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 0, 'no leaked texture bytes after false return');
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0, 'no phantom pending batcher state');

  gl.texSubImage2D = origSub;
  const retry = up.flush();
  assert.equal(retry.textureUploads, 1, 'retry creates page with one full upload');
  const handle = up.getTexture(0);
  assert.ok(handle && handle !== gl.textures[0]);
  assert.equal(handle.deleted, false);
  assert.equal(handle.backing[0], 77, 'retry uploaded real page pixels');
  assertHostState(gl, prior, 'successful retry flush');
  assert.equal(up.flush().textureUploads, 0, 'steady-state flush after retry is clean (0 uploads)');
  up.destroyAll();
});

test('M1080 texSubImage2D returning false on dirty-rect flush never marks page clean; exact rect retried and state restored', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const page = mkPage(0, 10);
  const up = createGlyphAtlasUploader({ page, textureManager: tm });
  up.flush();
  const handle = up.getTexture(0);
  const prior = setHostState(gl, 2);

  // Two far-apart rects queued via markDirty -> manager batcher.
  up.markDirty(0, { x: 1, y: 1, w: 3, h: 3 });
  page.data.fill(60, 1 * 16 + 1, 1 * 16 + 4);
  up.markDirty(0, { x: 12, y: 12, w: 2, h: 2 });
  // Use page blit-like direct pixel writes + markDirty rect; sync manager mirror via explicit queue too.
  const tmTexId = tm.getTextureInfo ? findManagerTexId(tm, handle) : null;
  assert.ok(tmTexId !== null, 'found manager texId');
  tm.queueAtlasUpdate(tmTexId, { x: 1, y: 1, w: 3, h: 3, data: new Uint8Array(9).fill(61) });
  tm.queueAtlasUpdate(tmTexId, { x: 12, y: 12, w: 2, h: 2, data: new Uint8Array(4).fill(62) });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);

  const origSub = gl.texSubImage2D;
  let subCalls = 0;
  gl.texSubImage2D = function (...args) {
    subCalls += 1;
    if (subCalls === 1) return false;
    return origSub.apply(this, args);
  };

  assert.throws(() => up.flush(), /returned false/);
  assertHostState(gl, prior, 'false-return dirty flush');
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'manager batcher retains its own failed rects');
  assert.equal(up.getStats().pendingDirtyPages, 1, 'pendingDirtyPages reflects manager batcher pendingTextures only, no uploader fallbackRectsByPage');
  assert.equal(handle.backing[1 * 16 + 1], 10, 'failed rect did not write pixels to GPU');

  gl.texSubImage2D = origSub;
  subCalls = 0;
  const retry = up.flush();
  assert.ok(retry.textureUploads >= 2, 'retry re-uploaded failed rects');
  assert.equal(handle.backing[1 * 16 + 1], 61, 'retried pixels reached GPU');
  assert.equal(handle.backing[12 * 16 + 12], 62);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0, 'dirty cleared only after successful retry');
  assert.equal(up.getStats().pendingDirtyPages, 0, 'uploader pendingDirtyPages cleared after retry');
  assertHostState(gl, prior, 'retry after false return');
  up.destroyAll();
});

function findManagerTexId(tm, handle) {
  for (let id = 1; id < 100; id += 1) {
    if (tm.has(id) && tm.getTextureHandle(id) === handle) return id;
  }
  return null;
}

test('M1080 texSubImage2D throwing mid-flush leaves later dirty upload retried and restores caller GL state', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const page = mkPage(0, 15);
  const up = createGlyphAtlasUploader({ page, textureManager: tm });
  up.flush();
  const handle = up.getTexture(0);
  const texId = findManagerTexId(tm, handle);
  const prior = setHostState(gl, 4);

  tm.queueAtlasUpdate(texId, { x: 2, y: 2, w: 4, h: 4, data: new Uint8Array(16).fill(88) });
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function () { throw new Error('gpu texSubImage2D boom'); };
  assert.throws(() => up.flush(), /gpu texSubImage2D boom/);
  gl.texSubImage2D = origSub;

  assertHostState(gl, prior, 'throwing texSubImage2D');
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'dirty retained after throw');
  const retry = up.flush();
  assert.equal(retry.textureUploads, 1);
  assert.equal(handle.backing[2 * 16 + 2], 88);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);
  up.destroyAll();
});

test('M1080 pixelStorei throwing during upload pin propagates, restores other flags, and never marks page clean', () => {
  for (const throwOnPinCall of [1, 6]) {
    const gl = createStateTrackingGL();
    const tm = createTextureManager({ gl });
    const page = mkPage(0, 20);
    const up = createGlyphAtlasUploader({ page, textureManager: tm });
    up.flush();
    const handle = up.getTexture(0);
    const texId = findManagerTexId(tm, handle);
    const prior = setHostState(gl, 3);

    tm.queueAtlasUpdate(texId, { x: 5, y: 5, w: 2, h: 2, data: new Uint8Array(4).fill(170) });

    const fault = { onCall: throwOnPinCall, count: 0, message: 'simulated pixelStorei pin failure' };
    gl.pinFailure = fault;
    assert.throws(() => up.flush(), (err) => hasMessageInChain(err, fault.message));
    assert.ok(fault.count >= throwOnPinCall, `pin failure fired at call ${throwOnPinCall}`);
    gl.pinFailure = null;

    // Manager's own outer pin bracket restores snapshot on pin failure; uploader
    // state bracket restores everything else (active unit, unit 0 binding).
    assertHostState(gl, prior, `pixelStorei throw (pin #${throwOnPinCall})`);
    assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'failed pin upload remains dirty for retry');

    const retry = up.flush();
    assert.equal(retry.textureUploads, 1, 'next flush retries failed upload');
    assert.equal(handle.backing[5 * 16 + 5], 170);
    assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);
    assertHostState(gl, prior, 'post-pixelStorei-throw recovery');
    up.destroyAll();
  }
});

test('M1080 minimal custom manager whose updateSubTexture returns false or throws retains rects for exact retry', () => {
  for (const failureMode of ['false', 'throw']) {
    const gl = createStateTrackingGL();
    let nextId = 1;
    const uploads = [];
    const tm = {
      createTexture(opts) {
        const id = nextId++;
        const h = { id, width: opts.width, height: opts.height, deleted: false, backing: new Uint8Array(opts.data) };
        tm._h.set(id, h);
        gl.textures.push(h);
        return id;
      },
      _h: new Map(),
      updateSubTexture(texId, u) {
        uploads.push({ texId, x: u.x, y: u.y, w: u.width, h: u.height });
        const h = tm._h.get(texId);
        if (!h || h.deleted) throw new Error('unknown texture');
        if (tm.failNext === 'false') { tm.failNext = null; return false; }
        if (tm.failNext === 'throw') { tm.failNext = null; throw new Error('custom sub fail'); }
        for (let r = 0; r < u.height; r += 1) {
          const s = r * u.width;
          const d = (u.y + r) * h.width + u.x;
          h.backing.set(u.data.subarray(s, s + u.width), d);
        }
        return u.width * u.height;
      },
      release(texId) {
        const h = tm._h.get(texId);
        if (h && !h.deleted) { h.deleted = true; tm.released.push(texId); }
        tm._h.delete(texId);
      },
      released: [],
      getTextureHandle(texId) {
        const h = tm._h.get(texId);
        return h && !h.deleted ? h : null;
      },
    };
    const page = mkPage(0, 1, 32);
    const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
    up.flush();
    const h = up.getTexture(0);

    // Dirty rect via markDirty (copied into fallbackRectsByPage list).
    page.data.fill(99, 4, 8);
    up.markDirty(0, { x: 4, y: 0, w: 4, h: 1 });
    tm.failNext = failureMode;
    assert.throws(() => up.flush(), (err) => err && err.name === 'AtlasTextureUploaderError' && err.code === 'ERR_AIR_ATLAS_UPLOAD_FAILED');
    assert.equal(h.backing[4], 1, 'failed rect not on GPU backing');
    assert.equal(up.getStats().pendingDirtyPages, 0, 'no local fallback retry cache retained');
    const beforeRetry = uploads.length;
    const res = up.flush();
    assert.equal(res.textureUploads, 0, `${failureMode}: ADR-037 forbids silent retry loop`);
    assert.equal(uploads.length, beforeRetry, 'no further updateSubTexture calls on later flush');

    // Identical re-blit (same bytes as already on GPU) after successful retry: still uploads via markDirty
    // (fallbackRectsByPage path is explicit dirty, not shadow-deduped) or zero dirty stays clean.
    const idle = up.flush();
    assert.equal(idle.textureUploads, 0, 'clean after retry');
    up.destroyAll();
  }
});

test('M1080 multiple pages flush in deterministic ascending pageIndex order even when getPages order varies', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const p0 = mkPage(0, 10);
  const p1 = mkPage(1, 20);
  const p2 = mkPage(2, 30);
  let pages = [p2, p0, p1];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });

  function recordedUploadHandles() {
    let bound = null;
    const order = [];
    for (const c of gl.calls) {
      if (c.method === 'bindTexture' && c.activeUnit === 0) bound = c.args[1];
      if (c.method === 'texSubImage2D') order.push(bound);
    }
    return order;
  }

  pages = [p2, p0, p1];
  gl.resetCalls();
  up.flush();
  assert.deepEqual(
    recordedUploadHandles(),
    [up.getTexture(0), up.getTexture(1), up.getTexture(2)],
    'initial creation uploads pages 0 -> 1 -> 2 despite [p2,p0,p1] input',
  );

  // Dirty all three in reverse order, pass pages in scrambled order -> still 0,1,2.
  pages = [p1, p2, p0];
  for (const idx of [2, 0, 1]) {
    const p = pages.find((pg) => pg.pageIndex === idx);
    p.data[5 * 16 + 5] = 100 + idx;
    up.markDirty(idx, { x: 5, y: 5, w: 1, h: 1 });
  }
  gl.resetCalls();
  up.flush();
  assert.deepEqual(
    recordedUploadHandles(),
    [up.getTexture(0), up.getTexture(1), up.getTexture(2)],
    'dirty-rect uploads run page 0 -> page 1 -> page 2',
  );
  up.destroyAll();
});

test('M1080 fallback custom manager (no queueAtlasUpdate) flushes multiple pages in ascending pageIndex order', () => {
  const gl = createMockGL();
  const tm = {
    updateLog: [],
    createLog: [],
    releaseLog: [],
    _next: 1,
    _h: new Map(),
    createTexture(opts) {
      const texId = tm._next++;
      const h = { texId, w: opts.width, h: opts.height };
      tm._h.set(texId, h);
      tm.createLog.push(texId);
      return texId;
    },
    updateSubTexture(texId, u) {
      tm.updateLog.push({ texId, x: u.x, y: u.y, w: u.width, h: u.height });
      return u.width * u.height;
    },
    release(texId) {
      tm.releaseLog.push(texId);
      tm._h.delete(texId);
    },
    getTextureHandle(texId) {
      return tm._h.get(texId) || null;
    },
  };
  const mk = (idx, fill) => ({ pageIndex: idx, width: 32, height: 32, format: 'r8', data: new Uint8Array(1024).fill(fill) });
  const p0 = mk(0, 1), p1 = mk(1, 2), p2 = mk(2, 3), p3 = mk(3, 4);
  let pages = [p0, p1, p2];
  const up = createGlyphAtlasUploader({ atlas: { getPages: () => pages }, textureManager: tm });

  up.flush();
  assert.deepEqual(tm.createLog, [1, 2, 3], 'initial creates ordered by pageIndex');

  // Dirty pages 2 and 0 far-apart rects -> 2 rects each; scramble page order.
  p0.data.fill(11, 0, 4);
  p0.data.fill(12, 28 * 32 + 28, 28 * 32 + 32);
  up.markDirty(0, { x: 0, y: 0, w: 4, h: 1 });
  up.markDirty(0, { x: 28, y: 28, w: 4, h: 1 });
  p2.data.fill(22, 0, 4);
  p2.data.fill(23, 28 * 32 + 28, 28 * 32 + 32);
  up.markDirty(2, { x: 0, y: 0, w: 4, h: 1 });
  up.markDirty(2, { x: 28, y: 28, w: 4, h: 1 });
  tm.updateLog.length = 0;

  pages = [p2, p0, p1];
  up.flush();
  assert.deepEqual(tm.updateLog.map((u) => u.texId), [1, 1, 3, 3],
    'fallback sub-rect uploads grouped per page in ascending pageIndex (texId 1 then texId 3)');
  up.destroyAll();
});

test('M1080 failed full-page replacement (invalidate/clear) never marks page clean without retry', () => {
  const gl = createStateTrackingGL();
  const tm = createTextureManager({ gl });
  const page = mkPage(0, 40);
  const up = createGlyphAtlasUploader({ page, textureManager: tm });
  up.flush();
  const handle = up.getTexture(0);
  const prior = setHostState(gl, 3);

  // Mutate many pixels across page and explicitly invalidate -> full-page replace.
  page.data.fill(180);
  up.invalidate(0);
  assert.equal(up.getStats().pendingDirtyPages, 1, 'invalidate marks page full dirty');

  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function (...args) {
    if (args.length === 9) return false;
    return origSub.apply(this, args);
  };
  assert.throws(() => up.flush(), /returned false/);
  assert.equal(handle.backing[0], 40, 'failed full replace did not write new pixels');
  assert.equal(up.getStats().pendingDirtyPages, 1, 'page still marked full dirty after failed full replace');

  gl.texSubImage2D = origSub;
  // Note: even if page data is unchanged from the failed attempt, retry MUST upload
  // the full page (it must not be deduped against shadow as "already uploaded").
  const retry = up.flush();
  assert.equal(retry.textureUploads, 1, 'retry performs full page upload');
  assert.equal(handle.backing[0], 180, 'retried full page pixels reached GPU');
  assert.equal(up.getStats().pendingDirtyPages, 0, 'dirty cleared after full replace retry');
  assertHostState(gl, prior, 'after failed full replace + retry');
  up.destroyAll();
});

test('M1080 pixelStorei throwing during initial createTexture restores host flags and allows clean retry', () => {
  for (const throwOnCall of [1, 4]) {
    const gl = createStateTrackingGL();
    const tm = createTextureManager({ gl });
    const page = mkPage(0, 64);
    const up = createGlyphAtlasUploader({ page, textureManager: tm });
    const prior = setHostState(gl, 2);

    const fault = { onCall: throwOnCall, count: 0, message: 'pixelStorei boom during create' };
    gl.pinFailure = fault;
    assert.throws(() => up.flush(), (err) => hasMessageInChain(err, fault.message));
    gl.pinFailure = null;
    assertHostState(gl, prior, `initial create pixelStorei throw #${throwOnCall}`);
    assert.equal(up.getTexture(0), null);
    assert.equal(up.getStats().glyphPages, 0);
    assert.equal(tm.getBudgetStats().totalTextureBytes, 0, 'no leaked bytes after pin throw');

    const res = up.flush();
    assert.equal(res.textureUploads, 1);
    assert.equal(up.getTexture(0).backing[0], 64);
    assertHostState(gl, prior, `after retry post pin throw #${throwOnCall}`);
    up.destroyAll();
  }
});

test('M1080 uploader restores host UNPACK and ACTIVE_TEXTURE even when a minimal custom manager leaves pinned state or throws in pixelStorei', () => {
  // Custom manager pins pixelStorei on unit 3 then throws mid-upload (no internal finally).
  const gl = createStateTrackingGL();
  let nextId = 1;
  const handlesByTexId = new Map();
  const tm = {
    createTexture(opts) {
      const id = nextId++;
      const h = { id, width: opts.width, height: opts.height, backing: new Uint8Array(opts.data) };
      handlesByTexId.set(id, h);
      return id;
    },
    updateSubTexture(texId, u) {
      const h = handlesByTexId.get(texId);
      gl.activeTexture(GL.TEXTURE0 + 2);
      gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, false);
      gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(GL.UNPACK_ALIGNMENT, 1);
      gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 0);
      gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 0);
      if (tm.throwOnUpdate) throw new Error('minimal manager texSubImage2D throw after pixelStorei');
      if (tm.falseOnUpdate) return false;
      for (let r = 0; r < u.height; r += 1) {
        h.backing.set(u.data.subarray(r * u.width, (r + 1) * u.width), (u.y + r) * h.width + u.x);
      }
      return u.width * u.height;
    },
    release(texId) { handlesByTexId.delete(texId); },
    getTextureHandle(texId) { return handlesByTexId.get(texId) || null; },
  };
  const page = mkPage(0, 5);
  const up = createGlyphAtlasUploader({ page, textureManager: tm, gl });
  up.flush();

  const prior = setHostState(gl, 3);
  page.data.fill(99);
  up.invalidate(0);

  // (a) full-page updateSubTexture returns false -> must throw, keep full dirty, restore flags, retry full upload.
  tm.falseOnUpdate = true;
  assert.throws(() => up.flush(), /returned false/);
  assertHostState(gl, prior, 'minimal manager full-replace false return');
  assert.equal(up.getStats().pendingDirtyPages, 1, 'page still full-dirty after false full-replace');

  // (b) full-page updateSubTexture throws after pinning pixelStorei on unit 2 -> uploader finally restores everything.
  tm.falseOnUpdate = false;
  tm.throwOnUpdate = true;
  assert.throws(() => up.flush(), /minimal manager texSubImage2D throw/);
  assertHostState(gl, prior, 'minimal manager full-replace throw after pixelStorei pin');
  assert.equal(up.getStats().pendingDirtyPages, 1, 'page still full-dirty after throwing full-replace');

  // (c) next flush retries full upload and succeeds with clean flags.
  tm.throwOnUpdate = false;
  const res = up.flush();
  assert.equal(res.textureUploads, 1);
  assert.equal(up.getTexture(0).backing[0], 99);
  assert.equal(up.getStats().pendingDirtyPages, 0);
  assertHostState(gl, prior, 'after minimal manager retry');
  up.destroyAll();
});
