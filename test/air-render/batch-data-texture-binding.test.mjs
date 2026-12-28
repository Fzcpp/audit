// M1462: batch data texture bind-once discipline.
//
// Pure Node, recording mock WebGL2 only (no browser). Models ACTIVE_TEXTURE,
// per-unit TEXTURE_BINDING_2D, deleted textures, UNPACK_* pixel store and
// texSubImage2D row contents, and audits unit 1 (grad) / unit 2 (clip) at
// every drawArraysInstanced call.
//
// Covers:
//  - >=5 batches sharing grad/clip tables: bind count per table <= actual
//    table changes + 1 per pass, with every draw sampling the live table;
//  - pass-scoped bind-once binder (beginTableDrawPass / bindDrawTableTextures):
//    external unit disturbance or atlas upload on unit 0 between/in passes
//    never leaves a stale table binding before a draw;
//  - upload helpers restore external FLIP_Y / UNPACK_PREMULTIPLY_ALPHA_WEBGL
//    and the rest of the UNPACK tuple after upload, and issue zero GL calls
//    for an already-uploaded table;
//  - capacity growth (clip 16->32 rows, gradient width growth) and texSubImage2D
//    failure retry paths never bind a deleted handle and end on the live table;
//  - upload helpers only switch activeTexture when needed and skip redundant
//    bindTexture/restore traffic.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ClipShapeTableBuilder,
  GradientTableBuilder,
  beginTableDrawPass,
  bindDrawTableTextures,
  bindTableDrawTexture,
  endTableDrawPass,
  ensureClipTableGLTexture,
  ensureGradientTableGLTexture,
  getTableDrawBindings,
  invalidateTableDrawBindings,
  writeRenderInstance,
} from '../../src/air-render/batch.mjs';
import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import {
  CLIP_SHAPE_KIND,
  TEXTURE_UNIT_CLIP,
  TEXTURE_UNIT_GRAD,
  TEXTURE_UNIT_MAIN,
} from '../../src/air-render/shaders.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
} from '../../src/air-contracts/instance-layout.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const GL_ENUMS = Object.freeze({
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

const DEFAULT_PIXEL_STORE = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: false,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: false,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 0,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 0,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 0,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 4,
});

// Three.js-style leftover shared-context pixel store: a multi-row clip table
// uploaded with these values would be vertically flipped and row-skewed.
const DIRTY_PIXEL_STORE = Object.freeze({
  [GL_ENUMS.UNPACK_FLIP_Y_WEBGL]: true,
  [GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL]: true,
  [GL_ENUMS.UNPACK_ROW_LENGTH]: 140,
  [GL_ENUMS.UNPACK_SKIP_ROWS]: 1,
  [GL_ENUMS.UNPACK_SKIP_PIXELS]: 2,
  [GL_ENUMS.UNPACK_ALIGNMENT]: 8,
});

function poly(x, y, w, h) {
  return { type: 'polygon', fillRule: 'nonzero', points: [[x, y], [x + w, y], [x + w, y + h], [x, y + h]] };
}

function makeGradBuilder() {
  const builder = new GradientTableBuilder();
  builder.addStops([
    { offset: 0, color: [1, 0, 0, 1] },
    { offset: 1, color: [0, 0, 1, 1] },
  ]);
  return builder;
}

function createRecordingGL(initialPixelStore = {}) {
  const gl = createMockGL2();
  Object.assign(gl, GL_ENUMS);

  const pixelStore = { ...DEFAULT_PIXEL_STORE, ...initialPixelStore };
  const deletedTextures = new Set();
  const deletedBindings = [];
  const bindLog = [];
  const activeLog = [];
  const uploads = [];
  const drawLog = [];
  let failTexSubImageCount = 0;

  const orig = {
    activeTexture: gl.activeTexture,
    bindTexture: gl.bindTexture,
    deleteTexture: gl.deleteTexture,
    texSubImage2D: gl.texSubImage2D,
    pixelStorei: gl.pixelStorei,
    getParameter: gl.getParameter,
    drawArraysInstanced: gl.drawArraysInstanced,
    drawArrays: gl.drawArrays,
  };

  const activeUnit = () => gl.state.activeTextureUnit - gl.TEXTURE0;
  const unitBinding = (unit) => {
    const map = gl.state.textureUnits.get(gl.TEXTURE0 + unit);
    return map ? (map[gl.TEXTURE_2D] || null) : null;
  };

  gl.pixelStorei = (pname, value) => {
    pixelStore[pname] = value;
    return orig.pixelStorei(pname, value);
  };

  gl.getParameter = (pname) => {
    if (Object.prototype.hasOwnProperty.call(pixelStore, pname)) return pixelStore[pname];
    return orig.getParameter(pname);
  };

  gl.activeTexture = (unit) => {
    activeLog.push({ from: activeUnit(), unit: unit - gl.TEXTURE0 });
    return orig.activeTexture(unit);
  };

  gl.bindTexture = (target, texture) => {
    const unit = activeUnit();
    const tex = texture || null;
    bindLog.push({ unit, target, texture: tex });
    if (tex && deletedTextures.has(tex)) deletedBindings.push({ unit, texture: tex });
    return orig.bindTexture(target, texture);
  };

  gl.deleteTexture = (texture) => {
    if (texture) {
      deletedTextures.add(texture);
      for (const map of gl.state.textureUnits.values()) {
        if (map && map[gl.TEXTURE_2D] === texture) map[gl.TEXTURE_2D] = null;
      }
    }
    return orig.deleteTexture(texture);
  };

  gl.texSubImage2D = (...args) => {
    const [, , xoffset, yoffset, width, height] = args;
    const pixels = args[args.length - 1];
    const tex = unitBinding(activeUnit());
    const upload = {
      tex,
      width,
      height,
      xoffset,
      yoffset,
      flipY: pixelStore[GL_ENUMS.UNPACK_FLIP_Y_WEBGL] === true,
      premultiply: pixelStore[GL_ENUMS.UNPACK_PREMULTIPLY_ALPHA_WEBGL] === true,
      rowLength: Number(pixelStore[GL_ENUMS.UNPACK_ROW_LENGTH]) || 0,
      skipRows: Number(pixelStore[GL_ENUMS.UNPACK_SKIP_ROWS]) || 0,
      skipPixels: Number(pixelStore[GL_ENUMS.UNPACK_SKIP_PIXELS]) || 0,
      alignment: Number(pixelStore[GL_ENUMS.UNPACK_ALIGNMENT]) || 4,
      threw: false,
    };
    uploads.push(upload);
    if (failTexSubImageCount > 0) {
      failTexSubImageCount -= 1;
      upload.threw = true;
      throw new Error('simulated table upload failure');
    }
    if (tex && pixels && pixels.BYTES_PER_ELEMENT === 4 && pixels.length > 0) {
      const texWidth = Math.max(1, Number(tex.width) || width);
      const texHeight = Math.max(1, Number(tex.height) || height);
      const rowFloats = texWidth * 4;
      if (!tex.texRows) tex.texRows = [];
      while (tex.texRows.length < texHeight) tex.texRows.push(new Float32Array(rowFloats));
      const src = pixels instanceof Float32Array
        ? pixels
        : new Float32Array(pixels.buffer, pixels.byteOffset, pixels.length);
      const rowStride = Math.max(upload.rowLength > 0 ? upload.rowLength : width, width) * 4;
      for (let r = 0; r < height; r += 1) {
        const srcRow = upload.skipRows + r;
        const dstRow = yoffset + (upload.flipY ? (height - 1 - r) : r);
        if (dstRow < 0 || dstRow >= tex.texRows.length) continue;
        const row = tex.texRows[dstRow];
        const srcBase = srcRow * rowStride + upload.skipPixels * 4;
        for (let k = 0; k < width * 4 && k < row.length; k += 1) {
          const v = src[srcBase + k];
          row[k] = typeof v === 'number' && Number.isFinite(v) ? v : 0;
        }
      }
    }
    return orig.texSubImage2D(...args);
  };

  const recordDraw = (kind, args) => {
    // Stencil clip mask passes use drawArrays (not instanced); the drawLog audits
    // instance draws only.
    if (kind !== 'drawArraysInstanced') return;
    const grad = unitBinding(TEXTURE_UNIT_GRAD);
    const clip = unitBinding(TEXTURE_UNIT_CLIP);
    drawLog.push({
      kind,
      args,
      activeUnit: activeUnit(),
      main: unitBinding(TEXTURE_UNIT_MAIN),
      grad,
      clip,
      gradDeleted: grad ? deletedTextures.has(grad) : false,
      clipDeleted: clip ? deletedTextures.has(clip) : false,
    });
  };

  gl.drawArraysInstanced = (...args) => {
    recordDraw('drawArraysInstanced', args);
    return orig.drawArraysInstanced(...args);
  };

  gl.drawArrays = (...args) => {
    recordDraw('drawArrays', args);
    return orig.drawArrays(...args);
  };

  return {
    gl,
    pixelStore,
    deletedTextures,
    deletedBindings,
    bindLog,
    activeLog,
    uploads,
    drawLog,
    unitBinding,
    activeUnit,
    bindCount: (unit) => bindLog.filter((b) => b.unit === unit && b.target === gl.TEXTURE_2D).length,
    bindsOf: (unit, texture) => bindLog.filter((b) => b.unit === unit && b.target === gl.TEXTURE_2D && b.texture === texture).length,
    activeCount: (unit) => activeLog.filter((a) => a.unit === unit).length,
    uploadsOf: (texture) => uploads.filter((u) => u.tex === texture),
    failTexSubImage: (count = 1) => { failTexSubImageCount = count; },
    setPixelStore: (pname, value) => { pixelStore[pname] = value; },
    snapshotPixelStore: () => ({ ...pixelStore }),
    resetLog: () => {
      bindLog.length = 0;
      activeLog.length = 0;
      uploads.length = 0;
      drawLog.length = 0;
      deletedBindings.length = 0;
      gl.clearCallLog();
    },
  };
}

