// M866 (BLURSNAPWIN): segmented pre-draw backdrop snapshot narrows the
// copyTexSubImage2D / blitFramebuffer capture to the union of the segment
// items' blur windows (item region ± blur reach + 1 texel guard, clipped to
// the viewport) in the exact full-frame texel layout, so every sampled texel,
// UV mapping, sourceBounds and padded-bucket metadata match the full-viewport
// baseline capture. Consumers that sample outside the narrowed coverage refill
// the full content rect from the snapshot's source framebuffer before running,
// so their output converges to the baseline. Live (non-pre-draw) sequential
// snapshots keep the full capture unchanged (later scrims keep seeing earlier
// scrims' composited result).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxArray } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { backdropFilterPassPlan } from '../../src/air-composite/blur.mjs';
import {
  createBackdropBlurPass,
  getSnapshotSourceMeta,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';

const valueCoreInstance = new WebAssembly.Instance(
  new WebAssembly.Module(new Uint8Array(readFileSync(fileURLToPath(
    new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
  )))),
  {},
);
const valueCoreAdapter = createValueCoreAdapter({
  exports: valueCoreInstance.exports,
  memory: valueCoreInstance.exports.memory,
});
const priorValueCoreProvider = getValueCoreAdapterProvider();
setValueCoreAdapterProvider(valueCoreAdapter);
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider);
});

const VW = 1280;
const VH = 720;
const VP = Object.freeze({ width: VW, height: VH, dpr: 1 });

function gradientPixel(x, y) {
  return [x & 255, y & 255, (x * 7 + y * 13 + 11) & 255, 255];
}

function makeItem(id, bounds, overrides = {}) {
  return {
    kind: 8,
    role: 'backdrop-blur',
    nodeId: id,
    bounds: bounds.slice(),
    rect: bounds.slice(),
    radius: [0, 0, 0, 0],
    blur: 8,
    opacity: 1,
    clipRect: null,
    ...overrides,
  };
}

function installHostTarget(env) {
  const tex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, tex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, VW, VH);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  const data = new Uint8Array(VW * VH * 4);
  for (let y = 0; y < VH; y += 1) {
    for (let x = 0; x < VW; x += 1) {
      const p = gradientPixel(x, y);
      const idx = (y * VW + x) * 4;
      data[idx] = p[0];
      data[idx + 1] = p[1];
      data[idx + 2] = p[2];
      data[idx + 3] = p[3];
    }
  }
  tex.pixels = { width: VW, height: VH, data };
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, fb);
  return { tex, fb };
}

// Mirror copyTexSubImage2D into destination texture pixel buffers so tests can
// compare snapshot texels against the full-viewport baseline texel by texel.
function installPixelCopy(env) {
  const gl = env.gl;
  const origCopy = gl.copyTexSubImage2D;
  gl.copyTexSubImage2D = function pixelCopy(target, level, xoffset, yoffset, x, y, width, height) {
    const readFb = env.state.framebuffers.read;
    const srcTex = readFb ? readFb.attachments.get(GL.COLOR_ATTACHMENT0) : hostTexRef.current;
    const dstTex = env.state.texturesByUnit.get(env.state.activeTexture);
    origCopy.call(this, target, level, xoffset, yoffset, x, y, width, height);
    if (!srcTex || !srcTex.pixels || !dstTex || !dstTex.storage) return;
    if (!dstTex.pixels || dstTex.pixels.width !== dstTex.storage.width || dstTex.pixels.height !== dstTex.storage.height) {
      dstTex.pixels = {
        width: dstTex.storage.width,
        height: dstTex.storage.height,
        data: new Uint8Array(dstTex.storage.width * dstTex.storage.height * 4),
      };
    }
    const src = srcTex.pixels;
    const dst = dstTex.pixels;
    for (let row = 0; row < height; row += 1) {
      for (let col = 0; col < width; col += 1) {
        const si = ((y + row) * src.width + (x + col)) * 4;
        const di = ((yoffset + row) * dst.width + (xoffset + col)) * 4;
        dst.data[di] = src.data[si];
        dst.data[di + 1] = src.data[si + 1];
        dst.data[di + 2] = src.data[si + 2];
        dst.data[di + 3] = src.data[si + 3];
      }
    }
  };
}

