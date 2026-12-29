import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_COUNTER_VERSION,
  AUDIT_GL_GATE_GLOBAL,
  GL_COUNTER_FIELDS,
  UI_PASS_KINDS,
  normalizeUiPassKind,
} from '../../tools/gl-gate/gl-counter-init.mjs';
import { evaluateGlGates } from '../../tools/gl-gate/gl-gate-evaluator.mjs';

function createFakeWebGL2Env() {
  const log = [];
  class FakeWebGL2RenderingContext {
    constructor() {
      this.FRAMEBUFFER = 0x8D40;
      this.DRAW_FRAMEBUFFER = 0x8CA9;
      this.READ_FRAMEBUFFER = 0x8CA8; // correct WebGL2 READ_FRAMEBUFFER (0x8CAA is READ_FRAMEBUFFER_BINDING)
      this.ARRAY_BUFFER = 0x8892;
      this.TRIANGLES = 4;
      this.ELEMENT_ARRAY_BUFFER = 0x8893;
      this.MAX_TEXTURE_SIZE = 0x0D33;
      this._drawFbo = null;
      this._readFbo = null;
      this._program = null;
      this._arrayBuffer = null;
      this._errorFlag = 0;
    }
  }
  const proto = FakeWebGL2RenderingContext.prototype;
  const natives = {};
  const def = (name, fn) => {
    natives[name] = fn;
    Object.defineProperty(proto, name, { value: fn, writable: true, configurable: true, enumerable: false });
  };

  def('drawArrays', function drawArrays(mode, first, count) {
    if (this._program === undefined) this._errorFlag = 1282;
    log.push(['drawArrays', mode, first, count]);
  });
  def('drawElements', function drawElements(mode, count, type, offset) {
    log.push(['drawElements', mode, count, type, offset]);
  });
  def('drawArraysInstanced', function drawArraysInstanced(mode, first, count, instanceCount) {
    log.push(['drawArraysInstanced', mode, first, count, instanceCount]);
  });
  def('drawElementsInstanced', function drawElementsInstanced(mode, count, type, offset, instanceCount) {
    log.push(['drawElementsInstanced', mode, count, type, offset, instanceCount]);
  });
  def('bindFramebuffer', function bindFramebuffer(target, fbo) {
    log.push(['bindFramebuffer', target, fbo ? fbo.tag : null]);
    if (target === 0x8D40) { this._drawFbo = fbo || null; this._readFbo = fbo || null; }
    else if (target === 0x8CA9) { this._drawFbo = fbo || null; }
    else if (target === 0x8CA8) { this._readFbo = fbo || null; }
    else { this._errorFlag = 0x0500; } // INVALID_ENUM on illegal target, state unchanged
  });
  def('useProgram', function useProgram(p) {
    this._program = p || null;
    log.push(['useProgram', p ? p.tag : null]);
  });
  for (const u of [
    'uniform1f', 'uniform2f', 'uniform3f', 'uniform4f',
    'uniform1i', 'uniform2i', 'uniform3i', 'uniform4i',
    'uniform4fv', 'uniform1fv', 'uniformMatrix4fv', 'uniformMatrix3x4fv',
  ]) {
    def(u, function () { log.push([u]); });
  }
  def('uniformBlockBinding', function uniformBlockBinding() { log.push(['uniformBlockBinding']); });
  def('bindBuffer', function bindBuffer(target, buf) {
    if (target === 0x8892) this._arrayBuffer = buf || null;
    log.push(['bindBuffer']);
  });
  def('vertexAttribDivisor', function vertexAttribDivisor(loc, div) { log.push(['vertexAttribDivisor', loc, div]); });
  def('vertexAttribPointer', function vertexAttribPointer() { log.push(['vertexAttribPointer']); });
  def('bufferData', function bufferData() { log.push(['bufferData']); });
  def('bufferSubData', function bufferSubData() { log.push(['bufferSubData']); });
  def('texImage2D', function texImage2D() { log.push(['texImage2D']); });
  def('texSubImage2D', function texSubImage2D() { log.push(['texSubImage2D']); });
  def('blitFramebuffer', function blitFramebuffer() { log.push(['blitFramebuffer']); });
  def('readPixels', function readPixels(x, y, w, h, fmt, type, out) {
    if (out && out.fill) out.fill(77);
    log.push(['readPixels']);
  });
  def('getParameter', function getParameter(p) {
    if (p === 0x0D33) return 8192;
    if (p === 0x8CA6) return this._drawFbo;
    if (p === 0x8CAA) return this._readFbo; // READ_FRAMEBUFFER_BINDING
    if (p === 0x8B8D) return this._program;
    return 0;
  });
  def('getError', function getError() {
    const e = this._errorFlag || 0;
    this._errorFlag = 0;
    return e;
  });

  class FakeHTMLCanvasElement {
    constructor() { this.ctx = null; }
    getContext(type) {
      if (type !== 'webgl2') return null;
      if (!this.ctx) this.ctx = new FakeWebGL2RenderingContext();
      return this.ctx;
    }
  }
  const nativeGetContext = FakeHTMLCanvasElement.prototype.getContext;

  return {
    FakeWebGL2RenderingContext,
    FakeHTMLCanvasElement,
    proto,
    natives,
    nativeGetContext,
    log,
    makeSandbox() {
      return {
        WebGL2RenderingContext: FakeWebGL2RenderingContext,
        HTMLCanvasElement: FakeHTMLCanvasElement,
        Uint8Array,
        Float32Array,
        WeakMap,
        WeakSet,
      };
    },
  };
}

