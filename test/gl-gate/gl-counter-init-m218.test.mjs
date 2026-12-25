// M218 reproducible-defect regressions for tools/gl-gate/gl-counter-init.mjs
// (pure Node, vm fake GL, zero browser). Covers:
//   D1 drawElementsInstancedBaseInstance instanceCount argument index (args[4], not baseInstance args[5])
//   D2 wrapSelfCheck() is strictly read-only on snapshot() (passEnters/passExits must not drift)
//   D3 unwrap() performs a full teardown in instance-only mode instead of reporting pass while wrappers remain
//   D4 wrapSelfCheck() must fail closed when prototype installation is only partially applied (wrapOk=false)
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_GATE_GLOBAL,
} from '../../tools/gl-gate/gl-counter-init.mjs';
import { evaluateGlGates } from '../../tools/gl-gate/gl-gate-evaluator.mjs';

function makeInstanceOnlyEnv() {
  const log = [];
  const proto = {
    drawArrays(mode, first, count) { log.push(['drawArrays', mode, first, count]); return 'drawArrays'; },
    drawElements(mode, count, type, offset) { log.push(['drawElements', mode, count, type, offset]); return 'drawElements'; },
    drawArraysInstanced(mode, first, count, instanceCount) { log.push(['drawArraysInstanced', mode, first, count, instanceCount]); },
    drawElementsInstanced(mode, count, type, offset, instanceCount) { log.push(['drawElementsInstanced', mode, count, type, offset, instanceCount]); },
    drawArraysInstancedBaseInstance(mode, first, count, instanceCount, baseInstance) {
      log.push(['drawArraysInstancedBaseInstance', mode, first, count, instanceCount, baseInstance]);
    },
    drawElementsInstancedBaseInstance(mode, count, type, offset, instanceCount, baseInstance) {
      log.push(['drawElementsInstancedBaseInstance', mode, count, type, offset, instanceCount, baseInstance]);
    },
    bindFramebuffer(target, fbo) { log.push(['bindFramebuffer', target, fbo]); },
    useProgram(p) { log.push(['useProgram', p]); },
    uniform1f(loc, v) { log.push(['uniform1f', loc, v]); },
    texImage2D() { log.push(['texImage2D']); },
    readPixels() { log.push(['readPixels']); },
    getParameter(p) { return p === 0x0D33 ? 8192 : 0; },
    getError() { return 0; },
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = Object.create(proto);
  Object.assign(gl, { FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892, TRIANGLES: 4 });
  return { api, gl, proto, log };
}

test('M218-D1: drawElementsInstancedBaseInstance reads instanceCount from arguments[4] (baseInstance is arguments[5])', () => {
  const { api, gl, log } = makeInstanceOnlyEnv();
  api.wrapContext(gl);
  api.resetAllStateForTesting();

  api.runInUiPass('batch', () => {
    gl.drawElementsInstancedBaseInstance(4, 6, 0x1403, 0, 7, 11);
  });
  let s = api.snapshotCounters();
  assert.equal(s.glDrawCallsUi, 1);
  assert.equal(s.instanceDrawCalls, 1);
  assert.equal(s.instancesDrawnTotal, 7, 'instanceCount=7 must be counted, not baseInstance=11');
  assert.equal(s.uiInstancesDrawnTotal, 7);
  assert.equal(s.zeroInstanceDrawCallsUi, 0);

  // Outside any UI pass: drawArraysInstancedBaseInstance counts into otherDrawCalls + all-scope instances only.
  gl.drawArraysInstancedBaseInstance(4, 0, 6, 5, 9);
  s = api.snapshotCounters();
  assert.equal(s.otherDrawCalls, 1);
  assert.equal(s.glDrawCallsUi, 1);
  assert.equal(s.allGlDrawCalls, 2);
  assert.equal(s.instancesDrawnTotal, 12);
  assert.equal(s.uiInstancesDrawnTotal, 7);
  assert.equal(s.instanceDrawCalls, 1);

  // Native delegation keeps original argument order untouched.
  assert.deepEqual(log.find((e) => e[0] === 'drawElementsInstancedBaseInstance'), ['drawElementsInstancedBaseInstance', 4, 6, 0x1403, 0, 7, 11]);
  assert.deepEqual(log.find((e) => e[0] === 'drawArraysInstancedBaseInstance'), ['drawArraysInstancedBaseInstance', 4, 0, 6, 5, 9]);
});

test('M218-D1: BaseInstance wrapper matches standard instanced wrapper accounting for the same instanceCount', () => {
  const { api, gl } = makeInstanceOnlyEnv();
  api.wrapContext(gl);

  api.resetAllStateForTesting();
  gl.drawElementsInstanced(4, 6, 0x1403, 0, 7);
  const standard = api.snapshotCounters();

  api.resetAllStateForTesting();
  gl.drawElementsInstancedBaseInstance(4, 6, 0x1403, 0, 7, 3);
  const baseInstance = api.snapshotCounters();

  for (const k of ['glDrawCallsUi', 'otherDrawCalls', 'allGlDrawCalls', 'instanceDrawCalls', 'instancesDrawnTotal', 'instancedDrawCallsTotal', 'zeroInstanceDrawCallsAll']) {
    assert.equal(baseInstance[k], standard[k], `field ${k} must match standard drawElementsInstanced accounting`);
  }
});

test('M218-D2: wrapSelfCheck() is strictly read-only: snapshot() (including passEnters/passExits) is unchanged', () => {
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const proto = {
    drawArrays() {}, drawElements() {}, drawArraysInstanced() {}, drawElementsInstanced() {},
    bindFramebuffer() {}, useProgram() {}, uniform1f() {}, texImage2D() {}, readPixels() {},
    getParameter() { return 8192; }, getError() { return 0; },
  };
  const gl = Object.create(proto);
  api.wrapContext(gl);
  api.resetAllStateForTesting();
  api.runInUiPass('batch', () => { gl.drawArrays(); });
  const before = JSON.stringify(api.snapshot());
  const beforeDepth = api.getUiPassDepth();

  const sc = api.wrapSelfCheck(gl);
  assert.equal(sc.pass, true, JSON.stringify(sc));
  assert.equal(sc.checks.selfCheckLeftCountersUnchanged, true);
  assert.equal(JSON.stringify(api.snapshot()), before, 'wrapSelfCheck must not mutate snapshot() (passEnters/passExits included)');
  assert.equal(api.getUiPassDepth(), beforeDepth);
  assert.equal(api.snapshot().passEnters, 1);
  assert.equal(api.snapshot().passExits, 1);

  // Repeated self-checks must not accumulate passEnters/passExits either.
  api.wrapSelfCheck(gl);
  api.wrapSelfCheck(gl);
  assert.equal(JSON.stringify(api.snapshot()), before);
});

test('M218-D2: prototype-mode wrapSelfCheck() is also read-only on snapshot()', () => {
  class FakeGL {
    constructor() { this._fbo = null; }
  }
  const proto = FakeGL.prototype;
  const def = (name, fn) => Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true, enumerable: false });
  def('drawArrays', function () {});
  def('drawElements', function () {});
  def('drawArraysInstanced', function () {});
  def('drawElementsInstanced', function () {});
  def('bindFramebuffer', function (t, f) { this._fbo = f; });
  def('useProgram', function () {});
  def('uniform1f', function () {});
  def('texImage2D', function () {});
  def('readPixels', function () {});
  def('getParameter', function (p) { return p === 0x0D33 ? 8192 : this._fbo; });
  def('getError', function () { return 0; });

  const sb = { WebGL2RenderingContext: FakeGL, Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(buildAuditGlCounterInitScript(), sb);
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = new FakeGL();
  api.resetAllStateForTesting();
  const before = JSON.stringify(api.snapshot());
  const sc = api.wrapSelfCheck(gl);
  assert.equal(sc.pass, true, JSON.stringify(sc));
  assert.equal(JSON.stringify(api.snapshot()), before);
  assert.equal(api.snapshot().passEnters, 0);
  assert.equal(api.snapshot().passExits, 0);
});