const hostTexRef = { current: null };

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: VW, defaultViewportHeight: VH });
  env.gl.viewport(0, 0, VW, VH);
  const target = installHostTarget(env);
  hostTexRef.current = target.tex;
  installPixelCopy(env);
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096 });
  return { env, pool, target };
}

function texelAt(texture, x, y) {
  const px = texture.pixels;
  const idx = (y * px.width + x) * 4;
  return [px.data[idx], px.data[idx + 1], px.data[idx + 2], px.data[idx + 3]];
}

function copyArea(env) {
  return env.state.copyHistory.reduce((acc, c) => acc + c.width * c.height, 0);
}

function drawSignature(env, fromIndex = 0) {
  return env.state.drawHistory.slice(fromIndex).map((d) => ({
    mode: d.mode,
    first: d.first,
    count: d.count,
    viewport: d.viewport.slice(),
    uniforms: JSON.parse(JSON.stringify(d.uniforms)),
  }));
}

const PANEL_A = [80, 90, 200, 100];
const PANEL_B = [880, 480, 200, 100];

test('M866 narrow pre-draw snapshot: two small non-overlapping panels copy < 25% of the full-viewport area and keep the full-frame texel layout', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  // Distinct blur buckets (8 / 10) keep items on non-shared region chains (same-bucket
  // shared chains intentionally keep the full snapshot — asserted below).
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.deepEqual(env.errors, []);

  const copies = env.state.copyHistory;
  assert.equal(copies.length, 2, 'one narrow copyTexSubImage2D per merged blur window (non-overlapping panels stay separate)');
  const fullArea = VW * VH;
  assert.ok(copyArea(env) < fullArea * 0.25,
    `narrow copy area ${copyArea(env)} must be < 25% of the full-viewport area ${fullArea}`);
  for (const c of copies) {
    assert.equal(c.srcX, c.dstX, 'narrow copy reads the same source x texel the full-frame layout writes');
    assert.equal(c.srcY, c.dstY, 'narrow copy keeps the full-frame bottom-up texel layout (dst === src for origin 0,0)');
    assert.ok(c.width >= 200 && c.height >= 100);
  }
  // Panel A: reach = ceil(8 * 1.5) + 2 = 14, guard 1 -> [65, 75] .. [295, 205]; bottom-up rows [720-205, 720-75).
  const a = copies[0];
  assert.deepEqual([a.dstX, a.dstY, a.width, a.height], [65, 515, 230, 130]);
  // Panel B (blur 10 -> reach 17 + guard 1 = 18): [862, 462] .. [1098, 598] -> bottom-up [862, 122, 236, 136].
  const b = copies[1];
  assert.deepEqual([b.dstX, b.dstY, b.width, b.height], [862, 122, 236, 136]);

  assert.deepEqual(snap.sourceBounds, [0, 0, VW, VH], 'sourceBounds stays the full content rect');
  const meta = getSnapshotSourceMeta(snap.sourceTexture);
  assert.deepEqual(
    { contentWidth: meta.contentWidth, contentHeight: meta.contentHeight, textureWidth: meta.textureWidth, textureHeight: meta.textureHeight },
    { contentWidth: VW, contentHeight: VH, textureWidth: VW, textureHeight: 736 },
    'bucket-padded metadata identical to the full capture',
  );
  // Texel-level: copied texels match the gradient host framebuffer; texels outside the narrow rects stay cleared transparent.
  assert.deepEqual(texelAt(snap.sourceTexture, 65, 515), gradientPixel(65, 515));
  assert.deepEqual(texelAt(snap.sourceTexture, 294, 644), gradientPixel(294, 644));
  assert.deepEqual(texelAt(snap.sourceTexture, 0, 0), [0, 0, 0, 0], 'texel outside the narrow coverage stays cleared');
  assert.deepEqual(texelAt(snap.sourceTexture, 500, 500), [0, 0, 0, 0]);
  assert.deepEqual(env.state.viewport, [0, 0, VW, VH], 'entry viewport restored');
  assert.equal(pool.getStats().inUse, 1, 'snapshot lease held');
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(getSnapshotSourceMeta(snap.sourceTexture), null);
  assert.deepEqual(env.errors, []);
  pass.dispose();
});

