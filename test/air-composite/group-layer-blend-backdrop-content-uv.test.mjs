import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, approxEqual, srcModuleUrl } from './helpers.mjs';
import { createFboPool } from '../../src/air-composite/fbo-pool.mjs';

const { createLayerCompositor, groupLayerShaderSources } = await import(srcModuleUrl('group-layer.mjs'));

// M1433: CSS mix-blend-mode backdrop snapshot UV contract.
//
// GROUP_LAYER_FRAGMENT (blur.mjs) samples the backdrop as
//   vec2 page = (u_matrix * vec3(localPos, 1.0)).xy;
//   vec2 backdropFrame = (u_backdropFrameSize.x > 0 && u_backdropFrameSize.y > 0)
//     ? u_backdropFrameSize : u_backdropRect.zw;
//   vec2 buv = vec2((page.x - u_backdropRect.x) / backdropFrame.x,
//                   1.0 - (page.y - u_backdropRect.y) / backdropFrame.y);
//
// The fboPool rounds every lease to a 32px bucket (1000x900 -> 1024x928,
// 333x555 -> 352x576), the pool never clears on acquire, and both snapshot
// paths (copyTexSubImage2D and blitFramebuffer) write the captured content
// bottom-left anchored at texel (0, 0): in GL bottom-up texel coordinates the
// content occupies columns [0, contentW) and rows [0, contentH), with page
// row y stored at bottom-up texel row (contentH - (y - y0)). Uploading the
// literal placement y0 into u_backdropRect sampled v in [1 - h/texH, 1],
// i.e. bottom-up rows [padY, padY + contentH] - shifted up by padY texels
// (28 for 1000x900) into the uncleared bucket padding rows.
//
// The fix keeps both snapshot paths at dst (0, 0), clears the whole acquired
// bucket attachment to transparent black before the copy/blit, and uploads
// u_backdropRect.y = (y0 + contentH) - frameH = y1 - texH so the shader's
// v = (y1 - page.y) / texH samples the exact copied texel 1:1.
//
// Conventions used by the assertions below:
//   texelCol        = u * texW
//   texelRowBottomUp = v * texH   (GL texel row, content at [0, contentH))
//   texelRowTopDown  = (1 - v) * texH (= padY + content-local row for the
//                       bottom-left anchored copy)

const BUCKET = 32;

function bucketDims(w, h) {
  return [Math.ceil(w / BUCKET) * BUCKET, Math.ceil(h / BUCKET) * BUCKET];
}

// 1000x900 -> bucket 1024x928 (padY = 28, padX = 24).
// 333x555  -> bucket 352x576  (padY = 21, padX = 19).
const CASES = [
  Object.freeze({
    label: '1000x900',
    frame: [1200, 1000],
    bounds: [50, 30, 1000, 900],
    texW: 1024,
    texH: 928,
    padX: 24,
    padY: 28,
  }),
  Object.freeze({
    label: '333x555',
    frame: [800, 640],
    bounds: [10, 20, 333, 555],
    texW: 352,
    texH: 576,
    padX: 19,
    padY: 21,
  }),
];

function makeHostTarget(env, width, height) {
  const tex = env.createTexture();
  env.gl.bindTexture(GL.TEXTURE_2D, tex);
  env.gl.texStorage2D(GL.TEXTURE_2D, 1, GL.RGBA8, width, height);
  env.gl.bindTexture(GL.TEXTURE_2D, null);
  const fb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, fb);
  env.gl.framebufferTexture2D(GL.DRAW_FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.TEXTURE_2D, tex, 0);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  return { tex, fb };
}

function framebufferForTexture(env, texture) {
  for (const fb of env.state.framebuffersCreated) {
    if (fb.attachments && fb.attachments.get(GL.COLOR_ATTACHMENT0) === texture) return fb;
  }
  return null;
}

