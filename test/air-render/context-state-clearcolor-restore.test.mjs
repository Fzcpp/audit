// M1339: COLOR_CLEAR_VALUE snapshot/restore on the shared WebGL2 context.
//
// beginFrame({ clear, color }) overwrites gl.COLOR_CLEAR_VALUE with the
// AIR clear color. Before this fix _snapshotContextState captured
// colorMask/blend/framebuffer/caps but NOT COLOR_CLEAR_VALUE, so:
//   - AIR's clearColor residue leaked to the foreign (Three) renderer,
//     which caches its clear color in JS and would not re-issue clearColor
//     (its next clear used AIR's color), and
//   - vice versa, a foreign clear-color change between snapshots.
// The fix captures clearColor via getParameter(COLOR_CLEAR_VALUE) (only
// when the GL advertises the enum — legacy minimal GLs are untouched) and
// restores it with gl.clearColor(r,g,b,a) in _applyContextState, in exact
// matching order (after colorMask, before blend, while the textures are
// still on units 0..2 — the saved ACTIVE_TEXTURE is restored last by the
// same try/finally as every other texture field).
//
// The task also asked to verify the invalid-snapshot fallback does not
// leave BLEND disabled when the external game had blending enabled. The
// fallback path (_restoreBlendCap with caps unknown) is a documented
// tradeoff, kept verbatim:
//   known caps.BLEND === true  → the saved enable is restored exactly
//                                (through _applyContextState's finally);
//   caps unknown / no snapshot → GL.disable(BLEND) undoes AIR's own
//                                _applyRenderState enable, because a
//                                foreign NoBlending/JS-cached renderer
//                                must not accumulate over AIR residue.
// There is no way to know the external BLEND state without a snapshot,
// so "restore the game's earlier enable" is impossible on this path; the
// pinned cases below prove (a) the disable is what happens today for the
// unknown case and (b) a real snapshot with BLEND on restores it on.
//
// Pure Node / mock GL only — no Chrome.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createWebGL2Renderer } from '../../src/air-render/renderer.mjs';
import { createMockGL2 } from './mock-gl.mjs';
import { INSTANCE_STRIDE_FLOATS } from '../../src/air-contracts/instance-layout.mjs';

const COLOR_CLEAR_VALUE = 0x0c22;

// The shared mock models clearColor writes (state.clearColor records the
// last four args) but does not expose COLOR_CLEAR_VALUE. Extend it the way
// the sibling suites extend it for their own fields (shared-gl-state-m989
// for BLEND_COLOR/framebuffer, blend-handoff-roundtrip-m1221 for
// BLEND_COLOR) — the shared mock file itself stays untouched.
const installClearCalls = [];

function installClearColor(gl, initial = [0.1, 0.2, 0.3, 0.4]) {
  installClearCalls.length = 0;
  gl.COLOR_CLEAR_VALUE = COLOR_CLEAR_VALUE;
  let current = initial.slice();
  const baseGetParameter = gl.getParameter;
  gl.getParameter = (pname) => {
    if (pname === COLOR_CLEAR_VALUE) return current.slice();
    return baseGetParameter(pname);
  };
  gl.clearColor = (r, g, b, a) => {
    current = [r, g, b, a];
    (installClearCalls ??= []).push([r, g, b, a]);
  };
  return {
    getClearColor: () => current.slice(),
    setClearColor: (cc) => { current = cc.slice(); },
  };
}

function airDraw(r) {
  return r.drawPlan({
    instances: new Float32Array(INSTANCE_STRIDE_FLOATS),
    count: 1,
    batchesInfo: [{ firstInstance: 0, count: 1 }],
  });
}

// Mirror of boot's resetRendererFrameCaches (JS-side fields) so a suffix
// re-applies AIR render state after an intermediate foreign clear.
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

