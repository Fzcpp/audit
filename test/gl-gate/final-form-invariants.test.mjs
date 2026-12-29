// M72: final-form WebGL2 gate invariants (state/draw, no-query steady state, resource lifetime).
// Pure Node + mock GL, zero browser. evaluateFinalFormInvariants lives in gl-gate-evaluator.mjs;
// wrapper counters live in gl-counter-init.mjs; the mock runner lives in run-gl-gate-verify.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateFinalFormInvariants,
  evaluateGlGates,
  validateCounterFrame,
  GL_GATE_THRESHOLDS,
  FINAL_FORM_INVARIANT_SCHEMA,
  FINAL_FORM_INVARIANT_CHECK_IDS,
  FINAL_FORM_INVARIANT_COUNTER_FIELDS,
} from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import {
  buildAuditGlCounterInitScript,
  AUDIT_GL_COUNTER_VERSION,
  AUDIT_GL_GATE_GLOBAL,
  GL_COUNTER_FIELDS,
} from '../../tools/gl-gate/gl-counter-init.mjs';
import { runLocalMockSelfCheck } from '../../tools/gl-gate/run-gl-gate-verify.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVALUATOR_PATH = path.resolve(TEST_DIR, '../../tools/gl-gate/gl-gate-evaluator.mjs');

function selfCheck(overrides = {}) {
  const checks = {
    contextWrapperInstalled: true,
    wrapperInstallOk: true,
    noProxyUsed: true,
    instanceofWebGL2: true,
    constructorIntact: true,
    prototypeChainIntact: true,
    drawMethodIsWrapped: true,
    allCounterIdentitiesHold: true,
    scopeExceptionSafe: true,
    selfCheckLeftCountersUnchanged: true,
    uiPassDepthBalanced: true,
    uiPassDepthZero: true,
  };
  const info = {
    prototypeWrapperInstalled: true,
    instanceWrapped: true,
    passEnters: 2,
    passExits: 2,
    passUnderflowCount: 0,
    counterIdentities: { totalDraw: true, fboBindPartition: true },
  };
  return {
    pass: true,
    readOnly: true,
    glStateTouched: false,
    uiPassDepth: 0,
    errors: [],
    checks: { ...checks, ...(overrides.checks || {}) },
    info: { ...info, ...(overrides.info || {}) },
    ...overrides,
  };
}

function invariantFrame(phase, counters = {}) {
  const ui = 6;
  const other = 2;
  const nonInst = 3;
  const inst = ui - nonInst;
  return {
    phase,
    glDrawCallsUi: ui,
    glDrawCallsDirect: 0,
    glDrawCallsBuildRun: 0,
    otherUiBucket: ui,
    glDrawCallsTypora: 0,
    irGlDrawCallsBatch: inst,
    irGlDrawCallsSlot: 0,
    irGlDrawCallsBackdrop: 1,
    irGlDrawCallsText: 2,
    otherIrPass: 0,
    irGlDrawCallsUi: ui,
    otherDrawCalls: other,
    allGlDrawCalls: ui + other,
    fboBindCalls: 4,
    validFboBindCalls: 4,
    invalidTargetFboBinds: 0,
    fboSwitches: 2,
    redundantFboBinds: 2,
    fboBindCallsFramebuffer: 2,
    fboBindCallsDrawFramebuffer: 1,
    fboBindCallsReadFramebuffer: 1,
    fboSwitchesFramebuffer: 1,
    fboSwitchesDrawFramebuffer: 1,
    fboSwitchesReadFramebuffer: 0,
    programSwitches: 2,
    useProgramCalls: 3,
    uniformCalls: 5,
    uniformBlockCalls: 0,
    instancesDrawnTotal: inst * 4,
    uiInstancesDrawnTotal: inst * 4,
    instanceDrawCalls: inst,
    nonInstancedDrawCallsUi: nonInst,
    zeroInstanceDrawCallsUi: 0,
    instanceBufferUploads: 0,
    bufferDataCalls: 0,
    bufferSubDataCalls: 0,
    texUploadCalls: 0,
    texUploadPixels: 0,
    resolveBlitCalls: 0,
    readPixelsCalls: 0,
    fboStateQueryCalls: 0,
    programStateQueryCalls: 0,
    vaoStateQueryCalls: 0,
    glErrorCalls: 0,
    glErrorLastCode: 0,
    resourceCreates: 2,
    resourceDeletes: 0,
    resourceLive: 2,
    uiPassDepth: 0,
    passUnderflowCount: 0,
    ...counters,
  };
}