// Exact JS mirror of the fragment's backdrop UV math for a content-local
// fragment position (non-extended group: windowPos === localPos === local and
// u_contentOffsetPx is [0, 0]).
function mirrorShaderBackdropUv(uniforms, local) {
  const m = uniforms.u_matrix;
  const page = [
    m[0] * local[0] + m[3] * local[1] + m[6],
    m[1] * local[0] + m[4] * local[1] + m[7],
  ];
  const rect = uniforms.u_backdropRect;
  const frameSize = uniforms.u_backdropFrameSize;
  const frame = frameSize[0] > 0 && frameSize[1] > 0 ? frameSize : [rect[2], rect[3]];
  return {
    page,
    u: (page[0] - rect[0]) / frame[0],
    v: 1 - (page[1] - rect[1]) / frame[1],
  };
}

function contentSamplePoints(contentW, contentH) {
  return [
    { label: 'top-left interior (x0+1, y0+1)', local: [1, 1] },
    { label: 'top-left interior pixel centre (1.5, 1.5)', local: [1.5, 1.5] },
    { label: 'centre', local: [contentW / 2, contentH / 2] },
    { label: 'centre pixel centre', local: [Math.floor(contentW / 2) + 0.5, Math.floor(contentH / 2) + 0.5] },
    { label: 'bottom-right interior (x1-2, y1-2)', local: [contentW - 2, contentH - 2] },
    { label: 'bottom-right pixel centre', local: [contentW - 1.5, contentH - 1.5] },
    { label: 'near top-left corner', local: [0.5, 0.5] },
    { label: 'near top-right corner', local: [contentW - 0.5, 0.5] },
    { label: 'near bottom-left corner', local: [0.5, contentH - 0.5] },
    { label: 'near bottom-right corner', local: [contentW - 0.5, contentH - 0.5] },
  ];
}

// Page -> texel mapping actually established by the recorded snapshot GL call
// (copyTexSubImage2D or blitFramebuffer), derived from its real src/dst args
// and the parent viewport (page -> GL window: winX = pv.x + x, winY = pv.y +
// pv.h - y). Both paths must produce the identical upright bottom-left
// anchored mapping.
function snapshotTexelMapping(kind, entry, parentViewport) {
  const winX = (pageX) => parentViewport[0] + pageX;
  const winY = (pageY) => parentViewport[1] + parentViewport[3] - pageY;
  if (kind === 'copyTexSubImage2D') {
    return (pageX, pageY) => ({
      col: entry.dstX + (winX(pageX) - entry.srcX),
      rowBottomUp: entry.dstY + (winY(pageY) - entry.srcY),
    });
  }
  const [sx0, sy0, sx1, sy1] = entry.src;
  const [dx0, dy0, dx1, dy1] = entry.dst;
  assert.ok(sx1 > sx0 && sy1 > sy0, 'blit source rect is ascending (no flip)');
  assert.ok(dx1 > dx0 && dy1 > dy0, 'blit destination rect is ascending (no flip)');
  assert.equal(dx1 - dx0, sx1 - sx0, 'blit preserves snapshot width');
  assert.equal(dy1 - dy0, sy1 - sy0, 'blit preserves snapshot height');
  return (pageX, pageY) => ({
    col: dx0 + ((winX(pageX) - sx0) * (dx1 - dx0)) / (sx1 - sx0),
    rowBottomUp: dy0 + ((winY(pageY) - sy0) * (dy1 - dy0)) / (sy1 - sy0),
  });
}

// Replays endGroup GL calls in order, tracking the bound DRAW framebuffer so a
// clear can be attributed to the acquired backdrop FBO and ordered against
// the snapshot copy/blit.
function endGroupTimeline(env, startDrawFb) {
  let drawBound = startDrawFb;
  const events = [];
  for (let i = 0; i < env.calls.length; i += 1) {
    const call = env.calls[i];
    if (call.method === 'bindFramebuffer' && (call.args[0] === GL.DRAW_FRAMEBUFFER || call.args[0] === GL.FRAMEBUFFER)) {
      drawBound = call.args[1] === undefined ? null : call.args[1];
    } else if (call.method === 'clear') {
      events.push({ type: 'clear', index: i, framebuffer: drawBound, mask: call.args[0] });
    } else if (call.method === 'copyTexSubImage2D') {
      events.push({ type: 'copyTexSubImage2D', index: i });
    } else if (call.method === 'blitFramebuffer') {
      events.push({ type: 'blitFramebuffer', index: i, src: call.args.slice(0, 4), dst: call.args.slice(4, 8) });
    }
  }
  return events;
}

