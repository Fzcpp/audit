// M279: glyph-atlas bake cost — equivalence with the pre-optimization bake and
// honest counting teeth (context setup once, no-op bakes free, in-batch dedupe,
// per-glyph measureText accounting unchanged). Also covers the R1/P1 fix: the lazy
// sub-upload path (non-headless mountIR) must actually reach texSubImage2D with the
// reused scratch canvas and restore the caller's active texture unit. Pure Node
// fake-DOM; the browser cold-font measureText cost itself is NOT re-measured here
// (see mission notes).
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ATLAS_CELL_H,
  ATLAS_CELL_W,
  ATLAS_FONT,
  ATLAS_FONT_SIZE,
  ATLAS_GLYPH_COUNT,
  ATLAS_RASTER_BASELINE,
  bakeGlyphsIntoAtlas,
  emptyGlyphAtlasBuildSegments,
  glyphCellOrigin,
  glyphSlotIndex,
} from '../../prototypes/mountir/text-atlas.mjs';
import { createMountIRPageApi } from '../../prototypes/mountir/mountir.mjs';
import { buildHudInstances } from '../../prototypes/mountir/presets.mjs';

// Fake 2D context recording every observable call; font-like state setters are counted
// so a regression to "configure on every bake" fails loudly. measureText width is a
// deterministic function of the character, independent of call order.
function makeRecordingCtx(widthFor) {
  const calls = { measureText: [], fillText: [] };
  const state = { fontSets: 0, fillStyleSets: 0, baselineSets: 0, alignSets: 0 };
  const ctx = {
    calls,
    state,
    _font: '',
    _fillStyle: '',
    _textBaseline: '',
    _textAlign: '',
    get font() { return this._font; },
    set font(v) { state.fontSets += 1; this._font = v; },
    get fillStyle() { return this._fillStyle; },
    set fillStyle(v) { state.fillStyleSets += 1; this._fillStyle = v; },
    get textBaseline() { return this._textBaseline; },
    set textBaseline(v) { state.baselineSets += 1; this._textBaseline = v; },
    get textAlign() { return this._textAlign; },
    set textAlign(v) { state.alignSets += 1; this._textAlign = v; },
    measureText(ch) {
      calls.measureText.push(ch);
      return { width: widthFor(ch) };
    },
    fillText(ch, x, y) {
      calls.fillText.push({ ch, x, y });
    },
  };
  return ctx;
}

function createMetrics(withBakedSlots = true) {
  const m = {
    advances: new Float64Array(ATLAS_GLYPH_COUNT),
    fontSize: ATLAS_FONT_SIZE,
    cellW: ATLAS_CELL_W,
    cellH: ATLAS_CELL_H,
    measureTextCallsAtBuild: 0,
    source: 'm279-test-recording-ctx',
  };
  if (withBakedSlots) m.bakedSlots = new Uint8Array(ATLAS_GLYPH_COUNT);
  return m;
}

const widthFor = (ch) => 7 + (ch.charCodeAt(0) % 5);

