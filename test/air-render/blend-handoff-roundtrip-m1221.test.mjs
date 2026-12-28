// M1221: GL blend-state round-trip against a Three.js WebGLState-style cache.
//
// Three.js caches blend state in JS (currentBlending/currentBlendSrc/
// currentBlendDst/currentBlendEquation...) and only issues
// gl.enable/disable(BLEND)/gl.blendFuncSeparate/gl.blendEquationSeparate when
// a material's value differs from its CACHE. AIR's UI pass
// (_applyRenderState) forces enable(BLEND) + FUNC_ADD +
// blendFunc(ONE, ONE_MINUS_SRC_ALPHA). If any AIR snapshot/restore path
// leaves that residue live while Three's cache believes blending is off
// (NoBlending OutputPass) — or believes different factors — Three issues no
// corrective calls and draws with AIR's blend state: on a never-cleared
// preserveDrawingBuffer framebuffer that accumulates frame after frame.
//
// These tests drive frames through faithful boot bracketing (external
// snapshot before beginFrame, pre-drain rewind, game drain, post-drain
// re-capture + restore, suffix drawPlan, endFrame) and assert, at the exact
// moment the fake Three draws, that the REAL GL blend state equals what the
// fake Three cache BELIEVES — including frames where Three issues zero GL
// blend calls because its material did not change.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const BLEND_COLOR_ENUM = 0x8005;

// Extend the shared mock with BLEND_COLOR the way shared-gl-state-m989 does
// (the mock file itself is shared and stays untouched).
function extendMockGL(gl) {
  Object.assign(gl, {
    BLEND_COLOR: BLEND_COLOR_ENUM,
    FUNC_SUBTRACT: 0x800a,
  });
  const s = gl.state;
  s.blendColor = [0, 0, 0, 0];
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === BLEND_COLOR_ENUM) return s.blendColor.slice();
    return baseGetParameter(pname);
  };
  gl.blendColor = (r, g, b, a) => { s.blendColor = [r, g, b, a]; };
  return gl;
}

// --- Fake Three.js WebGLState ---------------------------------------------
// Mirrors three's setMaterial contract: cache in JS, touch GL only on change.
// Material shape: { blending, premultipliedAlpha?, factors?, equations? }
//   blending 0 = NoBlending, 1 = NormalBlending, 2 = AdditiveBlending.
//   factors  = [srcRGB, dstRGB, srcAlpha, dstAlpha] (custom override)
//   equations = [eqRGB, eqAlpha]
function createFakeThree(gl) {
  const cache = {
    blending: -1, // sentinel: first setMaterial always issues GL calls
    factors: null,
    equations: null,
  };
  const counters = { enableBlend: 0, disableBlend: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 };
  function desiredFor(material) {
    const premult = material.premultipliedAlpha === true;
    if (material.blending === 0) return { on: false, factors: null, equations: null };
    let factors;
    if (Array.isArray(material.factors)) {
      factors = material.factors.slice();
    } else if (material.blending === 2) {
      factors = premult
        ? [gl.ONE, gl.ONE, gl.ONE, gl.ONE]
        : [gl.SRC_ALPHA, gl.ONE, gl.ONE, gl.ONE];
    } else {
      factors = premult
        ? [gl.ONE, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA]
        : [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA];
    }
    const equations = Array.isArray(material.equations)
      ? material.equations.slice()
      : [gl.FUNC_ADD, gl.FUNC_ADD];
    return { on: true, factors, equations };
  }
  const three = {
    gl,
    cache,
    counters,
    setMaterial(material) {
      const want = desiredFor(material);
      // Sentinel -1 (never set): the first material always issues GL calls,
      // exactly like a freshly constructed Three.js WebGLState.
      const wasOn = cache.blending === -1 ? null : cache.blending !== 0;
      if (wasOn === null || want.on !== wasOn) {
        if (want.on) { gl.enable(gl.BLEND); counters.enableBlend += 1; }
        else { gl.disable(gl.BLEND); counters.disableBlend += 1; }
      }
      cache.blending = material.blending;
      if (want.on) {
        const f = want.factors;
        const c = cache.factors;
        if (!c || c[0] !== f[0] || c[1] !== f[1] || c[2] !== f[2] || c[3] !== f[3]) {
          gl.blendFuncSeparate(f[0], f[1], f[2], f[3]);
          counters.blendFuncSeparate += 1;
          cache.factors = f.slice();
        }
        const e = want.equations;
        const ce = cache.equations;
        if (!ce || ce[0] !== e[0] || ce[1] !== e[1]) {
          gl.blendEquationSeparate(e[0], e[1]);
          counters.blendEquationSeparate += 1;
          cache.equations = e.slice();
        }
      }
    },
    // One OutputPass-style draw: apply material through the cache, record the
    // REAL GL blend state at draw time, then draw.
    render(material) {
      const before = { ...counters };
      this.setMaterial(material);
      const s = gl.state;
      const observed = {
        blendOn: s.enabledCaps.has(gl.BLEND),
        factors: s.blendFunc ? s.blendFunc.slice() : [gl.ONE, gl.ZERO, gl.ONE, gl.ZERO],
        equations: [s.blendEquation, s.blendEquationAlpha],
        blendColor: s.blendColor ? s.blendColor.slice() : null,
      };
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return {
        observed,
        believedBlending: cache.blending,
        believedFactors: cache.factors ? cache.factors.slice() : null,
        believedEquations: cache.equations ? cache.equations.slice() : null,
        callsDuring: {
          enableBlend: counters.enableBlend - before.enableBlend,
          disableBlend: counters.disableBlend - before.disableBlend,
          blendFuncSeparate: counters.blendFuncSeparate - before.blendFuncSeparate,
          blendEquationSeparate: counters.blendEquationSeparate - before.blendEquationSeparate,
        },
      };
    },
  };
  return three;
}