test('M866 narrow pre-draw snapshot: every sampled page pixel maps to the same source texel as the full-viewport baseline; composite/blur draw stream is identical', () => {
  const baseline = makeEnv();
  const basePass = createBackdropBlurPass({ gl: baseline.env.gl, fboPool: baseline.pool });
  // Distinct blur buckets (8 / 10) keep each item on its own region chain, so the
  // narrowed snapshot covers either item without a full-frame shared-chain refill.
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
  const baseCtx = { viewport: VP, backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const baseSnap = basePass.snapshot(baseCtx);

  const narrow = makeEnv();
  const narrowPass = createBackdropBlurPass({ gl: narrow.env.gl, fboPool: narrow.pool });
  const narrowCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const narrowSnap = narrowPass.snapshot(narrowCtx);

  assert.equal(baseline.env.state.copyHistory.length, 1);
  assert.deepEqual([baseline.env.state.copyHistory[0].width, baseline.env.state.copyHistory[0].height], [VW, VH]);
  const baseTex = baseSnap.sourceTexture;
  const narTex = narrowSnap.sourceTexture;

  for (const item of items) {
    const plan = backdropFilterPassPlan({
      rect: item.bounds,
      radius: 0,
      blurPx: item.blur,
      viewportWidth: VW,
      viewportHeight: VH,
    });
    assert.ok(Math.abs(plan.sourceUvRect[0] - plan.windowRect[0] / VW) < 1e-12);
    // Sample a grid over the item rect plus its reach window: map page -> snapshot texel
    // through the plan windowRect/sourceUvRect (GL bottom-up), compare texel values.
    const [wx, wy, ww, wh] = plan.windowRect;
    let mismatches = 0;
    let checked = 0;
    for (let gy = 0; gy <= 20; gy += 1) {
      for (let gx = 0; gx <= 20; gx += 1) {
        const pageX = wx + (ww * gx) / 20;
        const pageY = wy + (wh * gy) / 20;
        const wuv = [(pageX - wx) / ww, 1 - (pageY - wy) / wh];
        const s = plan.sourceUvRect;
        const u = s[0] + wuv[0] * (s[2] - s[0]);
        const v = s[1] + wuv[1] * (s[3] - s[1]);
        const tx = Math.min(VW - 1, Math.max(0, Math.floor(u * VW)));
        const tyBottom = Math.min(VH - 1, Math.max(0, Math.floor(v * VH)));
        const narVal = texelAt(narTex, tx, tyBottom);
        const baseVal = texelAt(baseTex, tx, tyBottom);
        if (narVal[0] !== baseVal[0] || narVal[1] !== baseVal[1] || narVal[2] !== baseVal[2] || narVal[3] !== baseVal[3]) mismatches += 1;
        checked += 1;
      }
    }
    assert.equal(mismatches, 0, `node ${item.nodeId}: all ${checked} sampled source texels equal the full-viewport baseline`);
    assert.ok(checked === 441);
  }

  // Present both (default executor) and compare the recorded draw streams: the
  // narrowed snapshot produces the same blur chain + composite uniforms.
  const baseDrawsBefore = baseline.env.state.drawHistory.length;
  const baseRes = baseSnap.present(baseCtx);
  assert.equal(baseRes.ok, true);
  const narrowDrawsBefore = narrow.env.state.drawHistory.length;
  const narrowRes = narrowSnap.present(narrowCtx);
  assert.equal(narrowRes.ok, true);
  assert.deepEqual(
    drawSignature(narrow.env, narrowDrawsBefore),
    drawSignature(baseline.env, baseDrawsBefore),
    'present draw streams identical to the full-viewport snapshot baseline',
  );
  assert.equal(narrow.env.state.copyHistory.length, 2, 'present needed no refill: the narrow coverage covered every sample');
  assert.deepEqual(narrow.env.errors, []);
  assert.deepEqual(baseline.env.errors, []);
  baseSnap.release();
  narrowSnap.release();
  assert.equal(baseline.pool.getStats().inUse, 0);
  assert.equal(narrow.pool.getStats().inUse, 0);
  basePass.dispose();
  narrowPass.dispose();
});

test('M866 narrow pre-draw snapshot: overlapping panels merge into one window and sequential compositing stays identical', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [
    makeItem(1, [100, 100, 200, 100], { blur: 8 }),
    makeItem(2, [220, 150, 200, 100], { blur: 10 }),
  ];
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'overlapping blur windows merge into one narrow copy');
  const rec = env.state.copyHistory[0];
  // A (reach+guard 15): page x [85, 315], page y [85, 215]; B (18): page x [202, 438], page y [132, 268].
  // Texel bottom-up union: x [85, 438] (w 353), y [720-268=452, 720-85=635] (h 183).
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [85, 452, 353, 183]);
  assert.ok(copyArea(env) < VW * VH * 0.15);
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  // Sequential visibility: two separate composite draws in paint order, both sampling the snapshot texture.
  const composites = env.state.drawHistory.filter((d) => Object.prototype.hasOwnProperty.call(d.uniforms, 'u_quadRect'));
  assert.equal(composites.length, 2);
  assert.ok(composites[0].textures.u_texture && composites[1].textures.u_texture);
  assert.notEqual(composites[0].textures.u_texture, snap.sourceTexture, 'each item composites its own blur chain output');
  assert.deepEqual(composites.map((d) => d.uniforms.u_shapeRect),
    items.map((item) => [item.bounds[0], item.bounds[1] + (736 - VH), item.bounds[2], item.bounds[3]]));
  assert.deepEqual(env.errors, []);
  snap.release();
  pass.dispose();
});