function cleanFrames() {
  return [
    invariantFrame('warmup'),
    invariantFrame('steady'),
    invariantFrame('steady'),
    invariantFrame('teardown', { resourceDeletes: 2, resourceLive: 0 }),
  ];
}

const VALID = { wrapperSelfCheck: selfCheck() };

test('M72: clean warmup/steady/teardown frames pass all six invariant checks', () => {
  const res = evaluateFinalFormInvariants(cleanFrames(), VALID);
  assert.equal(res.schema, FINAL_FORM_INVARIANT_SCHEMA);
  assert.equal(res.gateStatus, 'pass', JSON.stringify(res.reasonCodes));
  assert.equal(res.pass, true);
  assert.deepEqual(res.reasonCodes, ['ok']);
  assert.deepEqual(res.checkIds, [...FINAL_FORM_INVARIANT_CHECK_IDS]);
  for (const id of FINAL_FORM_INVARIANT_CHECK_IDS) {
    assert.equal(res.checks[id].pass, true, `check ${id} failed: ${JSON.stringify(res.checks[id])}`);
  }
  assert.equal(res.formalWindow, false);
  assert.equal(res.formalM1GlGateRunOnRealGames, false);
  assert.equal(res.steadyFrameCount, 2);
  assert.equal(res.warmupFrameCount, 1);
  assert.equal(res.teardownFrameCount, 1);
  assert.equal(res.intervalsChecked, 1);
});

