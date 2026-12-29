// M1037: atlas-dirty union exactness + failure retention/retry + GL state restore.
// Pure Node mock GL — no Chrome. The mock in helpers.mjs does NOT implement
// TEXTURE_BINDING_2D getParameter (returns null), matching minimal mocks the
// manager must tolerate; tests needing live UNPACK reads use a local mock.
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createTextureManager } from '../../src/air-texture/texture-manager.mjs';
import {
  coalesceDirtyRects,
  createAtlasUploadBatcher,
  normalizeDirtyRect,
} from '../../src/air-texture/atlas-dirty.mjs';
import { createMockGL, GL } from './helpers.mjs';

function unpackMockGl() {
  const gl = createMockGL();
  // helpers mock getParameter returns null for everything except ACTIVE_TEXTURE.
  // Patch to expose the pixelStore map so snapshot reads see real values.
  const orig = gl.getParameter.bind(gl);
  gl.getParameter = (pname) => {
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return orig(pname);
  };
  return gl;
}

// ---------------------------------------------------------------------------
// (2a) Union bounding-box exactness.
// ---------------------------------------------------------------------------

test('M1037 union: overlapping rects merge to exact min/max bounding box (not first-rect-clamped, not x/y-crossed)', () => {
  const out = coalesceDirtyRects([
    { x: 10, y: 20, w: 8, h: 6 },
    { x: 14, y: 24, w: 10, h: 10 },
  ], { width: 256, height: 256 });
  assert.equal(out.length, 1);
  // minX=10, minY=20, maxRight=max(18,24)=24 -> w=14; maxBottom=max(26,34)=34 -> h=14
  assert.deepEqual({ x: out[0].x, y: out[0].y, w: out[0].w, h: out[0].h }, { x: 10, y: 20, w: 14, h: 14 });
});

test('M1037 union: disjoint rects stay separate under tight ratio; forced merge still covers exact union', () => {
  const disjoint = [
    { x: 0, y: 0, w: 6, h: 6 },
    { x: 100, y: 120, w: 6, h: 6 },
  ];
  const separate = coalesceDirtyRects(disjoint, { width: 256, height: 256, maxRects: 4, unionAreaRatio: 1.5 });
  assert.equal(separate.length, 2, 'far disjoint rects do not merge at ratio 1.5');
  // With maxRects=1 the pair must merge into the exact union bbox.
  const merged = coalesceDirtyRects(disjoint, { width: 256, height: 256, maxRects: 1, unionAreaRatio: 1.5 });
  assert.equal(merged.length, 1);
  // minX=0,minY=0, maxRight=106, maxBottom=126
  assert.deepEqual({ x: merged[0].x, y: merged[0].y, w: merged[0].w, h: merged[0].h }, { x: 0, y: 0, w: 106, h: 126 });
});

test('M1037 union: touching rects merge; result clamped to page bounds via normalize', () => {
  const out = coalesceDirtyRects([
    { x: 250, y: 250, w: 20, h: 20 },
    { x: 0, y: 0, w: 4, h: 4 },
  ], { width: 256, height: 256, maxRects: 1 });
  assert.equal(out.length, 1);
  const r = out[0];
  assert.equal(r.x, 0);
  assert.equal(r.y, 0);
  assert.ok(r.x + r.w <= 256 && r.y + r.h <= 256, 'merged rect clamped to page');
  assert.equal(r.w, 256);
  assert.equal(r.h, 256);
  // normalizeDirtyRect clamps oversize rects to page bounds exactly.
  assert.deepEqual(
    (() => { const n = normalizeDirtyRect({ x: 250, y: 250, w: 20, h: 20 }, 256, 256); return { x: n.x, y: n.y, w: n.w, h: n.h }; })(),
    { x: 250, y: 250, w: 6, h: 6 },
  );
});

test('M1037 union: chain of overlapping rects covers full span; contained rect absorbed', () => {
  const out = coalesceDirtyRects([
    { x: 0, y: 0, w: 10, h: 10 },
    { x: 8, y: 2, w: 10, h: 10 },
    { x: 16, y: 4, w: 10, h: 10 },
    { x: 5, y: 5, w: 2, h: 2 },
  ], { width: 256, height: 256 });
  assert.equal(out.length, 1);
  // span x:0..26, y:0..14
  assert.deepEqual({ x: out[0].x, y: out[0].y, w: out[0].w, h: out[0].h }, { x: 0, y: 0, w: 26, h: 14 });
});

