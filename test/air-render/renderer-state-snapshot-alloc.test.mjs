// M738: _snapshotContextState allocation reduction must keep the exact raw
// getParameter read order, return deep-equal snapshots for unchanged state,
// and reflect external GL mutations immediately.
import test from "node:test";
import assert from "node:assert/strict";
import { WebGL2InstancedRenderer } from "../../src/air-render/renderer.mjs";

function makeMockGL({ withIsEnabled = true } = {}) {
  const st = {
    0x84e0: 0x84c0, 0x8b8d: null, 0x85b5: null, 0x8894: null, 0x8895: null,
    0x0ba2: [0, 0, 800, 600], 0x0c23: [true, true, true, true], 0x0c22: [0, 0, 0, 1], 0x0c10: [0, 0, 800, 600],
    0x8ca6: null, 0x8ca8: null,
    0x80c9: 1, 0x80c8: 0, 0x80cb: 1, 0x80ca: 0, 0x8009: 0x8006, 0x883d: 0x8006, 0x8005: [0, 0, 0, 0],
    0x0b72: true, 0x0b74: 0x0201, 0x0b45: 0x0405, 0x0b46: 0x0901,
  };
  const caps = { 0x0be2: true, 0x0b71: false, 0x0b44: false, 0x0c11: false, 0x0b90: false };
  const texByUnit = { 0x84c0: { id: "t0" }, 0x84c1: { id: "t1" }, 0x84c2: { id: "t2" } };
  const paramLog = [];
  const counts = { getParameter: 0, isEnabled: 0, activeTexture: 0 };
  const resetCounts = () => { counts.getParameter = 0; counts.isEnabled = 0; counts.activeTexture = 0; };
  const gl = {
    TEXTURE0: 0x84c0, TEXTURE_2D: 0x0de1, TEXTURE_BINDING_2D: 0x8069, ACTIVE_TEXTURE: 0x84e0, CURRENT_PROGRAM: 0x8b8d,
    VERTEX_ARRAY_BINDING: 0x85b5, ARRAY_BUFFER_BINDING: 0x8894, ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
    ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893, VIEWPORT: 0x0ba2, COLOR_WRITEMASK: 0x0c23, COLOR_CLEAR_VALUE: 0x0c22,
    SCISSOR_BOX: 0x0c10, SCISSOR_TEST: 0x0c11, FRAMEBUFFER_BINDING: 0x8ca6, DRAW_FRAMEBUFFER_BINDING: 0x8ca9, READ_FRAMEBUFFER_BINDING: 0x8ca8,
    DRAW_FRAMEBUFFER: 0x8ca9, READ_FRAMEBUFFER: 0x8ca8, FRAMEBUFFER: 0x8d40,
    BLEND_SRC_RGB: 0x80c9, BLEND_DST_RGB: 0x80c8, BLEND_SRC_ALPHA: 0x80cb, BLEND_DST_ALPHA: 0x80ca,
    BLEND_EQUATION_RGB: 0x8009, BLEND_EQUATION_ALPHA: 0x883d, BLEND_COLOR: 0x8005, DEPTH_WRITEMASK: 0x0b72, DEPTH_FUNC: 0x0b74,
    CULL_FACE_MODE: 0x0b45, FRONT_FACE: 0x0b46, BLEND: 0x0be2, DEPTH_TEST: 0x0b71, CULL_FACE: 0x0b44, STENCIL_TEST: 0x0b90,
    ONE: 1, ZERO: 0, SRC_ALPHA: 0x0302, ONE_MINUS_SRC_ALPHA: 0x0303, FUNC_ADD: 0x8006,
    getParameter(p) {
      counts.getParameter++;
      paramLog.push(p);
      if (p === 0x8069) return texByUnit[st[0x84e0]] || null;
      const v = st[p];
      return Array.isArray(v) ? v.slice() : (v === undefined ? null : v);
    },
    enable(e) { caps[e] = true; },
    disable(e) { caps[e] = false; },
    activeTexture(e) { counts.activeTexture++; st[0x84e0] = e; },
    bindTexture(t, tex) { texByUnit[st[0x84e0]] = tex; },
    useProgram(p) { st[0x8b8d] = p; },
    bindVertexArray(v) { st[0x85b5] = v; },
    bindBuffer(target, b) { if (target === 0x8893) st[0x8895] = b; else st[0x8894] = b; },
    bindFramebuffer(target, f) { if (target === 0x8ca8) st[0x8ca8] = f; else if (target === 0x8ca9) st[0x8ca6] = f; else { st[0x8ca6] = f; st[0x8ca8] = f; } },
    viewport(x, y, w, h) { st[0x0ba2] = [x, y, w, h]; },
    scissor(x, y, w, h) { st[0x0c10] = [x, y, w, h]; },
    colorMask(r, g, b, a) { st[0x0c23] = [r, g, b, a]; },
    clearColor(r, g, b, a) { st[0x0c22] = [r, g, b, a]; },
    blendFuncSeparate(a, b, c, d) { st[0x80c9] = a; st[0x80c8] = b; st[0x80cb] = c; st[0x80ca] = d; },
    blendEquationSeparate(a, b) { st[0x8009] = a; st[0x883d] = b; },
    blendColor(r, g, b, a) { st[0x8005] = [r, g, b, a]; },
  };
  if (withIsEnabled) gl.isEnabled = (e) => { counts.isEnabled++; return Boolean(caps[e]); };
  return { gl, st, caps, texByUnit, counts, paramLog, resetCounts };
}