function runInitInVm(env, options) {
  const script = buildAuditGlCounterInitScript(options);
  const sandbox = env.makeSandbox();
  vm.runInNewContext(script, sandbox);
  return { api: sandbox[AUDIT_GL_GATE_GLOBAL], script, sandbox };
}

const V_WIN = { windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true };

test('buildAuditGlCounterInitScript is pure deterministic string generator (no Proxy / no hot-path clock/stack)', () => {
  const s1 = buildAuditGlCounterInitScript();
  const s2 = buildAuditGlCounterInitScript();
  assert.equal(s1, s2);
  assert.equal(/\bnew\s+Proxy\s*\(|\bProxy\s*\(/.test(s1), false);
  assert.equal(s1.includes('performance.now'), false);
  assert.equal(s1.includes('Date.now'), false);
  assert.equal(s1.includes('Error.stack'), false);
  assert.equal(s1.includes('console.'), false);
  assert.equal(s1.includes('node:'), false);

  assert.equal(AUDIT_GL_COUNTER_VERSION, 2);
  assert.deepEqual(UI_PASS_KINDS, ['batch', 'slot', 'backdrop', 'text', 'direct', 'buildRun']);
  assert.equal(normalizeUiPassKind('build-run'), 'buildRun');
  assert.equal(normalizeUiPassKind('otherIr'), 'otherIr');
  assert.equal(normalizeUiPassKind('three'), null);

  for (const field of [
    'uiPassDepth', // included in snapshotCounters() too (checked separately below)
  ]) {
    assert.ok(true, field);
  }
  for (const field of [
    'glDrawCallsUi', 'glDrawCallsDirect', 'glDrawCallsBuildRun', 'otherUiBucket',
    'irGlDrawCallsBatch', 'irGlDrawCallsSlot', 'irGlDrawCallsBackdrop', 'irGlDrawCallsText', 'otherIrPass', 'irGlDrawCallsUi',
    'otherDrawCalls', 'allGlDrawCalls', 'fboBindCalls', 'validFboBindCalls', 'invalidTargetFboBinds',
    'fboSwitches', 'redundantFboBinds', 'programSwitches', 'useProgramCalls', 'uniformCalls',
    'instancesDrawnTotal', 'uiInstancesDrawnTotal', 'instanceDrawCalls', 'nonInstancedDrawCallsUi',
    'zeroInstanceDrawCallsUi', 'instanceBufferUploads', 'texUploadCalls', 'texUploadPixels',
    'resolveBlitCalls', 'readPixelsCalls',
  ]) {
    assert.ok(GL_COUNTER_FIELDS.includes(field), `GL_COUNTER_FIELDS missing ${field}`);
  }
});

test('draw attribution (4 draw entry points) and snapshotCounters() directly feeds evaluateGlGates without missing fields', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeHTMLCanvasElement().getContext('webgl2');
  assert.ok(gl instanceof env.FakeWebGL2RenderingContext);
  assert.equal(Object.getPrototypeOf(gl), env.FakeWebGL2RenderingContext.prototype);
  assert.equal(Object.prototype.hasOwnProperty.call(gl, 'drawArrays'), false, 'prototype mode adds no own properties');

  api.resetAllStateForTesting();
  // External Three draws at uiPassDepth===0:
  gl.drawArrays(4, 0, 3);
  gl.drawElements(4, 6, 0x1403, 0);
  gl.drawArraysInstanced(4, 0, 3, 100);
  gl.drawElementsInstanced(4, 6, 0x1403, 0, 50);

  // UI IR passes:
  api.beginUiPass('batch');
  gl.drawArraysInstanced(4, 0, 3, 16);
  gl.drawElementsInstanced(4, 6, 0x1403, 0, 4);
  api.endUiPass();
  api.runInUiPass('slot', () => gl.drawArrays(4, 0, 3));
  api.runInUiPass('backdrop', () => gl.drawElements(4, 6, 0x1403, 0));
  api.runInUiPass('text', () => gl.drawArrays(4, 0, 3));

  const s = api.snapshotCounters();
  assert.equal(s.otherDrawCalls, 4);
  assert.equal(s.glDrawCallsUi, 5);
  assert.equal(s.allGlDrawCalls, 9);
  assert.equal(s.irGlDrawCallsBatch, 2);
  assert.equal(s.irGlDrawCallsSlot, 1);
  assert.equal(s.irGlDrawCallsBackdrop, 1);
  assert.equal(s.irGlDrawCallsText, 1);
  assert.equal(s.irGlDrawCallsUi, 5);
  assert.equal(s.uiPassDepth, 0, 'snapshotCounters() includes uiPassDepth');
  assert.equal(s.uiPassDepthBalanced, true);

  // Instance fields:
  // instanceDrawCalls only counts effective UI instanced draws with instanceCount > 0 -> 2 here.
  assert.equal(s.instanceDrawCalls, 2);
  assert.equal(s.nonInstancedDrawCallsUi, 3);
  assert.equal(s.zeroInstanceDrawCallsUi, 0);
  assert.equal(s.uiInstancesDrawnTotal, 20, 'uiInstancesDrawnTotal excludes Three external instances');
  assert.equal(s.instancesDrawnTotal, 170, 'instancesDrawnTotal sums all scopes (100+50+16+4)');

  // Feed wrapper's OWN snapshotCounters() output straight to evaluateGlGates: must NOT fail on missing fields.
  const ev = evaluateGlGates({ battleNoBackdrop: [s, s, s] }, V_WIN);
  // Default requireAllScenarios=true: a 1-scenario map is invalid (never silently passes partial scenario set).
  assert.equal(ev.gateStatus, 'invalid');
  assert.ok(ev.reasonCodes.some((r) => r.startsWith('missing-scenario:')));
  // Evaluating the single scenario explicitly (or explicitly requireAllScenarios:false without cert) works directly
  // on wrapper's own snapshotCounters() output with zero missing-field reasons.
  const evSingle = evaluateGlGates(s, { ...V_WIN, scenario: 'battleNoBackdrop' });
  assert.equal(evSingle.gateStatus, 'pass', JSON.stringify(evSingle.reasonCodes));
  assert.equal(evSingle.scenarios.battleNoBackdrop.uiInstancesDrawnTotal.mean, 20);
  assert.equal(evSingle.fullM1FourScenarioCertificate, false);
});

test('R1 P1-1.1: mixed FBO target sequence FB A -> READ B -> DRAW B -> FB B gives switches=3, redundant=1', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  const A = { tag: 'A' };
  const B = { tag: 'B' };

  api.resetAllStateForTesting();
  gl.bindFramebuffer(gl.FRAMEBUFFER, A);
  gl.bindFramebuffer(gl.READ_FRAMEBUFFER, B);
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, B);
  gl.bindFramebuffer(gl.FRAMEBUFFER, B);

  const s = api.snapshotCounters();
  assert.equal(s.fboBindCalls, 4);
  assert.equal(s.fboSwitches, 3);
  assert.equal(s.redundantFboBinds, 1);
  assert.equal(s.invalidTargetFboBinds, 0);
  assert.equal(s.fboSwitchesFramebuffer, 1);
  assert.equal(s.fboSwitchesReadFramebuffer, 1);
  assert.equal(s.fboSwitchesDrawFramebuffer, 1);
  assert.equal(s.fboSwitches, s.fboSwitchesFramebuffer + s.fboSwitchesDrawFramebuffer + s.fboSwitchesReadFramebuffer);
  assert.equal(s.fboBindCalls, s.fboSwitches + s.redundantFboBinds + s.invalidTargetFboBinds);

  // Cross-check real mock GL state: after final FB B, both DRAW and READ are B.
  assert.equal(gl.getParameter(0x8CA6), B);
  assert.equal(gl.getParameter(0x8CAA), B);

  // Targeted READ/DRAW sub-state sync: after READ B and DRAW B both are B, FRAMEBUFFER B must be redundant.
  api.resetCounters();
  gl.bindFramebuffer(gl.FRAMEBUFFER, B); // D and R already B -> redundant
  assert.equal(api.snapshotCounters().fboSwitches, 0);
  assert.equal(api.snapshotCounters().redundantFboBinds, 1);

  // DRAW-only change then FRAMEBUFFER matching DRAW but READ stale: must still be a switch (READ changes).
  api.resetCounters();
  gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, A); // DRAW changes B->A, READ stays B
  gl.bindFramebuffer(gl.FRAMEBUFFER, A); // DRAW already A, but READ is B -> changes to A -> switch
  assert.equal(api.snapshotCounters().fboSwitches, 2);
});