test('M279 bake equivalence: subset, order and split batches land byte-identical advances and fill positions to one full bake', () => {
  const codes = [...new Set('2:00A 9Zz/')].map((c) => c.charCodeAt(0));
  // One-shot bake
  const oneCtx = makeRecordingCtx(widthFor);
  const oneMetrics = createMetrics();
  const one = bakeGlyphsIntoAtlas(oneCtx, oneMetrics, codes);
  assert.equal(one.measureTextCalls, codes.length);
  // Split into three batches on the same metrics table
  const splitCtx = makeRecordingCtx(widthFor);
  const splitMetrics = createMetrics();
  const split = [];
  for (const part of [codes.slice(0, 3), codes.slice(3, 6), codes.slice(6)]) {
    split.push(bakeGlyphsIntoAtlas(splitCtx, splitMetrics, part));
  }
  assert.equal(split.reduce((n, r) => n + r.measureTextCalls, 0), codes.length, 'split batches measure each glyph once');
  assert.deepEqual([...splitMetrics.advances], [...oneMetrics.advances], 'advances identical across batch splits');
  assert.deepEqual(splitMetrics.bakedSlots, oneMetrics.bakedSlots, 'baked slots identical across batch splits');
  const oneFill = new Map(oneCtx.calls.fillText.map((c) => [c.ch, c]));
  assert.equal(splitCtx.calls.fillText.length, oneCtx.calls.fillText.length);
  for (const call of splitCtx.calls.fillText) {
    const ref = oneFill.get(call.ch);
    assert.ok(ref, `one-shot bake must contain '${call.ch}'`);
    assert.equal(call.x, ref.x, `fillText x for '${call.ch}' identical`);
    assert.equal(call.y, ref.y, `fillText y for '${call.ch}' identical`);
    const slot = glyphSlotIndex(call.ch.charCodeAt(0));
    const origin = glyphCellOrigin(slot);
    assert.equal(call.x, origin.x + ATLAS_CELL_W / 2);
    // M315: the bake uses the explicit integer raster baseline (53) that canvas 2D
    // snaps 52.8 to; pixels are unchanged on Chrome.
    assert.equal(call.y, origin.y + ATLAS_RASTER_BASELINE);
  }
  // Reversed order: same table, same fills (order-independent slots).
  const revCtx = makeRecordingCtx(widthFor);
  const revMetrics = createMetrics();
  bakeGlyphsIntoAtlas(revCtx, revMetrics, [...codes].reverse());
  assert.deepEqual([...revMetrics.advances], [...oneMetrics.advances], 'advances identical under reversed bake order');
  const revFill = new Map(revCtx.calls.fillText.map((c) => [c.ch, c]));
  for (const call of oneCtx.calls.fillText) {
    assert.equal(revFill.get(call.ch).x, call.x);
    assert.equal(revFill.get(call.ch).y, call.y);
  }
});

test('M279 context setup runs at most once per context and re-applies when the state was disturbed', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  bakeGlyphsIntoAtlas(ctx, m, [0x41]);
  assert.equal(ctx.state.fontSets, 1, 'first bake configures font once');
  bakeGlyphsIntoAtlas(ctx, m, [0x42, 0x43]);
  bakeGlyphsIntoAtlas(ctx, m, [0x44]);
  assert.equal(ctx.state.fontSets, 1, 'unchanged ctx state: font is not re-set on later bakes');
  assert.equal(ctx.font, ATLAS_FONT);
  // Disturb the context the way unrelated drawing would; next bake must re-configure,
  // otherwise advances/pixels would silently come from the wrong font.
  ctx.font = '12px sans-serif';
  ctx.fillStyle = '#000000';
  const before = ctx.state.fontSets;
  bakeGlyphsIntoAtlas(ctx, m, [0x45]);
  assert.equal(ctx.state.fontSets, before + 1, 'disturbed font state is re-configured exactly once');
  assert.equal(ctx.font, ATLAS_FONT);
  assert.equal(ctx.fillStyle, '#ffffff');
  bakeGlyphsIntoAtlas(ctx, m, [0x46]);
  assert.equal(ctx.state.fontSets, before + 1, 'state clean again: no further font sets');
  // A different context is configured independently.
  const other = makeRecordingCtx(widthFor);
  bakeGlyphsIntoAtlas(other, createMetrics(), [0x41]);
  assert.equal(other.state.fontSets, 1);
  assert.equal(other.font, ATLAS_FONT);
});

test('M279 no-op bake (all already baked / all out of range / empty input) touches no context state and measures nothing', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x42]);
  const snap = { ...ctx.state, measure: ctx.calls.measureText.length, fill: ctx.calls.fillText.length };
  const r1 = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x42, 0x41]);
  assert.equal(r1.measureTextCalls, 0);
  assert.deepEqual(r1.bakedSlots, []);
  const r2 = bakeGlyphsIntoAtlas(ctx, m, [0x00, 0x1f, 0x7f, 0x4e2d]);
  assert.equal(r2.measureTextCalls, 0);
  const r3 = bakeGlyphsIntoAtlas(ctx, m, []);
  assert.equal(r3.measureTextCalls, 0);
  assert.deepEqual({ ...ctx.state }, { fontSets: snap.fontSets, fillStyleSets: snap.fillStyleSets, baselineSets: snap.baselineSets, alignSets: snap.alignSets }, 'no-op bakes must not reset context state');
  assert.equal(ctx.calls.measureText.length, snap.measure, 'no measureText on no-op bakes');
  assert.equal(ctx.calls.fillText.length, snap.fill, 'no fillText on no-op bakes');
  assert.equal(m.measureTextCallsAtBuild, 2, 'build counter unchanged by no-op bakes');
  // No-op with a segments record: explicit zeros, no NaN/undefined.
  const seg = emptyGlyphAtlasBuildSegments();
  const r4 = bakeGlyphsIntoAtlas(ctx, m, [0x41], seg);
  assert.equal(r4.measureTextCalls, 0);
  assert.equal(seg.glyphCount, 0);
  assert.equal(seg.bakeMs, 0);
  assert.equal(seg.measureTextMs, 0);
  assert.equal(seg.fillTextMs, 0);
});