function unitBinding(gl, unit) {
  const map = gl.state.textureUnits.get(gl.TEXTURE0 + unit);
  return map ? (map[gl.TEXTURE_2D] || null) : null;
}

function assertPinnedUpload(upload, label) {
  assert.equal(upload.flipY, false, `${label}: UNPACK_FLIP_Y_WEBGL pinned false at upload`);
  assert.equal(upload.premultiply, false, `${label}: UNPACK_PREMULTIPLY_ALPHA_WEBGL pinned false`);
  assert.equal(upload.rowLength, 0, `${label}: UNPACK_ROW_LENGTH pinned 0`);
  assert.equal(upload.skipRows, 0, `${label}: UNPACK_SKIP_ROWS pinned 0`);
  assert.equal(upload.skipPixels, 0, `${label}: UNPACK_SKIP_PIXELS pinned 0`);
  assert.equal(upload.alignment, 4, `${label}: UNPACK_ALIGNMENT pinned 4`);
}

function assertPixelStore(env, expected, label) {
  const actual = env.snapshotPixelStore();
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(actual[key], value, `${label}: UNPACK flag 0x${Number(key).toString(16)} restored to ${String(value)}`);
  }
}

function seedForeignState(env) {
  const gl = env.gl;
  const tMain = gl.createTexture();
  const tIcon = gl.createTexture();
  const tShadow = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
  gl.bindTexture(gl.TEXTURE_2D, tMain);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, tIcon);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, tShadow);
  gl.activeTexture(gl.TEXTURE0 + 5);
  env.resetLog();
  return { tMain, tIcon, tShadow };
}

function seedForeignUnits(env, foreignGrad, foreignClip, priorActiveUnit = 5) {
  const gl = env.gl;
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, foreignGrad);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignClip);
  gl.activeTexture(gl.TEXTURE0 + priorActiveUnit);
  env.resetLog();
}

function assertForeignRestored(env, foreign, label) {
  const gl = env.gl;
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 5, `${label}: ACTIVE_TEXTURE restored to prior foreign unit 5`);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_MAIN), foreign.tMain, `${label}: unit 0 binding restored`);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), foreign.tIcon, `${label}: unit 1 foreign icon restored`);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreign.tShadow, `${label}: unit 2 foreign shadow restored`);
}

function assertDrawTables(draw, gradTex, clipTex, label) {
  assert.equal(draw.grad, gradTex, `${label}: grad unit (1) holds the live AIR grad table at draw time`);
  assert.equal(draw.clip, clipTex, `${label}: clip unit (2) holds the live AIR clip table at draw time`);
  assert.equal(draw.gradDeleted, false, `${label}: grad table handle is not deleted`);
  assert.equal(draw.clipDeleted, false, `${label}: clip table handle is not deleted`);
}

function gradientSpec(index) {
  return {
    kind: RENDER_KIND.LINEAR_GRAD,
    rect: [index * 12, 0, 40, 20],
    color: [1, 1, 1, 1],
    angle: 90,
    stopBase: 0,
    stopCount: 2,
  };
}

function clippedBoxSpec(index) {
  return {
    kind: RENDER_KIND.BOX,
    rect: [index * 12, 10, 50, 50],
    color: [0, 1, 0, 1],
    resolvedClipPath: poly(10, 10, 40, 40),
  };
}