test('M218-D3: unwrap() in instance-only mode fully restores original methods and never reports pass while wrappers remain', () => {
  const { api, gl, proto } = makeInstanceOnlyEnv();
  const origDrawArrays = proto.drawArrays;
  api.wrapContext(gl);
  api.resetAllStateForTesting();
  api.runInUiPass('batch', () => { gl.drawArrays(4, 0, 3); });
  assert.equal(api.snapshotCounters().glDrawCallsUi, 1);
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), true);

  const res = api.unwrap();
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.pass, true, JSON.stringify(res));
  assert.equal(res.verification.checks.noWrappedContextsRemain, true);
  assert.equal(gl.drawArrays, origDrawArrays, 'native prototype method restored');
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), false);
  assert.equal(api.wrapSelfCheck(gl).pass, false);
  assert.equal(api.verifyUnwrapped(gl).pass, true);

  api.resetCounters();
  gl.drawArrays(4, 0, 3);
  gl.drawElements(4, 6, 0x1403, 0);
  assert.equal(api.snapshotCounters().allGlDrawCalls, 0, 'unwrapped context is no longer counted');

  // Explicit opt-out of instance unwrap must be reported honestly (ok/pass=false), never a silent pass.
  api.wrapContext(gl);
  api.resetAllStateForTesting();
  const partial = api.unwrap({ unwrapAllInstances: false });
  assert.equal(partial.ok, false);
  assert.equal(partial.pass, false);
  assert.equal(partial.verification.checks.noWrappedContextsRemain, false);
  assert.equal(gl.drawArrays.__auditGlWrapped, true, 'wrapper really is still installed under opt-out');

  // A subsequent default unwrap() still cleans up completely.
  const full = api.unwrap();
  assert.equal(full.ok, true);
  assert.equal(full.pass, true);
  assert.equal(gl.drawArrays, origDrawArrays);
});