function assertBackdropClearedBeforeSnapshot(env, params, startDrawFb) {
  const targetFb = framebufferForTexture(env, params.backdropTexture);
  assert.ok(targetFb, 'backdrop texture is attached to a pooled framebuffer');
  const events = endGroupTimeline(env, startDrawFb);
  const snapshotEvents = events.filter((e) => e.type === 'copyTexSubImage2D' || e.type === 'blitFramebuffer');
  assert.equal(snapshotEvents.length, 1, 'exactly one backdrop snapshot call');
  const snapshotEvent = snapshotEvents[0];
  const clearOnBackdrop = events.filter((e) => e.type === 'clear' && e.framebuffer === targetFb
    && (e.mask & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
  assert.ok(clearOnBackdrop.length >= 1, 'acquired backdrop FBO received a COLOR_BUFFER_BIT clear');
  const clearEvent = clearOnBackdrop[0];
  assert.ok(clearEvent.index < snapshotEvent.index,
    `backdrop clear (call #${clearEvent.index}) must precede ${snapshotEvent.type} (call #${snapshotEvent.index})`);
  assert.equal(events.find((e) => (e.type === 'copyTexSubImage2D' || e.type === 'blitFramebuffer') && e.index < clearEvent.index), undefined,
    'no snapshot copy/blit before the clear');
  const records = env.state.clearHistory.filter((r) => r.framebuffer === targetFb
    && (r.mask & GL.COLOR_BUFFER_BIT) === GL.COLOR_BUFFER_BIT);
  assert.ok(records.length >= 1, 'clearHistory recorded the backdrop clear');
  const record = records[0];
  assert.deepEqual(record.clearColor, [0, 0, 0, 0], 'bucket padding cleared to transparent black');
  assert.equal(record.scissorTest, false, 'clear is unscissored so the whole bucket attachment is wiped');
  return { targetFb, clearEvent, snapshotEvent };
}

function makeRunner(spec) {
  const env = createMockGL({ defaultViewportWidth: spec.frame[0], defaultViewportHeight: spec.frame[1] });
  const poolRaw = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: BUCKET });
  const staleLease = spec.prewarm ? poolRaw.acquire({ width: spec.bounds[2], height: spec.bounds[3], needDepth: false }) : null;
  if (staleLease) poolRaw.release(staleLease);
  let host = null;
  if (!spec.defaultParent) {
    host = makeHostTarget(env, spec.frame[0], spec.frame[1]);
    env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  } else {
    env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, null);
  }
  env.gl.viewport(0, 0, spec.frame[0], spec.frame[1]);
  if (spec.callerClearColor) env.gl.clearColor(spec.callerClearColor[0], spec.callerClearColor[1], spec.callerClearColor[2], spec.callerClearColor[3]);
  if (spec.callerScissor) {
    env.gl.scissor(0, 0, 64, 64);
    env.gl.enable(GL.SCISSOR_TEST);
  }
  const comp = createLayerCompositor({ gl: env.gl, fboPool: poolRaw });
  const handle = comp.beginGroup({
    opacity: 1,
    bounds: spec.bounds.slice(),
    blendMode: spec.blendMode || 'multiply',
    ...(spec.defaultParent ? { parentFramebuffer: null } : {}),
  });
  return { env, pool: poolRaw, comp, handle, host, staleLease };
}

function runSnapshot(spec) {
  const { env, pool, comp, handle, host, staleLease } = makeRunner(spec);
  env.clearCalls();
  env.state.copyHistory.length = 0;
  env.state.blitHistory.length = 0;
  const startDrawFb = env.state.framebuffers.draw;
  assert.equal(startDrawFb, handle.framebuffer, 'endGroup starts with the group layer FBO bound');
  const savedCopy = env.gl.copyTexSubImage2D;
  if (spec.useBlit) delete env.gl.copyTexSubImage2D;
  let params;
  try {
    params = comp.endGroup(handle);
  } finally {
    if (spec.useBlit) env.gl.copyTexSubImage2D = savedCopy;
  }
  assert.equal(pool.getStats().inUse, 0, 'layer + backdrop leases released');
  assert.deepEqual(env.errors, [], 'no GL errors');
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  return {
    env, pool, comp, params, draw, startDrawFb, staleLease, host,
    parentViewport: spec.defaultParent ? [0, 0, spec.frame[0], spec.frame[1]] : [0, 0, spec.frame[0], spec.frame[1]],
  };
}