function makeCombinedPlan(gradBuilder, clipBuilder, batchCount) {
  const data = new Float32Array(batchCount * 2 * INSTANCE_STRIDE_FLOATS);
  const batchesInfo = [];
  for (let b = 0; b < batchCount; b += 1) {
    writeRenderInstance(data, b * 2, gradientSpec(b), gradBuilder, clipBuilder);
    writeRenderInstance(data, b * 2 + 1, clippedBoxSpec(b), gradBuilder, clipBuilder);
    batchesInfo.push({ firstInstance: b * 2, count: 2 });
  }
  return {
    instances: data,
    count: batchCount * 2,
    gradTable: gradBuilder.build(),
    clipTable: clipBuilder.build(),
    batchesInfo,
  };
}

test('M1462 renderer pass: >=5 batches sharing tables bind each table once per unchanged pass and every draw samples it', () => {
  const env = createRecordingGL();
  const gl = env.gl;
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const foreign = seedForeignState(env);
    const gradBuilder = makeGradBuilder();
    const clipBuilder = new ClipShapeTableBuilder();
    const plan = makeCombinedPlan(gradBuilder, clipBuilder, 6);

    // --- Pass 1: fresh tables, one actual upload/texture change each ---
    r.beginFrame({ clear: false });
    env.resetLog();
    const stats1 = r.drawPlan(plan);
    const pass1Draws = env.drawLog.slice();
    assert.equal(stats1.drawCalls, 12, 'two clip-state runs per batch (gradient + clipped box)');
    assert.equal(pass1Draws.length, 12, 'twelve drawArraysInstanced calls audited');
    assert.equal(stats1.textureUploads, 2, 'fresh grad + clip tables upload once each');
    const gradTex = pass1Draws[0].grad;
    const clipTex = pass1Draws[0].clip;
    assert.ok(gradTex && clipTex, 'both table textures resolved');
    assert.ok(gradTex !== foreign.tIcon && gradTex !== r._defaultGradTexture, 'grad table is its own live texture');
    assert.ok(clipTex !== foreign.tShadow && clipTex !== r._defaultClipTexture, 'clip table is its own live texture');
    for (let i = 0; i < pass1Draws.length; i += 1) {
      assertDrawTables(pass1Draws[i], gradTex, clipTex, `pass 1 draw ${i}`);
    }
    assert.equal(env.uploadsOf(gradTex).length, 1, 'grad table uploaded once');
    assert.equal(env.uploadsOf(clipTex).length, 1, 'clip table uploaded once');
    // one change per table => table binds <= 1 + 1 (upload borrow + draw bind)
    assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 2, 'grad table bound twice: upload borrow + renderer draw bind');
    assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 2, 'clip table bound twice: upload borrow + renderer draw bind');
    assert.ok(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex) <= 1 + 1);
    assert.ok(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex) <= 1 + 1);
    assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, foreign.tIcon), 1, 'foreign unit-1 binding restored exactly once after upload');
    assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, foreign.tShadow), 1, 'foreign unit-2 binding restored exactly once after upload');
    assert.equal(env.deletedBindings.length, 0, 'no deleted handle bound in pass 1');
    r.endFrame();
    assertForeignRestored(env, foreign, 'after pass 1');

    // --- Pass 2: identical tables, zero changes — the bind-once pass ---
    r.beginFrame({ clear: false });
    env.resetLog();
    const stats2 = r.drawPlan(plan);
    const pass2Draws = env.drawLog.slice();
    assert.equal(stats2.drawCalls, 12);
    assert.equal(pass2Draws.length, 12);
    assert.equal(stats2.textureUploads, 0, 'unchanged tables upload nothing');
    for (let i = 0; i < pass2Draws.length; i += 1) {
      assertDrawTables(pass2Draws[i], gradTex, clipTex, `pass 2 draw ${i}`);
      assert.equal(pass2Draws[i].grad, gradTex, `pass 2 draw ${i}: same grad handle reused`);
      assert.equal(pass2Draws[i].clip, clipTex, `pass 2 draw ${i}: same clip handle reused`);
    }
    // 0 actual table changes this pass => each table bound <= 0 + 1.
    assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1, 'unchanged pass binds grad table exactly once (draw bind only)');
    assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1, 'unchanged pass binds clip table exactly once (draw bind only)');
    assert.equal(env.bindCount(TEXTURE_UNIT_GRAD), 1, 'no upload borrow/restore traffic on grad unit in unchanged pass');
    assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 1, 'no upload borrow/restore traffic on clip unit in unchanged pass');
    assert.equal(env.activeCount(TEXTURE_UNIT_GRAD), 1, 'one activeTexture switch to grad unit');
    assert.equal(env.activeCount(TEXTURE_UNIT_CLIP), 1, 'one activeTexture switch to clip unit');
    // Stencil clip runs snapshot/restore GL state through stencil-clip.mjs (its push/pop
    // queries state); table uploads still perform no getParameter (0 upload borrow queries).
    assert.equal(env.deletedBindings.length, 0);
    r.endFrame();
    assertForeignRestored(env, foreign, 'after pass 2');

    // --- Pass 3: in-place table refresh mid-frame (version change, same
    // backing capacity => same texture handles, no recreation) ---
    r.beginFrame({ clear: false });
    env.resetLog();
    const stats3a = r.drawPlan(plan);
    // drawPlan returns the shared lastFrame view (mutated by later drawPlans
    // in the same frame): capture the first call's counters before the second.
    const drawCallsAfter3a = stats3a.drawCalls;
    const uploadsAfter3a = stats3a.textureUploads;
    gradBuilder.addStops([{ offset: 0.5, color: [0, 1, 0, 1] }]);
    clipBuilder.addShape(poly(90, 10, 20, 20));
    const plan2 = {
      ...plan,
      gradTable: gradBuilder.build(),
      clipTable: clipBuilder.build(),
    };
    const stats3b = r.drawPlan(plan2);
    const pass3Draws = env.drawLog.slice();
    assert.equal(drawCallsAfter3a, 12);
    assert.equal(stats3b.drawCalls, 24, 'cumulative draw calls across both drawPlans in the frame');
    assert.equal(pass3Draws.length, 24, '6 batches x 2 clip-state runs in each drawPlan');
    assert.equal(uploadsAfter3a, 0, 'first drawPlan is steady');
    assert.equal(stats3b.textureUploads, 2, 'version changes refresh both tables in place');
    for (let i = 0; i < pass3Draws.length; i += 1) {
      assertDrawTables(pass3Draws[i], gradTex, clipTex, `pass 3 draw ${i}`);
    }
    const pass3Uploads = env.uploads.slice();
    assert.equal(pass3Uploads.length, 2, 'one grad + one clip in-place refresh');
    for (const up of pass3Uploads) assertPinnedUpload(up, 'in-place refresh upload');
    assert.equal(env.uploadsOf(gradTex).length, 1, 'grad refresh uploads into the same live texture');
    assert.equal(env.uploadsOf(clipTex).length, 1, 'clip refresh uploads into the same live texture');
    // Fresh uploads landed in the same textures: grad stop 2 color and clip row 1.
    assert.deepEqual(Array.from(gradTex.texRows[0].slice(16, 20)), [0, 1, 0, 1], 'third gradient stop uploaded at texel pair 2');
    assert.equal(Math.round(clipTex.texRows[1][0]), CLIP_SHAPE_KIND.POLYGON, 'clip row 1 holds the new polygon');
    assert.equal(clipTex.texRows[1][4], 90, 'clip row 1 vertex 0 x');
    // 1 table change each in the pass, on top of the steady pass bind:
    // total binds = 1 (steady draw bind) + 1 (draw bind after in-place refresh) = changes + 1 = 2.
    assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 2, 'in-place refresh adds no upload bind (unit already held table)');
    assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 2, 'in-place refresh adds no upload bind (unit already held table)');
    assert.equal(env.bindCount(TEXTURE_UNIT_GRAD), 2, 'grad unit traffic bounded to changes + 1');
    assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 2, 'clip unit traffic bounded to changes + 1');
    assert.equal(env.deletedBindings.length, 0);
    r.endFrame();
    assertForeignRestored(env, foreign, 'after pass 3');
  } finally {
    r.dispose();
  }
});