function snap(gl) { return WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl }); }
function stripSeq(s) { const { _seq, ...rest } = s; return rest; }

test("M738 consecutive snapshots deep-equal on state fields and read the same getParameter sequence", () => {
  const m = makeMockGL();
  const first = snap(m.gl);
  assert.equal(first.valid, true);
  m.resetCounts();
  m.paramLog.length = 0;
  const second = snap(m.gl);
  const third = snap(m.gl);
  assert.deepEqual(stripSeq(second), stripSeq(first), "unchanged GL state yields deep-equal snapshots");
  assert.deepEqual(stripSeq(third), stripSeq(second));
  assert.equal(m.paramLog.length, m.counts.getParameter);
  // Warm tracked reads: COLOR_WRITEMASK is the only raw tracked quad read;
  // the rest of the raw queries are the untracked optional context params.
  const expectedWarmParams = [
    m.gl.COLOR_WRITEMASK, m.gl.COLOR_CLEAR_VALUE,
    m.gl.ARRAY_BUFFER_BINDING, m.gl.ELEMENT_ARRAY_BUFFER_BINDING,
    m.gl.BLEND_COLOR, m.gl.DEPTH_WRITEMASK, m.gl.DEPTH_FUNC, m.gl.CULL_FACE_MODE, m.gl.FRONT_FACE,
    m.gl.FRAMEBUFFER_BINDING, m.gl.READ_FRAMEBUFFER_BINDING, m.gl.DRAW_FRAMEBUFFER_BINDING,
  ];
  const perSnap = m.paramLog.length / 2;
  assert.equal(perSnap, expectedWarmParams.length, "warm snapshot issues exactly 12 raw getParameter calls");
  assert.deepEqual(m.paramLog.slice(0, perSnap), m.paramLog.slice(perSnap), "both warm snapshots issue the identical getParameter sequence");
  assert.deepEqual([...new Set(m.paramLog.slice(0, perSnap))].sort((a, b) => a - b), [...expectedWarmParams].sort((a, b) => a - b));
  assert.equal(m.counts.activeTexture, 0, "warm snapshot does not switch activeTexture units");
  assert.equal(m.counts.isEnabled, 0, "warm snapshot reads tracked caps without isEnabled");
});

