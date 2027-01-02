// M866 (BLURSNAPWIN): explicit opt-in narrow pre-draw backdrop snapshot.
//
// Default `snapshot()` calls keep the baseline 100% full-viewport T0 capture
// (copyTexSubImage2D / blitFramebuffer over the whole viewport), so every
// downstream present (any superset of items, changed clip/viewport, custom
// executor, appended filters) samples the same complete T0 texture as before.
//
// Only explicit opt-in callers (`ctx.narrowSnapshot === true` on a
// `phase: 'pre-draw-snapshot'` ctx with empty/absent segment `filterItems` and
// `filters`) narrow the capture to the union of the segment items' blur windows
// (exact `backdropFilterPassPlan` windowRect mapped to snapshot texels + a
// 1-texel guard, clipped to the viewport) laid out at the exact full-frame texel
// positions, so every sampled texel, UV formula, sourceBounds and padded-bucket
// metadata is identical to the full-viewport capture. Narrow snapshot texels are
// frozen at T0 and never re-copied. If an opt-in consumer steps outside the
// recorded coverage / frame / scale / default executor contract, apply() fails
// closed with code `BACKDROP_NARROW_SNAPSHOT_CONTRACT_MISMATCH` instead of
// sampling partial texels or switching to a different capture time. Production
// runtime/pipeline set the opt-in flag only for pure-backdrop pre-draw segments
// (no element-filter consumers) whose present consumes the same segment items.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createMockGL, GL_CONSTANTS as GL, approxArray } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';
import { backdropFilterPassPlan } from '../../src/air-composite/blur.mjs';
import {
  createBackdropBlurPass,
  getSnapshotSourceMeta,
} from '../../src/air-composite/backdrop-blur-pass.mjs';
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
const CONTRACT_CODE = 'BACKDROP_NARROW_SNAPSHOT_CONTRACT_MISMATCH';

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

function optInCtx(backdropItems, extra = {}) {
  return { viewport: VP, phase: 'pre-draw-snapshot', narrowSnapshot: true, backdropItems, ...extra };
}

function plainCtx(backdropItems, extra = {}) {
  return { viewport: VP, phase: 'pre-draw-snapshot', backdropItems, ...extra };
}

const PANEL_A = [80, 90, 200, 100];
const PANEL_B = [880, 480, 200, 100];

// ---------------------------------------------------------------------------
// Default (non-opt-in) snapshot: 100% baseline full-viewport T0 capture.
// ---------------------------------------------------------------------------

test('M866 default (no narrowSnapshot): pre-draw snapshot always copies the full viewport and present([A,B]) uses the T0 full texture', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, [100, 100, 140, 120], { blur: 8 });
  const B = makeItem(2, [80, 80, 400, 260], { blur: 11 });
  const snapCtx = plainCtx([{ item: A, itemIndex: 0 }]);
  const snap = pass.snapshot(snapCtx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH],
    'default snapshot() keeps the baseline full-viewport T0 copy (no narrowing without explicit opt-in)');
  // Present a superset item set: baseline semantics — both items sample the full T0 texture.
  const bothCtx = plainCtx([{ item: A, itemIndex: 0 }, { item: B, itemIndex: 1 }]);
  const res = snap.present(bothCtx);
  assert.equal(res.ok, true);
  assert.equal(res.appliedCount, 2);
  assert.equal(res.liveCanvas, false, 'default present uses the pre-captured T0 texture (baseline)');
  assert.deepEqual(res.snapshotSources, ['sourceTexture', 'sourceTexture']);
  assert.equal(env.state.copyHistory.length, 1, 'no live per-item copies were issued');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'present already released the snapshot lease');
  pass.dispose();
});