// Evaluates the shader mirror at every sample point and asserts the sampled
// texel is the exact snapshot texel for that page pixel (1:1, error < 1 texel),
// inside the copied content region, plus the legacy-formula negative control.
function assertUvContract(result, spec, snapshotKind, snapshotEntry) {
  const { params, draw } = result;
  const [x0, y0, w, h] = spec.bounds;
  const x1 = x0 + w;
  const y1 = y0 + h;
  const uniforms = draw.uniforms;
  const mapTexel = snapshotTexelMapping(snapshotKind, snapshotEntry, result.parentViewport);
  const dstX = snapshotKind === 'copyTexSubImage2D' ? snapshotEntry.dstX : snapshotEntry.dst[0];
  const dstY = snapshotKind === 'copyTexSubImage2D' ? snapshotEntry.dstY : snapshotEntry.dst[1];
  assert.equal(dstX, 0, 'snapshot content anchored at bucket x=0');
  assert.equal(dstY, 0, 'snapshot content anchored at bucket y=0 (bottom-left)');

  const samples = {};
  for (const point of contentSamplePoints(w, h)) {
    const sample = mirrorShaderBackdropUv(uniforms, point.local);
    approxEqual(sample.page[0], x0 + point.local[0], 1e-9, `${point.label}: page x via u_matrix`);
    approxEqual(sample.page[1], y0 + point.local[1], 1e-9, `${point.label}: page y via u_matrix`);
    const texW = uniforms.u_backdropFrameSize[0];
    const texH = uniforms.u_backdropFrameSize[1];
    const col = sample.u * texW;
    const rowBottomUp = sample.v * texH;
    const rowTopDown = (1 - sample.v) * texH;
    const mapped = mapTexel(sample.page[0], sample.page[1]);
    // Shader sample lands on the same texel the snapshot wrote for this pixel.
    approxEqual(col, mapped.col, 1e-6, `${point.label}: sampled texel column matches snapshot mapping`);
    approxEqual(rowBottomUp, mapped.rowBottomUp, 1e-6, `${point.label}: sampled texel row matches snapshot mapping`);
    // 1:1 content mapping relative to the copied region origin.
    const expectedCol = sample.page[0] - x0;
    const expectedRow = y1 - sample.page[1];
    approxEqual(col - dstX, expectedCol, 1e-6, `${point.label}: 1:1 column mapping`);
    approxEqual(rowBottomUp - dstY, expectedRow, 1e-6, `${point.label}: 1:1 row mapping (no padY shift)`);
    assert.ok(Math.abs(rowBottomUp - (dstY + expectedRow)) < 1,
      `${point.label}: row error < 1 texel (got ${rowBottomUp - (dstY + expectedRow)})`);
    // Sampled texel is inside the copied content region.
    assert.ok(col >= dstX - 1e-9 && col <= dstX + w + 1e-9,
      `${point.label}: sampled column ${col} inside copied content [${dstX}, ${dstX + w}]`);
    assert.ok(rowBottomUp >= dstY - 1e-9 && rowBottomUp <= dstY + h + 1e-9,
      `${point.label}: sampled bottom-up row ${rowBottomUp} inside copied content [${dstY}, ${dstY + h}]`);
    approxEqual(rowTopDown, spec.texH - rowBottomUp, 1e-9, `${point.label}: top-down row relation`);
    samples[point.label] = { col, rowBottomUp };
  }

  // Negative control: the pre-fix upload (literal placement rect y0 with the
  // bucket frame size) shifts every sample upward by padY texels and makes the
  // top-edge sample read the uncleared padding rows at ~contentH + padY.
  const legacyUniforms = {
    ...uniforms,
    u_backdropRect: [x0, y0, w, h],
    u_backdropFrameSize: [spec.texW, spec.texH],
  };
  for (const point of contentSamplePoints(w, h)) {
    const legacy = mirrorShaderBackdropUv(legacyUniforms, point.local);
    const legacyCol = legacy.u * spec.texW;
    const legacyRow = legacy.v * spec.texH;
    const expectedCol = legacy.page[0] - x0;
    const expectedRow = y1 - legacy.page[1];
    approxEqual(legacyCol, expectedCol, 1e-6, `${point.label}: legacy column still 1:1 (x had no 1- inversion)`);
    approxEqual(legacyRow - expectedRow, spec.padY, 1e-6,
      `${point.label}: legacy formula shifts the row upward by exactly bucket padY=${spec.padY}`);
    assert.ok(Math.abs(legacyRow - expectedRow) >= 1,
      `${point.label}: legacy formula violates 1:1 mapping by ${spec.padY} texels`);
    if (point.local[1] <= 0.5) {
      approxEqual(legacyRow, h + spec.padY - 0.5, 1e-9,
        `${point.label}: legacy top-edge sample lands around contentH + padY (padding rows)`);
      assert.ok(legacyRow > h, 'legacy top-edge sample reads rows above the copied content (stale padding)');
    }
    if (point.local[1] >= h - 0.5) {
      approxEqual(legacyRow, spec.padY + 0.5, 1e-9,
        `${point.label}: legacy bottom-edge sample reads content row padY instead of row 0`);
    }
  }
  return samples;
}