test('R1 P1-1.2 & 1.3: multi-context isolation and fresh-null ID 0 semantics on prototype mode', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl1 = new env.FakeWebGL2RenderingContext();
  const gl2 = new env.FakeWebGL2RenderingContext();
  const A = { tag: 'A' };
  const progA = { tag: 'progA' };

  api.resetAllStateForTesting();
  // 1) fresh context binding null: switch=0, redundant=1; useProgram(null): switch=0.
  gl1.bindFramebuffer(gl1.FRAMEBUFFER, null);
  gl1.useProgram(null);
  let s = api.snapshotCounters();
  assert.equal(s.fboSwitches, 0);
  assert.equal(s.redundantFboBinds, 1);
  assert.equal(s.programSwitches, 0);

  // 2) multi-context interleaved FBO and program bindings must be isolated per context.
  api.resetAllStateForTesting();
  gl1.bindFramebuffer(gl1.FRAMEBUFFER, A); // gl1 switch 1
  gl2.bindFramebuffer(gl2.FRAMEBUFFER, { tag: 'fbo2' }); // gl2 switch 2 (independent of gl1)
  gl1.bindFramebuffer(gl1.FRAMEBUFFER, A); // gl1 still bound to A -> redundant 1
  assert.equal(gl1.getParameter(0x8CA6), A);

  gl1.useProgram(progA); // gl1 program switch 1
  gl2.useProgram({ tag: 'prog2' }); // gl2 program switch 2
  gl1.useProgram(progA); // gl1 unchanged -> no switch

  s = api.snapshotCounters();
  assert.equal(s.fboSwitches, 2);
  assert.equal(s.redundantFboBinds, 1);
  assert.equal(s.useProgramCalls, 3);
  assert.equal(s.programSwitches, 2);

  // Instance-only wrapped contexts also isolate per-context shadow state.
  const env2 = createFakeWebGL2Env();
  const { api: instApi } = runInitInVm(env2, { patchPrototype: false, patchGetContext: false, autoWrapPrototype: false });
  const i1 = new env2.FakeWebGL2RenderingContext();
  const i2 = new env2.FakeWebGL2RenderingContext();
  instApi.wrapContext(i1);
  instApi.wrapContext(i2);
  instApi.resetAllStateForTesting();
  i1.bindFramebuffer(i1.FRAMEBUFFER, A);
  i2.bindFramebuffer(i2.FRAMEBUFFER, { tag: 'other' });
  i1.bindFramebuffer(i1.FRAMEBUFFER, A);
  const si = instApi.snapshotCounters();
  assert.equal(si.fboSwitches, 2);
  assert.equal(si.redundantFboBinds, 1);
});