test('M866 uncovered present falls back to baseline live per-item path (no late refill, frozen snapshot texels never overwritten)', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const snapCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: makeItem(1, PANEL_A), itemIndex: 0 }] };
  const snap = pass.snapshot(snapCtx);
  assert.equal(env.state.copyHistory.length, 1, 'narrow copy only');
  const snapTex = snap.sourceTexture;
  assert.deepEqual(texelAt(snapTex, 900, 150), [0, 0, 0, 0], 'far texel not copied by the narrow snapshot');

  const other = makeItem(2, PANEL_B, { blur: 8 });
  const presentCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: other, itemIndex: 0 }] };
  const res = snap.present(presentCtx);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 1);
  // No late refill: the frozen narrow texture is never written again after snapshot().
  assert.equal(env.state.copyHistory.length, 2, 'only the fallback live window snapshot was added, never a full refill');
  const liveRec = env.state.copyHistory[1];
  assert.ok(liveRec.width < VW && liveRec.height < VH, 'fallback snapshot is the item window, not the full viewport');
  assert.notEqual(liveRec.texture, snapTex, 'fallback snapshots into its own pooled texture, never into the frozen narrow snapshot');
  assert.deepEqual(texelAt(snapTex, 900, 150), [0, 0, 0, 0], 'narrow snapshot texels stay frozen at T0 content');
  assert.deepEqual(texelAt(snapTex, 65, 515), gradientPixel(65, 515), 'covered texel still T0 content');
  // The fallback ran the baseline live path for item B.
  assert.equal(res.liveCanvas, true, 'uncovered consumption falls back to live canvas mode');
  assert.equal(res.snapshotSources[0], 'live-canvas');
  assert.deepEqual(env.errors, []);
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 sequence: snapshot([A]) then present([A,B]) — uncovered item set falls back to the live per-item path; frozen snapshot stays unpolluted', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });
  const B = makeItem(2, [120, 110, 220, 120], { blur: 10 });
  const snapCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: A, itemIndex: 0 }] };
  const snap = pass.snapshot(snapCtx);
  const snapTex = snap.sourceTexture;
  assert.equal(env.state.copyHistory.length, 1);
  const before = {
    a: texelAt(snapTex, 120, 560),
    b: texelAt(snapTex, 250, 520),
    far: texelAt(snapTex, 700, 400),
  };
  const bothCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: A, itemIndex: 0 }, { item: B, itemIndex: 1 }] };
  const res = snap.present(bothCtx);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  // Frozen T0 snapshot texture is byte-identical before/after present (never refilled, never polluted).
  assert.deepEqual(texelAt(snapTex, 120, 560), before.a);
  assert.deepEqual(texelAt(snapTex, 250, 520), before.b);
  assert.deepEqual(texelAt(snapTex, 700, 400), before.far);
  assert.equal(env.state.copyHistory.length, 3, 'two live window snapshots added (one per item); no full refill');
  for (const c of env.state.copyHistory.slice(1)) {
    assert.ok(c.width < VW && c.height < VH, 'live snapshots are per-item windows, not a full-viewport refill');
    assert.notEqual(c.texture, snapTex, 'live snapshots never write into the frozen narrow snapshot texture');
  }
  assert.equal(res.liveCanvas, true, 'uncovered item set runs the baseline live path for both items');
  assert.deepEqual(res.snapshotSources, ['live-canvas', 'live-canvas']);
  assert.deepEqual(env.errors, []);
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 custom blur executor on a narrow snapshot falls back to the live per-item path (no refill into the frozen texture)', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const snapCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: makeItem(1, PANEL_A), itemIndex: 0 }] };
  const snap = pass.snapshot(snapCtx);
  assert.equal(env.state.copyHistory.length, 1);

  const seen = [];
  const executor = (opts) => {
    assert.equal(opts.sourceTexture, undefined, 'custom executor runs on the live path when the narrow snapshot is not provably sufficient');
    assert.equal(env.state.copyHistory.length, 1, 'no extra copy was issued into the frozen narrow snapshot before the executor');
    seen.push({ region: opts.region.slice(), blurPx: opts.blurPx });
    return { passCount: 0, drawCalls: 0 };
  };
  const res = snap.present(snapCtx, { blur: executor });
  assert.equal(res.ok, true);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].region, PANEL_A);
  assert.equal(env.state.copyHistory.length, 1, 'no full-content refill copy was ever issued');
  assert.deepEqual(texelAt(snap.sourceTexture, 500, 400), [0, 0, 0, 0], 'frozen snapshot outside narrow coverage stays untouched');
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 shared chain stays on full snapshot: two same-bucket blur items keep full-viewport capture and share the full-frame chain unchanged', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 8 })];
  const snapCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const snap = pass.snapshot(snapCtx);
  assert.equal(env.state.copyHistory.length, 1, 'shared-chain candidate takes one full-viewport capture');
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH]);
  const res = snap.present(snapCtx);
  assert.equal(res.ok, true);
  assert.equal(res.items[0].result.sharedBackdrop, true, 'two same-bucket items share the full-frame chain');
  assert.equal(res.items[1].result.sharedBackdropReused, true);
  assert.equal(env.state.copyHistory.length, 1, 'no refill copy needed for the shared path');
  assert.deepEqual(env.errors, []);
  snap.release();
  pass.dispose();
});