test('M1462 renderer public entry: standalone drawPlan re-binds tables after external unit disturbance between calls', () => {
  const env = createRecordingGL();
  const gl = env.gl;
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const foreign = seedForeignState(env);
    const gradBuilder = makeGradBuilder();
    const clipBuilder = new ClipShapeTableBuilder();
    const plan = makeCombinedPlan(gradBuilder, clipBuilder, 5);

    // First standalone public batch call (implicit frame, no explicit endFrame).
    r.drawPlan(plan);
    const firstDraws = env.drawLog.slice();
    assert.equal(firstDraws.length, 10, 'five batches x 2 clip-state runs audited on the first public call');
    const gradTex = firstDraws[0].grad;
    const clipTex = firstDraws[0].clip;
    for (let i = 0; i < firstDraws.length; i += 1) {
      assertDrawTables(firstDraws[i], gradTex, clipTex, `drawPlan 1 draw ${i}`);
    }

    // External code rebinds both table units between the two public calls.
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
    gl.bindTexture(gl.TEXTURE_2D, foreign.tIcon);
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
    gl.bindTexture(gl.TEXTURE_2D, foreign.tShadow);
    gl.activeTexture(gl.TEXTURE0 + 3);
    env.resetLog();

    r.drawPlan(plan);
    const secondDraws = env.drawLog.slice();
    assert.equal(secondDraws.length, 10, 'five batches x 2 clip-state runs audited on the second public call');
    for (let i = 0; i < secondDraws.length; i += 1) {
      assertDrawTables(secondDraws[i], gradTex, clipTex, `drawPlan 2 draw ${i}`);
    }
    // Unchanged pass: each table bound exactly once (changes 0 + 1); the
    // standalone drawPlan finally restores the entry state (one foreign bind
    // per unit), and no deleted handle is ever bound.
    assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1, 'grad table bound once for the pass');
    assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1, 'clip table bound once for the pass');
    assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, foreign.tIcon), 1, 'entry-state restore rebinds foreign icon once');
    assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, foreign.tShadow), 1, 'entry-state restore rebinds foreign shadow once');
    assert.equal(env.bindCount(TEXTURE_UNIT_GRAD), 2, 'grad unit: table bind + entry-state restore bind only');
    assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 2, 'clip unit: table bind + entry-state restore bind only');
    assert.equal(env.deletedBindings.length, 0);
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1462 binder: >=5 batches in one pass bind grad/clip once and audit every draw call', () => {
  const env = createRecordingGL();
  const gl = env.gl;
  const fresh = getTableDrawBindings(gl);
  assert.equal(fresh.grad.dirty, true, 'unknown gl starts dirty');
  assert.equal(fresh.clip.dirty, true);

  const gradTex = gl.createTexture();
  const clipTex = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + 4);
  env.resetLog();

  const token = beginTableDrawPass(gl);
  const bindResults = [];
  for (let b = 0; b < 6; b += 1) {
    bindResults.push(bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token));
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 2);
  }
  assert.equal(env.drawLog.length, 6, 'six batch draws audited');
  for (let i = 0; i < env.drawLog.length; i += 1) {
    assertDrawTables(env.drawLog[i], gradTex, clipTex, `batch ${i}`);
  }
  assert.deepEqual(bindResults[0], { gradBound: true, clipBound: true }, 'first batch binds both units explicitly');
  for (let i = 1; i < bindResults.length; i += 1) {
    assert.deepEqual(bindResults[i], { gradBound: false, clipBound: false }, `batch ${i} stays bind-once`);
  }
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1, 'grad table bound once for 6 batches');
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1, 'clip table bound once for 6 batches');
  assert.equal(env.bindCount(TEXTURE_UNIT_GRAD), 1);
  assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 1);
  assert.equal(env.activeCount(TEXTURE_UNIT_GRAD), 1, 'one activeTexture switch to grad unit');
  assert.equal(env.activeCount(TEXTURE_UNIT_CLIP), 1, 'one activeTexture switch to clip unit');
  assert.equal(gl.callsOf('getParameter').length, 0, 'binder never polls GL state per batch');

  // One real grad texture change mid-pass: only grad rebinds, clip stays cached.
  const gradTex2 = gl.createTexture();
  const change = bindDrawTableTextures(gl, { grad: gradTex2, clip: clipTex }, token);
  assert.deepEqual(change, { gradBound: true, clipBound: false }, 'only the changed grad table rebinds');
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 2);
  const changedDraw = env.drawLog[env.drawLog.length - 1];
  assertDrawTables(changedDraw, gradTex2, clipTex, 'post-change draw');
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex2), 1);
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1, 'unchanged clip table not rebound');
  assert.equal(env.bindCount(TEXTURE_UNIT_GRAD), 2, 'grad binds = 1 change + 1 <= changes + 1');
  assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 1);

  // needGrad/needClip flags and null handles are respected.
  const skipClip = bindDrawTableTextures(gl, { grad: gradTex2, clip: clipTex, needClip: false }, token);
  assert.deepEqual(skipClip, { gradBound: false, clipBound: false }, 'needClip false never touches clip');
  assert.equal(bindTableDrawTexture(gl, TEXTURE_UNIT_GRAD, null, token), false, 'null texture is a no-op');
  assert.throws(() => bindTableDrawTexture(gl, TEXTURE_UNIT_MAIN, gradTex, token), RangeError, 'non-table unit rejected');

  endTableDrawPass(gl);
  const snap = getTableDrawBindings(gl);
  assert.equal(snap.stats.passes, 1);
  assert.equal(snap.stats.gradBinds, 2);
  assert.equal(snap.stats.clipBinds, 1);
  assert.ok(snap.stats.skippedBinds >= 11, `bind skips counted, got ${snap.stats.skippedBinds}`);
  assert.equal(snap.grad.dirty, true, 'ending a pass marks bindings dirty');
  assert.equal(snap.clip.dirty, true);
});

