import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer, WebGL2InstancedRenderer } from '../../src/air-render/renderer.mjs';
import { ensureGradientTableGLTexture, ensureClipTableGLTexture } from '../../src/air-render/batch.mjs';
import {
  isFullyTrackedContext,
  readTrackedPixelStorei,
} from '../../src/air-composite/gl-state-tracker.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const EXTRA_ENUMS = Object.freeze({
  COLOR_CLEAR_VALUE: 0x0c22,
  BLEND_COLOR: 0x8005,
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  FRAMEBUFFER_BINDING: 0x8ca6,
  READ_FRAMEBUFFER_BINDING: 0x8ca8,
  DRAW_FRAMEBUFFER_BINDING: 0x8ca9,
  FRAMEBUFFER: 0x8d40,
  READ_FRAMEBUFFER: 0x8ca8,
  DRAW_FRAMEBUFFER: 0x8ca9,
  ELEMENT_ARRAY_BUFFER_BINDING: 0x8895,
  RENDERBUFFER: 0x8d41,
  RENDERBUFFER_BINDING: 0x8ca7,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
  LEQUAL: 0x0203,
  LESS: 0x0201,
  GREATER: 0x0204,
  BACK: 0x0405,
  FRONT: 0x0404,
  CCW: 0x0901,
  CW: 0x0900,
});

const UNPACK_PNAMES = Object.freeze([
  EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL,
  EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
  EXTRA_ENUMS.UNPACK_ROW_LENGTH,
  EXTRA_ENUMS.UNPACK_SKIP_ROWS,
  EXTRA_ENUMS.UNPACK_SKIP_PIXELS,
  EXTRA_ENUMS.UNPACK_ALIGNMENT,
]);