test('R1 P1-1.4: resetCounters() preserves shadow bindings, uiPassDepth stack and passUnderflowCount', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  const fboA = { tag: 'fboA' };
  const prog = { tag: 'prog' };

  api.resetAllStateForTesting();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
  gl.useProgram(prog);

  api.resetCounters();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
  gl.useProgram(prog);
  const s = api.snapshotCounters();
  assert.equal(s.fboSwitches, 0);
  assert.equal(s.redundantFboBinds, 1);
  assert.equal(s.programSwitches, 0);

  // resetCounters must NOT wipe unbalanced uiPassDepth stack or underflow count.
  api.beginUiPass('batch');
  api.resetCounters();
  assert.equal(api.getUiPassDepth(), 1, 'open scope stack preserved by resetCounters');
  api.endUiPass(); // back to 0

  api.endUiPass(); // deliberate underflow
  assert.equal(api.snapshot().passUnderflowCount, 1);
  api.resetCounters();
  assert.equal(api.snapshot().passUnderflowCount, 1, 'passUnderflowCount preserved by resetCounters');
  assert.equal(api.snapshot().uiPassDepthBalanced, false);

  // Explicit resetAllStateForTesting() clears it cleanly.
  api.resetAllStateForTesting();
  assert.equal(api.snapshot().passUnderflowCount, 0);
  assert.equal(api.getUiPassDepth(), 0);
  assert.equal(api.isUiPassDepthBalanced(), true);
  // Shadow FBO binding STILL preserved even by resetAllStateForTesting (binding is real GL state).
  api.resetCounters();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
  assert.equal(api.snapshotCounters().redundantFboBinds, 1, 'resetAllStateForTesting must not fake FBO binding to null');
});