function assertBelievedEqualsReal(draw, label) {
  const { observed, believedBlending, believedFactors, believedEquations } = draw;
  if (believedBlending === 0) {
    assert.equal(observed.blendOn, false,
      `${label}: Three cache believes NoBlending (BLEND off) but real GL BLEND is ${observed.blendOn} — AIR residue would blend the OutputPass`);
    return;
  }
  assert.equal(observed.blendOn, true, `${label}: Three cache believes blending on but real GL BLEND is off`);
  assert.deepEqual(observed.factors, believedFactors, `${label}: real GL blend factors diverge from Three cache`);
  assert.deepEqual(observed.equations, believedEquations, `${label}: real GL blend equations diverge from Three cache`);
}

function airDraw(r) {
  return r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  });
}

// Mirror of boot.mjs resetRendererFrameCaches (the JS-side fields relevant
// here): boot runs it after every split drain so the suffix re-applies AIR
// render state. Replicated so the legacy bracketing path is faithful.
function resetFrameCachesLikeBoot(r) {
  r._vaoBoundThisFrame = false;
  r._stateReadyThisFrame = false;
  r._frameProgram = null;
  r._frameTexture = null;
  r._frameGradTexture = null;
  r._frameClipTexture = null;
  r._samplersProgram = null;
  r._uniformsDirty = true;
  r._foreignDirty = true;
  r._scissorOn = false;
}

// Faithful boot webgl2-3d frame (split drain inside an explicit AIR frame):
// wrapper captures external state -> beginFrame -> AIR prefix -> pre-drain
// rewind -> game drain (three.render) -> post-drain capture/restore ->
// AIR suffix -> endFrame. opts.legacy swaps the external handoff for the
// restoreRendererContextState bracketing boot uses without a shared snapshot.
// opts.throwAfterRender: the game callback throws after three.render
// returned (boot then rolls back to the pre-drain external snapshot instead
// of capturing the throw-time GL as the new baseline).
function runBootStyleFrame(r, three, material, opts = {}) {
  const legacy = opts.legacy === true;
  if (!legacy) r.captureExternalGlState();
  const preDrainExternal = legacy ? null : r._externalGlState;
  r.beginFrame({ clear: false });
  airDraw(r); // prefix
  if (!legacy) {
    if (!r.restoreExternalGlState()) r.restoreRendererContextState();
  } else {
    r.restoreRendererContextState();
  }
  resetFrameCachesLikeBoot(r);
  const draw = three.render(material);
  if (opts.throwAfterRender) {
    if (!legacy) r.captureExternalGlState(preDrainExternal);
    else r.restoreRendererContextState();
  } else if (!legacy) {
    r.captureExternalGlState();
    r.restoreExternalGlState();
  } else {
    r.restoreRendererContextState();
  }
  resetFrameCachesLikeBoot(r);
  airDraw(r); // suffix
  r.endFrame();
  return draw;
}