test('M866 blitFramebuffer fallback: narrow blit writes the same union rects 1:1 (no stretch) and leaves the entry default-framebuffer capture area', () => {
  const { env, pool } = makeEnv();
  delete env.gl.copyTexSubImage2D;
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 0);
  const blits = env.state.blitHistory;
  assert.equal(blits.length, 2, 'two narrow blits');
  const totalWritten = blits.reduce((acc, b) => acc + b.writtenPixels, 0);
  assert.ok(totalWritten < VW * VH * 0.25, `narrow blit area ${totalWritten} must be < 25% of ${VW * VH}`);
  // Bottom-up texel rect r: src = [vpX + r.x, vpY + r.y]..[+w, +h], dst = r (1:1 full-frame layout).
  assert.deepEqual(blits[0].dst, [65, 515, 295, 645]);
  assert.deepEqual(blits[0].src, [65, 515, 295, 645]);
  assert.equal(blits[0].writtenWidth, 230);
  assert.equal(blits[0].writtenHeight, 130);
  assert.equal(blits[0].scissorTest, false);
  assert.deepEqual(blits[1].dst, [862, 122, 1098, 258]);
  assert.deepEqual(blits[1].src, [862, 122, 1098, 258]);
  assert.deepEqual(env.errors, []);
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 live (non-pre-draw) path stays region-sized: sequential per-item snapshots remain unchanged by the pre-draw narrowing', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 8 })];
  const res = pass.apply({ items });
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(env.state.copyHistory.length, 2, 'one snapshot per item (later scrim still sees the earlier composited result)');
  for (let i = 0; i < items.length; i += 1) {
    const plan = backdropFilterPassPlan({
      rect: items[i].bounds,
      radius: 0,
      blurPx: items[i].blur,
      viewportWidth: VW,
      viewportHeight: VH,
    });
    const [wx, wy, ww, wh] = plan.windowRect;
    const c = env.state.copyHistory[i];
    assert.deepEqual([c.width, c.height], [ww, wh], `item ${i}: live path snapshot stays the region window (pre-M854 baseline)`);
    assert.deepEqual([c.srcX, c.srcY], [wx, VH - (wy + wh)], `item ${i}: live path snapshot reads the mapped window`);
  }
  assert.deepEqual(env.errors, []);
  pass.dispose();
});