test('M279 in-batch repeats measure/fill exactly once — with and without a bakedSlots table', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  const r = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x41, 0x41, 0x42, 0x42, 0x20, 0x20]);
  assert.equal(r.measureTextCalls, 3, 'distinct glyphs measured once each');
  assert.equal(ctx.calls.measureText.length, 3);
  assert.equal(ctx.calls.fillText.length, 3, 'distinct glyphs filled once each (no overdraw)');
  assert.deepEqual([...r.bakedSlots].sort((a, b) => a - b), [0x20, 0x41, 0x42].map((c) => glyphSlotIndex(c)).sort((a, b) => a - b));
  assert.equal(m.measureTextCallsAtBuild, 3);
  // Pre-M262 metrics shape without bakedSlots: repeats must still not re-measure
  // (the in-batch seen set carries the accounting the table used to).
  const bareCtx = makeRecordingCtx(widthFor);
  const bare = createMetrics(false);
  const rb = bakeGlyphsIntoAtlas(bareCtx, bare, [0x41, 0x41, 0x42]);
  assert.equal(rb.measureTextCalls, 2, 'no bakedSlots table: repeats still measured once');
  assert.equal(bareCtx.calls.fillText.length, 2);
  assert.equal(bare.measureTextCallsAtBuild, 2);
  assert.equal(bare.advances[glyphSlotIndex(0x41)], widthFor('A'));
  assert.equal(bare.advances[glyphSlotIndex(0x42)], widthFor('B'));
});

test('M279 honest accounting: build counter accumulates only real measures; segments stay finite and hierarchical', () => {
  const ctx = makeRecordingCtx(widthFor);
  const m = createMetrics();
  const seg = emptyGlyphAtlasBuildSegments();
  const r = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x42, 0x20], seg);
  assert.equal(r.measureTextCalls, 3);
  assert.equal(m.measureTextCallsAtBuild, 3);
  assert.equal(seg.glyphCount, 3);
  for (const k of ['bakeMs', 'measureTextMs', 'fillTextMs']) {
    assert.ok(typeof seg[k] === 'number' && Number.isFinite(seg[k]) && seg[k] >= 0, `${k} finite >= 0 (got ${seg[k]})`);
  }
  assert.ok(seg.measureTextMs + seg.fillTextMs <= seg.bakeMs + 1, `measure+fill (${seg.measureTextMs + seg.fillTextMs}) <= bake (${seg.bakeMs}) + jitter`);
  assert.equal(r.bakeMs, seg.bakeMs);
  assert.equal(r.measureTextMs, seg.measureTextMs);
  assert.equal(r.fillTextMs, seg.fillTextMs);
  // Second bake: only the new glyph counts, counter is cumulative and truthful.
  const seg2 = emptyGlyphAtlasBuildSegments();
  const r2 = bakeGlyphsIntoAtlas(ctx, m, [0x41, 0x43], seg2);
  assert.equal(r2.measureTextCalls, 1);
  assert.equal(m.measureTextCallsAtBuild, 4);
  assert.equal(seg2.glyphCount, 1);
  // Without segmentsOut: no perfNow dependency — a throwing performance.now must not
  // break a plain bake (timers are measurement-only, never load-bearing).
  const origNow = performance.now.bind(performance);
  let nowCalls = 0;
  performance.now = () => { nowCalls += 1; throw new Error('perfNow disabled by M279 test'); };
  try {
    const m3 = createMetrics();
    const r3 = bakeGlyphsIntoAtlas(ctx, m3, [0x44]);
    assert.equal(r3.measureTextCalls, 1, 'bake without segments must not read the clock');
    assert.equal(r3.bakeMs, 0);
  } finally {
    performance.now = origNow;
  }
  assert.equal(nowCalls, 0, 'no performance.now() calls when no segments record is requested');
});