test('M1462 binder: external unit disturbance and atlas uploads between or inside passes never leave a stale table binding', () => {
  const env = createRecordingGL();
  const gl = env.gl;
  const gradTex = gl.createTexture();
  const clipTex = gl.createTexture();
  const foreignGrad = gl.createTexture();
  const foreignClip = gl.createTexture();
  const atlasTex = gl.createTexture();
  const atlasBytes = new Uint8Array(16);

  function drawBatch() {
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
    return env.drawLog[env.drawLog.length - 1];
  }
  function uploadAtlasOnUnit0() {
    gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_MAIN);
    gl.bindTexture(gl.TEXTURE_2D, atlasTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 2, 2, gl.RGBA, gl.UNSIGNED_BYTE, atlasBytes);
  }
  function runPass(label, withMidPassAtlas) {
    const token = beginTableDrawPass(gl);
    for (let b = 0; b < 5; b += 1) {
      if (withMidPassAtlas && b === 3) uploadAtlasOnUnit0();
      const bound = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token);
      if (b === 0) {
        assert.deepEqual(bound, { gradBound: true, clipBound: true }, `${label}: first batch binds both units explicitly`);
      } else {
        assert.deepEqual(bound, { gradBound: false, clipBound: false }, `${label}: batch ${b} stays bind-once`);
      }
      const draw = drawBatch();
      assertDrawTables(draw, gradTex, clipTex, `${label} draw ${b}`);
    }
    endTableDrawPass(gl);
  }

  // Pass 1: steady bind-once.
  env.resetLog();
  runPass('pass 1', false);
  assert.equal(env.drawLog.length, 5);
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1);
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1);
  assert.equal(gl.callsOf('getParameter').length, 0, 'binder polls no GL state');

  // Pass 2: atlas/image upload on unit 0 mid-pass (active unit + unit 0
  // binding change, table units untouched) — no rebind inside the pass and
  // every draw still samples both tables.
  env.resetLog();
  runPass('pass 2 (mid-pass atlas)', true);
  assert.equal(env.drawLog.length, 5);
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1);
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1);
  assert.ok(env.uploads.some((u) => u.tex === atlasTex), 'atlas upload executed between batches');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_MAIN), atlasTex, 'atlas landed on unit 0');

  // Pass 3: external code rebinds units 1/2 and ACTIVE_TEXTURE between passes.
  env.resetLog();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, foreignGrad);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignClip);
  gl.activeTexture(gl.TEXTURE0 + 3);
  env.resetLog();
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), foreignGrad, 'precondition: grad unit disturbed');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignClip, 'precondition: clip unit disturbed');
  runPass('pass 3 (external disturbance between passes)', false);
  assert.equal(env.drawLog.length, 5);
  for (let i = 0; i < env.drawLog.length; i += 1) {
    assertDrawTables(env.drawLog[i], gradTex, clipTex, `pass 3 draw ${i}`);
  }
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1);
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1);
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), gradTex, 'grad unit re-established before first draw');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), clipTex, 'clip unit re-established before first draw');

  // Pass 4: disturbance inside an active pass + explicit invalidation — the
  // next batch rebinds both once, then the same pass token resumes bind-once.
  env.resetLog();
  const token = beginTableDrawPass(gl);
  bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token);
  assertDrawTables(drawBatch(), gradTex, clipTex, 'pass 4 batch 0');
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, foreignGrad);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignClip);
  invalidateTableDrawBindings(gl);
  const afterInvalidation = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token);
  assert.deepEqual(afterInvalidation, { gradBound: true, clipBound: true }, 'invalidation forces both units to rebind before the draw');
  assertDrawTables(drawBatch(), gradTex, clipTex, 'pass 4 batch 1');
  const steadyAgain = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token);
  assert.deepEqual(steadyAgain, { gradBound: false, clipBound: false }, 'pass resumes bind-once after the single rebind');
  assertDrawTables(drawBatch(), gradTex, clipTex, 'pass 4 batch 2');
  endTableDrawPass(gl);

  // Per-unit invalidation dirties only that unit.
  const t2 = beginTableDrawPass(gl);
  bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, t2);
  invalidateTableDrawBindings(gl, TEXTURE_UNIT_GRAD);
  const partial = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, t2);
  assert.deepEqual(partial, { gradBound: true, clipBound: false }, 'only the invalidated grad unit rebinds');
  endTableDrawPass(gl);

  // Tokenless public call after disturbance: never trusts a cached binding.
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, foreignGrad);
  env.resetLog();
  const standalone = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex });
  assert.deepEqual(standalone, { gradBound: true, clipBound: true }, 'public boundary without pass token binds explicitly');
  assertDrawTables(drawBatch(), gradTex, clipTex, 'tokenless public draw');
});