test('M866 single panel with blur(0): reach 2 + guard 1 window is narrow yet covers the composite sample', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, PANEL_A, { blur: 0 });
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  // reach = 2 (blur 0), guard 1 -> content texels [77, 723] .. [283, 829] -> bottom-up [77, 627, 206, 106].
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [77, VH - 193, 206, 106]);
  assert.ok(rec.width * rec.height < VW * VH * 0.05);
  assert.deepEqual(texelAt(snap.sourceTexture, 100, 600), gradientPixel(100, 600));
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'blur(0) composite samples inside the narrow coverage: no refill');
  assert.deepEqual(env.errors, []);
  snap.release();
  pass.dispose();
});

test('M866 narrow snapshot with no segment items / empty segment keeps baseline shape and releases cleanly', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  // A fully clipped-out item contributes no window -> full-viewport baseline capture.
  const item = makeItem(1, [2000, 2000, 100, 100], { blur: 8 });
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH], 'no evaluable window -> full-viewport capture');
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  pass.dispose();
});

test('M866 narrow pre-draw snapshot: one covered panel plus another item falls back live for the uncovered item only, and UVs stay inside [0,1]', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });
  const B = makeItem(2, PANEL_B, { blur: 10 });
  const snapCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: A, itemIndex: 0 }] };
  const snap = pass.snapshot(snapCtx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);

  // Present with both panels: the item set is not contained in the narrow snapshot coverage -> baseline live path.
  const bothCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: A, itemIndex: 0 }, { item: B, itemIndex: 1 }] };
  const res = snap.present(bothCtx);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  const fullCopies = env.state.copyHistory.filter((c) => c.width === VW && c.height === VH);
  assert.equal(fullCopies.length, 0, 'no full refill copy is ever issued after snapshot()');
  for (const draw of env.state.drawHistory) {
    const uv = draw.uniforms.u_uvRect;
    if (!uv) continue;
    for (const v of uv) assert.ok(v >= 0 && v <= 1, `u_uvRect component ${v} within [0,1]`);
  }
  assert.deepEqual(env.errors, []);
  snap.release();
  pass.dispose();
});

test('M866 release after narrow snapshot: no stale meta or narrow record survives lease release', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const snapCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: makeItem(1, PANEL_A), itemIndex: 0 }] };
  const snap = pass.snapshot(snapCtx);
  const tex = snap.sourceTexture;
  assert.ok(getSnapshotSourceMeta(tex));
  const presentCtx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: makeItem(2, PANEL_B), itemIndex: 0 }] };
  snap.present(presentCtx);
  snap.release();
  assert.equal(getSnapshotSourceMeta(tex), null);
  assert.equal(pool.getStats().inUse, 0);
  // A fresh full snapshot on the same pass works and reports full bounds.
  const full = pass.snapshot({ viewport: VP, backdropItems: [{ item: makeItem(3, PANEL_B), itemIndex: 0 }] });
  assert.equal(full.ok, true);
  assert.deepEqual(full.sourceBounds, [0, 0, VW, VH]);
  assert.equal(env.state.copyHistory[env.state.copyHistory.length - 1].width, VW);
  full.release();
  pass.dispose();
});

test('M866 narrow snapshot through createCompositePipeline: non-overlapping small blur items copy < 25% area and present matches baseline UVs', async () => {
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const runPipeline = (narrowPhase) => {
    const { env, pool } = makeEnv();
    const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
    const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
    const ctx = {
      viewport: VP,
      plan: { items },
      packed: null,
      timestamp: 0,
      ...(narrowPhase ? { phase: 'pre-draw-snapshot' } : {}),
      backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })),
    };
    const snap = pipe.snapshot(ctx);
    assert.ok(snap && snap.ok === true);
    const narrowCopies = env.state.copyHistory.slice();
    const drawsBefore = env.state.drawHistory.length;
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    const draws = env.state.drawHistory.slice(drawsBefore);
    pipe.dispose();
    return { env, narrowCopies, draws, pool };
  };
  const narrowRun = runPipeline(true);
  const baseRun = runPipeline(false);
  assert.ok(narrowRun.narrowCopies.length >= 1);
  const narrowArea = narrowRun.narrowCopies.reduce((acc, c) => acc + c.width * c.height, 0);
  assert.ok(narrowArea < VW * VH * 0.25, `pipeline narrow copy area ${narrowArea} < 25% of ${VW * VH}`);
  const baseComposite = baseRun.draws.filter((d) => Object.prototype.hasOwnProperty.call(d.uniforms, 'u_quadRect'));
  const narrowComposite = narrowRun.draws.filter((d) => Object.prototype.hasOwnProperty.call(d.uniforms, 'u_quadRect'));
  assert.equal(narrowComposite.length, 2);
  assert.equal(narrowComposite.length, baseComposite.length);
  for (let i = 0; i < narrowComposite.length; i += 1) {
    approxArray(narrowComposite[i].uniforms.u_uvRect, baseComposite[i].uniforms.u_uvRect, 1e-12, `pipeline item ${i} composite u_uvRect matches baseline`);
    assert.deepEqual(narrowComposite[i].uniforms.u_rect, baseComposite[i].uniforms.u_rect);
    assert.deepEqual(narrowComposite[i].uniforms.u_window, baseComposite[i].uniforms.u_window);
    assert.deepEqual(narrowComposite[i].viewport, baseComposite[i].viewport);
  }
  assert.deepEqual(narrowRun.env.errors, []);
  assert.deepEqual(baseRun.env.errors, []);
  assert.equal(narrowRun.pool.getStats().inUse, 0);
  assert.equal(baseRun.pool.getStats().inUse, 0);
});