test('M866 default (no narrowSnapshot): custom executor, different viewport/scale/clip, and appended filterItems keep full T0 sourceTexture (no narrow throw)', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });
  // Default snapshot: full-viewport capture, no narrow record registered.
  const snap = pass.snapshot(plainCtx([{ item: A, itemIndex: 0 }]));
  assert.equal(env.state.copyHistory.length, 1);
  assert.deepEqual([env.state.copyHistory[0].width, env.state.copyHistory[0].height], [VW, VH]);
  let seenTex = null;
  const res = snap.present(plainCtx([{ item: A, itemIndex: 0 }]), {
    blur: (opts) => { seenTex = opts.sourceTexture; return { passCount: 0, drawCalls: 0 }; },
  });
  assert.equal(res.ok, true);
  assert.equal(seenTex, snap.sourceTexture, 'default path hands the full T0 snapshot texture to a custom executor');
  // Default snapshot presented with a changed viewport/clip does not throw the opt-in contract error.
  const snap2 = pass.snapshot(plainCtx([{ item: A, itemIndex: 0 }]));
  const res2 = snap2.present({ ...plainCtx([{ item: A, itemIndex: 0 }]), viewport: [0, 0, 640, 360], clipRect: [0, 0, 300, 300] });
  assert.equal(res2.ok, true);
  assert.equal(res2.liveCanvas, false, 'default path keeps sampling the full T0 texture even with changed frame params');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'both presents released their snapshot leases');
  pass.dispose();
});

// ---------------------------------------------------------------------------
// Opt-in narrow snapshot: reduced copy area, exact full-frame texel layout.
// ---------------------------------------------------------------------------

test('M866 opt-in narrow snapshot: two small non-overlapping panels copy < 25% of the full-viewport area and keep the full-frame texel layout', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  // Distinct blur buckets (8 / 10) keep items on non-shared region chains.
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
  const ctx = optInCtx(items.map((item, itemIndex) => ({ item, itemIndex })));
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

test('M866 opt-in narrow snapshot: every sampled page pixel maps to the same source texel as the full-viewport baseline; composite/blur draw stream is identical', () => {
  const baseline = makeEnv();
  const basePass = createBackdropBlurPass({ gl: baseline.env.gl, fboPool: baseline.pool });
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
  const baseCtx = { viewport: VP, backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })) };
  const baseSnap = basePass.snapshot(baseCtx);

  const narrow = makeEnv();
  const narrowPass = createBackdropBlurPass({ gl: narrow.env.gl, fboPool: narrow.pool });
  const narrowCtx = optInCtx(items.map((item, itemIndex) => ({ item, itemIndex })));
  const narrowSnap = narrowPass.snapshot(narrowCtx);

  assert.equal(baseline.env.state.copyHistory.length, 1);
  assert.deepEqual([baseline.env.state.copyHistory[0].width, baseline.env.state.copyHistory[0].height], [VW, VH]);
  assert.equal(narrow.env.state.copyHistory.length, 2, 'opt-in narrow: two window copies');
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
  assert.equal(narrow.env.state.copyHistory.length, 2, 'present issued no copy: the narrow coverage covered every sample');
  assert.deepEqual(narrow.env.errors, []);
  assert.deepEqual(baseline.env.errors, []);
  assert.equal(baseline.pool.getStats().inUse, 0, 'baseline present released its snapshot lease');
  assert.equal(narrow.pool.getStats().inUse, 0, 'narrow present released its snapshot lease');
  basePass.dispose();
  narrowPass.dispose();
});

// ---------------------------------------------------------------------------
// Opt-in contract: violations fail closed (structured error), never partial.
// ---------------------------------------------------------------------------