test('M1462 upload helpers: mid-pass table refresh invalidates the draw-time cache and keeps the changes + 1 bind budget', () => {
  const env = createRecordingGL();
  const gl = env.gl;
  const foreignGrad = gl.createTexture();
  const foreignClip = gl.createTexture();
  seedForeignUnits(env, foreignGrad, foreignClip, 5);

  const gradBuilder = makeGradBuilder();
  const clipBuilder = new ClipShapeTableBuilder();
  clipBuilder.addShape(poly(10, 10, 40, 40));
  const gradState = {};
  const clipState = {};
  const gradTex = ensureGradientTableGLTexture(gl, gradBuilder.build(), gradState).texture;
  const clipTex = ensureClipTableGLTexture(gl, clipBuilder.build(), clipState).texture;
  assert.ok(gradTex && clipTex);
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1, 'initial upload borrows and binds grad table once');
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1, 'initial upload borrows and binds clip table once');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), foreignGrad, 'initial grad upload restores foreign unit 1');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignClip, 'initial clip upload restores foreign unit 2');

  env.resetLog();
  const token = beginTableDrawPass(gl);
  let bound = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token);
  assert.deepEqual(bound, { gradBound: true, clipBound: true }, 'pass start binds both tables explicitly');
  assertDrawTables((gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1), env.drawLog[env.drawLog.length - 1]), gradTex, clipTex, 'batch 0');
  bound = bindDrawTableTextures(gl, { grad: gradTex, clip: clipTex }, token);
  assert.deepEqual(bound, { gradBound: false, clipBound: false }, 'batch 1 stays bind-once');
  assertDrawTables((gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1), env.drawLog[env.drawLog.length - 1]), gradTex, clipTex, 'batch 1');

  // In-pass table refresh through batch upload helpers: version changes with
  // the same backing capacity, so the SAME texture handle is updated in place
  // while the borrowed unit already holds it.
  gradBuilder.addStops([{ offset: 0.5, color: [0, 1, 0, 1] }]);
  clipBuilder.addShape(poly(80, 10, 20, 20));
  const gradRes2 = ensureGradientTableGLTexture(gl, gradBuilder.build(), gradState);
  const clipRes2 = ensureClipTableGLTexture(gl, clipBuilder.build(), clipState);
  assert.equal(gradRes2.texture, gradTex, 'in-place grad refresh keeps the same texture');
  assert.equal(clipRes2.texture, clipTex, 'in-place clip refresh keeps the same texture');
  assert.equal(gradRes2.uploaded, true);
  assert.equal(clipRes2.uploaded, true);
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 1, 'grad helper reused the already-bound table without bindTexture');
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 1, 'clip helper reused the already-bound table without bindTexture');
  const dirtySnap = getTableDrawBindings(gl);
  assert.equal(dirtySnap.grad.dirty, true, 'grad upload helper invalidated cached draw-time binding');
  assert.equal(dirtySnap.clip.dirty, true, 'clip upload helper invalidated cached draw-time binding');
  assert.equal(dirtySnap.stats.uploadInvalidations, 2, 'two upload invalidations recorded');

  // Next draw batch explicitly re-establishes both tables (one bind each),
  // then the same pass token resumes bind-once.
  bound = bindDrawTableTextures(gl, { grad: gradRes2.texture, clip: clipRes2.texture }, token);
  assert.deepEqual(bound, { gradBound: true, clipBound: true }, 'batch after refresh rebinds both tables explicitly');
  assertDrawTables((gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1), env.drawLog[env.drawLog.length - 1]), gradTex, clipTex, 'batch 2');
  bound = bindDrawTableTextures(gl, { grad: gradRes2.texture, clip: clipRes2.texture }, token);
  assert.deepEqual(bound, { gradBound: false, clipBound: false }, 'batch 3 stays bind-once');
  assertDrawTables((gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1), env.drawLog[env.drawLog.length - 1]), gradTex, clipTex, 'batch 3');

  assert.equal(env.drawLog.length, 4, 'four audited batch draws');
  for (let i = 0; i < env.drawLog.length; i += 1) {
    assertDrawTables(env.drawLog[i], gradTex, clipTex, `pass draw ${i}`);
  }
  // One in-pass table change => binder pass bind (1) + post-refresh rebind (1) = 2 <= 1 + 1.
  assert.equal(env.bindsOf(TEXTURE_UNIT_GRAD, gradTex), 2, 'grad bind budget changes + 1');
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, clipTex), 2, 'clip bind budget changes + 1');
  assert.equal(env.deletedBindings.length, 0);
  endTableDrawPass(gl);
});

test('M1462 unpack pinning: external FLIP_Y/PREMULTIPLY restored after upload; unchanged ensure performs zero GL work', () => {
  const env = createRecordingGL(DIRTY_PIXEL_STORE);
  const gl = env.gl;
  const foreignGrad = gl.createTexture();
  const foreignClip = gl.createTexture();
  seedForeignUnits(env, foreignGrad, foreignClip, 5);

  const builder = new ClipShapeTableBuilder();
  for (let i = 0; i < 15; i += 1) builder.addShape(poly(10 + i * 10, 10, 8, 8));
  const state = {};
  const res = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.ok(res.texture, 'clip texture created');
  assert.equal(res.uploaded, true);
  assert.equal(res.height, 15);
  const clipUploads = env.uploadsOf(res.texture);
  assert.equal(clipUploads.length, 1, 'one upload for the fresh texture');
  assertPinnedUpload(clipUploads[0], 'clip upload');
  // Rows are not flipped: slot 0 holds shape 0, slot 14 holds shape 14.
  const row0 = res.texture.texRows[0];
  assert.equal(Math.round(row0[0]), CLIP_SHAPE_KIND.POLYGON);
  assert.equal(Math.round(row0[2]), 4);
  assert.equal(row0[4], 10, 'slot 0 vertex 0 x');
  assert.equal(row0[5], 10, 'slot 0 vertex 0 y');
  const row14 = res.texture.texRows[14];
  assert.equal(Math.round(row14[0]), CLIP_SHAPE_KIND.POLYGON);
  assert.equal(row14[4], 10 + 14 * 10, 'slot 14 vertex 0 x (no vertical flip)');
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'after clip upload');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignClip, 'foreign clip binding restored');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), foreignGrad, 'grad unit untouched');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 5, 'prior active unit restored');

  // Identical table on the same state: zero GL calls of any kind.
  env.resetLog();
  const callsBefore = gl.calls.length;
  const res2 = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(res2.texture, res.texture);
  assert.equal(res2.uploaded, false);
  assert.equal(res2.uploadBytes, 0);
  assert.equal(gl.calls.length, callsBefore, 'unchanged ensureClipTableGLTexture issues no GL calls');
  assert.equal(env.activeLog.length, 0);
  assert.equal(env.bindLog.length, 0);
  assert.equal(env.uploads.length, 0);
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'unchanged clip ensure leaves pixel store untouched');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignClip);

  // Gradient table upload with the same dirty pixel store: pinned + restored.
  const gradData = new Float32Array([1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0]);
  const gradTable = { data: gradData, width: 4, height: 1, version: 1 };
  const gradState = {};
  env.resetLog();
  const gres = ensureGradientTableGLTexture(gl, gradTable, gradState);
  assert.ok(gres.texture);
  assert.equal(gres.uploaded, true);
  const gradUploads = env.uploadsOf(gres.texture);
  assert.equal(gradUploads.length, 1);
  assertPinnedUpload(gradUploads[0], 'gradient upload');
  assert.deepEqual(Array.from(gres.texture.texRows[0].slice(0, 8)), [1, 0, 0, 1, 0, 0, 0, 0]);
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'after gradient upload');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), foreignGrad, 'foreign grad binding restored');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 5, 'prior active unit restored after gradient upload');

  // Repeat identical gradient table/state: zero GL calls, pixel store untouched.
  env.resetLog();
  const callsBefore2 = gl.calls.length;
  const gres2 = ensureGradientTableGLTexture(gl, gradTable, gradState);
  assert.equal(gres2.texture, gres.texture);
  assert.equal(gres2.uploaded, false);
  assert.equal(gl.calls.length, callsBefore2, 'unchanged ensureGradientTableGLTexture issues no GL calls');
  assert.equal(env.activeLog.length, 0);
  assert.equal(env.bindLog.length, 0);
  assert.equal(env.uploads.length, 0);
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'unchanged gradient ensure leaves pixel store untouched');
});

