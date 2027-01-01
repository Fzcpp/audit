import test from "node:test";
import assert from "node:assert/strict";
import { WebGL2InstancedRenderer } from "../../src/air-render/renderer.mjs";

function makeMockGL() {
  const st = {
    0x84e0: 0x84c0, 0x8b8d: null, 0x85b5: null, 0x8894: null, 0x8895: null,
    0x0ba2: [0, 0, 800, 600], 0x0c23: [true, true, true, true], 0x0c22: [0, 0, 0, 1], 0x0c10: [0, 0, 800, 600],
    0x8ca6: null, 0x8ca8: null,
    0x80c9: 1, 0x80c8: 0, 0x80cb: 1, 0x80ca: 0, 0x8009: 0x8006, 0x883d: 0x8006, 0x8005: [0, 0, 0, 0],
    0x0b72: true, 0x0b74: 0x0201, 0x0b45: 0x0405, 0x0b46: 0x0901
  };
  const caps = { 0x0be2: true, 0x0b71: false, 0x0b44: false, 0x0c11: false, 0x0b90: false };
  const texByUnit = { 0x84c0: { id: "t0" }, 0x84c1: { id: "t1" }, 0x84c2: { id: "t2" } };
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
      if (p === 0x8069) return texByUnit[st[0x84e0]] || null;
      const v = st[p];
      return Array.isArray(v) ? v.slice() : (v === undefined ? null : v);
    },
    isEnabled(e) { counts.isEnabled++; return Boolean(caps[e]); },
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
    blendFunc(s, d) { st[0x80c9] = s; st[0x80c8] = d; st[0x80cb] = s; st[0x80ca] = d; },
    blendFuncSeparate(a, b, c, d) { st[0x80c9] = a; st[0x80c8] = b; st[0x80cb] = c; st[0x80ca] = d; },
    blendEquation(e) { st[0x8009] = e; st[0x883d] = e; },
    blendEquationSeparate(a, b) { st[0x8009] = a; st[0x883d] = b; },
    blendColor(r, g, b, a) { st[0x8005] = [r, g, b, a]; },
    pixelStorei() {}
  };
  return { gl, st, caps, texByUnit, counts, resetCounts };
}

function snap(gl) { return WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl }); }

test("M449 _snapshotContextState reads tracked GL mirror with minimal getParameter and zero activeTexture scans", () => {
  const m = makeMockGL();
  const first = snap(m.gl);
  assert.equal(first.valid, true);
  const second = snap(m.gl);
  assert.equal(second.valid, true);
  m.resetCounts();
  const snaps = [snap(m.gl), snap(m.gl), snap(m.gl)];
  for (const s of snaps) { assert.equal(s.valid, true); assert.ok(s.viewport && s.viewport.length === 4); }
  const avgGet = m.counts.getParameter / 3;
  assert.equal(m.counts.activeTexture, 0, "warm tracked snapshots must not switch activeTexture units");
  assert.equal(m.counts.isEnabled, 0, "warm tracked snapshots must not call isEnabled");
  assert.ok(avgGet <= 13, "expected <=13 getParameter per snapshot from untracked fields only, got " + avgGet);
  const p2 = { id: "prog2" };
  const t9 = { id: "tex9" };
  m.gl.useProgram(p2);
  m.gl.activeTexture(0x84c1);
  m.gl.bindTexture(m.gl.TEXTURE_2D, t9);
  m.gl.enable(m.gl.STENCIL_TEST);
  m.gl.blendFunc(m.gl.ONE, m.gl.ZERO);
  m.gl.viewport(11, 22, 333, 444);
  const after = snap(m.gl);
  assert.equal(after.program, p2, "program reflects external useProgram");
  assert.equal(after.textures[1], t9, "unit1 binding reflects external bindTexture on unit1");
  assert.equal(after.activeTexture, 0x84c1, "activeTexture reflects external activeTexture");
  assert.equal(after.caps.STENCIL_TEST, true, "caps reflect external enable");
  assert.equal(after.blendSrc, m.gl.ONE);
  assert.equal(after.blendDst, m.gl.ZERO);
  assert.deepEqual(after.viewport, [11, 22, 333, 444]);
});