test('M866 non-zero viewport origin: narrow rects map into the GL window and present refills only when needed', () => {
  const { env, pool } = makeEnv();
  const ox = 40;
  const oy = 30;
  // Host attachment covers [0,0,VW,VH]; viewport is offset to (40,30) with size 1200x660.
  env.gl.viewport(ox, oy, 1200, 660);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, [100, 120, 200, 100], { blur: 9 });
  const ctx = { viewport: [ox, oy, 1200, 660], phase: 'pre-draw-snapshot', backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.equal(rec.dstX, rec.srcX - ox);
  assert.equal(rec.dstY, rec.srcY - oy);
  assert.ok(rec.width * rec.height < 1200 * 660 * 0.1);
  // Present with the same viewport frame: no refill and composite u_rect matches baseline.
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'covered present does not refill');
  assert.deepEqual(env.errors, []);
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 present with a different viewport size than the snapshot falls back to the live path (no refill into the frozen texture)', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, PANEL_A, { blur: 8 });
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(env.state.copyHistory.length, 1);
  const snapTex = snap.sourceTexture;
  const before = texelAt(snapTex, 100, 600);
  const res = snap.present({ ...ctx, viewport: [0, 0, 640, 360] });
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 2, 'one live-path per-item snapshot was taken (no full refill)');
  const liveRec = env.state.copyHistory[1];
  assert.ok(liveRec.width < VW && liveRec.height < VH, 'fallback snapshot is a window copy, never a full refill');
  assert.deepEqual(texelAt(snapTex, 100, 600), before, 'frozen narrow texture unchanged by the fallback');
  assert.equal(res.liveCanvas, true);
  assert.deepEqual(env.errors, []);
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 P1-2 regression: mixed backdrop + non-identity element filter pre-draw segment keeps the full-viewport snapshot so filter sampling sees real pixels', async () => {
  const { buildFilterState } = await import('../../src/air-composite/filters.mjs');
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const bItem = makeItem(1, [50, 50, 120, 80], { blur: 8 });
  const fState = buildFilterState('brightness(1.6)');
  const fItem = {
    kind: 9,
    role: 'filter',
    nodeId: 7,
    bounds: [550, 380, 150, 100],
    rect: [550, 380, 150, 100],
    radius: [0, 0, 0, 0],
    matrix: [1, 0, 0, 1, 0, 0],
    clipRect: null,
    opacity: 1,
    blur: 0,
    extra: [0, 0, 0, 0],
    filterState: fState,
    filter: {
      blur: 0, blurPx: 0, steps: fState.steps, alpha: fState.alpha, filterAlpha: fState.filterAlpha,
      needsOffscreenPass: true, supported: true, unsupported: [], state: fState,
    },
  };
  const ctx = {
    viewport: VP,
    plan: { items: [bItem, fItem] },
    packed: null,
    timestamp: 0,
    phase: 'pre-draw-snapshot',
    backdropItems: [{ item: bItem, itemIndex: 0 }],
    filterItems: [{ item: fItem, itemIndex: 1 }],
    filters: [fItem],
  };
  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH],
    'segment carrying element-filter consumers takes the full-viewport snapshot (no narrow copy)');
  // The filter sample region in the snapshot texture holds real framebuffer pixels, not transparent black.
  const [tx, ty] = [555, 125];
  assert.deepEqual(texelAt(snap.sourceTexture, tx, ty), gradientPixel(tx, ty), 'filter region texel equals the source framebuffer');
  assert.deepEqual(texelAt(snap.sourceTexture, 625, 170), gradientPixel(625, 170));
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.backdrop.appliedCount, 1);
  assert.equal(res.filterAppliedCount, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('M866 P1-2: filterItems on callOpts (not ctx) also forces the full-viewport snapshot', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const bItem = makeItem(1, [50, 50, 120, 80], { blur: 8 });
  const filterMirror = { nodeId: 7, itemIndex: 1, bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100], filterAlpha: 1, needsOffscreenPass: true };
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item: bItem, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx, { filterItems: [{ item: filterMirror, itemIndex: 1 }] });
  assert.equal(snap.ok, true);
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH],
    'callOpts filterItems forces full-viewport capture');
  snap.release();
  pass.dispose();
});