test('M1339 snapshot captures the external clearColor verbatim and restores it after AIR clear (0,0,0,1)', () => {
  const gl = createMockGL2();
  const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    // A foreign ACTIVE_TEXTURE/TEXTURE5 is included so the restore-order
    // assertion (clearColor before the saved ACTIVE_TEXTURE is put back)
    // is meaningful.
    gl.activeTexture(gl.TEXTURE0 + 5);

    assert.equal(r.captureExternalGlState(), true);
    assert.ok(r._externalGlState && r._externalGlState.valid, 'external snapshot captured');
    assert.deepEqual(r._externalGlState.clearColor, [0.1, 0.2, 0.3, 0.4],
      'snapshot captures COLOR_CLEAR_VALUE verbatim');

    // AIR beginFrame with its own clear overwrites COLOR_CLEAR_VALUE.
    r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
    assert.deepEqual(getClearColor(), [0, 0, 0, 1], 'precondition: AIR clear overwrites the external clear color');
    assert.deepEqual(gl.state.clearCalls, [gl.COLOR_BUFFER_BIT], 'precondition: AIR actually cleared');

    // beginFrame snapshot must carry the external color too.
    assert.ok(r._savedState && r._savedState.valid, 'beginFrame snapshot captured');
    assert.deepEqual(r._savedState.clearColor, [0.1, 0.2, 0.3, 0.4],
      'beginFrame snapshot also captures COLOR_CLEAR_VALUE');

    airDraw(r);
    // — any clearColor below is from the restore itself (the installed
    // clearColor wrapper records its calls; the mock's own log was
    // cleared by the wrapper install below).
    installClearCalls.length = 0;

    // Pre-drain rewind to the external state.
    assert.equal(r.restoreExternalGlState(), true);
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'external clearColor is restored verbatim after AIR clear');
    assert.deepEqual(Array.from(gl.getParameter(gl.COLOR_CLEAR_VALUE)), [0.1, 0.2, 0.3, 0.4],
      'getParameter(COLOR_CLEAR_VALUE) reads the restored external color back');
    const restoreCalls = installClearCalls;
    assert.ok(restoreCalls.length >= 1, 'restore issued clearColor');
    assert.deepEqual(restoreCalls[restoreCalls.length - 1], [0.1, 0.2, 0.3, 0.4],
      'restore called gl.clearColor with the exact saved (0.1,0.2,0.3,0.4)');
    // Foreign active unit: the saved ACTIVE_TEXTURE (TEXTURE5) is the last
    // activeTexture call of the restore (clearColor does not touch it, so
    // the final activeTexture call is the restore's own putback).
    assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0 + 5,
      'saved foreign ACTIVE_TEXTURE=TEXTURE5 restored by the snapshot restore');
    const activeTextureCalls = gl.callsOf('activeTexture');
    assert.deepEqual(activeTextureCalls[activeTextureCalls.length - 1], [gl.TEXTURE0 + 5],
      'saved ACTIVE_TEXTURE is restored last (final activeTexture call of the restore)');
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1339 boot-style frame: endFrame returns the external clearColor even when the game drain changed it mid-frame', () => {
  const gl = createMockGL2();
  const { getClearColor, setClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    assert.equal(r.captureExternalGlState(), true);

    r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
    airDraw(r); // prefix

    // Pre-drain rewind: the external color goes back before the game pass.
    assert.equal(r.restoreExternalGlState(), true);
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'pre-drain rewind restores the external clear color');

    // The game pass sets its own clear color and clears with it.
    setClearColor([0.9, 0.8, 0.7, 0.6]);
    gl.clear(gl.COLOR_BUFFER_BIT);

    // Boot post-drain capture + restore adopts the game's post-drain
    // clear color as the new external baseline for the suffix rewind.
    assert.equal(r.captureExternalGlState(), true);
    assert.deepEqual(r._externalGlState.clearColor, [0.9, 0.8, 0.7, 0.6],
      'post-drain capture adopts the game clear color as the new baseline');
    assert.equal(r.restoreExternalGlState(), true);
    assert.deepEqual(getClearColor(), [0.9, 0.8, 0.7, 0.6],
      'post-drain restore reapplies the game clear color');

    // AIR suffix + endFrame: the context ends on the adopted baseline.
    resetFrameCachesLikeBoot(r);
    airDraw(r);
    gl.clearColor(0, 0, 0, 1); // AIR residue overwriting the adopted baseline
    r.endFrame();
    assert.deepEqual(getClearColor(), [0.9, 0.8, 0.7, 0.6],
      'endFrame restores to the (newer) post-drain external clear color');
  } finally {
    r.dispose();
  }
});