test('M1037 batcher restore: exact rects re-marked without full escalation; full snapshot restores full', () => {
  const b = createAtlasUploadBatcher({ maxRects: 4, unionAreaRatio: 1.5 });
  b.markDirty('k', { x: 4, y: 8, w: 6, h: 6 }, { width: 64, height: 64 });
  b.markDirty('k', { x: 40, y: 40, w: 6, h: 6 }, { width: 64, height: 64 });
  const snap = b.peek('k');
  b.consume('k');
  assert.equal(b.hasPending('k'), false);
  assert.equal(b.restore('k', snap), true);
  assert.equal(b.hasPending('k'), true);
  const after = b.peek('k');
  assert.equal(after.full, false, 'restore of sub-rects does not escalate to full');
  assert.equal(after.rects.length, 2);
  // Full restore.
  b.consume('k');
  b.restore('k', { full: true, rects: [] });
  assert.equal(b.peek('k').full, true);
});

// ---------------------------------------------------------------------------
// (2b) Failure retention: dirty rects cleared ONLY after successful upload.
// ---------------------------------------------------------------------------

test('M1037 flush failure: texSubImage2D throws mid-batch — sent prefix kept, unsent rects retained (no full fallback) and retried exactly', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 64, H = 64;
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  const handle = tm.getTextureHandle(texId);
  // Two disjoint patches far apart -> two transfers (ratio 1.5 keeps separate).
  tm.updateSubTexture(texId, { x: 2, y: 2, width: 4, height: 4, data: new Uint8Array(16).fill(111), defer: true });
  tm.updateSubTexture(texId, { x: 40, y: 40, width: 4, height: 4, data: new Uint8Array(16).fill(222), defer: true });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);

  const origSub = gl.texSubImage2D;
  let subCalls = 0;
  gl.texSubImage2D = function (...args) {
    subCalls += 1;
    if (subCalls === 2) throw new Error('simulated GPU failure on rect 2');
    return origSub.apply(this, args);
  };
  assert.throws(() => tm.flushAtlasUploads(), /simulated GPU failure/);
  gl.texSubImage2D = origSub;

  // Failure is ACCOUNTED (never silent full fallback).
  const stats = tm.getAtlasDirtyStats();
  assert.equal(stats.flushFailures, 1);
  assert.equal(stats.flushRetryRects, 1, 'exactly the unsent rect retained for retry');
  assert.ok(stats.lastFlushFailure && stats.lastFlushFailure.reason === 'upload-failed');
  // First rect landed; second did not.
  assert.equal(handle.backing[2 * W + 2], 111);
  assert.equal(handle.backing[40 * W + 40], 0, 'unsent rect pixels not on GPU yet');
  // Pending retained (not cleared, not escalated to full — retry uploads only rect 2).
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);
  gl.resetCalls();
  const retry = tm.flushAtlasUploads();
  assert.equal(retry.uploaded, 1, 'retry uploads only the retained rect');
  assert.equal(retry.rects, 1);
  assert.equal(retry.bytes, 16, 'P2-1: retry uploads exact 4x4 rect (16 bytes), never full 64x64 (4096B)');
  const retryCalls = gl.callsTo('texSubImage2D');
  assert.equal(retryCalls.length, 1);
  assert.deepEqual(retryCalls[0].args.slice(0, 7), [GL.TEXTURE_2D, 0, 40, 40, 4, 4, GL.RED],
    'P2-1: exact unsent rect (x=40, y=40, w=4, h=4), not markFull');
  assert.equal(handle.backing[40 * W + 40], 222);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0, 'dirty cleared after successful retry');
  assert.equal(tm.getAtlasDirtyStats().flushFailures, 1, 'failure counter cumulative');
  // Idle flush after success uploads nothing.
  gl.resetCalls();
  tm.flushAtlasUploads();
  assert.equal(gl.callsTo('texSubImage2D').length, 0);
  tm.destroyAll();
});