const PINNED_UNPACK = Object.freeze({
  [EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
  [EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  [EXTRA_ENUMS.UNPACK_ROW_LENGTH]: 0,
  [EXTRA_ENUMS.UNPACK_SKIP_ROWS]: 0,
  [EXTRA_ENUMS.UNPACK_SKIP_PIXELS]: 0,
  [EXTRA_ENUMS.UNPACK_ALIGNMENT]: 4,
});

const FOREIGN_UNPACK = Object.freeze({
  [EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [EXTRA_ENUMS.UNPACK_ROW_LENGTH]: 140,
  [EXTRA_ENUMS.UNPACK_SKIP_ROWS]: 3,
  [EXTRA_ENUMS.UNPACK_SKIP_PIXELS]: 2,
  [EXTRA_ENUMS.UNPACK_ALIGNMENT]: 1,
});

const PINNED_QUERY_ORDER = Object.freeze(UNPACK_PNAMES);

function createFullMockGL() {
  const base = createMockGL2();
  const gl = Object.assign(base, EXTRA_ENUMS);
  const s = gl.state;
  s.clearColor = [0.2, 0.3, 0.4, 1];
  s.blendColor = [0, 0, 0, 0];
  s.depthMask = true;
  s.depthFunc = EXTRA_ENUMS.LESS;
  s.cullFaceMode = EXTRA_ENUMS.BACK;
  s.frontFace = EXTRA_ENUMS.CCW;
  s.framebuffer = { kind: 'fbo', id: 'main-fb' };
  s.readFramebuffer = s.framebuffer;
  s.drawFramebuffer = s.framebuffer;
  s.blendFunc = [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, 1, 1];
  s.viewport = [0, 0, 800, 600];
  s.scissor = [10, 20, 300, 200];
  s.renderbuffer = null;
  const pixelStore = {
    [EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
    [EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
    [EXTRA_ENUMS.UNPACK_ROW_LENGTH]: 64,
    [EXTRA_ENUMS.UNPACK_SKIP_ROWS]: 0,
    [EXTRA_ENUMS.UNPACK_SKIP_PIXELS]: 0,
    [EXTRA_ENUMS.UNPACK_ALIGNMENT]: 2,
  };

  const counts = {
    getParameter: 0,
    isEnabled: 0,
    byPname: new Map(),
    paramLog: [],
    reset() {
      this.getParameter = 0;
      this.isEnabled = 0;
      this.byPname.clear();
      this.paramLog.length = 0;
    },
  };

  gl.getParameter = (pname) => {
    counts.getParameter += 1;
    counts.byPname.set(pname, (counts.byPname.get(pname) || 0) + 1);
    counts.paramLog.push(pname);
    switch (pname) {
      case gl.VERTEX_ARRAY_BINDING: return s.boundVao;
      case gl.ARRAY_BUFFER_BINDING: return s.arrayBuffer;
      case gl.ELEMENT_ARRAY_BUFFER_BINDING: {
        const rec = s.boundVao ? s.vaos.get(s.boundVao) : null;
        return rec ? rec.elementBuffer : null;
      }
      case gl.ACTIVE_TEXTURE: return s.activeTextureUnit;
      case gl.TEXTURE_BINDING_2D: {
        const unit = s.textureUnits.get(s.activeTextureUnit);
        return unit ? (unit[gl.TEXTURE_2D] || null) : null;
      }
      case gl.CURRENT_PROGRAM: return s.currentProgram;
      case gl.VIEWPORT: return s.viewport.slice();
      case gl.SCISSOR_BOX: return s.scissor.slice();
      case gl.COLOR_WRITEMASK: return s.colorMask.slice();
      case gl.COLOR_CLEAR_VALUE: return s.clearColor.slice();
      case gl.BLEND_COLOR: return s.blendColor.slice();
      case gl.BLEND_SRC_RGB: return s.blendFunc ? s.blendFunc[0] : gl.ONE;
      case gl.BLEND_DST_RGB: return s.blendFunc ? s.blendFunc[1] : gl.ZERO;
      case gl.BLEND_SRC_ALPHA: return s.blendFunc ? s.blendFunc[2] : gl.ONE;
      case gl.BLEND_DST_ALPHA: return s.blendFunc ? s.blendFunc[3] : gl.ZERO;
      case gl.BLEND_EQUATION_RGB: return s.blendEquation;
      case gl.BLEND_EQUATION_ALPHA: return s.blendEquationAlpha;
      case gl.DEPTH_WRITEMASK: return s.depthMask;
      case gl.DEPTH_FUNC: return s.depthFunc;
      case gl.CULL_FACE_MODE: return s.cullFaceMode;
      case gl.FRONT_FACE: return s.frontFace;
      case gl.FRAMEBUFFER_BINDING:
      case gl.DRAW_FRAMEBUFFER_BINDING:
        return s.drawFramebuffer;
      case gl.READ_FRAMEBUFFER_BINDING:
        return s.readFramebuffer;
      case gl.RENDERBUFFER_BINDING: return s.renderbuffer;
      case gl.MAX_TEXTURE_SIZE: return 8192;
      default:
        if (Object.prototype.hasOwnProperty.call(pixelStore, pname)) return pixelStore[pname];
        return undefined;
    }
  };
  gl.isEnabled = (cap) => {
    counts.isEnabled += 1;
    return s.enabledCaps.has(cap);
  };

  gl.pixelStorei = (pname, value) => {
    if (pname === EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL || pname === EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL) {
      pixelStore[pname] = Boolean(value);
    } else {
      pixelStore[pname] = Number(value);
    }
  };
  gl.depthMask = (v) => { s.depthMask = Boolean(v); };
  gl.depthFunc = (fn) => { s.depthFunc = fn; };
  gl.cullFace = (mode) => { s.cullFaceMode = mode; };
  gl.frontFace = (mode) => { s.frontFace = mode; };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  gl.clearColor = (r, g, b, a) => { s.clearColor = [r, g, b, a]; };
  gl.colorMask = (r, g, b, a) => { s.colorMask = [Boolean(r), Boolean(g), Boolean(b), Boolean(a)]; };
  gl.bindFramebuffer = (target, fb) => {
    const bound = fb || null;
    if (target === gl.FRAMEBUFFER) {
      s.drawFramebuffer = bound;
      s.readFramebuffer = bound;
    } else if (target === gl.DRAW_FRAMEBUFFER) {
      s.drawFramebuffer = bound;
    } else if (target === gl.READ_FRAMEBUFFER) {
      s.readFramebuffer = bound;
    }
  };
  gl.deleteFramebuffer = (fb) => {
    if (!fb) return;
    if (s.drawFramebuffer === fb) s.drawFramebuffer = null;
    if (s.readFramebuffer === fb) s.readFramebuffer = null;
  };
  gl.bindRenderbuffer = (target, rb) => {
    if (target === gl.RENDERBUFFER) s.renderbuffer = rb || null;
  };
  gl.deleteRenderbuffer = (rb) => {
    if (s.renderbuffer === rb) s.renderbuffer = null;
  };
  gl.deleteVertexArray = (vao) => {
    s.vaos.delete(vao);
    if (s.boundVao === vao) s.boundVao = null;
  };
  s.enabledCaps.add(gl.BLEND);
  return { gl, s, pixelStore, counts };
}

function legacyBareSnapshotQuerySequence(gl) {
  return [
    gl.COLOR_WRITEMASK,
    gl.COLOR_CLEAR_VALUE,
    gl.ARRAY_BUFFER_BINDING,
    gl.ELEMENT_ARRAY_BUFFER_BINDING,
    gl.BLEND_COLOR,
    gl.DEPTH_WRITEMASK,
    gl.DEPTH_FUNC,
    gl.CULL_FACE_MODE,
    gl.FRONT_FACE,
    gl.FRAMEBUFFER_BINDING,
    gl.READ_FRAMEBUFFER_BINDING,
    gl.DRAW_FRAMEBUFFER_BINDING,
  ];
}

function snapshotView(snap) {
  const { _seq, ...rest } = snap;
  void _seq;
  return {
    ...rest,
    viewport: snap.viewport ? Array.from(snap.viewport) : null,
    scissorBox: snap.scissorBox ? Array.from(snap.scissorBox) : null,
    colorMask: snap.colorMask ? Array.from(snap.colorMask) : null,
    clearColor: snap.clearColor ? Array.from(snap.clearColor) : null,
    blendColor: snap.blendColor ? Array.from(snap.blendColor) : null,
    textures: { ...snap.textures },
    caps: { ...snap.caps },
  };
}

function gradTableData(seed) {
  return { data: new Float32Array([seed, 0, 0, 1, 0, 1, 0, 1]), width: 2, height: 1, version: seed };
}

function clipTableData(seed) {
  const width = 9;
  const data = new Float32Array(width * 4);
  data[0] = seed;
  return { data, width, height: 1, version: seed };
}

test('bare (untracked or partially managed) mock keeps exact legacy getParameter counts and order for snapshot and pin', () => {
  // 1) Minimal bare mock (lacks depthMask/deleteFramebuffer/bindRenderbuffer surface).
  const minimal = createMockGL2();
  assert.equal(isFullyTrackedContext(minimal), false);
  assert.deepEqual(minimal.getParameter(minimal.COLOR_WRITEMASK), [true, true, true, true]);

  // 2) Bare mock with a missing managed setter (deleteRenderbuffer absent): guard stays false and no wrapping occurs.
  const bareOmitFb = createFullMockGL();
  bareOmitFb.gl.deleteRenderbuffer = undefined;
  bareOmitFb.counts.reset();
  assert.equal(isFullyTrackedContext(bareOmitFb.gl), false);
  assert.equal(bareOmitFb.counts.getParameter, 0, 'guard false without touching getParameter');

  // Use this untracked bare context for snapshot exact-count/order and pin count/order checks.
  const bare = bareOmitFb;
  const snapFn = () => WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl: bare.gl });
  const first = snapFn();
  assert.ok(first && first.valid);
  assert.equal(isFullyTrackedContext(bare.gl), false);

  bare.counts.reset();
  const expectedSeq = legacyBareSnapshotQuerySequence(bare.gl);
  const second = snapFn();
  const third = snapFn();
  assert.equal(bare.counts.getParameter, 2 * expectedSeq.length, 'bare snapshot issues exact legacy 12 getParameter calls each');
  assert.deepEqual(bare.counts.paramLog, [...expectedSeq, ...expectedSeq], 'bare getParameter sequence and order match legacy exactly');
  assert.deepEqual(snapshotView(second), snapshotView(first), 'bare snapshot values unchanged');
  assert.deepEqual(snapshotView(third), snapshotView(first));

  // Pin/table path on bare full-method mock: exact legacy 8 getParameter per upload in legacy order.
  const gradState = {};
  ensureGradientTableGLTexture(bare.gl, gradTableData(1), gradState); // warm allocation
  bare.counts.reset();
  ensureGradientTableGLTexture(bare.gl, gradTableData(2), gradState); // content-changed upload
  assert.equal(bare.counts.getParameter, 8, 'bare table upload queries exactly 8 params');
  assert.deepEqual(
    bare.counts.paramLog,
    [bare.gl.ACTIVE_TEXTURE, bare.gl.TEXTURE_BINDING_2D, ...PINNED_QUERY_ORDER],
    'bare table upload query order is ACTIVE_TEXTURE, TEXTURE_BINDING_2D, then six UNPACK params',
  );
  assert.deepEqual({ ...bare.pixelStore }, {
    [EXTRA_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
    [EXTRA_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
    [EXTRA_ENUMS.UNPACK_ROW_LENGTH]: 64,
    [EXTRA_ENUMS.UNPACK_SKIP_ROWS]: 0,
    [EXTRA_ENUMS.UNPACK_SKIP_PIXELS]: 0,
    [EXTRA_ENUMS.UNPACK_ALIGNMENT]: 2,
  }, 'bare pin restored the initial caller UNPACK state');
});

test('fully managed context: repeated snapshots and table pins cut getParameter drastically with identical results and exact restore', () => {
  const bareEnv = createFullMockGL();
  bareEnv.gl.deleteRenderbuffer = undefined; // partial bare surface -> guard false -> bare legacy branch

  const managedEnv = createFullMockGL();
  // Ensure the two contexts start from identical GL state and run identical operations.
  const gradBareState = {};
  const gradManagedState = {};
  const clipBareState = {};
  const clipManagedState = {};

  ensureGradientTableGLTexture(bareEnv.gl, gradTableData(1), gradBareState);
  ensureGradientTableGLTexture(managedEnv.gl, gradTableData(1), gradManagedState);
  ensureClipTableGLTexture(bareEnv.gl, clipTableData(1), clipBareState);
  ensureClipTableGLTexture(managedEnv.gl, clipTableData(1), clipManagedState);

  assert.equal(isFullyTrackedContext(managedEnv.gl), true, 'managed mock passes fully-tracked identity guard');
  assert.equal(isFullyTrackedContext(bareEnv.gl), false, 'host getParameter wrapper keeps guard false');

  const bareSnapFn = () => WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl: bareEnv.gl });
  const managedSnapFn = () => WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl: managedEnv.gl });

  // Warm both.
  bareSnapFn();
  managedSnapFn();
  bareEnv.counts.reset();
  managedEnv.counts.reset();

  const frames = 20;
  const managedSnapshots = [];
  const bareSnapshots = [];
  for (let f = 1; f <= frames; f += 1) {
    bareSnapshots.push(bareSnapFn());
    managedSnapshots.push(managedSnapFn());
    // External caller writes through the wrapped setters (Three / host style).
    managedEnv.gl.pixelStorei(managedEnv.gl.UNPACK_FLIP_Y_WEBGL, f % 2 === 1);
    managedEnv.gl.pixelStorei(managedEnv.gl.UNPACK_ROW_LENGTH, f * 3);
    managedEnv.gl.depthMask(f % 2 === 0);
    managedEnv.gl.depthFunc(f % 2 === 0 ? managedEnv.gl.LEQUAL : managedEnv.gl.GREATER);
    managedEnv.gl.cullFace(f % 2 === 0 ? managedEnv.gl.BACK : managedEnv.gl.FRONT);
    managedEnv.gl.frontFace(f % 2 === 0 ? managedEnv.gl.CCW : managedEnv.gl.CW);
    managedEnv.gl.clearColor(0.1 * (f % 5), 0.2, 0.3, 1);
    managedEnv.gl.colorMask(true, f % 2 === 0, false, true);
    managedEnv.gl.blendColor(0.1, 0.2, 0.3, f / 100);

    // Mirror the exact same writes on bare context (unwrapped original setters).
    bareEnv.gl.pixelStorei(bareEnv.gl.UNPACK_FLIP_Y_WEBGL, f % 2 === 1);
    bareEnv.gl.pixelStorei(bareEnv.gl.UNPACK_ROW_LENGTH, f * 3);
    bareEnv.gl.depthMask(f % 2 === 0);
    bareEnv.gl.depthFunc(f % 2 === 0 ? bareEnv.gl.LEQUAL : bareEnv.gl.GREATER);
    bareEnv.gl.cullFace(f % 2 === 0 ? bareEnv.gl.BACK : bareEnv.gl.FRONT);
    bareEnv.gl.frontFace(f % 2 === 0 ? bareEnv.gl.CCW : bareEnv.gl.CW);
    bareEnv.gl.clearColor(0.1 * (f % 5), 0.2, 0.3, 1);
    bareEnv.gl.colorMask(true, f % 2 === 0, false, true);
    bareEnv.gl.blendColor(0.1, 0.2, 0.3, f / 100);

    bareSnapshots.push(bareSnapFn());
    managedSnapshots.push(managedSnapFn());
    assert.deepEqual(
      snapshotView(managedSnapshots[managedSnapshots.length - 1]),
      snapshotView(bareSnapshots[bareSnapshots.length - 1]),
      `frame ${f}: managed cached snapshot equals bare live snapshot field-for-field`,
    );

    ensureGradientTableGLTexture(bareEnv.gl, gradTableData(100 + f), gradBareState);
    ensureGradientTableGLTexture(managedEnv.gl, gradTableData(100 + f), gradManagedState);
    ensureClipTableGLTexture(bareEnv.gl, clipTableData(200 + f), clipBareState);
    ensureClipTableGLTexture(managedEnv.gl, clipTableData(200 + f), clipManagedState);

    assert.deepEqual(managedEnv.pixelStore, bareEnv.pixelStore, `frame ${f}: UNPACK state identical after pin+restore`);
    assert.equal(managedEnv.s.activeTextureUnit, bareEnv.s.activeTextureUnit, `frame ${f}: ACTIVE_TEXTURE restored identically`);
    assert.deepEqual(
      Object.fromEntries(Array.from(managedEnv.s.textureUnits, ([k, v]) => [k, v[managedEnv.gl.TEXTURE_2D]])),
      Object.fromEntries(Array.from(bareEnv.s.textureUnits, ([k, v]) => [k, v[managedEnv.gl.TEXTURE_2D]])),
      `frame ${f}: texture bindings across units match bare reference`,
    );
  }

  const bareQueries = bareEnv.counts.getParameter;
  const managedQueries = managedEnv.counts.getParameter;
  assert.ok(bareEnv.counts.byPname.get(bareEnv.gl.UNPACK_FLIP_Y_WEBGL) > 0, 'sanity: bare context really polled UNPACK_FLIP_Y_WEBGL');

  assert.ok(bareQueries > 400, `bare mock still polls heavily (${bareQueries} queries)`);
  assert.ok(managedQueries * 8 < bareQueries, `managed mock queries (${managedQueries}) are >8x fewer than bare (${bareQueries})`);

  for (const pname of [
    managedEnv.gl.UNPACK_FLIP_Y_WEBGL,
    managedEnv.gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL,
    managedEnv.gl.UNPACK_ROW_LENGTH,
    managedEnv.gl.UNPACK_SKIP_ROWS,
    managedEnv.gl.UNPACK_SKIP_PIXELS,
    managedEnv.gl.UNPACK_ALIGNMENT,
    managedEnv.gl.COLOR_CLEAR_VALUE,
    managedEnv.gl.COLOR_WRITEMASK,
    managedEnv.gl.BLEND_COLOR,
    managedEnv.gl.DEPTH_WRITEMASK,
    managedEnv.gl.DEPTH_FUNC,
    managedEnv.gl.CULL_FACE_MODE,
    managedEnv.gl.FRONT_FACE,
    managedEnv.gl.FRAMEBUFFER_BINDING,
    managedEnv.gl.ACTIVE_TEXTURE,
  ]) {
    assert.equal(managedEnv.counts.byPname.get(pname) || 0, 0, `hotspot pname ${pname} has zero steady-state getParameter on managed mock`);
  }
  console.log(JSON.stringify({
    windowValid: false,
    metric: 'mock-driver-getParameter-counts-over-20-frames',
    bareGetParameter: bareQueries,
    managedGetParameter: managedQueries,
  }));
});

test('pinTableUnpackState on fully managed context pins only foreign params, observes pinned tuple during upload, and restores exact caller state (including nested throws)', () => {
  const env = createFullMockGL();
  const { gl, pixelStore } = env;
  ensureGradientTableGLTexture(gl, gradTableData(1), {}); // install tracker
  assert.equal(isFullyTrackedContext(gl), true);

  for (const [pname, value] of Object.entries(FOREIGN_UNPACK)) {
    gl.pixelStorei(Number(pname), value);
  }
  const foreignBefore = { ...pixelStore };
  assert.deepEqual(readTrackedPixelStoreiSnapshot(gl), foreignBefore);

  const gradState = {};
  const table = gradTableData(2);
  const origTexSub = gl.texSubImage2D;
  const observedDuringUpload = [];
  let nestedRan = false;
  gl.texSubImage2D = (...args) => {
    observedDuringUpload.push({ ...pixelStore });
    if (!nestedRan) {
      nestedRan = true;
      ensureClipTableGLTexture(gl, clipTableData(7), {});
      assert.deepEqual(pixelStore, PINNED_UNPACK, 'outer UNPACK pin still held after nested upload completed');
    }
    return origTexSub(...args);
  };
  const result = ensureGradientTableGLTexture(gl, table, gradState);
  assert.equal(result.uploaded, true);
  assert.ok(observedDuringUpload.length >= 1, 'upload ran through texSubImage2D hook');
  assert.deepEqual(observedDuringUpload[0], PINNED_UNPACK, 'upload sees exact pinned tight-unpack tuple');
  assert.deepEqual({ ...pixelStore }, foreignBefore, 'caller UNPACK state restored exactly after nested upload');

  // Throw inside texSubImage2D still restores caller UNPACK state.
  gl.texSubImage2D = () => { throw new Error('synthetic upload failure'); };
  assert.throws(() => ensureGradientTableGLTexture(gl, gradTableData(3), gradState), /synthetic upload failure/);
  assert.deepEqual({ ...pixelStore }, foreignBefore, 'caller UNPACK state restored after throwing upload');
});

function readTrackedPixelStoreiSnapshot(gl) {
  const out = {};
  for (const pname of UNPACK_PNAMES) out[pname] = readTrackedPixelStorei(gl, pname);
  return out;
}

test('identity guard fallback: replacing a wrapped setter mid-run reverts snapshot/pin to raw getParameter with unchanged values', () => {
  const env = createFullMockGL();
  const { gl } = env;
  WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl });
  assert.equal(isFullyTrackedContext(gl), true);

  const snapFn = () => WebGL2InstancedRenderer.prototype._snapshotContextState.call({ gl });
  env.counts.reset();
  const warmManaged = snapFn();
  assert.equal(env.counts.getParameter, 2, 'fully managed warm snapshot only queries ARRAY_BUFFER_BINDING and ELEMENT_ARRAY_BUFFER_BINDING');

  const rawPixelStorei = gl.pixelStorei;
  gl.pixelStorei = (pname, value) => rawPixelStorei(pname, value);
  assert.equal(isFullyTrackedContext(gl), false);

  env.counts.reset();
  const fallbackSnap = snapFn();
  assert.equal(env.counts.getParameter, 12, 'guard false restores exact legacy 12 raw queries');
  assert.deepEqual(snapshotView(fallbackSnap), snapshotView(warmManaged), 'fallback snapshot values remain correct');

  const beforeUnpack = { ...env.pixelStore };
  const gradState = {};
  env.counts.reset();
  ensureGradientTableGLTexture(gl, gradTableData(11), gradState);
  assert.ok(env.counts.getParameter >= 8, 'guard false uses raw pin queries too');
  assert.deepEqual({ ...env.pixelStore }, beforeUnpack, 'fallback pin+restore still restores exact caller UNPACK values');
});