// ---------------------------------------------------------------------------
// R1/P1 regression: lazy glyph sub-upload through a NON-headless page API.
// Every pre-existing mountir-kernel test runs headless, where
// flushPendingGlyphUploads returns early and uploadGlyphCellsToRenderer never runs —
// the exact gap that let the block-scoped `scratch` ReferenceError (swallowed by
// catch, sub-upload silently never executed, GL stranded on TEXTURE1) stay green.
// The fake below is a recording WebGL2 context good enough for renderer.mjs boot
// (shader compile/link accepted, placeholder textures, VSYNC-free frame replay) plus
// a buttoned-down fake DOM whose 2D contexts record drawImage/clearRect per canvas.
// ---------------------------------------------------------------------------

const GL = {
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
};

function makeFakeGl() {
  const events = [];
  const calls = { texSubImage2D: [], texImage2D: [], activeTexture: [], bindTexture: [], pixelStorei: [] };
  let nextId = 1;
  let activeUnit = GL.TEXTURE0;
  const boundByUnit = new Map();
  const boundTextures = new Set();
  const gl = {
    ...GL,
    events,
    calls,
    // Test hooks: flip to make texSubImage2D throw mid-upload (failure-path restore).
    failOnTexSubImage2D: false,
    boundTextures,
    _setActiveUnit(unit) { activeUnit = unit; },
    _getActiveUnit() { return activeUnit; },
    activeTexture(unit) { events.push(`activeTexture:${unit}`); calls.activeTexture.push(unit); activeUnit = unit; },
    getParameter(pname) {
      if (pname === GL.ACTIVE_TEXTURE) return activeUnit;
      if (pname === GL.TEXTURE_BINDING_2D) return boundByUnit.get(activeUnit) || null;
      if (pname === GL.COMPILE_STATUS || pname === GL.LINK_STATUS) return true;
      if (pname === GL.VENDOR) return 'fake-vendor';
      if (pname === GL.RENDERER) return 'fake-renderer';
      if (pname === GL.VERSION) return 'WebGL 2.0 (fake)';
      if (pname === GL.SHADING_LANGUAGE_VERSION) return 'WebGL GLSL ES 3.00 (fake)';
      return 0;
    },
    bindTexture(target, tex) { events.push(`bindTexture:${tex && tex._label}`); calls.bindTexture.push(tex); boundByUnit.set(activeUnit, tex); if (tex) boundTextures.add(tex); },
    texImage2D(...args) { calls.texImage2D.push(args); events.push(`texImage2D:${args[args.length - 1] && args[args.length - 1]._label}`); },
    texSubImage2D(...args) {
      if (gl.failOnTexSubImage2D) throw new Error('fake texSubImage2D failure injected by M279 test');
      calls.texSubImage2D.push(args);
      events.push(`texSubImage2D:${args[2]},${args[3]}`);
    },
    pixelStorei(pname, value) { calls.pixelStorei.push([pname, value]); },
    viewport() {}, disable() {}, enable() {}, blendFuncSeparate() {}, colorMask() {},
    clearColor() {}, clear() {}, scissor() {},
    useProgram() {}, uniform1f() {}, uniform1i() {}, uniform2f() {}, uniform4f() {},
    createShader() { return { _label: `shader${nextId++}` }; },
    shaderSource() {}, compileShader() {}, getShaderParameter() { return true; }, getShaderInfoLog() { return ''; }, deleteShader() {},
    createProgram() { return { _label: `program${nextId++}` }; },
    attachShader() {}, linkProgram() {}, getProgramParameter() { return true; }, getProgramInfoLog() { return ''; },
    getUniformLocation(prog, name) { return { _label: `u:${name}` }; },
    createBuffer() { return { _label: `buffer${nextId++}` }; },
    bindBuffer() {}, bufferData() {}, bufferSubData() {},
    createVertexArray() { return { _label: `vao${nextId++}` }; },
    bindVertexArray() {}, enableVertexAttribArray() {}, vertexAttribPointer() {}, vertexAttribDivisor() {},
    createTexture() { return { _label: `texture${nextId++}` }; },
    texParameteri() {},
    bindFramebuffer() {}, createFramebuffer() { return { _label: `fbo${nextId++}` }; },
    framebufferTexture2D() {}, checkFramebufferStatus() { return GL.FRAMEBUFFER_COMPLETE; },
    createRenderbuffer() { return { _label: `rbo${nextId++}` }; },
    renderbufferStorage() {}, framebufferRenderbuffer() {},
    createQuery() { return { _label: `query${nextId++}` }; },
    beginQuery() {}, endQuery() {}, getQueryParameter() { return true; }, deleteQuery() {},
    finish() {}, drawArraysInstanced() {}, drawArrays() {},
    getExtension(name) { return null; },
    activeTextureWrites: calls.activeTexture,
  };
  gl.FRAMEBUFFER_COMPLETE = 0x8cd5;
  return gl;
}