test('M1037 flush failure: texSubImage2D returning false is failure — rects retained and retried', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 32, H = 32;
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  const handle = tm.getTextureHandle(texId);
  tm.updateSubTexture(texId, { x: 4, y: 4, width: 3, height: 3, data: new Uint8Array(9).fill(77), defer: true });

  const origSub = gl.texSubImage2D;
  let failOnce = true;
  gl.texSubImage2D = function (...args) {
    if (failOnce) { failOnce = false; return false; }
    return origSub.apply(this, args);
  };
  assert.throws(() => tm.flushAtlasUploads(), /returned false/);
  gl.texSubImage2D = origSub;
  assert.equal(handle.backing[4 * W + 4], 0, 'false-returning upload wrote nothing');
  assert.equal(tm.getAtlasDirtyStats().flushFailures, 1);
  assert.equal(tm.getAtlasDirtyStats().flushRetryRects, 1);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'rect retained after false return');
  const retry = tm.flushAtlasUploads();
  assert.equal(retry.uploaded, 1);
  assert.equal(handle.backing[4 * W + 4], 77);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);
  tm.destroyAll();
});

test('M1037 flush success clears dirty exactly once; bind-for-draw flush also failure-atomic', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 32, H = 32;
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  tm.updateSubTexture(texId, { x: 1, y: 1, width: 2, height: 2, data: new Uint8Array(4).fill(55), defer: true });
  // Bind flush throws -> bind must surface failure and keep pending.
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function () { throw new Error('bind flush boom'); };
  assert.throws(() => tm.bindTexture(texId), /bind flush boom/);
  gl.texSubImage2D = origSub;
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);
  assert.equal(tm.getAtlasDirtyStats().flushFailures, 1);
  // Retry via bind succeeds and clears.
  tm.bindTexture(texId);
  assert.equal(tm.getTextureHandle(texId).backing[1 * W + 1], 55);
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0);
  tm.destroyAll();
});

// ---------------------------------------------------------------------------
// P1-2: texSubImage2D returning false is failure on EVERY upload path.
// ---------------------------------------------------------------------------

test('M1037 P1-2 createTexture: texSubImage2D returning false throws, deletes handle, records no phantom shadow/bytes', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = () => false;

  assert.throws(
    () => tm.createTexture({ key: 'p0', width: 16, height: 16, format: 'r8', data: new Uint8Array(256).fill(123) }),
    /texSubImage2D returned false/,
  );
  gl.texSubImage2D = origSub;

  assert.equal(gl.textures.length, 1);
  assert.equal(gl.textures[0].deleted, true, 'rolled-back GL handle deleted');
  assert.equal(tm.getBudgetStats().totalTextureBytes, 0, 'no phantom bytes');
  assert.equal(tm.has('p0'), false, 'key not bound to failed texture');

  // Subsequent create + full-page update with the same pixels must upload real bytes
  // (would be swallowed as a zero-diff if a phantom shadow had been seeded).
  const texId = tm.createTexture({ key: 'p0', width: 16, height: 16, format: 'r8', data: new Uint8Array(256).fill(123) });
  const handle = tm.getTextureHandle(texId);
  assert.equal(handle.backing[0], 123);
  const pixels = new Uint8Array(256);
  pixels[5 * 16 + 5] = 77;
  gl.resetCalls();
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 16, height: 16, data: pixels });
  assert.ok(gl.callsTo('texSubImage2D').length >= 1, 'delta upload issued against real shadow');
  assert.equal(handle.backing[5 * 16 + 5], 77);
  tm.destroyAll();
});