test('M866 opt-in contract violation: present with a superset item set throws BACKDROP_NARROW_SNAPSHOT_CONTRACT_MISMATCH and leaves the frozen snapshot untouched', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });
  const B = makeItem(2, PANEL_B, { blur: 10 });
  const snapCtx = optInCtx([{ item: A, itemIndex: 0 }]);
  const snap = pass.snapshot(snapCtx);
  assert.equal(env.state.copyHistory.length, 1, 'single narrow copy at T0');
  const snapTex = snap.sourceTexture;
  const beforeA = texelAt(snapTex, 65, 515);
  const beforeFar = texelAt(snapTex, 900, 150);
  assert.deepEqual(beforeFar, [0, 0, 0, 0], 'far texel not copied by the narrow snapshot');

  const bothCtx = optInCtx([{ item: A, itemIndex: 0 }, { item: B, itemIndex: 1 }]);
  const drawsBefore = env.state.drawHistory.length;
  assert.throws(
    () => snap.present(bothCtx),
    (err) => err && err.code === CONTRACT_CODE && /narrowSnapshot opt-in/.test(String(err.message)),
    'opt-in present outside the recorded coverage fails closed with the contract code',
  );
  // No draw happened and no copy was issued after snapshot(); the frozen texture is unchanged.
  assert.equal(env.state.drawHistory.length, drawsBefore, 'no blur/composite draw ran before fail-closed');
  assert.equal(env.state.copyHistory.length, 1, 'no copy into the frozen snapshot texture after snapshot()');
  assert.deepEqual(texelAt(snapTex, 65, 515), beforeA, 'covered texel still T0 content');
  assert.deepEqual(texelAt(snapTex, 900, 150), beforeFar, 'uncovered texel never filled');
  // Non-opt-in (default) baseline path stays available on the same pass with full capture.
  const plainSnap = pass.snapshot(plainCtx([{ item: A, itemIndex: 0 }]));
  assert.equal(plainSnap.ok, true);
  assert.equal(env.state.copyHistory.length, 2);
  assert.deepEqual([env.state.copyHistory[1].width, env.state.copyHistory[1].height], [VW, VH]);
  assert.equal(plainSnap.present(plainCtx([{ item: A, itemIndex: 0 }, { item: B, itemIndex: 1 }])).ok, true);
  assert.equal(pool.getStats().inUse, 0, 'both failed and successful presents released their leases');
  assert.deepEqual(env.errors, []);
  pass.dispose();
});

test('M866 opt-in contract violation: custom executor, different viewport/scale, and added segment filterItems all fail closed', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });

  // Custom executor
  {
    const snap = pass.snapshot(optInCtx([{ item: A, itemIndex: 0 }]));
    assert.throws(
      () => snap.present(optInCtx([{ item: A, itemIndex: 0 }]), { blur: () => ({ passCount: 0, drawCalls: 0 }) }),
      (err) => err && err.code === CONTRACT_CODE,
      'custom executor under opt-in fails closed',
    );
    assert.equal(pool.getStats().inUse, 0, 'failed present released lease');
  }
  // Different viewport size
  {
    const snap = pass.snapshot(optInCtx([{ item: A, itemIndex: 0 }]));
    assert.throws(
      () => snap.present({ ...optInCtx([{ item: A, itemIndex: 0 }]), viewport: [0, 0, 640, 360] }),
      (err) => err && err.code === CONTRACT_CODE,
      'changed viewport frame under opt-in fails closed',
    );
    assert.equal(pool.getStats().inUse, 0, 'failed present released lease');
  }
  // Different scale
  {
    const snap = pass.snapshot(optInCtx([{ item: A, itemIndex: 0 }]));
    assert.throws(
      () => snap.present(optInCtx([{ item: A, itemIndex: 0 }]), { scale: 2 }),
      (err) => err && err.code === CONTRACT_CODE,
      'changed scale under opt-in fails closed',
    );
    assert.equal(pool.getStats().inUse, 0, 'failed present released lease');
  }
  // Appended segment filterItems (present adds an element-filter consumer)
  {
    const snap = pass.snapshot(optInCtx([{ item: A, itemIndex: 0 }]));
    const filterMirror = { nodeId: 7, itemIndex: 1, bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100], filterAlpha: 1, needsOffscreenPass: true };
    assert.throws(
      () => snap.present(optInCtx([{ item: A, itemIndex: 0 }], { filterItems: [{ item: filterMirror, itemIndex: 1 }] })),
      (err) => err && err.code === CONTRACT_CODE,
      'element-filter consumer added at present under opt-in fails closed',
    );
    assert.equal(pool.getStats().inUse, 0, 'failed present released lease');
  }
  assert.equal(env.state.copyHistory.length, 4, 'one narrow copy per opt-in snapshot; zero copies at present');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 opt-in custom executor with a matching covered frame still fails closed (executor is not a covered consumer)', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });
  const snapCtx = optInCtx([{ item: A, itemIndex: 0 }]);
  const snap = pass.snapshot(snapCtx);
  let calls = 0;
  assert.throws(
    () => snap.present(snapCtx, { blur: () => { calls += 1; return { passCount: 0, drawCalls: 0 }; } }),
    (err) => err && err.code === CONTRACT_CODE,
  );
  assert.equal(calls, 0, 'custom executor never ran on the frozen narrow snapshot');
  assert.equal(pool.getStats().inUse, 0, 'failed present released lease');
  pass.dispose();
});