function installFakeDomWithGl(gl) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    CanvasRenderingContext2D: globalThis.CanvasRenderingContext2D,
    probe: globalThis.__mountIRMeasureTextProbe,
  };
  class FakeCanvasRenderingContext2D {
    constructor(canvas) {
      this.canvas = canvas;
      this.font = '';
      this.fillStyle = '';
      this.textBaseline = '';
      this.textAlign = '';
      this.drawImageCalls = [];
      this.clearRectCalls = [];
    }
    measureText(ch) { return { width: 8 + (String(ch).charCodeAt(0) % 7) }; }
    fillText() {}
    clearRect(x, y, w, h) { this.clearRectCalls.push([x, y, w, h]); }
    drawImage(src, ...rest) { this.drawImageCalls.push({ src, rest }); }
  }
  const createdCanvases = [];
  const makeCanvas = (kind) => {
    const canvas = {
      width: 0, height: 0, style: {}, id: '', _label: kind ? `canvas-${kind}` : `canvas-${createdCanvases.length}`,
      _ctx2d: null,
      getContext(ctxKind) {
        if (ctxKind === '2d') {
          if (!this._ctx2d) this._ctx2d = new FakeCanvasRenderingContext2D(this);
          return this._ctx2d;
        }
        if (ctxKind === 'webgl2') return gl;
        return null;
      },
    };
    createdCanvases.push(canvas);
    return canvas;
  };
  globalThis.CanvasRenderingContext2D = FakeCanvasRenderingContext2D;
  globalThis.window = globalThis;
  globalThis.window.devicePixelRatio = 1;
  globalThis.document = {
    createElement(tag) { return tag === 'canvas' ? makeCanvas() : {}; },
    getElementById() { return null; },
    body: { appendChild() {} },
  };
  delete globalThis.__mountIRMeasureTextProbe;
  const restore = () => {
    if (prev.window === undefined) delete globalThis.window; else globalThis.window = prev.window;
    if (prev.document === undefined) delete globalThis.document; else globalThis.document = prev.document;
    if (prev.CanvasRenderingContext2D === undefined) delete globalThis.CanvasRenderingContext2D; else globalThis.CanvasRenderingContext2D = prev.CanvasRenderingContext2D;
    if (prev.probe === undefined) delete globalThis.__mountIRMeasureTextProbe; else globalThis.__mountIRMeasureTextProbe = prev.probe;
  };
  return { restore, makeCanvas, createdCanvases };
}