function readRealBlend(gl) {
  const s = gl.state;
  return {
    blendOn: s.enabledCaps.has(gl.BLEND),
    factors: s.blendFunc ? s.blendFunc.slice() : [gl.ONE, gl.ZERO, gl.ONE, gl.ZERO],
    equations: [s.blendEquation, s.blendEquationAlpha],
    blendColor: s.blendColor ? s.blendColor.slice() : null,
  };
}

const MAT = {
  normalPremult: { blending: 1, premultipliedAlpha: true },
  normalStraight: { blending: 1, premultipliedAlpha: false },
  additive: { blending: 2, premultipliedAlpha: false },
  noBlending: { blending: 0 },
};

test('m1221 external-handoff round-trip: real GL equals Three cache at every draw across 5 frames (incl. zero-call frames)', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    // Settle: Three's first setMaterial establishes cache == real GL.
    three.setMaterial(MAT.normalPremult);
    const sequence = [
      { material: MAT.normalPremult, threeCalls: 0, label: 'f1 normal premult (unchanged)' },
      { material: MAT.normalPremult, threeCalls: 0, label: 'f2 normal premult (unchanged again)' },
      { material: MAT.noBlending, threeCalls: null, label: 'f3 NoBlending OutputPass' },
      { material: MAT.noBlending, threeCalls: 0, label: 'f4 NoBlending again (zero-call frame)' },
      {
        material: { blending: 2, premultipliedAlpha: false, equations: [gl.MAX, gl.FUNC_ADD] },
        threeCalls: null,
        label: 'f5 additive with separate equations',
      },
    ];
    for (const step of sequence) {
      const draw = runBootStyleFrame(r, three, step.material);
      assertBelievedEqualsReal(draw, step.label);
      if (step.threeCalls === 0) {
        const c = draw.callsDuring;
        assert.equal(
          c.enableBlend + c.disableBlend + c.blendFuncSeparate + c.blendEquationSeparate, 0,
          `${step.label}: Three issued zero blend GL calls (cache hit) — divergence would stay hidden in real GL`,
        );
      }
      // After endFrame the context sits in Three's post-drain state again.
      const post = readRealBlend(gl);
      if (step.material.blending === 0) {
        assert.equal(post.blendOn, false, `${step.label}: post-frame real GL BLEND disabled`);
      } else {
        assert.equal(post.blendOn, true, `${step.label}: post-frame real GL BLEND enabled`);
        assert.deepEqual(post.factors, draw.believedFactors, `${step.label}: post-frame factors match Three cache`);
        assert.deepEqual(post.equations, draw.believedEquations, `${step.label}: post-frame equations match Three cache`);
      }
    }
  } finally {
    r.dispose();
  }
});

test('m1221 legacy restoreRendererContextState bracketing: real GL equals Three cache at every draw across 5 frames', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.normalStraight);
    // Legacy bracketing rewinds to the beginFrame snapshot (pinned M989
    // contract); it does not adopt the game's post-drain blend changes —
    // that adoption is the external-handoff capture job. Every frame below
    // therefore uses a material different from the previous frame's, so
    // Three always cache-misses and issues corrective GL calls; the
    // assertions pin that AIR residue never survives such a draw. The
    // no-snapshot legacy case (shared snapshot unavailable) is pinned
    // separately below.
    const sequence = [
      MAT.normalPremult,
      MAT.noBlending,
      MAT.normalStraight,
      MAT.additive,
      MAT.normalPremult,
    ];
    sequence.forEach((material, i) => {
      const draw = runBootStyleFrame(r, three, material, { legacy: true });
      assertBelievedEqualsReal(draw, `legacy f${i + 1} blending=${material.blending}`);
      const c = draw.callsDuring;
      assert.ok(c.enableBlend + c.disableBlend + c.blendFuncSeparate + c.blendEquationSeparate > 0,
        `legacy f${i + 1}: material transition -> Three issued corrective blend calls`);
    });
  } finally {
    r.dispose();
  }
});