// ---------------------------------------------------------------------------
// Segment-local filter consumers: only this segment's filterItems/filters
// forbid narrowing; other segments' plan.items filters do not.
// ---------------------------------------------------------------------------

test('M866 opt-in + segment filterItems non-empty keeps the full-viewport snapshot; plan.items filters from other segments do not block narrowing', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const A = makeItem(1, PANEL_A, { blur: 8 });
  const filterMirror = { nodeId: 7, itemIndex: 1, bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100], filterAlpha: 1, needsOffscreenPass: true };
  const filterItem = {
    kind: 9,
    role: 'filter',
    nodeId: 7,
    bounds: [550, 380, 150, 100],
    rect: [550, 380, 150, 100],
  };

  // Segment carries filterItems -> full-viewport capture even with narrowSnapshot: true.
  {
    const ctx = optInCtx([{ item: A, itemIndex: 0 }], { filterItems: [{ item: filterMirror, itemIndex: 1 }] });
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true);
    const rec = env.state.copyHistory[env.state.copyHistory.length - 1];
    assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH],
      'segment with element-filter consumers keeps the full-viewport snapshot');
    snap.release();
  }
  // Same plan carries an unrelated filter item, but this segment has no filterItems -> narrowing still applies.
  {
    const ctx = optInCtx([{ item: A, itemIndex: 0 }], { plan: { items: [filterItem, A] } });
    const snap = pass.snapshot(ctx);
    assert.equal(snap.ok, true);
    const rec = env.state.copyHistory[env.state.copyHistory.length - 1];
    assert.ok(rec.width < VW && rec.height < VH, 'other segments\' plan filters do not block this segment\'s narrow snapshot');
    assert.equal(rec.width * rec.height < VW * VH * 0.05, true);
    snap.release();
  }
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

// ---------------------------------------------------------------------------
// Overlap merge, shared chain, blit fallback, live path, blur(0), release.
// ---------------------------------------------------------------------------

test('M866 opt-in narrow snapshot: overlapping panels merge into one window and sequential compositing stays identical', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [
    makeItem(1, [100, 100, 200, 100], { blur: 8 }),
    makeItem(2, [220, 150, 200, 100], { blur: 10 }),
  ];
  const ctx = optInCtx(items.map((item, itemIndex) => ({ item, itemIndex })));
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
  const composites = env.state.drawHistory.filter((d) => Object.prototype.hasOwnProperty.call(d.uniforms, 'u_quadRect'));
  assert.equal(composites.length, 2);
  assert.ok(composites[0].textures.u_texture && composites[1].textures.u_texture);
  assert.notEqual(composites[0].textures.u_texture, snap.sourceTexture, 'each item composites its own blur chain output');
  assert.deepEqual(composites.map((d) => d.uniforms.u_shapeRect),
    items.map((item) => [item.bounds[0], item.bounds[1] + (736 - VH), item.bounds[2], item.bounds[3]]));
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'present released snapshot lease');
  pass.dispose();
});