test('R1/P1 lazy glyph sub-upload: non-headless mount reaches texSubImage2D per new cell, clears pending, restores active texture', () => {
  const gl = makeFakeGl();
  const dom = installFakeDomWithGl(gl);
  try {
    const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: dom.makeCanvas('gl-main') });
    // The real WebGL2 renderer carries no `headless` flag (only the stub sets it true),
    // so "not headless" is `headless !== true` plus a live gl — the exact predicate
    // flushPendingGlyphUploads uses (`renderer.headless` truthy bails out).
    assert.equal(Boolean(page.renderer && page.renderer.gl), true, 'non-headless fake-GL renderer must back the page (else flushPendingGlyphUploads never runs)');
    assert.notEqual(page.renderer.headless, true);
    const res = page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    assert.equal(res.ok, true, 'HUD mount on fake GL must succeed');
    assert.notEqual(page.renderer.headless, true);
    // Initial mount uploads the whole atlas canvas via texImage2D exactly once (not sub-uploads).
    const texImgAfterMount = gl.calls.texImage2D.length;
    assert.equal(page.glyphAtlasState.pendingUploadSlots.length, 0, 'initial full upload clears pending slots');
    gl.calls.texSubImage2D.length = 0;
    gl.events.length = 0;
    // Drive the lazy path via ensureGlyphsForText (public harness entry to
    // bakeMissingGlyphsNow -> flushPendingGlyphUploads -> uploadGlyphCellsToRenderer):
    // '9' is not in the HUD subset {0,1,2,3,5,:}. This entry flushes without the
    // subsequent drawPlan write/renderFrame switching units again, so the finally-restore
    // is directly observable. Set the caller's active unit to TEXTURE0 first so the
    // expected restore target is unambiguous (whatever the previous frame left active).
    gl.activeTexture(GL.TEXTURE0);
    const slot9 = glyphSlotIndex('9'.charCodeAt(0));
    const before = page.measureTextProbe.count;
    const r1 = page.ensureGlyphsForText('9:59');
    assert.equal(r1.bakedNow, true);
    assert.equal(page.measureTextProbe.count - before, 1, "only missing '9' is measured");
    assert.deepEqual([...r1.bakedSlots], [slot9]);
    assert.equal(gl.calls.texSubImage2D.length, 1, 'exactly one texSubImage2D for the one new cell');
    const [target, level, x, y, format, type, source] = gl.calls.texSubImage2D[0];
    assert.equal(target, GL.TEXTURE_2D);
    assert.equal(level, 0);
    const origin9 = glyphCellOrigin(slot9);
    assert.equal(x, origin9.x);
    assert.equal(y, origin9.y);
    assert.equal(format, GL.RGBA);
    assert.equal(type, GL.UNSIGNED_BYTE);
    assert.ok(source && typeof source.getContext === 'function', 'sub-image source must be the scratch canvas (not undefined)');
    assert.equal(source.width, ATLAS_CELL_W);
    assert.equal(source.height, ATLAS_CELL_H);
    // Per-cell copy must have happened on the scratch ctx before the sub-upload.
    const sctx = source._ctx2d;
    assert.ok(sctx, 'scratch canvas must carry its own recording 2D ctx');
    assert.deepEqual(sctx.clearRectCalls[0], [0, 0, ATLAS_CELL_W, ATLAS_CELL_H]);
    assert.equal(sctx.drawImageCalls.length, 1, 'one cell copy from the atlas canvas');
    assert.equal(sctx.drawImageCalls[0].src, page.glyphAtlasState.canvas, 'cell copied out of the atlas canvas');
    assert.deepEqual(sctx.drawImageCalls[0].rest, [origin9.x, origin9.y, ATLAS_CELL_W, ATLAS_CELL_H, 0, 0, ATLAS_CELL_W, ATLAS_CELL_H]);
    // Pending queue cleared and caller's active unit restored (success path): the flush
    // switched to TEXTURE1 for the sub-upload and the finally block restored TEXTURE0.
    assert.deepEqual(page.glyphAtlasState.pendingUploadSlots, [], 'pendingUploadSlots cleared after successful flush');
    assert.equal(gl._getActiveUnit(), GL.TEXTURE0, 'active texture restored to the pre-upload unit (TEXTURE0)');
    assert.equal(gl.calls.activeTexture.at(-1), GL.TEXTURE0);
    assert.equal(gl.calls.texSubImage2D.length, 1);
    // A second lazy glyph reuses the SAME scratch canvas (M279 allocation saving): still one
    // created scratch canvas, canvas element count unchanged after the first lazy bake.
    const scratchCountAfterFirst = dom.createdCanvases.filter((c) => c.width === ATLAS_CELL_W && c.height === ATLAS_CELL_H).length;
    assert.equal(scratchCountAfterFirst, 1, 'exactly one reused scratch canvas');
    const totalCanvasesAfterFirst = dom.createdCanvases.length;
    const slot7 = glyphSlotIndex('7'.charCodeAt(0));
    const r2 = page.ensureGlyphsForText('7:07');
    assert.equal(r2.bakedNow, true);
    assert.deepEqual([...r2.bakedSlots], [slot7]);
    const afterSecond = gl.calls.texSubImage2D;
    assert.equal(afterSecond.length, 2, 'second lazy bake adds exactly one more texSubImage2D');
    assert.equal(afterSecond[1][6], source, 'second sub-upload reuses the same scratch canvas object');
    assert.equal(dom.createdCanvases.length, totalCanvasesAfterFirst, 'no new canvas allocated on the second lazy bake');
    assert.deepEqual(page.glyphAtlasState.pendingUploadSlots, []);
    void texImgAfterMount;
  } finally {
    dom.restore();
  }
});