test('m1221 stand-alone drawPlan interleave: per-call entry restore keeps Three cache truthful', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.normalPremult);
    airDraw(r); // stand-alone drawPlan (implicit frame, restores per call)
    let draw = three.render(MAT.normalPremult);
    assertBelievedEqualsReal(draw, 'stand-alone #1 normal premult');
    assert.deepEqual(draw.callsDuring, { enableBlend: 0, disableBlend: 0, blendFuncSeparate: 0, blendEquationSeparate: 0 },
      'stand-alone #1: Three needed no corrective blend calls');
    three.setMaterial(MAT.noBlending);
    airDraw(r);
    draw = three.render(MAT.noBlending);
    assertBelievedEqualsReal(draw, 'stand-alone #2 NoBlending');
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('m1221 blendColor + separate factors/equations survive the external handoff verbatim', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    const custom = {
      blending: 2,
      premultipliedAlpha: false,
      factors: [gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ZERO],
      equations: [gl.MAX, gl.FUNC_SUBTRACT],
    };
    three.setMaterial(custom);
    gl.blendColor(0.25, 0.5, 0.75, 1);
    const draw = runBootStyleFrame(r, three, custom);
    assertBelievedEqualsReal(draw, 'custom blend at game draw');
    assert.deepEqual(draw.observed.blendColor, [0.25, 0.5, 0.75, 1], 'blendColor preserved at game draw (AIR never touches it)');
    const post = readRealBlend(gl);
    assert.deepEqual(post.factors, custom.factors, 'post-frame separate factors preserved');
    assert.deepEqual(post.equations, custom.equations, 'post-frame separate equations preserved');
    assert.deepEqual(post.blendColor, [0.25, 0.5, 0.75, 1], 'post-frame blendColor preserved');
  } finally {
    r.dispose();
  }
});

test('m1221 drain-throw rollback: pre-drain external blend state is restored, draw-time state was truthful', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.normalPremult);
    const preDrain = readRealBlend(gl);
    const draw = runBootStyleFrame(r, three, MAT.additive, { throwAfterRender: true });
    assertBelievedEqualsReal(draw, 'throw frame: three drew additive before throwing');
    const post = readRealBlend(gl);
    assert.deepEqual(post, preDrain, 'throw frame: post-frame GL rolled back to pre-drain external blend state');
  } finally {
    r.dispose();
  }
});

// --- Divergence paths: snapshot unavailable / partial -----------------------
// AIR's _applyRenderState unconditionally enables BLEND with premultiplied
// factors. When no usable snapshot exists, restore must still undo AIR's own
// blend mutation instead of leaving it live for a NoBlending Three cache.

test('m1221 INVALID snapshot (getParameter missing) stand-alone drawPlan must not leave BLEND enabled', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.noBlending); // establishes cache.blending = 0, BLEND off
    const savedGetParameter = gl.getParameter;
    gl.getParameter = undefined;
    airDraw(r);
    gl.getParameter = savedGetParameter;
    const draw = three.render(MAT.noBlending);
    assertBelievedEqualsReal(draw, 'invalid-snapshot stand-alone: NoBlending draw after AIR drawPlan');
    assert.equal(
      draw.callsDuring.enableBlend + draw.callsDuring.disableBlend
      + draw.callsDuring.blendFuncSeparate + draw.callsDuring.blendEquationSeparate, 0,
      'Three issued no corrective calls, so real GL had to already be truthful',
    );
    r.endFrame();
    assert.equal(readRealBlend(gl).blendOn, false, 'endFrame with invalid snapshot also leaves BLEND disabled');
  } finally {
    r.dispose();
  }
});

test('m1221 INVALID snapshot (getParameter missing) explicit frame endFrame must not leave BLEND enabled', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.noBlending);
    const savedGetParameter = gl.getParameter;
    gl.getParameter = undefined;
    r.beginFrame({ clear: false });
    airDraw(r);
    r.endFrame();
    gl.getParameter = savedGetParameter;
    const draw = three.render(MAT.noBlending);
    assertBelievedEqualsReal(draw, 'invalid-snapshot explicit frame: NoBlending draw after endFrame');
    assert.equal(
      draw.callsDuring.enableBlend + draw.callsDuring.disableBlend
      + draw.callsDuring.blendFuncSeparate + draw.callsDuring.blendEquationSeparate, 0,
      'Three issued no corrective calls',
    );
  } finally {
    r.dispose();
  }
});