test('M1037 P1-2 immediate updateSubTexture: false return throws without poisoning gpuShadow or dropping deferred rects', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 32, height: 32, format: 'r8', data: new Uint8Array(1024) });
  const handle = tm.getTextureHandle(texId);

  // Queue a deferred rect elsewhere on the texture.
  tm.updateSubTexture(texId, { x: 24, y: 24, width: 4, height: 4, data: new Uint8Array(16).fill(99), defer: true });
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1);

  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = () => false;
  // Full-page immediate upload with replacePending:true would drop pending rects if it ran before GL success.
  const nextFull = new Uint8Array(1024).fill(50);
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 0, y: 0, width: 32, height: 32, data: nextFull, replacePending: true }),
    /texSubImage2D returned false/,
  );
  gl.texSubImage2D = origSub;

  assert.equal(handle.backing[0], 0, 'failed pixels not on GPU');
  assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'deferred rects preserved across failed immediate upload');

  // Retrying the same full-page pixels must issue real texSubImage2D (shadow not poisoned).
  gl.resetCalls();
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 32, height: 32, data: nextFull });
  assert.ok(gl.callsTo('texSubImage2D').length >= 1, 'same-pixel retry is not swallowed by phantom shadow');
  assert.equal(handle.backing[0], 50);

  // Partial immediate false-return also leaves shadow + deferred rects intact.
  tm.updateSubTexture(texId, { x: 24, y: 24, width: 4, height: 4, data: new Uint8Array(16).fill(77), defer: true });
  gl.texSubImage2D = () => false;
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 2, y: 2, width: 4, height: 4, data: new Uint8Array(16).fill(88) }),
    /texSubImage2D returned false/,
  );
  gl.texSubImage2D = origSub;
  assert.equal(handle.backing[2 * 32 + 2], 50);
  tm.flushAtlasUploads();
  assert.equal(handle.backing[24 * 32 + 24], 77, 'deferred rect still flushes after partial false-return');
  tm.destroyAll();
});

test('M1037 P1-2 coalesced full-page updateSubTexture: false mid-loop aborts mirror clear and retries unsent sub-rects', () => {
  const gl = createMockGL();
  const tm = createTextureManager({ gl });
  const W = 64, H = 64;
  const texId = tm.createTexture({ width: W, height: H, format: 'r8', data: new Uint8Array(W * H) });
  const handle = tm.getTextureHandle(texId);

  // Two tiny far-apart deltas stay on the coalesced sub-rect path (<50% area).
  const pixels = new Uint8Array(W * H);
  pixels[2 * W + 2] = 61;
  pixels[40 * W + 40] = 62;

  const origSub = gl.texSubImage2D;
  let calls = 0;
  gl.texSubImage2D = function (...args) {
    calls += 1;
    if (calls === 2) return false;
    return origSub.apply(this, args);
  };
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: pixels }),
    /coalesced texSubImage2D returned false/,
  );
  gl.texSubImage2D = origSub;

  assert.equal(handle.backing[2 * W + 2], 61, 'first sub-rect landed');
  assert.equal(handle.backing[40 * W + 40], 0, 'second sub-rect did not land');
  // Retry with identical pixels: must re-issue GL upload for the unsent pixels
  // (if mirror/shadow were poisoned, diff would skip or miss the unsent pixel).
  tm.updateSubTexture(texId, { x: 0, y: 0, width: W, height: H, data: pixels });
  assert.equal(handle.backing[40 * W + 40], 62, 'unsent pixel uploaded on retry');
  tm.destroyAll();
});

// ---------------------------------------------------------------------------
// (3) UNPACK state save/restore around uploads.
// ---------------------------------------------------------------------------

test('M1037 P1-3 unpackPinSection: pixelStorei throwing during pin never leaks outstanding-pin counter', () => {
  // M23: a flush pins the UNPACK tuple once (outer section only — nested
  // uploadSubRectNow sections reuse it), so the single pin sequence has 5
  // calls (skipPixels, skipRows, flipY, premultiply, alignment). Throw on the
  // first and on the last pin of that sequence.
  for (const throwOnPinCall of [1, 5]) {
    const gl = unpackMockGl();
    const tm = createTextureManager({ gl });
    const texId = tm.createTexture({ width: 32, height: 32, format: 'r8', data: new Uint8Array(1024) });
    tm.updateSubTexture(texId, { x: 3, y: 3, width: 4, height: 4, data: new Uint8Array(16).fill(42), defer: true });

    gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
    gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
    gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);

    const origStore = gl.pixelStorei;
    let pinCalls = 0;
    let thrown = false;
    gl.pixelStorei = function (pname, value) {
      // Count pin calls only (caller values are 3/2/8/true, never the pinned tuple).
      const isPin = (pname === GL.UNPACK_SKIP_PIXELS && value === 0)
        || (pname === GL.UNPACK_SKIP_ROWS && value === 0)
        || (pname === GL.UNPACK_FLIP_Y_WEBGL && value === false)
        || (pname === GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL && value === false)
        || (pname === GL.UNPACK_ALIGNMENT && value === 1);
      if (isPin) {
        pinCalls += 1;
        if (pinCalls === throwOnPinCall) {
          thrown = true;
          throw new Error('simulated pixelStorei pin failure');
        }
      }
      return origStore.call(this, pname, value);
    };

    assert.throws(() => tm.flushAtlasUploads(), /simulated pixelStorei pin failure/);
    assert.equal(thrown, true, `pixelStorei throw fired at pin call ${throwOnPinCall}`);
    assert.equal(tm.getAtlasDirtyStats().pendingTextures, 1, 'pending dirty retained after pin throw');
    // Once-only failure: later upload must still restore caller UNPACK tuple
    // (a leaked unpackPinsOutstanding > 0 would suppress outermost restore).
    gl.pixelStorei = origStore;
    tm.flushAtlasUploads();
    assert.equal(tm.getAtlasDirtyStats().pendingTextures, 0, 'retry succeeds');
    assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true, 'FLIP_Y restored after recovery');
    assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), true, 'PREMULTIPLY restored after recovery');
    assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 8, 'ALIGNMENT restored after recovery');
    assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_PIXELS), 3, 'SKIP_PIXELS restored after recovery');
    assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_ROWS), 2, 'SKIP_ROWS restored after recovery');
    tm.destroyAll();
  }
});