test('M72: official thresholds stay frozen and invariant module stays browser-safe', () => {
  assert.deepEqual({ ...GL_GATE_THRESHOLDS }, {
    battleNoBackdrop: 40,
    battleTwoLiveBackdrop: 120,
    deckScrollPrebaked: 45,
    deckScrollLive: 100,
  });
  assert.equal(Object.isFrozen(GL_GATE_THRESHOLDS), true);
  assert.equal(Object.isFrozen(FINAL_FORM_INVARIANT_COUNTER_FIELDS), true);
  const src = fs.readFileSync(EVALUATOR_PATH, 'utf8');
  assert.equal(/from\s+['"]node:/.test(src) || /require\s*\(\s*['"]node:/.test(src), false);
  assert.equal(AUDIT_GL_COUNTER_VERSION, 2);
  for (const f of FINAL_FORM_INVARIANT_COUNTER_FIELDS) {
    assert.ok(GL_COUNTER_FIELDS.includes(f), `GL_COUNTER_FIELDS missing ${f}`);
  }
});

test('M72: missing self-check, unknown option, and relaxation option fail closed (invalid)', () => {
  const noSelf = evaluateFinalFormInvariants(cleanFrames());
  assert.equal(noSelf.gateStatus, 'invalid');
  assert.equal(noSelf.pass, false);
  assert.ok(noSelf.invalidReasons.includes('wrapper-self-check-missing'));

  const unknown = evaluateFinalFormInvariants(cleanFrames(), { ...VALID, relax: true });
  assert.equal(unknown.gateStatus, 'invalid');
  assert.ok(unknown.invalidReasons.some((r) => r.startsWith('unknown-invariant-option')));

  const relaxed = evaluateFinalFormInvariants(cleanFrames(), { ...VALID, requireCleanTeardown: false });
  assert.equal(relaxed.gateStatus, 'invalid');
  assert.ok(relaxed.invalidReasons.includes('invariant-option-relaxation:requireCleanTeardown'));

  const badSelf = evaluateFinalFormInvariants(cleanFrames(), {
    wrapperSelfCheck: selfCheck({ pass: false, checks: { drawMethodIsWrapped: false } }),
  });
  assert.equal(badSelf.gateStatus, 'invalid');
  assert.ok(badSelf.invalidReasons.includes('wrapper-self-check-pass-not-true'));
  assert.ok(badSelf.invalidReasons.includes('wrapper-self-check-check-not-true:drawMethodIsWrapped'));
});

test('M72: missing frames, missing phase, and missing invariant fields are invalid', () => {
  assert.equal(evaluateFinalFormInvariants(null, VALID).gateStatus, 'invalid');
  assert.equal(evaluateFinalFormInvariants([], VALID).gateStatus, 'invalid');

  const noPhase = cleanFrames().map((f) => {
    const copy = { ...f };
    delete copy.phase;
    return copy;
  });
  const res = evaluateFinalFormInvariants(noPhase, VALID);
  assert.equal(res.gateStatus, 'invalid');
  assert.ok(res.invalidReasons.some((r) => r.startsWith('invariant-frame-phase-invalid')));

  const missingField = cleanFrames();
  delete missingField[1].fboStateQueryCalls;
  const res2 = evaluateFinalFormInvariants(missingField, VALID);
  assert.equal(res2.gateStatus, 'invalid');
  assert.ok(res2.invalidReasons.some((r) => r.includes('missing-invariant-field:fboStateQueryCalls')));
});

test('M72: broken draw identity and negative invariant counters are invalid', () => {
  const badIdentity = cleanFrames();
  badIdentity[1] = { ...badIdentity[1], allGlDrawCalls: badIdentity[1].allGlDrawCalls + 1 };
  const res = evaluateFinalFormInvariants(badIdentity, VALID);
  assert.equal(res.gateStatus, 'invalid');
  assert.equal(res.checks['state-draw-identities'].pass, false);

  const negative = cleanFrames();
  negative[1] = { ...negative[1], fboStateQueryCalls: -1 };
  const res2 = evaluateFinalFormInvariants(negative, VALID);
  assert.equal(res2.gateStatus, 'invalid');
  assert.ok(res2.invalidReasons.some((r) => r.includes('fboStateQueryCalls')) || res2.invalidReasons.some((r) => r.includes('steady-counter')));

  // Lifetime partition broken on a single frame: invalid even when teardown looks clean.
  const partition = cleanFrames();
  partition[1] = { ...partition[1], resourceLive: 99 };
  const res3 = evaluateFinalFormInvariants(partition, VALID);
  assert.equal(res3.gateStatus, 'invalid');
  assert.equal(res3.checks['state-draw-identities'].pass, false);
});

test('M72: steady-state query/resource/readPixels deltas fail (not invalid)', () => {
  const cases = [
    [{ fboStateQueryCalls: 1 }, 'fboStateQueryCalls'],
    [{ programStateQueryCalls: 2 }, 'programStateQueryCalls'],
    [{ vaoStateQueryCalls: 1 }, 'vaoStateQueryCalls'],
    [{ readPixelsCalls: 1 }, 'readPixelsCalls'],
    [{ resourceCreates: 3, resourceLive: 3 }, 'resourceCreates'],
  ];
  for (const [patch, field] of cases) {
    const frames = cleanFrames();
    // steady index 2 receives the +delta; teardown must follow the SAME live count.
    frames[2] = { ...frames[2], ...patch };
    if (patch.resourceCreates) {
      frames[3] = { ...frames[3], resourceCreates: 3, resourceDeletes: 3, resourceLive: 0 };
    } else {
      frames[3] = { ...frames[3] };
    }
    const res = evaluateFinalFormInvariants(frames, VALID);
    assert.equal(res.gateStatus, 'fail', `${field}: ${JSON.stringify(res.reasonCodes)}`);
    assert.ok(res.failures.some((r) => r.includes(field)), `${field}: ${JSON.stringify(res.failures)}`);
  }
});

test('M72: non-zero GL error code and dirty teardown fail; clean teardown passes', () => {
  const dirty = cleanFrames();
  dirty[2] = { ...dirty[2], glErrorLastCode: 1282 };
  const resDirty = evaluateFinalFormInvariants(dirty, VALID);
  assert.equal(resDirty.gateStatus, 'fail');
  assert.equal(resDirty.checks['gl-errors-clean'].pass, false);
  assert.ok(resDirty.failures.some((r) => r.startsWith('gl-error-nonzero:1282')));

  // No teardown frame: final steady live count stays 2 -> fail (not invalid).
  const noTeardown = cleanFrames().slice(0, 3);
  const resNo = evaluateFinalFormInvariants(noTeardown, VALID);
  assert.equal(resNo.gateStatus, 'fail');
  assert.equal(resNo.checks['resource-lifetime-balanced'].pass, false);
  assert.ok(resNo.failures.includes('resource-live-not-clean-at-teardown:2'));

  // Teardown with a leftover handle: fail.
  const leftover = cleanFrames();
  leftover[3] = { ...leftover[3], resourceDeletes: 1, resourceLive: 1 };
  const resLeft = evaluateFinalFormInvariants(leftover, VALID);
  assert.equal(resLeft.gateStatus, 'fail');
  assert.ok(resLeft.failures.includes('resource-live-not-clean-at-teardown:1'));
});

test('M72: warmup-to-steady boundary is never a steady interval', () => {
  const frames = [
    invariantFrame('warmup', { fboStateQueryCalls: 7 }),
    invariantFrame('steady', { fboStateQueryCalls: 7 }),
    invariantFrame('steady', { fboStateQueryCalls: 7 }),
    invariantFrame('teardown', { resourceDeletes: 2, resourceLive: 0, fboStateQueryCalls: 9 }),
  ];
  const res = evaluateFinalFormInvariants(frames, VALID);
  assert.equal(res.gateStatus, 'pass', JSON.stringify(res.reasonCodes));
  assert.equal(res.checks['steady-state-no-queries'].measured.fboStateQueryCalls, 0);
  assert.equal(res.checks['steady-state-no-queries'].measured.intervalsChecked, 1);
});

test('M72 r2: JSON-string frames with a shadowed/conflicting phase tag are invalid', () => {
  const warmupStr = JSON.stringify(invariantFrame('warmup'));
  const steadyA = invariantFrame('steady');
  const steadyB = invariantFrame('steady');
  const teardownStr = JSON.stringify(invariantFrame('teardown', { resourceDeletes: 2, resourceLive: 0 }));

  // Baseline: plain JSON-string frames whose tag and parsed phase agree PASS.
  const good = evaluateFinalFormInvariants(
    [warmupStr, JSON.stringify(steadyA), JSON.stringify(steadyB), teardownStr], VALID);
  assert.equal(good.gateStatus, 'pass', JSON.stringify(good.reasonCodes));

  // Regression (reviewer probe): an earlier conflicting "phase" tag shadows the parsed
  // phase. JSON.parse collapses duplicates (last wins -> 'steady'), so the old first-match
  // regex read 'warmup' and never fired invariant-frame-phase-mismatch. Must be invalid
  // with the mismatch reason, REGARDLESS of downstream steady-count outcomes.
  const shadowed = `{"phase":"warmup",${JSON.stringify(steadyA).slice(1)}`;
  const resShadowed = evaluateFinalFormInvariants(
    [warmupStr, shadowed, JSON.stringify(steadyB), teardownStr], VALID);
  assert.equal(resShadowed.gateStatus, 'invalid', JSON.stringify(resShadowed.reasonCodes));
  assert.ok(resShadowed.invalidReasons.includes('invariant-frame-phase-mismatch@1'),
    JSON.stringify(resShadowed.invalidReasons));

  // Reverse defect: first matching tag, later conflicting nested phase — must not pass silently.
  const nestedConflict = JSON.stringify({ ...steadyA, meta: { phase: 'teardown' } });
  const resNested = evaluateFinalFormInvariants(
    [warmupStr, nestedConflict, JSON.stringify(steadyB), teardownStr], VALID);
  assert.equal(resNested.gateStatus, 'invalid', JSON.stringify(resNested.reasonCodes));
  assert.ok(resNested.invalidReasons.includes('invariant-frame-phase-mismatch@1'),
    JSON.stringify(resNested.invalidReasons));

  // Phase carried only inside a {gl} envelope (merged record resolves to 'steady') but not
  // at the parsed top level: JSON-string frames must carry phase inline at the top level.
  const envelopeOnly = JSON.stringify({ gl: { ...steadyA }, label: 'envelope' });
  const resEnvelope = evaluateFinalFormInvariants(
    [warmupStr, envelopeOnly, JSON.stringify(steadyB), teardownStr], VALID);
  assert.equal(resEnvelope.gateStatus, 'invalid', JSON.stringify(resEnvelope.reasonCodes));
  assert.ok(resEnvelope.invalidReasons.includes('invariant-frame-phase-mismatch@1'),
    JSON.stringify(resEnvelope.invalidReasons));

  // Object envelopes are unaffected: {gl} envelope with top-level phase stays a valid path.
  const objectEnvelope = evaluateFinalFormInvariants(
    [warmupStr, { gl: { ...steadyA }, phase: 'steady' }, JSON.stringify(steadyB), teardownStr], VALID);
  assert.equal(objectEnvelope.gateStatus, 'pass', JSON.stringify(objectEnvelope.reasonCodes));
});

function makeMockEnv() {
  const log = [];
  let errorFlag = 0;
  const proto = {
    drawArrays() { log.push('drawArrays'); },
    drawElements() { log.push('drawElements'); },
    drawArraysInstanced() { log.push('drawArraysInstanced'); },
    drawElementsInstanced() { log.push('drawElementsInstanced'); },
    bindFramebuffer() { log.push('bindFramebuffer'); },
    useProgram() { log.push('useProgram'); },
    uniform1f() { log.push('uniform1f'); },
    uniformBlockBinding() { log.push('uniformBlockBinding'); },
    bindBuffer() { log.push('bindBuffer'); },
    vertexAttribDivisor() { log.push('vertexAttribDivisor'); },
    vertexAttribPointer() { log.push('vertexAttribPointer'); },
    bufferData() { log.push('bufferData'); },
    bufferSubData() { log.push('bufferSubData'); },
    texImage2D() { log.push('texImage2D'); },
    texSubImage2D() { log.push('texSubImage2D'); },
    blitFramebuffer() { log.push('blitFramebuffer'); },
    readPixels() { log.push('readPixels'); },
    getParameter(p) { log.push('getParameter:' + p); return p === 0x0D33 ? 8192 : 0; },
    getError() { const code = errorFlag; errorFlag = 0; return code; },
    createBuffer() { log.push('createBuffer'); return { kind: 'buffer' }; },
    createTexture() { log.push('createTexture'); return { kind: 'texture' }; },
    createProgram() { log.push('createProgram'); return { kind: 'program' }; },
    createShader() { log.push('createShader'); return { kind: 'shader' }; },
    createFramebuffer() { log.push('createFramebuffer'); return { kind: 'framebuffer' }; },
    createRenderbuffer() { log.push('createRenderbuffer'); return { kind: 'renderbuffer' }; },
    createVertexArray() { log.push('createVertexArray'); return { kind: 'vertexArray' }; },
    createSampler() { log.push('createSampler'); return { kind: 'sampler' }; },
    createTransformFeedback() { log.push('createTransformFeedback'); return { kind: 'transformFeedback' }; },
    createQuery() { log.push('createQuery'); return { kind: 'query' }; },
    deleteBuffer() { log.push('deleteBuffer'); },
    deleteTexture() { log.push('deleteTexture'); },
    deleteProgram() { log.push('deleteProgram'); },
    deleteShader() { log.push('deleteShader'); },
    deleteFramebuffer() { log.push('deleteFramebuffer'); },
    deleteRenderbuffer() { log.push('deleteRenderbuffer'); },
    deleteVertexArray() { log.push('deleteVertexArray'); },
    deleteSampler() { log.push('deleteSampler'); },
    deleteTransformFeedback() { log.push('deleteTransformFeedback'); },
    deleteQuery() { log.push('deleteQuery'); },
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb[AUDIT_GL_GATE_GLOBAL];
  const gl = Object.create(proto);
  Object.assign(gl, { FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892, TRIANGLES: 4 });
  api.wrapContext(gl);
  return { api, gl, proto, log, setError(code) { errorFlag = code; } };
}

test('M72 wrapper: state queries counted by pname bucket; MAX_TEXTURE_SIZE exempt', () => {
  const { api, gl } = makeMockEnv();
  api.resetAllStateForTesting();
  gl.getParameter(0x8CA6); // FRAMEBUFFER_BINDING
  gl.getParameter(0x8CA9); // DRAW_FRAMEBUFFER_BINDING
  gl.getParameter(0x8CAA); // READ_FRAMEBUFFER_BINDING (binding pname, not bind target)
  gl.getParameter(0x8CA8); // READ_FRAMEBUFFER bind-target enum: never a binding pname, must stay uncounted
  gl.getParameter(0x8B8D); // CURRENT_PROGRAM
  gl.getParameter(0x85B5); // VERTEX_ARRAY_BINDING
  gl.getParameter(0x0D33); // MAX_TEXTURE_SIZE: exempt
  const s = api.snapshotCounters();
  assert.equal(s.fboStateQueryCalls, 3);
  assert.equal(s.programStateQueryCalls, 1);
  assert.equal(s.vaoStateQueryCalls, 1);
  assert.equal(s.glErrorCalls, 0, 'snapshot drain uses ORIGINAL getError, never counted');

  // The same queries make the frame fail-closed for the invariant gate (deterministic teeth).
  const frame = { ...s, phase: 'steady' };
  assert.equal(validateCounterFrame(frame).valid, true, 'queries alone do not break draw identities');
});

test('M72 wrapper: resource lifetime tracks creates/deletes, null delete is a no-op', () => {
  const { api, gl } = makeMockEnv();
  api.resetAllStateForTesting();
  const buf = gl.createBuffer();
  const tex = gl.createTexture();
  const prog = gl.createProgram();
  let s = api.snapshotCounters();
  assert.equal(s.resourceCreates, 3);
  assert.equal(s.resourceDeletes, 0);
  assert.equal(s.resourceLive, 3);

  gl.deleteBuffer(buf);
  gl.deleteTexture(null); // specified no-op: must not decrement
  gl.deleteProgram(prog);
  s = api.snapshotCounters();
  assert.equal(s.resourceDeletes, 2);
  assert.equal(s.resourceLive, 1);
  assert.equal(s.resourceLive, s.resourceCreates - s.resourceDeletes);

  // Deleting an untracked foreign handle must not drive the count negative.
  gl.deleteShader({ kind: 'foreign' });
  s = api.snapshotCounters();
  assert.equal(s.resourceLive, 1);
  assert.equal(s.resourceCreates, 3);
  assert.equal(s.resourceDeletes, 2);
});

test('M72 wrapper: pending GL error surfaces in next snapshot drain; getError counted', () => {
  const { api, gl, setError } = makeMockEnv();
  api.resetAllStateForTesting();
  setError(1282);
  let s = api.snapshotCounters();
  assert.equal(s.glErrorLastCode, 1282, 'snapshot drain surfaces the pending error');
  assert.equal(s.glErrorCalls, 0, 'drain is readback-exempt diagnostics, not a user query');
  s = api.snapshotCounters();
  assert.equal(s.glErrorLastCode, 0, 'drain cleared the host flag');

  setError(1280);
  const code = gl.getError();
  assert.equal(code, 1280);
  s = api.snapshotCounters();
  assert.equal(s.glErrorCalls, 1, 'user getError is counted exactly once');
  assert.equal(s.glErrorLastCode, 0, 'the next snapshot drain re-reads the (now clean) host flag');
});

test('M72 wrapper: runLocalMockSelfCheck finalFormInvariants section passes through evaluateGlGates', () => {
  const res = runLocalMockSelfCheck();
  assert.equal(res.pass, true, JSON.stringify(Object.entries(res.sections).filter(([, s]) => !s.pass)));
  const section = res.sections.finalFormInvariants;
  assert.ok(section, 'finalFormInvariants section must be present');
  assert.equal(section.pass, true, JSON.stringify(section));
  assert.equal(section.gateStatus, 'pass');
  assert.equal(section.mockLiveHandles, 0);
  for (const m of section.steadyMeasured) {
    assert.equal(m.fboStateQueryCalls, 0);
    assert.equal(m.programStateQueryCalls, 0);
    assert.equal(m.vaoStateQueryCalls, 0);
    assert.equal(m.readPixelsCalls, 0);
    assert.equal(m.glErrorLastCode, 0);
  }
  // The mock's own snapshots must still satisfy the four-scenario draw gate shape.
  const win = { windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true };
  const frame = {
    phase: 'steady',
    glDrawCallsUi: 2, glDrawCallsDirect: 0, glDrawCallsBuildRun: 0, otherUiBucket: 2,
    irGlDrawCallsBatch: 1, irGlDrawCallsSlot: 0, irGlDrawCallsBackdrop: 0, irGlDrawCallsText: 1, otherIrPass: 0, irGlDrawCallsUi: 2,
    otherDrawCalls: 1, allGlDrawCalls: 3,
    fboBindCalls: 1, fboSwitches: 1, redundantFboBinds: 0, invalidTargetFboBinds: 0,
    programSwitches: 1, useProgramCalls: 1, uniformCalls: 0,
    instancesDrawnTotal: 4, uiInstancesDrawnTotal: 4, instanceDrawCalls: 1, nonInstancedDrawCallsUi: 1, zeroInstanceDrawCallsUi: 0,
    uiPassDepth: 0,
    fboStateQueryCalls: 0, programStateQueryCalls: 0, vaoStateQueryCalls: 0,
    glErrorCalls: 0, glErrorLastCode: 0, resourceCreates: 0, resourceDeletes: 0, resourceLive: 0,
  };
  const gated = evaluateGlGates([frame], { ...win, scenario: 'battleNoBackdrop' });
  assert.equal(gated.pass, true, JSON.stringify(gated.reasonCodes));
});