test('end-to-end WebGL2InstancedRenderer beginFrame/drawPlan/endFrame on fully managed context restores exact foreign GL state', () => {
  const env = createFullMockGL();
  const { gl, s } = env;
  const r = createWebGL2Renderer({ gl, width: 800, height: 600, dpr: 1 });

  // Seed distinctive foreign state through wrapped GL setters (like Three.js).
  const fboForeign = { kind: 'fbo', id: 'foreign-fbo' };
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboForeign);
  gl.useProgram(r.program);
  gl.activeTexture(gl.TEXTURE0 + 3);
  const foreignTex3 = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, foreignTex3);
  const texForeign1 = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + 1);
  gl.bindTexture(gl.TEXTURE_2D, texForeign1);
  gl.activeTexture(gl.TEXTURE0 + 3);
  gl.depthMask(false);
  gl.depthFunc(gl.GREATER);
  gl.cullFace(gl.FRONT);
  gl.frontFace(gl.CW);
  gl.colorMask(false, true, false, true);
  gl.blendColor(0.11, 0.22, 0.33, 0.44);
  gl.clearColor(0.15, 0.25, 0.35, 0.95);
  gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ZERO);
  gl.viewport(3, 7, 640, 360);
  gl.scissor(4, 9, 220, 180);
  gl.enable(gl.SCISSOR_TEST);
  gl.disable(gl.BLEND);
  for (const [pname, value] of Object.entries(FOREIGN_UNPACK)) {
    gl.pixelStorei(Number(pname), value);
  }

  assert.equal(isFullyTrackedContext(gl), true);

  const capture = () => ({
    drawFb: gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING),
    readFb: gl.getParameter(gl.READ_FRAMEBUFFER_BINDING),
    activeTexture: gl.getParameter(gl.ACTIVE_TEXTURE),
    unit0: (s.textureUnits.get(gl.TEXTURE0) || {})[gl.TEXTURE_2D] || null,
    unit1: (s.textureUnits.get(gl.TEXTURE0 + 1) || {})[gl.TEXTURE_2D] || null,
    unit3: (s.textureUnits.get(gl.TEXTURE0 + 3) || {})[gl.TEXTURE_2D] || null,
    program: gl.getParameter(gl.CURRENT_PROGRAM),
    vao: gl.getParameter(gl.VERTEX_ARRAY_BINDING),
    depthMask: gl.getParameter(gl.DEPTH_WRITEMASK),
    depthFunc: gl.getParameter(gl.DEPTH_FUNC),
    cullFaceMode: gl.getParameter(gl.CULL_FACE_MODE),
    frontFace: gl.getParameter(gl.FRONT_FACE),
    colorMask: Array.from(gl.getParameter(gl.COLOR_WRITEMASK)),
    blendColor: Array.from(gl.getParameter(gl.BLEND_COLOR)),
    clearColor: Array.from(gl.getParameter(gl.COLOR_CLEAR_VALUE)),
    blendSrc: gl.getParameter(gl.BLEND_SRC_RGB),
    blendDst: gl.getParameter(gl.BLEND_DST_RGB),
    viewport: Array.from(gl.getParameter(gl.VIEWPORT)),
    scissor: Array.from(gl.getParameter(gl.SCISSOR_BOX)),
    blendEnabled: gl.isEnabled(gl.BLEND),
    scissorEnabled: gl.isEnabled(gl.SCISSOR_TEST),
    unpack: { ...env.pixelStore },
  });

  const before = capture();
  env.counts.reset();

  r.beginFrame({ clear: true });
  // Simulate external Three state mutation mid-frame too, plus AIR table uploads.
  gl.depthMask(true);
  gl.clearColor(1, 0, 0, 1);
  ensureGradientTableGLTexture(gl, gradTableData(42), {});
  ensureClipTableGLTexture(gl, clipTableData(43), {});
  const stats = r.drawPlan({
    instances: new Float32Array(176 / 4),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  });
  r.endFrame();

  const after = capture();
  assert.deepEqual(after, before, 'endFrame restores every foreign GL state field exactly on fully managed context');
  assert.equal(typeof stats.drawCalls, 'number');
});