test('M1037 unpack (P2-1): caller UNPACK state restored automatically after updateSubTexture, flush and createTexture — no manual restore call', () => {
  const gl = unpackMockGl();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 16, height: 16, format: 'r8', data: new Uint8Array(256) });

  const dirty = () => {
    gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
    gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
    gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
    gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
    gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
  };
  const assertCaller = (label) => {
    assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true, `${label}: FLIP_Y restored`);
    assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), true, `${label}: PREMULTIPLY restored`);
    assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 8, `${label}: ALIGNMENT restored`);
    assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_PIXELS), 3, `${label}: SKIP_PIXELS restored`);
    assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_ROWS), 2, `${label}: SKIP_ROWS restored`);
  };

  // 1) Immediate updateSubTexture: upload runs pinned, state restored on return.
  dirty();
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(9) });
  assert.deepEqual(tm.getTextureHandle(texId).subUploads.at(-1).unpack, {
    alignment: 1, skipPixels: 0, skipRows: 0, flipY: false, premultiplyAlpha: false,
  }, 'atlas upload itself runs fully pinned');
  assertCaller('immediate updateSubTexture');

  // 2) Deferred flush path.
  dirty();
  tm.updateSubTexture(texId, { x: 4, y: 4, width: 2, height: 2, data: new Uint8Array(4).fill(10), defer: true });
  assertCaller('deferred queue (no GL upload yet)');
  dirty();
  tm.flushAtlasUploads();
  assertCaller('flushAtlasUploads');

  // 3) createTexture initial upload.
  dirty();
  tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64).fill(3) });
  assertCaller('createTexture');

  // 4) Throwing upload still restores (finally), failure stays visible.
  dirty();
  const origSub = gl.texSubImage2D;
  gl.texSubImage2D = function () { throw new Error('gpu boom'); };
  assert.throws(
    () => tm.updateSubTexture(texId, { x: 6, y: 6, width: 2, height: 2, data: new Uint8Array(4).fill(1) }),
    /gpu boom/,
  );
  gl.texSubImage2D = origSub;
  assertCaller('throwing immediate updateSubTexture');

  // The explicit escape hatch reports nothing held after auto-restore.
  assert.equal(tm.restoreUnpackState(), false);
  tm.destroyAll();
});