test('M218 Three exclusion contract: external draws stay in otherDrawCalls (disclosed, never counted as UI) and external-only instances stay evaluator-valid', () => {
  const { api, gl } = makeInstanceOnlyEnv();
  api.wrapContext(gl);
  api.resetAllStateForTesting();

  // 49 external (Three-like) draws outside any UI pass: 47 drawArrays + 1 instanced + 1 BaseInstance.
  for (let i = 0; i < 47; i += 1) gl.drawArrays(4, 0, 3);
  gl.drawArraysInstanced(4, 0, 3, 100);
  gl.drawElementsInstancedBaseInstance(4, 6, 0x1403, 0, 5, 2);

  // 3 UI draws inside explicit pass scopes: text 2 non-instanced + batch 1 instanced(8).
  api.runInUiPass('text', () => {
    gl.drawArrays(4, 0, 3);
    gl.drawArrays(4, 0, 3);
  });
  api.runInUiPass('batch', () => {
    gl.drawElementsInstanced(4, 6, 0x1403, 0, 8);
  });

  const snap = api.snapshotCounters();
  assert.equal(snap.glDrawCallsUi, 3, 'only UI-pass draws count toward the UI gate');
  assert.equal(snap.otherDrawCalls, 49, 'all external draws remain separately accounted (never deleted)');
  assert.equal(snap.allGlDrawCalls, 52);
  assert.equal(snap.irGlDrawCallsText, 2);
  assert.equal(snap.irGlDrawCallsBatch, 1);
  assert.equal(snap.irGlDrawCallsUi, 3);
  assert.equal(snap.otherUiBucket, 3);
  assert.equal(snap.uiInstancesDrawnTotal, 8, 'external instances (100+5) excluded from UI instance total');
  assert.equal(snap.instancesDrawnTotal, 113, 'all-scope instance disclosure retains external instances');
  assert.equal(snap.instanceDrawCalls, 1);
  assert.equal(snap.nonInstancedDrawCallsUi, 2);
  assert.equal(snap.uiPassDepth, 0);
  assert.equal(snap.uiPassDepthBalanced, true);

  // Feeding these snapshots to the hard gate passes battleNoBackdrop (40) with glDrawCallsUi=3 even
  // though allGlDrawCalls=52 > 40: Three draws were excluded, not silently dropped.
  const V = { windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true, scenario: 'battleNoBackdrop' };
  const ev = evaluateGlGates([snap, snap, snap], V);
  assert.equal(ev.gateStatus, 'pass', JSON.stringify(ev.reasonCodes) + ' | ' + JSON.stringify(ev.invalidReasonCodes));
  assert.equal(ev.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 3);
  assert.equal(ev.scenarios.battleNoBackdrop.otherDrawCallsDisclosure.mean, 49);
  assert.equal(ev.scenarios.battleNoBackdrop.auxiliarySums.allGlDrawCalls, 156);

  // External instanced draws + UI non-instanced draws: evaluator's externalInstancedOnly branch stays valid.
  api.resetAllStateForTesting();
  gl.drawArraysInstanced(4, 0, 3, 100);
  api.runInUiPass('text', () => {
    gl.drawArrays(4, 0, 3);
    gl.drawArrays(4, 0, 3);
  });
  const extInstSnap = api.snapshotCounters();
  assert.equal(extInstSnap.instanceDrawCalls, 0);
  assert.equal(extInstSnap.nonInstancedDrawCallsUi, 2);
  assert.equal(extInstSnap.uiInstancesDrawnTotal, 0);
  assert.equal(extInstSnap.instancesDrawnTotal, 100);
  assert.equal(extInstSnap.otherDrawCalls, 1);
  const evExt = evaluateGlGates([extInstSnap], V);
  assert.equal(evExt.gateStatus, 'pass', JSON.stringify(evExt.reasonCodes) + ' | ' + JSON.stringify(evExt.invalidReasonCodes));
  assert.equal(evExt.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 2);
});