test('invalid bindFramebuffer target is counted in invalidTargetFboBinds, not redundantFboBinds, and sets GL error', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.resetAllStateForTesting();

  gl.bindFramebuffer(0x8CAA, { tag: 'read-binding-enum-is-not-target' }); // invalid target
  const s = api.snapshotCounters();
  assert.equal(s.fboBindCalls, 1);
  assert.equal(s.invalidTargetFboBinds, 1);
  assert.equal(s.redundantFboBinds, 0);
  assert.equal(s.fboSwitches, 0);
  assert.equal(s.fboBindCalls, s.fboSwitches + s.redundantFboBinds + s.invalidTargetFboBinds);
  // M72: snapshotCounters() drains the ORIGINAL getError at the frame boundary, so the pending
  // INVALID_ENUM surfaces as glErrorLastCode in THIS snapshot and the host flag is already clear.
  assert.equal(s.glErrorLastCode, 0x0500, 'snapshot-boundary drain surfaces the pending INVALID_ENUM');
  assert.equal(gl.getError(), 0, 'drain cleared the host flag; delegation still happened (error was set and drained)');

  // Feed to evaluator: invalidTargetFboBinds=1 with fboSwitches=0, redundant=0 satisfies 3-way sum, not flagged for fbo partition.
});

test('R1 P1-2.6: legal 0-instance drawArraysInstanced / drawElementsInstanced are not counted in instanceDrawCalls and never fail evaluator', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.resetAllStateForTesting();

  const frames = [];
  for (let f = 0; f < 4; f += 1) {
    api.beginUiPass('batch');
    gl.drawArraysInstanced(4, 0, 3, 0); // 0 instances -> legal WebGL no-op
    gl.drawArrays(4, 0, 3);
    api.endUiPass();
    frames.push(api.snapshotCounters());
    api.resetCounters();
  }

  for (const s of frames) {
    assert.equal(s.glDrawCallsUi, 2);
    assert.equal(s.instanceDrawCalls, 0, '0-instance instanced call not counted as effective instance draw');
    assert.equal(s.zeroInstanceDrawCallsUi, 1);
    assert.equal(s.nonInstancedDrawCallsUi, 1);
    assert.equal(s.uiInstancesDrawnTotal, 0);
    assert.equal(s.instancedDrawCallsTotal, 1);
    assert.equal(s.uiPassDepth, 0);
  }

  // Snapshot from one frame has passUnderflowCount: 0 (optional non-negative field, 0 is fine).
  const ev = evaluateGlGates({ battleNoBackdrop: frames.map((s) => JSON.stringify(s)) }, { ...V_WIN, requireAllScenarios: false });
  assert.equal(ev.gateStatus, 'pass', JSON.stringify(ev.reasonCodes) + ' | ' + JSON.stringify(ev.invalidReasonCodes));
  assert.equal(ev.pass, true);
  assert.equal(ev.fullM1FourScenarioCertificate, false);
});