test('M1462 growth: capacity expansion replaces the table texture and draws always bind the live handle, never the deleted one', () => {
  const env = createRecordingGL();
  const gl = env.gl;
  const foreignClip = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignClip);
  gl.activeTexture(gl.TEXTURE0 + 4);
  env.resetLog();

  const builder = new ClipShapeTableBuilder({ initialRows: 16 });
  builder.addShape(poly(10, 10, 20, 20));
  const state = {};
  const first = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.ok(first.texture);
  assert.equal(first.texture.height, 16, 'allocated for the full 16-row backing capacity');
  let token = beginTableDrawPass(gl);
  bindDrawTableTextures(gl, { clip: first.texture }, token);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
  let draw = env.drawLog[env.drawLog.length - 1];
  assert.equal(draw.clip, first.texture, 'initial draw samples the 16-row texture');
  assert.equal(draw.clipDeleted, false);
  endTableDrawPass(gl);

  // Grow backing capacity 16 -> 32 rows (17 shapes): new texture, old deleted.
  for (let i = 1; i < 17; i += 1) builder.addShape(poly(10 + i * 5, 10, 4, 4));
  env.resetLog();
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), first.texture, 'precondition: clip unit holds the old table');
  const second = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.notEqual(second.texture, first.texture, 'capacity growth allocates a fresh texture');
  assert.equal(env.deletedTextures.has(first.texture), true, 'old capacity texture deleted');
  assert.equal(env.deletedBindings.length, 0, 'growth never binds a deleted handle');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), second.texture, 'borrowed unit ends on the live replacement');
  assert.equal(second.uploaded, true);
  assert.equal(second.height, 17);
  assert.equal(second.texture.height, 32, 'new texture allocated for 32-row capacity');
  const row16 = second.texture.texRows[16];
  assert.equal(Math.round(row16[0]), CLIP_SHAPE_KIND.POLYGON, 'row 16 uploaded');
  assert.equal(row16[4], 10 + 16 * 5, 'row 16 vertex 0 x');

  // Draw-time binder was invalidated by the upload helper: next bind+draw
  // re-establishes the live replacement, never the deleted old handle.
  env.resetLog();
  token = beginTableDrawPass(gl);
  const rebound = bindDrawTableTextures(gl, { clip: second.texture }, token);
  assert.equal(rebound.clipBound, true, 'post-growth pass binds the replacement explicitly');
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
  draw = env.drawLog[0];
  assert.equal(draw.clip, second.texture, 'post-growth draw samples the live replacement');
  assert.equal(draw.clipDeleted, false);
  assert.equal(env.deletedBindings.length, 0);
  endTableDrawPass(gl);

  // Gradient width growth: g1 (width 2) -> g2 (width 4) on the same state.
  const gradState = {};
  const g1 = ensureGradientTableGLTexture(gl, { data: new Float32Array(8), width: 2, height: 1, version: 1 }, gradState);
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl.bindTexture(gl.TEXTURE_2D, g1.texture);
  env.resetLog();
  const g2 = ensureGradientTableGLTexture(gl, { data: new Float32Array(16), width: 4, height: 1, version: 1 }, gradState);
  assert.notEqual(g2.texture, g1.texture, 'gradient width growth allocates a fresh texture');
  assert.equal(env.deletedTextures.has(g1.texture), true, 'old gradient texture deleted');
  assert.equal(env.deletedBindings.length, 0, 'gradient growth never binds a deleted handle');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_GRAD), g2.texture, 'gradient unit ends on the live replacement');
  const token2 = beginTableDrawPass(gl);
  bindDrawTableTextures(gl, { grad: g2.texture }, token2);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
  const gradDraw = env.drawLog[env.drawLog.length - 1];
  assert.equal(gradDraw.grad, g2.texture, 'post-growth gradient draw samples the replacement');
  assert.equal(gradDraw.gradDeleted, false);
  assert.equal(env.deletedBindings.length, 0);
  endTableDrawPass(gl);
});

test('M1462 upload error: failing texSubImage2D restores unpack/unit state, retries cleanly and never binds a deleted handle', () => {
  const env = createRecordingGL(DIRTY_PIXEL_STORE);
  const gl = env.gl;
  const foreignShadow = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignShadow);
  gl.activeTexture(gl.TEXTURE0 + 4);
  env.resetLog();

  const builder = new ClipShapeTableBuilder();
  builder.addShape(poly(10, 10, 20, 20));
  const state = {};
  env.failTexSubImage(1);
  assert.throws(
    () => ensureClipTableGLTexture(gl, builder.build(), state),
    /simulated table upload failure/,
    'upload failure propagates',
  );
  assert.equal(env.uploads.length, 1);
  assert.equal(env.uploads[0].threw, true);
  assertPinnedUpload(env.uploads[0], 'failed upload attempt still pins UNPACK');
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'pixel store restored after failed upload');
  assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 4, 'ACTIVE_TEXTURE restored after failure');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignShadow, 'borrowed foreign binding restored after failure');
  assert.equal(env.deletedBindings.length, 0);

  // Retry on the same state succeeds and completes the upload of the live texture.
  env.resetLog();
  const retry = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(retry.uploaded, true, 'retry uploads the previously failed table');
  assert.ok(retry.texture);
  assert.equal(env.deletedTextures.has(retry.texture), false);
  assert.equal(env.uploads.length, 1);
  assertPinnedUpload(env.uploads[0], 'retry upload');
  assert.equal(Math.round(retry.texture.texRows[0][0]), CLIP_SHAPE_KIND.POLYGON);
  assert.equal(env.uploads[0].tex, retry.texture);
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'pixel store restored after retry');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignShadow);

  // Subsequent identical call is a zero-GL no-op.
  env.resetLog();
  const callsBefore = gl.calls.length;
  const noop = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(noop.uploaded, false);
  assert.equal(gl.calls.length, callsBefore, 'successful retry clears the retry signature');

  // Growth-recreation failure: old texture deleted, replacement texStorage2D
  // succeeded, texSubImage2D throws once; retry completes without deleting or
  // binding a deleted handle, and draws use the live replacement.
  for (let i = 1; i < 17; i += 1) builder.addShape(poly(10 + i * 4, 10, 3, 3));
  const oldTex = state.texture;
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, oldTex);
  env.resetLog();
  env.failTexSubImage(1);
  assert.throws(
    () => ensureClipTableGLTexture(gl, builder.build(), state),
    /simulated table upload failure/,
    'growth upload failure propagates',
  );
  assert.equal(env.deletedTextures.has(oldTex), true, 'old capacity texture deleted before growth upload');
  assert.equal(env.deletedBindings.length, 0, 'growth failure never binds a deleted handle');
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'pixel store restored after growth failure');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), state.texture, 'unit ends on the live replacement, not the deleted old texture');
  assert.notEqual(state.texture, oldTex);

  env.resetLog();
  const growthRetry = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(growthRetry.uploaded, true, 'growth retry uploads into the already allocated replacement');
  assert.equal(growthRetry.texture, state.texture);
  assert.equal(growthRetry.texture.height, 32);
  assert.equal(env.deletedTextures.has(growthRetry.texture), false);
  assert.equal(env.deletedBindings.length, 0, 'growth retry never binds a deleted handle');
  assert.equal(env.uploads.length, 1);
  assertPinnedUpload(env.uploads[0], 'growth retry upload');
  assert.equal(Math.round(growthRetry.texture.texRows[16][0]), CLIP_SHAPE_KIND.POLYGON, 'row 16 uploaded on retry');
  assert.equal(env.uploads[0].tex, growthRetry.texture, 'retry uploaded into the live replacement texture');
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'pixel store restored after growth retry');

  // Binder draw after growth retry samples the live replacement.
  env.resetLog();
  const token = beginTableDrawPass(gl);
  bindDrawTableTextures(gl, { clip: growthRetry.texture }, token);
  gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, 1);
  const draw = env.drawLog[0];
  assert.equal(draw.clip, growthRetry.texture, 'draw samples the live growth-retry texture');
  assert.equal(draw.clipDeleted, false);
  assert.equal(env.deletedBindings.length, 0);
  endTableDrawPass(gl);
});