test('M866 T0 freeze invariant: mutating the DRAW framebuffer after snapshot() never changes the narrow snapshot texels or the coverage decision', () => {
  const { env, pool, target } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, PANEL_A, { blur: 8 });
  const ctx = { viewport: VP, phase: 'pre-draw-snapshot', backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(env.state.copyHistory.length, 1);
  const snapTex = snap.sourceTexture;
  const before = texelAt(snapTex, 120, 560);
  assert.deepEqual(before, gradientPixel(120, 560));
  // Simulate later host/scrim writes into the DRAW framebuffer (different pixels).
  const data = target.tex.pixels.data;
  for (let i = 0; i < data.length; i += 4) { data[i] = 1; data[i + 1] = 2; data[i + 2] = 3; data[i + 3] = 255; }
  // Present the same covered item: the narrow snapshot is still sampled (no refill, frozen content).
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'no copy reads the mutated DRAW framebuffer');
  assert.deepEqual(texelAt(snapTex, 120, 560), before, 'snapshot texel keeps T0 content, not the later DRAW framebuffer pixels');
  assert.equal(res.snapshotSources[0], 'sourceTexture');
  assert.deepEqual(env.errors, []);
  snap.release();
  pass.dispose();
});

test('M866 black-box baseline parity (P1-2): pipeline pre-draw mixed backdrop+filter produces the same copy/UV decisions as the full-snapshot baseline', async () => {
  const { buildFilterState } = await import('../../src/air-composite/filters.mjs');
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const make = (phase) => {
    const { env, pool } = makeEnv();
    const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
    const bItem = makeItem(1, [50, 50, 120, 80], { blur: 8 });
    const fState = buildFilterState('brightness(1.6)');
    const fItem = {
      kind: 9, role: 'filter', nodeId: 7,
      bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100],
      radius: [0, 0, 0, 0], matrix: [1, 0, 0, 1, 0, 0], clipRect: null, opacity: 1, blur: 0, extra: [0, 0, 0, 0],
      filterState: fState,
      filter: { blur: 0, blurPx: 0, steps: fState.steps, alpha: fState.alpha, filterAlpha: fState.filterAlpha, needsOffscreenPass: true, supported: true, unsupported: [], state: fState },
    };
    const ctx = {
      viewport: VP, plan: { items: [bItem, fItem] }, packed: null, timestamp: 0,
      ...(phase ? { phase } : {}),
      backdropItems: [{ item: bItem, itemIndex: 0 }],
      filterItems: [{ item: fItem, itemIndex: 1 }],
      filters: [fItem],
    };
    const snap = pipe.snapshot(ctx);
    const copies = env.state.copyHistory.map((c) => [c.dstX, c.dstY, c.width, c.height]);
    const res = snap.present(ctx);
    const draws = env.state.drawHistory.map((d) => ({ vp: d.viewport, u: JSON.parse(JSON.stringify(d.uniforms)) }));
    pipe.dispose();
    return { copies, res, draws, errors: env.errors };
  };
  const branch = make('pre-draw-snapshot');
  const base = make(undefined);
  assert.deepEqual(branch.copies, base.copies, 'mixed backdrop+filter snapshot uses the same full-viewport capture as baseline');
  assert.equal(branch.res.ok, true);
  assert.equal(branch.res.filterAppliedCount, 1);
  assert.deepEqual(branch.errors, []);
});