test('R1/P1 lazy glyph sub-upload failure path: texSubImage2D throw still restores active texture and keeps cells pending', () => {
  const gl = makeFakeGl();
  const dom = installFakeDomWithGl(gl);
  try {
    const page = createMountIRPageApi({ kernelMode: 'prototype', canvas: dom.makeCanvas('gl-fail') });
    assert.notEqual(page.renderer.headless, true);
    assert.equal(Boolean(page.renderer && page.renderer.gl), true);
    page.mountIR({ preset: 'hud' }, buildHudInstances({ handCount: 5 }));
    gl.activeTexture(GL.TEXTURE0);
    gl.failOnTexSubImage2D = true;
    const slot8 = glyphSlotIndex('8'.charCodeAt(0));
    const r = page.ensureGlyphsForText('8:58');
    assert.equal(r.bakedNow, true, 'glyph still bakes CPU-side; only the GPU sub-upload fails');
    assert.deepEqual([...r.bakedSlots], [slot8]);
    assert.deepEqual(page.glyphAtlasState.pendingUploadSlots, [slot8], 'failed flush must NOT clear pending slots (cells retry on the next flush)');
    assert.equal(gl._getActiveUnit(), GL.TEXTURE0, 'active texture restored even when texSubImage2D throws (finally)');
    assert.equal(gl.calls.activeTexture.at(-1), GL.TEXTURE0, 'last activeTexture call is the restore, not TEXTURE1');
    // Recovery: GL healthy again, a no-new-glyph bake retries the pending flush (M262-R2 path).
    gl.failOnTexSubImage2D = false;
    gl.calls.texSubImage2D.length = 0;
    const r2 = page.ensureGlyphsForText('8:58');
    assert.equal(r2.bakedNow, false, 'no new glyph to bake on retry');
    assert.equal(gl.calls.texSubImage2D.length, 1, 'pending cell retries on the next flush');
    assert.deepEqual(page.glyphAtlasState.pendingUploadSlots, [], 'pending cleared after the successful retry');
    assert.equal(gl._getActiveUnit(), GL.TEXTURE0);
  } finally {
    dom.restore();
  }
});

test('M279 source teeth: bake never reads pixels back and never batch-measures (per-glyph measureText is the disclosed contract)', () => {
  // Source-level guards mirroring the M270 discipline for neighbouring invariants:
  // the bake path must not gain a getImageData readback, and must keep the one
  // measureText per baked glyph that the M262 accounting (and every disclosure
  // field) is built on.
  const url = new URL('../../prototypes/mountir/text-atlas.mjs', import.meta.url);
  return import('node:fs').then(({ readFileSync }) => {
    const src = readFileSync(url, 'utf8').replace(/\r\n?/g, '\n');
    assert.ok(!/\.getImageData\s*\(/.test(src), 'text-atlas.mjs must contain no .getImageData( call');
    const measureCalls = (src.match(/ctx\.measureText\s*\(/g) || []).length;
    assert.equal(measureCalls, 1, 'exactly one ctx.measureText call site (per baked glyph); batch measuring would break advance honesty');
    // M318: the helper is defined once, called once by the guarded 48px bake and
    // once at the single guarded native-page bake call site (modal per page bake).
    assert.equal((src.match(/configureAtlasContext\s*\(/g) || []).length, 3, 'configureAtlasContext defined once and called from the two guarded bake paths');
  });
});