test('M1462 upload helpers minimize activeTexture switches and skip redundant binds/restores', () => {
  // (a) ACTIVE_TEXTURE already on the table unit + foreign binding held:
  // upload binds the table, uploads, restores the foreign binding once, and
  // issues zero activeTexture calls.
  const env = createRecordingGL(DIRTY_PIXEL_STORE);
  const gl = env.gl;
  const foreignClip = gl.createTexture();
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, foreignClip);
  env.resetLog();
  const builder = new ClipShapeTableBuilder();
  builder.addShape(poly(10, 10, 20, 20));
  const state = {};
  const res = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.ok(res.uploaded);
  assert.equal(env.activeLog.length, 0, 'no activeTexture switch when already on the table unit');
  assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 2, 'bind table for upload + restore foreign binding once');
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, res.texture), 1, 'table bound once for upload');
  assert.equal(env.bindsOf(TEXTURE_UNIT_CLIP, foreignClip), 1, 'foreign binding restored once');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), foreignClip, 'foreign clip binding restored');
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'pixel store restored');

  // (b) Unit already holds the table and ACTIVE_TEXTURE is already the table
  // unit: an in-place refresh skips bindTexture AND activeTexture entirely,
  // while still pinning/restoring UNPACK.
  gl.activeTexture(gl.TEXTURE0 + TEXTURE_UNIT_CLIP);
  gl.bindTexture(gl.TEXTURE_2D, res.texture);
  env.resetLog();
  builder.addShape(poly(40, 10, 20, 20));
  const refreshed = ensureClipTableGLTexture(gl, builder.build(), state);
  assert.equal(refreshed.texture, res.texture);
  assert.equal(refreshed.uploaded, true);
  assert.equal(env.bindCount(TEXTURE_UNIT_CLIP), 0, 'table already bound: no bindTexture and no foreign restore');
  assert.equal(env.activeLog.length, 0, 'active unit already target: no activeTexture call');
  assert.equal(env.uploads.length, 1);
  assertPinnedUpload(env.uploads[0], 'in-place refresh upload');
  assert.equal(unitBinding(gl, TEXTURE_UNIT_CLIP), res.texture, 'unit ends on the refreshed table');
  assertPixelStore(env, DIRTY_PIXEL_STORE, 'in-place refresh restores pixel store');

  // (c) ACTIVE_TEXTURE elsewhere: exactly one switch + one restore, foreign
  // binding restored once.
  const env2 = createRecordingGL();
  const gl2 = env2.gl;
  const foreignGrad = gl2.createTexture();
  gl2.activeTexture(gl2.TEXTURE0 + TEXTURE_UNIT_GRAD);
  gl2.bindTexture(gl2.TEXTURE_2D, foreignGrad);
  gl2.activeTexture(gl2.TEXTURE0 + 5);
  env2.resetLog();
  const gradState = {};
  const gradTable = { data: new Float32Array(8), width: 2, height: 1, version: 1 };
  const gres = ensureGradientTableGLTexture(gl2, gradTable, gradState);
  assert.ok(gres.texture);
  assert.equal(gres.uploaded, true);
  assert.deepEqual(
    env2.activeLog.map((a) => a.unit),
    [TEXTURE_UNIT_GRAD, 5],
    'one switch to grad unit and one restore to prior unit 5',
  );
  assert.equal(gl2.state.activeTextureUnit, gl2.TEXTURE0 + 5, 'ACTIVE_TEXTURE restored');
  assert.equal(unitBinding(gl2, TEXTURE_UNIT_GRAD), foreignGrad, 'foreign grad binding restored');
  assert.equal(env2.bindCount(TEXTURE_UNIT_GRAD), 2, 'bind table + restore foreign once');
  assert.equal(env2.bindsOf(TEXTURE_UNIT_GRAD, gres.texture), 1, 'grad table bound once');
  assert.equal(env2.bindsOf(TEXTURE_UNIT_GRAD, foreignGrad), 1, 'foreign grad binding restored once');

  // (d) Unchanged table: zero GL calls even though the external pixel store
  // is dirty (no getParameter/pixelStorei/activeTexture/bindTexture).
  env2.resetLog();
  const c0 = gl2.calls.length;
  const noop = ensureGradientTableGLTexture(gl2, gradTable, gradState);
  assert.equal(noop.texture, gres.texture);
  assert.equal(noop.uploaded, false);
  assert.equal(gl2.calls.length, c0, 'unchanged ensure performs zero GL calls');
  assert.equal(env2.activeLog.length, 0);
  assert.equal(env2.bindLog.length, 0);
  assert.equal(env2.uploads.length, 0);
});