test("M738 external GL mutations are visible in the very next snapshot", () => {
  const m = makeMockGL();
  const before = snap(m.gl);
  const p2 = { id: "prog2" };
  const fbo = { id: "fbo7" };
  const t9 = { id: "tex9" };
  m.gl.useProgram(p2);
  m.gl.bindFramebuffer(m.gl.FRAMEBUFFER, fbo);
  m.gl.activeTexture(0x84c1);
  m.gl.bindTexture(m.gl.TEXTURE_2D, t9);
  m.gl.viewport(11, 22, 333, 444);
  m.gl.scissor(5, 6, 70, 80);
  m.gl.colorMask(false, true, false, true);
  m.gl.clearColor(0.1, 0.2, 0.3, 0.4);
  m.gl.enable(m.gl.STENCIL_TEST);
  m.gl.blendFuncSeparate(m.gl.ONE, m.gl.ZERO, m.gl.SRC_ALPHA, m.gl.ONE_MINUS_SRC_ALPHA);
  m.resetCounts();
  m.paramLog.length = 0;
  const after = snap(m.gl);
  assert.equal(after.program, p2, "program reflects external useProgram");
  assert.equal(after.framebuffer, fbo, "framebuffer reflects external bindFramebuffer");
  assert.equal(after.activeTexture, 0x84c1, "activeTexture reflects external activeTexture");
  assert.equal(after.textures[1], t9, "unit1 binding reflects external bindTexture");
  assert.deepEqual(after.viewport, [11, 22, 333, 444], "viewport reflects external viewport");
  assert.deepEqual(after.scissorBox, [5, 6, 70, 80], "scissorBox reflects external scissor");
  assert.deepEqual(after.colorMask, [false, true, false, true], "colorMask reflects external colorMask");
  assert.deepEqual(after.clearColor, [0.1, 0.2, 0.3, 0.4], "clearColor reflects external clearColor");
  assert.equal(after.caps.STENCIL_TEST, true, "caps reflect external enable");
  assert.equal(after.blendSrc, m.gl.ONE);
  assert.equal(after.blendDst, m.gl.ZERO);
  assert.equal(after.blendSrcAlpha, m.gl.SRC_ALPHA);
  assert.equal(after.blendDstAlpha, m.gl.ONE_MINUS_SRC_ALPHA);
  assert.notDeepEqual(stripSeq(after), stripSeq(before), "mutated snapshot differs from the pre-mutation one");
  assert.equal(m.paramLog.length, 12, "mutated snapshot keeps the same 12 raw getParameter calls");
  assert.equal(m.paramLog[0], m.gl.COLOR_WRITEMASK, "COLOR_WRITEMASK stays the first raw query after activeTexture");
  // The pre-mutation snapshot was not aliased by the later one.
  assert.deepEqual(before.viewport, [0, 0, 800, 600]);
  assert.deepEqual(before.scissorBox, [0, 0, 800, 600]);
  assert.equal(before.textures[1].id, "t1");
});

test("M738 snapshot without isEnabled shares one frozen empty caps record and keeps the single TEXTURE_BINDING_2D query", () => {
  const m = makeMockGL({ withIsEnabled: false });
  delete m.gl.activeTexture;
  m.resetCounts();
  m.paramLog.length = 0;
  const first = snap(m.gl);
  m.resetCounts();
  m.paramLog.length = 0;
  const second = snap(m.gl);
  const third = snap(m.gl);
  assert.equal(first.valid, true);
  assert.deepEqual(stripSeq(first), stripSeq(second));
  assert.deepEqual(stripSeq(third), stripSeq(second));
  assert.deepEqual(first.caps, {}, "caps stay an empty record when isEnabled is absent");
  assert.ok(Object.isFrozen(first.caps), "absent-isEnabled caps record is frozen");
  assert.equal(first.caps, second.caps, "both snapshots share the module-level frozen empty caps record");
  assert.equal(second.caps, third.caps, "later snapshots share the same frozen empty caps record");
  assert.equal(m.paramLog.filter((p) => p === m.gl.TEXTURE_BINDING_2D).length, 2, "exactly one TEXTURE_BINDING_2D query per warm snapshot");
  assert.equal(m.paramLog[0], m.gl.TEXTURE_BINDING_2D, "TEXTURE_BINDING_2D stays the first raw query when activeTexture is absent");
  assert.equal(m.paramLog.length, 26, "warm snapshot without activeTexture adds the single TEXTURE_BINDING_2D query to the 12 warm raw reads");
  assert.equal(m.counts.isEnabled, 0);
  assert.deepEqual(first.textures, { 0: m.texByUnit[0x84c0], 1: m.texByUnit[0x84c0], 2: m.texByUnit[0x84c0] });
});