function assertBackdropUniforms(result, spec) {
  const { params, draw } = result;
  const [x0, y0, w, h] = spec.bounds;
  const y1 = y0 + h;
  assert.deepEqual(draw.uniforms.u_backdropFrameSize, [spec.texW, spec.texH],
    'u_backdropFrameSize is the bucket frame, not the placement rect');
  assert.deepEqual(draw.uniforms.u_backdropRect, [x0, y1 - spec.texH, w, h],
    'u_backdropRect.y is y1 - bucketH so the shader samples v = (y1 - page.y)/bucketH');
  assert.deepEqual(params.backdropRect, [x0, y0, w, h], 'params.backdropRect stays the true placement rect');
  assert.equal(params.backdropFrameWidth, spec.texW);
  assert.equal(params.backdropFrameHeight, spec.texH);
  assert.deepEqual(params.backdropSampleRect, [x0, y1 - spec.texH, w, h],
    'params.backdropSampleRect exposes the bucket-space rect origin used for UV mapping');
  assert.equal(draw.textures.u_backdrop, params.backdropTexture, 'backdrop sampler samples the snapshot texture');
  assert.equal(draw.uniforms.u_blendId, 1, 'multiply blend id uploaded');
}

test('M1433 group-layer fragment still uses the shared u_backdropRect / u_backdropFrameSize UV formula', () => {
  const frag = groupLayerShaderSources.fragment;
  assert.ok(frag.includes('vec2 backdropFrame = u_backdropFrameSize.x > 0.0 && u_backdropFrameSize.y > 0.0 ? u_backdropFrameSize : u_backdropRect.zw;'));
  assert.ok(frag.includes('vec2 buv = vec2((page.x - u_backdropRect.x) / backdropFrame.x, 1.0 - (page.y - u_backdropRect.y) / backdropFrame.y);'));
});