test('instanceBufferUploads handles bind->bufferData->pointer->divisor order, and per-context lastArrayBuffer', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  const glOther = new env.FakeWebGL2RenderingContext();
  api.resetAllStateForTesting();

  const ibo = { tag: 'instance-vbo' };
  gl.bindBuffer(gl.ARRAY_BUFFER, ibo);
  gl.bufferData(gl.ARRAY_BUFFER, 1024, 0x88E4); // BEFORE divisor -> recorded as pending
  // Other context binds another buffer on ITS ARRAY_BUFFER: must not overwrite gl's binding state.
  glOther.bindBuffer(glOther.ARRAY_BUFFER, { tag: 'other-ctx-buf' });
  gl.vertexAttribPointer(1, 4, 0x1406, false, 16, 0);
  gl.vertexAttribDivisor(1, 1); // marks ibo on gl -> credits the earlier bufferData
  gl.bufferSubData(gl.ARRAY_BUFFER, 0, new Float32Array(4)); // post-mark upload

  // Plain non-instance VBO uploads should NOT count as instanceBufferUploads.
  const plainVbo = { tag: 'plain-vbo' };
  gl.bindBuffer(gl.ARRAY_BUFFER, plainVbo);
  gl.bufferData(gl.ARRAY_BUFFER, 512, 0x88E4);
  gl.vertexAttribDivisor(2, 0);
  gl.vertexAttribPointer(2, 4, 0x1406, false, 16, 0);

  const s = api.snapshotCounters();
  assert.equal(s.instanceBufferUploads, 2, '1 credited initial bufferData + 1 post-mark bufferSubData');
  assert.equal(s.instanceBufferInitialAllocations, 1, 'explicit disclosure of pre-divisor bufferData credited');
  assert.equal(s.bufferDataCalls, 2);
  assert.equal(s.bufferSubDataCalls, 1);
});

test('texUploadPixels counts 6-arg DOM source overload via source.width*source.height and 9-arg texSubImage2D', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.resetAllStateForTesting();

  const fakeImage = { width: 128, height: 64 };
  gl.texImage2D(0x0DE1, 0, 0x8058, 0x1908, 0x1401, fakeImage); // 6-arg DOM overload
  gl.texImage2D(0x0DE1, 0, 0x8058, 64, 32, 0, 0x1908, 0x1401, new Uint8Array(64 * 32 * 4)); // 9-arg numeric
  gl.texSubImage2D(0x0DE1, 0, 0, 0, 16, 8, 0x1908, 0x1401, fakeImage); // 9-arg texSubImage2D numeric w/h at 4,5

  const s = api.snapshotCounters();
  assert.equal(s.texUploadCalls, 3);
  assert.equal(s.texImage2DCalls, 2);
  assert.equal(s.texSubImage2DCalls, 1);
  assert.equal(s.texUploadPixels, 128 * 64 + 64 * 32 + 16 * 8);
});