test('M218-D4: partial prototype installation (wrapOk=false) fails wrapSelfCheck instead of silently passing', () => {
  function FakeGL() {}
  const proto = FakeGL.prototype;
  Object.defineProperty(proto, 'drawArrays', { value() {}, writable: true, configurable: true });
  Object.defineProperty(proto, 'drawArraysInstanced', { value() {}, writable: true, configurable: true });
  Object.defineProperty(proto, 'bindFramebuffer', { value() {}, writable: false, configurable: false });
  Object.defineProperty(proto, 'useProgram', { value() {}, writable: true, configurable: true });

  const sb = { WebGL2RenderingContext: FakeGL, Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(buildAuditGlCounterInitScript(), sb);
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = new FakeGL();

  const st = api.status();
  assert.equal(st.protoPatched, true, 'other methods were still patched');
  assert.equal(st.protoPatchFailedCount, 1);
  assert.equal(st.wrapOk, false, 'hostile read-only host method must mark install as not ok');

  const sc = api.wrapSelfCheck(gl);
  assert.equal(sc.pass, false, 'incomplete install must fail closed (never claim pass)');
  assert.equal(sc.checks.wrapperInstallOk, false);
  assert.equal(sc.errors.includes('wrapper-install-not-ok'), true);
  assert.equal(sc.checks.contextWrapperInstalled, true, 'records actual partial install without washing it out');

  // Control: a fully patchable prototype reports wrapOk=true and wrapperInstallOk=true.
  const env = (() => {
    function OkGL() {}
    const op = OkGL.prototype;
    for (const name of ['drawArrays', 'drawArraysInstanced', 'drawElements', 'drawElementsInstanced', 'bindFramebuffer', 'useProgram', 'uniform1f', 'texImage2D', 'readPixels', 'getParameter', 'getError']) {
      Object.defineProperty(op, name, { value() {}, writable: true, configurable: true });
    }
    const s = { WebGL2RenderingContext: OkGL, Uint8Array, Float32Array, WeakMap, WeakSet };
    vm.runInNewContext(buildAuditGlCounterInitScript(), s);
    return { api: s[AUDIT_GL_GATE_GLOBAL], gl: new OkGL() };
  })();
  assert.equal(env.api.status().wrapOk, true);
  const okSc = env.api.wrapSelfCheck(env.gl);
  assert.equal(okSc.pass, true, JSON.stringify(okSc));
  assert.equal(okSc.checks.wrapperInstallOk, true);
});