for (const spec of CASES) {
  test(`M1433 CSS blend backdrop (${spec.label}, bucket ${spec.texW}x${spec.texH}, padY=${spec.padY}): clears pooled bucket before copy and samples copied content 1:1`, () => {
    assert.deepEqual(bucketDims(spec.bounds[2], spec.bounds[3]), [spec.texW, spec.texH]);
    assert.equal(spec.texH - spec.bounds[3], spec.padY);
    assert.equal(spec.texW - spec.bounds[2], spec.padX);

    const result = runSnapshot({
      ...spec,
      prewarm: true,
      callerClearColor: [0.25, 0.5, 0.75, 1],
      callerScissor: true,
    });
    const { env, pool, params, staleLease, host } = result;
    // The backdrop lease reused the pre-warmed bucket slot (stale pixels).
    assert.ok(pool.getStats().reuseCount >= 1, 'snapshot reused the recycled bucket slot');
    if (staleLease) assert.equal(params.backdropTexture, staleLease.texture, 'backdrop texture is the recycled slot texture');
    assertBackdropUniforms(result, spec);

    assert.equal(env.state.copyHistory.length, 1, 'parent-FBO snapshot uses copyTexSubImage2D');
    const copy = env.state.copyHistory[0];
    const [x0, y0, w, h] = spec.bounds;
    const y1 = y0 + h;
    assert.equal(copy.texture, params.backdropTexture);
    assert.equal(copy.readFramebuffer, host.fb);
    assert.equal(copy.srcX, x0, 'copy source x in parent attachment window coords');
    assert.equal(copy.srcY, spec.frame[1] - y1, 'copy source y is the GL bottom window row of the page rect');
    assert.equal(copy.width, w);
    assert.equal(copy.height, h);
    assert.equal(copy.dstX, 0);
    assert.equal(copy.dstY, 0);

    const { targetFb } = assertBackdropClearedBeforeSnapshot(env, params, result.startDrawFb);
    assert.ok(targetFb, 'backdrop framebuffer resolved');

    assertUvContract(result, spec, 'copyTexSubImage2D', copy);

    // Caller GL state survives the clear helper.
    assert.deepEqual(env.state.clearColor, [0.25, 0.5, 0.75, 1], 'caller clearColor restored after endGroup');
    assert.equal(env.gl.isEnabled(GL.SCISSOR_TEST), true, 'caller SCISSOR_TEST restored after endGroup');
    assert.equal(env.state.framebuffers.draw, host.fb, 'host FBO restored after endGroup');
  });
}

test('M1433 CSS blend backdrop: blitFramebuffer fallback over the parent FBO produces the SAME UV mapping contract as copyTexSubImage2D', () => {
  for (const spec of CASES) {
    const copyResult = runSnapshot({ ...spec });
    const blitResult = runSnapshot({ ...spec, useBlit: true });
    assertBackdropUniforms(blitResult, spec);
    assert.deepEqual(blitResult.draw.uniforms.u_backdropRect, copyResult.draw.uniforms.u_backdropRect,
      `${spec.label}: blit path uploads the same u_backdropRect as copy path`);
    assert.deepEqual(blitResult.draw.uniforms.u_backdropFrameSize, copyResult.draw.uniforms.u_backdropFrameSize,
      `${spec.label}: blit path uploads the same u_backdropFrameSize as copy path`);

    const { env, params, host } = blitResult;
    assert.equal(env.state.copyHistory.length, 0, 'copyTexSubImage2D path skipped when unavailable');
    assert.equal(env.state.blitHistory.length, 1, 'blit fallback issued one blitFramebuffer');
    const blit = env.state.blitHistory[0];
    const [x0, y0, w, h] = spec.bounds;
    const y1 = y0 + h;
    assert.equal(blit.readFramebuffer, host.fb);
    assert.equal(framebufferForTexture(env, params.backdropTexture), blit.drawFramebuffer,
      'blit destination is the acquired backdrop FBO');
    assert.deepEqual(blit.dst, [0, 0, w, h], 'blit destination matches copy placement (0, 0, w, h)');
    assert.deepEqual(blit.src, [x0, spec.frame[1] - y1, x0 + w, spec.frame[1] - y0],
      'blit source window rect equals the copyTexSubImage2D source rect');
    assert.equal(blit.scissorTest, false, 'blit destination is unscissored');
    assert.equal(blit.writtenWidth, w);
    assert.equal(blit.writtenHeight, h);

    assertBackdropClearedBeforeSnapshot(env, params, blitResult.startDrawFb);
    const blitSamples = assertUvContract(blitResult, spec, 'blitFramebuffer', blit);
    const copyCopy = copyResult.env.state.copyHistory[0];
    const copySamples = assertUvContract(copyResult, spec, 'copyTexSubImage2D', copyCopy);
    assert.deepEqual(blitSamples, copySamples, `${spec.label}: copy and blit paths map every sample point to the same texel`);
  }
});