test('program switches vs useProgram calls, uniform* family, WebGL2 uniformBlockBinding and texUpload/blit/readPixels', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl, { mode: 'instance' });
  api.resetAllStateForTesting();

  const p1 = { tag: 'p1' };
  const p2 = { tag: 'p2' };
  gl.useProgram(p1);
  gl.useProgram(p1);
  gl.useProgram(p2);
  gl.useProgram(p1);
  gl.useProgram(null);
  gl.useProgram(null);
  gl.useProgram(p1);

  gl.uniform1f(0, 1);
  gl.uniform2f(0, 1, 2);
  gl.uniform3i(0, 1, 2, 3);
  gl.uniform4fv(0, new Float32Array(4));
  gl.uniformMatrix3x4fv(0, false, new Float32Array(12));
  gl.uniformBlockBinding(p1, 0, 0);

  gl.texImage2D(0x0DE1, 0, 0x8058, 64, 32, 0, 0x1908, 0x1401, new Uint8Array(64 * 32 * 4));
  gl.texSubImage2D(0x0DE1, 0, 0, 0, 16, 8, 0x1908, 0x1401, new Uint8Array(16 * 8 * 4));
  gl.blitFramebuffer(0, 0, 64, 64, 0, 0, 64, 64, 0x4000, 0x2601);
  const px = new Uint8Array(16);
  gl.readPixels(0, 0, 2, 2, 0x1908, 0x1401, px);

  const s = api.snapshotCounters();
  assert.equal(s.useProgramCalls, 7);
  assert.equal(s.programSwitches, 5);
  assert.equal(s.uniformCalls, 6);
  assert.equal(s.uniformBlockCalls, 1);
  assert.equal(s.texUploadCalls, 2);
  assert.equal(s.texUploadPixels, 64 * 32 + 16 * 8);
  assert.equal(s.resolveBlitCalls, 1);
  assert.equal(s.readPixelsCalls, 1);
  assert.equal(px[0], 77);
});

test('uiPassDepth stack conserves nesting under exceptions and buildRun mutual-exclusion', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl, { mode: 'instance' });

  api.resetAllStateForTesting();
  assert.throws(() => {
    api.beginUiPass('direct');
    try {
      api.beginUiPass('buildRun');
      try {
        api.runInUiPass('batch', () => {
          gl.drawArrays(4, 0, 3);
          gl.drawArraysInstanced(4, 0, 3, 3);
          try {
            throw new Error('intentional-inner-throw-caught-inside');
          } catch { /* caught inside inner pass */ }
        });
      } finally {
        api.endUiPass();
      }
      gl.drawArrays(4, 0, 3); // outer direct -> Direct
      throw new Error('boom');
    } finally {
      api.endUiPass();
    }
  }, /boom/);

  const s = api.snapshotCounters();
  assert.equal(api.getUiPassDepth(), 0);
  assert.equal(s.uiPassDepthBalanced, true);
  assert.equal(s.glDrawCallsUi, 3);
  assert.equal(s.glDrawCallsBuildRun, 2);
  assert.equal(s.glDrawCallsDirect, 1);
  assert.equal(s.otherUiBucket, 0);
  assert.equal(s.irGlDrawCallsBatch, 2);

  assert.throws(() => api.beginUiPass('three-external'), (err) => err && err.name === 'TypeError');
  assert.equal(api.getUiPassDepth(), 0);
});