test('M866 opt-in shared chain: two same-bucket blur items keep the full-viewport capture and share the full-frame chain unchanged', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 8 })];
  const ctx = optInCtx(items.map((item, itemIndex) => ({ item, itemIndex })));
  const snap = pass.snapshot(ctx);
  assert.equal(env.state.copyHistory.length, 1, 'shared-chain candidate takes one full-viewport capture');
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH]);
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.items[0].result.sharedBackdrop, true, 'two same-bucket items share the full-frame chain');
  assert.equal(res.items[1].result.sharedBackdropReused, true);
  assert.equal(env.state.copyHistory.length, 1, 'no extra copy for the shared path');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'present released snapshot lease');
  pass.dispose();
});

test('M866 opt-in blitFramebuffer fallback: narrow blit writes the union rects 1:1 (no stretch) and keeps the entry default-framebuffer capture area', () => {
  const { env, pool } = makeEnv();
  delete env.gl.copyTexSubImage2D;
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
  const ctx = optInCtx(items.map((item, itemIndex) => ({ item, itemIndex })));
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

test('M866 opt-in single panel with blur(0): reach 2 + guard 1 window is narrow yet covers the composite sample', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, PANEL_A, { blur: 0 });
  const ctx = optInCtx([{ item, itemIndex: 0 }]);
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
  assert.equal(env.state.copyHistory.length, 1, 'blur(0) composite samples inside the narrow coverage: no extra copy');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'present released snapshot lease');
  pass.dispose();
});

test('M866 opt-in narrow snapshot with no evaluable window keeps baseline full capture; default empty/full segment snapshot releases cleanly', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  // A fully clipped-out item contributes no window -> full-viewport baseline capture.
  const item = makeItem(1, [2000, 2000, 100, 100], { blur: 8 });
  const ctx = optInCtx([{ item, itemIndex: 0 }]);
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH], 'no evaluable window -> full-viewport capture');
  assert.equal(pool.getStats().inUse, 1);
  snap.release();
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
  pass.dispose();
});

test('M866 release after opt-in narrow snapshot: no stale meta or narrow record survives present lease release', () => {
  const { env, pool } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const snapCtx = optInCtx([{ item: makeItem(1, PANEL_A), itemIndex: 0 }]);
  const snap = pass.snapshot(snapCtx);
  const tex = snap.sourceTexture;
  assert.ok(getSnapshotSourceMeta(tex));
  const res = snap.present(snapCtx);
  assert.equal(res.ok, true);
  assert.equal(getSnapshotSourceMeta(tex), null, 'present released snapshot and cleared meta');
  assert.equal(pool.getStats().inUse, 0);
  // A fresh default (full) snapshot on the same pass works and reports full bounds.
  const full = pass.snapshot({ viewport: VP, backdropItems: [{ item: makeItem(3, PANEL_B), itemIndex: 0 }] });
  assert.equal(full.ok, true);
  assert.deepEqual(full.sourceBounds, [0, 0, VW, VH]);
  assert.equal(env.state.copyHistory[env.state.copyHistory.length - 1].width, VW);
  full.release();
  pass.dispose();
});

// ---------------------------------------------------------------------------
// Pipeline/opt-in wiring + T0 freeze invariant.
// ---------------------------------------------------------------------------