test('M1433 CSS blend backdrop: default-framebuffer blit fallback clears the bucket and keeps the same UV contract', () => {
  const spec = CASES[0];
  const result = runSnapshot({ ...spec, useBlit: true, defaultParent: true });
  const { env, params } = result;
  assertBackdropUniforms(result, spec);
  assert.equal(env.state.blitHistory.length, 1, 'default-FB snapshot via blitFramebuffer');
  const blit = env.state.blitHistory[0];
  const [x0, y0, w, h] = spec.bounds;
  const y1 = y0 + h;
  assert.equal(blit.readFramebuffer, null, 'blit reads the default framebuffer');
  assert.equal(framebufferForTexture(env, params.backdropTexture), blit.drawFramebuffer, 'blit writes the acquired backdrop FBO');
  assert.deepEqual(blit.dst, [0, 0, w, h]);
  assert.deepEqual(blit.src, [x0, spec.frame[1] - y1, x0 + w, spec.frame[1] - y0]);
  assert.equal(blit.scissorTest, false);
  assert.equal(env.state.framebuffers.draw, null, 'composite draws back to the default framebuffer');
  assertBackdropClearedBeforeSnapshot(env, params, result.startDrawFb);
  assertUvContract(result, spec, 'blitFramebuffer', blit);
});

test('M1433 CSS blend backdrop: nested blend snapshot from a bucket-padded parent layer FBO clears and maps 1:1', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 640 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: BUCKET });
  const host = makeHostTarget(env, 800, 640);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 640);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });

  const outer = comp.beginGroup({ opacity: 1, bounds: [0, 0, 200, 200] });
  assert.deepEqual([outer.width, outer.height], [224, 224], 'outer layer FBO is bucket-padded');
  const inner = comp.beginGroup({ opacity: 1, bounds: [190, 190, 40, 40], blendMode: 'multiply' });
  assert.deepEqual(inner.parentViewport, [0, -440, 800, 640]);
  assert.deepEqual(inner.parentAttachmentSize, [224, 224]);

  env.clearCalls();
  env.state.copyHistory.length = 0;
  const startDrawFb = env.state.framebuffers.draw;
  const innerParams = comp.endGroup(inner);
  const innerDraw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.deepEqual(env.errors, []);

  // Placement [190,190,40,40] clipped to the parent attachment page region
  // [0,200]x[0,200] -> backdropRect [190,190,34,10]; pool bucket 64x32 (padY=22).
  const spec = {
    label: 'nested 34x10 in 64x32',
    frame: [800, 640],
    bounds: [190, 190, 34, 10],
    texW: 64,
    texH: 32,
    padX: 30,
    padY: 22,
  };
  assert.deepEqual(innerParams.backdropRect, [190, 190, 34, 10], 'placement clipped to parent attachment');
  const innerResult = {
    env,
    pool,
    params: innerParams,
    draw: innerDraw,
    startDrawFb,
    parentViewport: inner.parentViewport,
  };
  assert.deepEqual(innerDraw.uniforms.u_backdropFrameSize, [64, 32]);
  assert.deepEqual(innerDraw.uniforms.u_backdropRect, [190, 200 - 32, 34, 10], 'y = y1 - bucketH = 168');
  assert.deepEqual(innerParams.backdropSampleRect, [190, 168, 34, 10]);
  assert.equal(env.state.copyHistory.length, 1);
  const copy = env.state.copyHistory[0];
  assert.equal(copy.readFramebuffer, outer.fboHandle.framebuffer, 'snapshot reads the parent layer FBO');
  assert.equal(copy.srcX, 190);
  assert.equal(copy.srcY, 0);
  assert.equal(copy.dstX, 0);
  assert.equal(copy.dstY, 0);
  assert.equal(copy.width, 34);
  assert.equal(copy.height, 10);
  assertBackdropClearedBeforeSnapshot(env, innerParams, startDrawFb);
  assertUvContract(innerResult, spec, 'copyTexSubImage2D', copy);

  comp.endGroup(outer);
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});