test('M1037 unpack (P2-1): flush with multiple rects pins once (no per-rect restore/repin churn)', () => {
  const gl = unpackMockGl();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 64, height: 64, format: 'r8', data: new Uint8Array(4096) });
  tm.updateSubTexture(texId, { x: 2, y: 2, width: 4, height: 4, data: new Uint8Array(16).fill(1), defer: true });
  tm.updateSubTexture(texId, { x: 40, y: 40, width: 4, height: 4, data: new Uint8Array(16).fill(2), defer: true });

  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.resetCalls();
  const res = tm.flushAtlasUploads();
  assert.equal(res.uploaded, 2);
  // M23: nested uploadSubRectNow sections reuse the outer pin — the whole
  // flush snapshots/pins the UNPACK tuple exactly once, every transfer runs
  // pinned, and the caller tuple is rewritten exactly once at the end.
  const pins = gl.callsTo('pixelStorei').filter((c) => c.args[0] === GL.UNPACK_ALIGNMENT && c.args[1] === 1);
  const restores = gl.callsTo('pixelStorei').filter((c) => c.args[0] === GL.UNPACK_ALIGNMENT && c.args[1] === 8);
  assert.equal(pins.length, 1, 'whole flush pins the UNPACK tuple once');
  assert.equal(restores.length, 1, 'exactly one outermost restore for the whole flush');
  const uploads = tm.getTextureHandle(texId).subUploads.slice(-2);
  assert.equal(uploads.length, 2, 'both transfers uploaded');
  for (const up of uploads) {
    assert.deepEqual(up.unpack, {
      alignment: 1, skipPixels: 0, skipRows: 0, flipY: false, premultiplyAlpha: false,
    }, 'every transfer runs under the pinned UNPACK tuple');
  }
  assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 8);
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true);
  tm.destroyAll();
});

test('M1037 unpack: caller FLIP_Y/PREMULTIPLY/ALIGNMENT snapshotted before first pin and restored before next upload re-pin', () => {
  const gl = unpackMockGl();
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 16, height: 16, format: 'r8', data: new Uint8Array(256) });

  // Game (Three.js-like) dirties unpack state AFTER manager create.
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 8);
  gl.pixelStorei(GL.UNPACK_SKIP_PIXELS, 3);
  gl.pixelStorei(GL.UNPACK_SKIP_ROWS, 2);
  gl.resetCalls();

  // First manager upload: must snapshot caller values, then pin for the upload.
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(9) });
  const upload1 = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.deepEqual(upload1.unpack, {
    alignment: 1, skipPixels: 0, skipRows: 0, flipY: false, premultiplyAlpha: false,
  }, 'atlas upload itself runs fully pinned');

  // P2-1: the upload's finally already restored the game's values — the
  // explicit restore is now an escape hatch reporting nothing held.
  assert.equal(gl.pixelStore.get(GL.UNPACK_FLIP_Y_WEBGL), true, 'auto-restored FLIP_Y');
  assert.equal(gl.pixelStore.get(GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL), true, 'auto-restored PREMULTIPLY');
  assert.equal(gl.pixelStore.get(GL.UNPACK_ALIGNMENT), 8, 'auto-restored ALIGNMENT');
  assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_PIXELS), 3, 'auto-restored SKIP_PIXELS');
  assert.equal(gl.pixelStore.get(GL.UNPACK_SKIP_ROWS), 2, 'auto-restored SKIP_ROWS');
  assert.equal(tm.restoreUnpackState(), false, 'nothing held after auto-restore');

  // Game re-dirties, then next atlas upload: restore-then-repin still lands pinned.
  gl.pixelStorei(GL.UNPACK_FLIP_Y_WEBGL, true);
  gl.pixelStorei(GL.UNPACK_ALIGNMENT, 4);
  tm.updateSubTexture(texId, { x: 4, y: 4, width: 2, height: 2, data: new Uint8Array(4).fill(10) });
  const upload2 = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(upload2.unpack.flipY, false);
  assert.equal(upload2.unpack.alignment, 1);
  tm.destroyAll();
});

test('M1037 unpack: mock without getParameter UNPACK reads degrades silently (no throw, uploads still pinned)', () => {
  const gl = createMockGL(); // getParameter returns null for UNPACK pnames
  const tm = createTextureManager({ gl });
  const texId = tm.createTexture({ width: 8, height: 8, format: 'r8', data: new Uint8Array(64) });
  tm.updateSubTexture(texId, { x: 0, y: 0, width: 2, height: 2, data: new Uint8Array(4).fill(5) });
  const up = tm.getTextureHandle(texId).subUploads.at(-1);
  assert.equal(up.unpack.alignment, 1);
  assert.equal(up.unpack.flipY, false);
  // No snapshot could be read (nulls skipped) -> restore reports nothing held, never throws.
  assert.equal(tm.restoreUnpackState(), false);
  tm.destroyAll();
});