test('M866 pipeline opt-in: pure-backdrop pre-draw snapshot narrows (< 25% area) and composite UVs match the baseline UVs', async () => {
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const runPipeline = (preDraw) => {
    const { env, pool } = makeEnv();
    const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
    const items = [makeItem(1, PANEL_A, { blur: 8 }), makeItem(2, PANEL_B, { blur: 10 })];
    const ctx = {
      viewport: VP,
      plan: { items },
      packed: null,
      timestamp: 0,
      ...(preDraw ? { phase: 'pre-draw-snapshot' } : {}),
      backdropItems: items.map((item, itemIndex) => ({ item, itemIndex })),
    };
    const snap = pipe.snapshot(ctx);
    assert.ok(snap && snap.ok === true);
    const copies = env.state.copyHistory.map((c) => [c.dstX, c.dstY, c.width, c.height]);
    const drawsBefore = env.state.drawHistory.length;
    const res = snap.present(ctx);
    assert.equal(res.ok, true);
    const draws = env.state.drawHistory.slice(drawsBefore);
    pipe.dispose();
    return { env, copies, draws, pool };
  };
  const narrowRun = runPipeline(true);
  const baseRun = runPipeline(false);
  // Pure-backdrop pre-draw-snapshot gets the pipeline's internal narrowSnapshot opt-in.
  const narrowArea = narrowRun.copies.reduce((acc, c) => acc + c[2] * c[3], 0);
  assert.equal(narrowRun.copies.length, 2, 'pipeline pure-backdrop pre-draw snapshot narrows to two window copies');
  assert.ok(narrowArea < VW * VH * 0.25, `pipeline narrow copy area ${narrowArea} < 25% of ${VW * VH}`);
  assert.equal(baseRun.copies.length, 1, 'non-pre-draw pipeline snapshot keeps the single full-viewport copy');
  assert.deepEqual(baseRun.copies[0], [0, 0, VW, VH]);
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

test('M866 pipeline does not opt in when the segment carries filterItems: mixed backdrop + non-identity filter keeps the full-viewport snapshot', async () => {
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

test('M866 opt-in non-zero viewport origin: narrow rects map into the GL window and present samples the frozen snapshot', () => {
  const { env, pool } = makeEnv();
  const ox = 40;
  const oy = 30;
  env.gl.viewport(ox, oy, 1200, 660);
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, [100, 120, 200, 100], { blur: 9 });
  const ctx = { viewport: [ox, oy, 1200, 660], phase: 'pre-draw-snapshot', narrowSnapshot: true, backdropItems: [{ item, itemIndex: 0 }] };
  const snap = pass.snapshot(ctx);
  assert.equal(snap.ok, true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.equal(rec.dstX, rec.srcX - ox);
  assert.equal(rec.dstY, rec.srcY - oy);
  assert.ok(rec.width * rec.height < 1200 * 660 * 0.1);
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'covered opt-in present issues no extra copy');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pass.dispose();
});

test('M866 T0 freeze invariant: mutating the DRAW framebuffer after opt-in snapshot() never changes the narrow snapshot texels', () => {
  const { env, pool, target } = makeEnv();
  const pass = createBackdropBlurPass({ gl: env.gl, fboPool: pool });
  const item = makeItem(1, PANEL_A, { blur: 8 });
  const ctx = optInCtx([{ item, itemIndex: 0 }]);
  const snap = pass.snapshot(ctx);
  assert.equal(env.state.copyHistory.length, 1);
  const snapTex = snap.sourceTexture;
  const before = texelAt(snapTex, 120, 560);
  assert.deepEqual(before, gradientPixel(120, 560));
  // Simulate later host/scrim writes into the DRAW framebuffer (different pixels).
  const data = target.tex.pixels.data;
  for (let i = 0; i < data.length; i += 4) { data[i] = 1; data[i + 1] = 2; data[i + 2] = 3; data[i + 3] = 255; }
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(env.state.copyHistory.length, 1, 'no copy reads the mutated DRAW framebuffer');
  assert.deepEqual(texelAt(snapTex, 120, 560), before, 'snapshot texel keeps T0 content, not the later DRAW framebuffer pixels');
  assert.equal(res.snapshotSources[0], 'sourceTexture');
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0, 'present released snapshot lease');
  pass.dispose();
});

test('M866 black-box baseline parity: mixed backdrop+filter pre-draw snapshot produces the same full-viewport copy as the non-phase baseline', async () => {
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

test('M866 r3 P1 regression: pure-backdrop pre-draw segment with non-empty full-plan filters mirror narrows without throwing', async () => {
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const P1 = makeItem(1, [50, 50, 120, 80], { blur: 8 });
  const drawBox = { kind: 1, role: 'background', nodeId: 20, bounds: [0, 0, 40, 40], rect: [0, 0, 40, 40], color: [1, 1, 1, 1] };
  const fItem = { kind: 9, role: 'filter', nodeId: 7, bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100] };
  const plan = { items: [P1, drawBox, fItem], filters: [{ nodeId: 7, itemIndex: 2, bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100], filterAlpha: 1, needsOffscreenPass: true }] };
  // Runtime-shaped segment snapshotCtx: full plan carries a global filters mirror
  // from another segment, while THIS segment has empty filterItems/filters.
  const ctx = {
    viewport: VP,
    plan,
    packed: null,
    timestamp: 0,
    phase: 'pre-draw-snapshot',
    segmentIndex: 0,
    backdropItems: [{ item: P1, itemIndex: 0 }],
    backdropBlurs: [P1],
    filterItems: [],
    filters: [],
  };
  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true, 'pipeline snapshot ok');
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.notEqual(env.state.copyHistory.length === 0, true);
  const narrowArea = rec.width * rec.height;
  assert.ok(narrowArea < VW * VH * 0.25, `narrow copy area ${narrowArea} < 25% of full viewport`);
  const res = snap.present(ctx);
  assert.equal(res.ok, true, `present must not throw when the full-plan filters mirror is non-empty; got ${JSON.stringify(res.code || res.message)}`);
  assert.equal(res.backdrop.appliedCount, 1);
  assert.equal(res.filterAppliedCount, 0);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});

test('M866 r3 P1 control: segment-level filterItems non-empty keeps full-viewport snapshot and never throws the contract error', async () => {
  const { buildFilterState } = await import('../../src/air-composite/filters.mjs');
  const { createCompositePipeline } = await import('../../src/air-composite/composite-pipeline.mjs');
  const { env, pool } = makeEnv();
  const pipe = createCompositePipeline({ gl: env.gl, fboPool: pool, viewport: VP });
  const P1 = makeItem(1, [50, 50, 120, 80], { blur: 8 });
  const fState = buildFilterState('brightness(1.6)');
  const fItem = {
    kind: 9, role: 'filter', nodeId: 7,
    bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100],
    radius: [0, 0, 0, 0], matrix: [1, 0, 0, 1, 0, 0], clipRect: null, opacity: 1, blur: 0, extra: [0, 0, 0, 0],
    filterState: fState,
    filter: { blur: 0, blurPx: 0, steps: fState.steps, alpha: fState.alpha, filterAlpha: fState.filterAlpha, needsOffscreenPass: true, supported: true, unsupported: [], state: fState },
  };
  const plan = { items: [P1, fItem], filters: [{ nodeId: 7, itemIndex: 1, bounds: [550, 380, 150, 100], rect: [550, 380, 150, 100], filterAlpha: 1, needsOffscreenPass: true }] };
  const ctx = {
    viewport: VP,
    plan,
    packed: null,
    timestamp: 0,
    phase: 'pre-draw-snapshot',
    segmentIndex: 0,
    backdropItems: [{ item: P1, itemIndex: 0 }],
    backdropBlurs: [P1],
    filterItems: [{ item: fItem, itemIndex: 1 }],
    filters: [fItem],
  };
  const snap = pipe.snapshot(ctx);
  assert.ok(snap && snap.ok === true);
  assert.equal(env.state.copyHistory.length, 1);
  const rec = env.state.copyHistory[0];
  assert.deepEqual([rec.dstX, rec.dstY, rec.width, rec.height], [0, 0, VW, VH],
    'segment-level filterItems present -> full-viewport snapshot, no opt-in narrow');
  const res = snap.present(ctx);
  assert.equal(res.ok, true);
  assert.equal(res.backdrop.appliedCount, 1);
  assert.equal(res.filterAppliedCount, 1);
  assert.deepEqual(env.errors, []);
  assert.equal(pool.getStats().inUse, 0);
  pipe.dispose();
});