test('M1339 legacy restoreRendererContextState bracketing restores the pre-AIR clearColor', () => {
  const gl = createMockGL2();
  const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
    assert.deepEqual(getClearColor(), [0, 0, 0, 1], 'precondition: AIR clear set (0,0,0,1)');
    airDraw(r);

    assert.equal(r.restoreRendererContextState(), true, 'legacy pre-drain restore reports success');
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'legacy restore reapplies the pre-AIR clearColor');

    // Foreign pass overwrites, then the same cached snapshot is reapplied.
    gl.clearColor(0.5, 0.5, 0.5, 1);
    assert.equal(r.restoreRendererContextState(), true);
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'legacy post-drain restore reapplies the same pre-AIR clearColor');

    resetFrameCachesLikeBoot(r);
    airDraw(r);
    r.endFrame();
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'endFrame restores the pre-AIR clearColor (snapshot not consumed)');
  } finally {
    r.dispose();
  }
});

test('M1339 stand-alone drawPlan restores its own entry clearColor per call', () => {
  const gl = createMockGL2();
  const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    // Stand-alone drawPlan (implicit frame): _restoreAfterDrawPlan
    // reapplies the entry snapshot taken at THIS drawPlan's entry. AIR
    // itself does not move COLOR_CLEAR_VALUE during a drawPlan (only
    // beginFrame clears), so the observable per-call contract is: the
    // entry color goes back verbatim at the end of each call, and a
    // foreign change between calls becomes the next call's entry color.
    installClearCalls.length = 0;
    airDraw(r);
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'stand-alone drawPlan leaves its entry clearColor in place');
    assert.deepEqual(installClearCalls[installClearCalls.length - 1], [0.1, 0.2, 0.3, 0.4],
      'stand-alone restore re-applied the entry color via clearColor');

    // Foreign code changes the clear color between calls: the next
    // stand-alone call snapshots the new entry and restores it per call,
    // while endFrame still owns the implicit frame's original entry
    // (M989: successive stand-alone calls share the _startFrame snapshot).
    gl.clearColor(0, 0, 0, 1);
    assert.deepEqual(getClearColor(), [0, 0, 0, 1], 'precondition: foreign clear color set between calls');
    airDraw(r);
    assert.deepEqual(getClearColor(), [0, 0, 0, 1],
      'second stand-alone drawPlan restores its (new) entry clearColor');
    r.endFrame();
    assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
      'endFrame restores the implicit frame entry clearColor (first call)');
  } finally {
    r.dispose();
  }
});

test('M1339 older/partial snapshots without clearColor skip the restore (no undefined passed to clearColor)', () => {
  const gl = createMockGL2();
  const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    assert.equal(r.captureExternalGlState(), true);
    const snap = r._externalGlState;
    delete snap.clearColor; // simulate a pre-M1339 cached snapshot
    assert.equal(snap.clearColor, undefined, 'precondition: older snapshot has no clearColor field');

    r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
    airDraw(r);
    installClearCalls.length = 0;

    assert.equal(r.restoreExternalGlState(), true, 'restore still succeeds without a clearColor field');
    assert.deepEqual(installClearCalls, [],
      'no clearColor call is issued from an older snapshot (undefined never reaches the setter)');
    assert.deepEqual(getClearColor(), [0, 0, 0, 1],
      'the live clear color is left untouched when the snapshot has no clearColor');
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1339 GL without COLOR_CLEAR_VALUE keeps the legacy snapshot (no clearColor query, no crash)', () => {
  const gl = createMockGL2(); // no COLOR_CLEAR_VALUE advertised
  assert.equal(gl.COLOR_CLEAR_VALUE, undefined, 'precondition: enum not advertised');
  const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
  try {
    const snap = r._snapshotContextState();
    assert.ok(snap && snap.valid, 'snapshot still valid on a minimal GL');
    assert.equal(snap.clearColor, null,
      'clearColor is null (skip-restore sentinel) when the enum is not advertised');
    const baseGetParameter = gl.getParameter;
    let queried = false;
    gl.getParameter = (pname) => {
      if (pname === COLOR_CLEAR_VALUE) queried = true;
      return baseGetParameter(pname);
    };
    const snap2 = r._snapshotContextState();
    gl.getParameter = baseGetParameter;
    assert.equal(queried, false, 'COLOR_CLEAR_VALUE is never queried when the GL does not advertise it');
    assert.ok(snap2 && snap2.valid);
    // Restore path is a no-op for clearColor and does not crash.
    assert.doesNotThrow(() => r._applyContextState(snap));
    r.beginFrame({ clear: false });
    airDraw(r);
    r.endFrame();
  } finally {
    r.dispose();
  }
});