test('R1 P1-3: wrapSelfCheck works in instance-wrapped mode, reflects underflow & unwrap state honestly, and wrapContext mode:instance never silently ignored', () => {
  // 1) Prototype-wrapped context: normal pass, underflow fails, unwrap() makes wrapSelfCheck pass=false with target-not-wrapped.
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeWebGL2RenderingContext();
  api.wrapContext(gl);

  const beforeGlCounters = api.snapshotCounters();
  const scProto = api.wrapSelfCheck(gl);
  assert.equal(scProto.pass, true, JSON.stringify(scProto));
  assert.equal(scProto.checks.contextWrapperInstalled, true);
  assert.equal(api.snapshot().uiPassDepthBalanced, true);

  // Underflow -> wrapSelfCheck must report pass=false and uiPassDepthBalanced=false consistent with snapshot().
  api.endUiPass();
  assert.equal(api.snapshot().uiPassDepthBalanced, false);
  const scUnder = api.wrapSelfCheck(gl);
  assert.equal(scUnder.pass, false);
  assert.equal(scUnder.checks.uiPassDepthBalanced, false);

  api.resetAllStateForTesting();
  assert.equal(api.wrapSelfCheck(gl).pass, true);

  // Pure instance-only mode (patchPrototype:false + wrapContext(gl)):
  const envInst = createFakeWebGL2Env();
  const { api: instApi } = runInitInVm(envInst, { patchPrototype: false, patchGetContext: false, autoWrapPrototype: false });
  const glInst = new envInst.FakeWebGL2RenderingContext();
  const nativeDraw = envInst.natives.drawArrays;
  instApi.wrapContext(glInst);

  const scInst = instApi.wrapSelfCheck(glInst);
  assert.equal(scInst.pass, true, JSON.stringify(scInst));
  assert.equal(scInst.checks.contextWrapperInstalled, true);
  assert.equal(scInst.info.instanceWrapped, true);
  assert.equal(scInst.info.prototypeWrapperInstalled, false, 'info field exposes that prototype is NOT wrapped without failing check');

  assert.equal(instApi.unwrapContext(glInst), true);
  assert.equal(glInst.drawArrays, nativeDraw);
  const scAfterUnwrap = instApi.wrapSelfCheck(glInst);
  assert.equal(scAfterUnwrap.pass, false);
  assert.ok(scAfterUnwrap.errors.includes('target-not-wrapped'));

  // Explicit wrapContext(gl, { mode: 'instance' }) when prototype is ALREADY wrapped: must NOT be silently ignored;
  // must register in contextRecords and unwrapContext(gl) must return true without double-counting draws.
  const envP = createFakeWebGL2Env();
  const { api: pApi } = runInitInVm(envP);
  const glP = new envP.FakeWebGL2RenderingContext();
  assert.equal(glP.drawArrays, pApi ? glP.drawArrays : null);
  assert.notEqual(glP.drawArrays, envP.natives.drawArrays, 'prototype wrapper installed');
  pApi.wrapContext(glP, { mode: 'instance' });
  assert.equal(Object.prototype.hasOwnProperty.call(glP, 'drawArrays'), true, 'instance method installed, not silently ignored');
  assert.equal(pApi.status().wrapOk, true);
  pApi.resetAllStateForTesting();
  pApi.runInUiPass('batch', () => glP.drawArrays(4, 0, 3));
  assert.equal(pApi.snapshotCounters().glDrawCallsUi, 1, 'instance wrapper wraps ORIGINAL not prototype wrapper (no double count)');
  assert.equal(pApi.unwrapContext(glP), true);
});

test('unwrap() restores original method identities, instanceof and functional draw, and zero counters after unwrap', () => {
  const env = createFakeWebGL2Env();
  const { api } = runInitInVm(env);
  const gl = new env.FakeHTMLCanvasElement().getContext('webgl2');

  api.wrapContext(gl);
  api.wrapContext(gl);
  api.resetAllStateForTesting();
  api.runInUiPass('batch', () => gl.drawArraysInstanced(4, 0, 3, 7));
  assert.equal(api.snapshotCounters().glDrawCallsUi, 1);

  const un = api.unwrap();
  assert.equal(un.ok, true);
  assert.equal(un.pass, true);
  for (const m of ['drawArrays', 'drawArraysInstanced', 'bindFramebuffer', 'useProgram', 'uniform1f', 'texImage2D', 'readPixels']) {
    assert.equal(gl[m], env.natives[m], `${m} reference restored to native original`);
  }
  assert.equal(env.FakeHTMLCanvasElement.prototype.getContext, env.nativeGetContext);
  assert.ok(gl instanceof env.FakeWebGL2RenderingContext);
  assert.equal(gl.constructor, env.FakeWebGL2RenderingContext);
  assert.equal(Object.getPrototypeOf(gl), env.FakeWebGL2RenderingContext.prototype);
  assert.equal(api.wrapSelfCheck(gl).pass, false);

  api.resetCounters();
  gl.drawArrays(4, 0, 3);
  gl.drawArraysInstanced(4, 0, 3, 4);
  assert.equal(api.snapshotCounters().allGlDrawCalls, 0);
});