test('m1221 snapshot without isEnabled (caps unknown) must still disable BLEND on restore, factors restored verbatim', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.normalPremult);
    three.setMaterial(MAT.noBlending); // real GL: BLEND off, factors still premult set
    const entryFactors = readRealBlend(gl).factors;
    gl.isEnabled = undefined; // minimal GL: snapshot valid but caps unknown
    const draw = runBootStyleFrame(r, three, MAT.noBlending);
    assertBelievedEqualsReal(draw, 'caps-unknown frame: NoBlending draw');
    assert.deepEqual(draw.observed.factors, entryFactors, 'factors restored from snapshot even when caps unknown');
    assert.equal(readRealBlend(gl).blendOn, false, 'post-frame BLEND disabled (AIR enable undone despite unknown caps)');
  } finally {
    r.dispose();
  }
});

test('m1221 throwing blendFuncSeparate during restore must not skip the caps restore (BLEND stays truthful)', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.noBlending);
    r.captureExternalGlState();
    r.beginFrame({ clear: false });
    airDraw(r);
    const realBlendFuncSeparate = gl.blendFuncSeparate;
    gl.blendFuncSeparate = () => { throw new Error('mock blendFuncSeparate failure'); };
    // Boot pre-drain rewind + its legacy fallback both hit the throw.
    const externalOk = r.restoreExternalGlState();
    const legacyOk = r.restoreRendererContextState();
    gl.blendFuncSeparate = realBlendFuncSeparate;
    // The public restore wrappers still report failure for the throwing
    // setter (their pre-existing catch contract), but the BLEND cap restore
    // already ran in _applyContextState's finally — that is the pinned bit.
    assert.equal(externalOk, false, 'external restore reports the blend failure (pre-existing wrapper contract)');
    assert.equal(legacyOk, false, 'legacy restore reports the blend failure (pre-existing wrapper contract)');
    assert.equal(readRealBlend(gl).blendOn, false,
      'despite the throwing factor restore, the BLEND cap was restored off (no AIR residue for NoBlending)');
    const draw = three.render(MAT.noBlending);
    assertBelievedEqualsReal(draw, 'throwing-restore frame: NoBlending draw');
    // Frame completes cleanly once the GL behaves again.
    r.captureExternalGlState();
    r.restoreExternalGlState();
    resetFrameCachesLikeBoot(r);
    airDraw(r);
    r.endFrame();
    assert.equal(readRealBlend(gl).blendOn, false, 'post-frame BLEND disabled');
  } finally {
    r.dispose();
  }
});

test('m1221 legacy restoreRendererContextState with NO cached snapshot undoes AIR blend residue (returns false)', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.noBlending);
    // No frame was ever begun: _savedState is null, exactly the legacy
    // fallback situation ("shared snapshot unavailable").
    assert.equal(r._savedState, null, 'precondition: no cached snapshot');
    r._applyRenderState(); // the AIR UI-pass blend mutation, verbatim
    assert.equal(readRealBlend(gl).blendOn, true, 'precondition: AIR residue BLEND on');
    assert.equal(r.restoreRendererContextState(), false, 'no snapshot -> reports false (boot may fall back further)');
    assert.equal(readRealBlend(gl).blendOn, false, 'legacy restore still undid the AIR BLEND enable');
    const draw = three.render(MAT.noBlending);
    assertBelievedEqualsReal(draw, 'legacy no-snapshot: NoBlending draw after restore');
  } finally {
    r.dispose();
  }
});

test('m1221 invalid external mirror restoreExternalGlState undoes AIR blend residue', () => {
  const gl = extendMockGL(createMockGL2());
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  const three = createFakeThree(gl);
  try {
    three.setMaterial(MAT.noBlending);
    const savedGetParameter = gl.getParameter;
    gl.getParameter = undefined;
    assert.equal(r.captureExternalGlState(), true, 'invalid mirror recorded');
    assert.equal(r._externalGlState.valid, false, 'precondition: mirror invalid');
    gl.getParameter = savedGetParameter;
    r._applyRenderState();
    assert.equal(readRealBlend(gl).blendOn, true, 'precondition: AIR residue BLEND on');
    assert.equal(r.restoreExternalGlState(), true, 'invalid-mirror restore reports success (VAO rebind path)');
    assert.equal(readRealBlend(gl).blendOn, false, 'invalid-mirror restore undid the AIR BLEND enable');
    const draw = three.render(MAT.noBlending);
    assertBelievedEqualsReal(draw, 'invalid mirror: NoBlending draw after restore');
  } finally {
    r.dispose();
  }
});