test('M1339 invalid-snapshot fallback: BLEND handling is as documented (external enabled unknown → disabled; known enabled → restored)', () => {
  // (a) Caps KNOWN (snapshot valid, isEnabled works): external BLEND on is
  // captured and restored exactly, including through beginFrame/endFrame.
  {
    const gl = createMockGL2();
    const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
    const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
    try {
      gl.enable(gl.BLEND); // external blending ON
      r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
      airDraw(r);
      r.endFrame();
      assert.equal(gl.state.enabledCaps.has(gl.BLEND), true,
        'known snapshot with external BLEND on restores the enable exactly');
      assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
        'clearColor restored alongside the known caps');
    } finally {
      r.dispose();
    }
  }

  // (b) Caps UNKNOWN (isEnabled missing): AIR's own BLEND enable is undone
  // (disable), because with no snapshot there is no way to know the
  // external BLEND state — disabling is the only residue-free outcome for
  // a foreign NoBlending/JS-cached renderer (M1221 _restoreBlendCap).
  {
    const gl = createMockGL2();
    const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
    const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
    try {
      gl.enable(gl.BLEND); // external blending ON at the game level
      gl.isEnabled = undefined; // caps become unknowable to the snapshot
      r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
      airDraw(r);
      r.endFrame();
      assert.equal(gl.state.enabledCaps.has(gl.BLEND), false,
        'unknown caps: the fallback disables BLEND (documented tradeoff; AIR residue-proof, external state unknowable)');
      assert.deepEqual(getClearColor(), [0.1, 0.2, 0.3, 0.4],
        'clearColor still restored on the caps-unknown path (it needs no isEnabled)');
    } finally {
      r.dispose();
    }
  }

  // (c) NO snapshot at all (getParameter missing): the invalid-snapshot
  // fallback binds the default VAO, restores ACTIVE_TEXTURE to TEXTURE0
  // and disables BLEND (M1221). COLOR_CLEAR_VALUE is unreachable here —
  // the snapshot itself is what cannot be taken.
  {
    const gl = createMockGL2();
    const { getClearColor } = installClearColor(gl, [0.1, 0.2, 0.3, 0.4]);
    const r = createWebGL2Renderer({ gl, width: 400, height: 300, dpr: 1 });
    try {
      const savedGetParameter = gl.getParameter;
      gl.getParameter = undefined;
      r.beginFrame({ clear: true, color: [0, 0, 0, 1] });
      airDraw(r);
      r.endFrame();
      gl.getParameter = savedGetParameter;
      assert.equal(gl.state.enabledCaps.has(gl.BLEND), false,
        'no-snapshot fallback leaves BLEND disabled (AIR enable undone)');
      assert.equal(gl.state.boundVao, null,
        'no-snapshot fallback unbinds the AIR VAO to the default VAO');
      assert.equal(gl.state.activeTextureUnit, gl.TEXTURE0,
        'no-snapshot fallback restores ACTIVE_TEXTURE to TEXTURE0');
      assert.deepEqual(getClearColor(), [0, 0, 0, 1],
        'no-snapshot: COLOR_CLEAR_VALUE stays at the AIR clear (unreachable without a snapshot)');
    } finally {
      r.dispose();
    }
  }
});