test('M1433 CSS blend backdrop: vertically exact buckets upload the literal placement y (no shift when padY=0)', () => {
  {
    // 64x64 content in a 64x64 bucket: no padding on either axis.
    const env = createMockGL({ defaultViewportWidth: 128, defaultViewportHeight: 128 });
    const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: BUCKET });
    const host = makeHostTarget(env, 128, 128);
    env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
    env.gl.viewport(0, 0, 128, 128);
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    const h = comp.beginGroup({ opacity: 1, bounds: [0, 0, 64, 64], blendMode: 'screen' });
    env.state.copyHistory.length = 0;
    const params = comp.endGroup(h);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.deepEqual(draw.uniforms.u_backdropFrameSize, [64, 64]);
    assert.deepEqual(draw.uniforms.u_backdropRect, [0, 0, 64, 64], 'padY=0 keeps the literal rect');
    assert.deepEqual(params.backdropSampleRect, [0, 0, 64, 64]);
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
  {
    // Horizontal-only padding: 100x32 content in a 128x32 bucket. x already spans
    // [0, contentW/texW]; y has no padding so it stays on y0.
    const env = createMockGL({ defaultViewportWidth: 160, defaultViewportHeight: 64 });
    const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: BUCKET });
    const host = makeHostTarget(env, 160, 64);
    env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
    env.gl.viewport(0, 0, 160, 64);
    const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
    const h = comp.beginGroup({ opacity: 1, bounds: [7, 5, 100, 32], blendMode: 'overlay' });
    env.state.copyHistory.length = 0;
    const params = comp.endGroup(h);
    const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
    assert.deepEqual(draw.uniforms.u_backdropFrameSize, [128, 32]);
    assert.deepEqual(draw.uniforms.u_backdropRect, [7, 5, 100, 32], 'no vertical padding keeps y0');
    const [x0, y0, w, hh] = [7, 5, 100, 32];
    const x1 = x0 + w;
    const y1 = y0 + hh;
    for (const point of contentSamplePoints(w, hh)) {
      const sample = mirrorShaderBackdropUv(draw.uniforms, point.local);
      approxEqual(sample.page[0], x0 + point.local[0], 1e-9);
      approxEqual(sample.page[1], y0 + point.local[1], 1e-9);
      approxEqual(sample.u * 128, sample.page[0] - x0, 1e-6, `${point.label}: 1:1 column`);
      approxEqual(sample.v * 32, y1 - sample.page[1], 1e-6, `${point.label}: 1:1 row`);
    }
    assert.equal(pool.getStats().inUse, 0);
    assert.deepEqual(env.errors, []);
  }
});

test('M1433 non-blend group composite path is unchanged: no backdrop snapshot, no backdrop uniforms', () => {
  const env = createMockGL({ defaultViewportWidth: 800, defaultViewportHeight: 600 });
  const pool = createFboPool({ gl: env.gl, maxWidth: 4096, maxHeight: 4096, bucketSize: BUCKET });
  const host = makeHostTarget(env, 800, 600);
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, host.fb);
  env.gl.viewport(0, 0, 800, 600);
  const comp = createLayerCompositor({ gl: env.gl, fboPool: pool });
  const h = comp.beginGroup({ opacity: 0.5, bounds: [10, 20, 40, 40] });
  env.clearCalls();
  env.state.copyHistory.length = 0;
  env.state.blitHistory.length = 0;
  const params = comp.endGroup(h);
  const draw = env.state.drawHistory[env.state.drawHistory.length - 1];
  assert.equal(env.state.copyHistory.length, 0);
  assert.equal(env.state.blitHistory.length, 0);
  assert.equal('u_backdropRect' in draw.uniforms, false);
  assert.equal('u_backdropFrameSize' in draw.uniforms, false);
  assert.equal(params.backdropRect, null);
  assert.equal(params.backdropSampleRect, null);
  assert.equal(env.callsTo('clear').length, 0, 'normal composite issues no backdrop clear');
  assert.equal(pool.getStats().inUse, 0);
  assert.deepEqual(env.errors, []);
});
