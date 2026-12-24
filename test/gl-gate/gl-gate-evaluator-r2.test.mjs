import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import { evaluateGlGates, GL_GATE_SCENARIO_ALIASES } from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import { buildAuditGlCounterInitScript } from '../../tools/gl-gate/gl-counter-init.mjs';

const V = Object.freeze({
  windowValid: true,
  chromeLockHeld: true,
  uiPassDepthBalanced: true,
  wrapperLosslessPass: true,
});

const WINDOW_FLAGS = ['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced', 'wrapperLosslessPass'];

function makeFrame(ui, other = 5) {
  const nonInst = ui >= 2 ? Math.min(2, ui - (ui >= 3 ? 1 : 0)) : ui;
  const inst = Math.max(0, ui - nonInst);
  const back = nonInst > 0 ? 1 : 0;
  const text = Math.max(0, nonInst - back);
  const instTotal = inst > 0 ? inst * 8 : 0;
  return {
    glDrawCallsUi: ui,
    glDrawCallsDirect: 0,
    glDrawCallsBuildRun: 0,
    otherUiBucket: ui,
    irGlDrawCallsBatch: inst,
    irGlDrawCallsSlot: 0,
    irGlDrawCallsBackdrop: back,
    irGlDrawCallsText: text,
    otherIrPass: 0,
    irGlDrawCallsUi: ui,
    otherDrawCalls: other,
    allGlDrawCalls: ui + other,
    fboBindCalls: 4,
    fboSwitches: 3,
    redundantFboBinds: 1,
    invalidTargetFboBinds: 0,
    validFboBindCalls: 4,
    programSwitches: 2,
    useProgramCalls: 4,
    uniformCalls: 6,
    instancesDrawnTotal: instTotal,
    uiInstancesDrawnTotal: instTotal,
    instanceDrawCalls: inst,
    nonInstancedDrawCallsUi: nonInst,
    zeroInstanceDrawCallsUi: 0,
    uiPassDepth: 0,
  };
}

function recs(ui, other = 5, n = 10) {
  return Array.from({ length: n }, () => JSON.stringify(makeFrame(ui, other)));
}

function goodMap() {
  return {
    battleNoBackdrop: recs(20),
    battleTwoLiveBackdrop: recs(20),
    deckScrollPrebaked: recs(20),
    deckScrollLive: recs(20),
  };
}

function assertInvalidRejected(res, label) {
  assert.equal(res.pass, false, `${label}: pass must be false, got ${JSON.stringify({ gateStatus: res.gateStatus, pass: res.pass, cert: res.fullM1FourScenarioCertificate })}`);
  assert.notEqual(res.fullM1FourScenarioCertificate, true, `${label}: certificate must not be issued`);
  assert.equal(res.fullM1FourScenarioCertificate, false);
  assert.ok(Array.isArray(res.reasonCodes) && res.reasonCodes.length > 0, `${label}: reasonCodes must be non-empty`);
  assert.ok(Array.isArray(res.invalidReasonCodes) && res.invalidReasonCodes.length > 0, `${label}: invalidReasonCodes must be non-empty`);
  if (res.gateStatus !== 'invalid') {
    assert.ok(res.gateStatus === 'fail', `${label}: unexpected gateStatus ${res.gateStatus}`);
  }
}

test('R2-1: envelope.window is collected symmetrically for window flags and pageErrors', () => {
  // Exact reviewer payloads:
  const reviewerPayloads = [
    { ...goodMap(), window: { windowValid: false } },
    { records: goodMap(), window: { chromeLockHeld: false } },
    { records: goodMap(), window: { wrapperLosslessPass: false } },
    { records: goodMap(), window: { uiPassDepthBalanced: false } },
    { records: goodMap(), window: { pageErrors: ['boom'] } },
    { records: goodMap(), window: { pageErrorsTotal: 5 } },
  ];
  for (const [i, payload] of reviewerPayloads.entries()) {
    const res = evaluateGlGates(payload, V);
    assertInvalidRejected(res, `reviewer envelope.window payload #${i}`);
    assert.equal(res.gateStatus, 'invalid');
  }

  for (const flag of WINDOW_FLAGS) {
    // Explicit false / non-boolean in envelope.window vs options true -> invalid.
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), window: { [flag]: false } }, V), `map+window.${flag}=false`);
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), window: { [flag]: false } }, V), `records+window.${flag}=false`);
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), window: { [flag]: 'yes' } }, V), `records+window.${flag}='yes'`);
    // Nested windowInfo inside envelope.window also checked:
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), window: { windowInfo: { [flag]: false } } }, V), `window.windowInfo.${flag}=false`);

    // Positive: explicit true in envelope.window is accepted (no false conflict).
    const pos = evaluateGlGates({ records: goodMap(), window: { [flag]: true } }, V);
    assert.equal(pos.pass, true, `envelope.window.${flag}=true must pass`);
    assert.equal(pos.fullM1FourScenarioCertificate, true);
  }

  for (const pe of [{ pageErrors: ['boom'] }, { pageErrors: 3 }, { pageErrorsTotal: 5 }, { pageerrorCount: 2 }]) {
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), window: pe }, V), `map+window ${JSON.stringify(pe)}`);
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), window: pe }, V), `records+window ${JSON.stringify(pe)}`);
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), window: { windowInfo: pe } }, V), `window.windowInfo ${JSON.stringify(pe)}`);
  }
});

test('R2-2: scenario-level { records, ... } envelope flags and pageErrors (object & stringified) never stripped', () => {
  const goodRecs = recs(20);
  // Exact 6 reviewer payloads:
  const reviewer6 = [
    { records: goodRecs, windowValid: false },
    { records: goodRecs, chromeLockHeld: false },
    { records: goodRecs, uiPassDepthBalanced: false },
    { records: goodRecs, wrapperLosslessPass: false },
    { records: goodRecs, pageErrors: ['boom'], pageErrorsTotal: 2 },
    JSON.stringify({ records: goodRecs, windowValid: false }),
  ];
  for (const [i, val] of reviewer6.entries()) {
    const res = evaluateGlGates({ ...goodMap(), battleNoBackdrop: val }, V);
    assertInvalidRejected(res, `reviewer scenario-envelope #${i + 1}`);
    assert.equal(res.gateStatus, 'invalid');
  }

  for (const flag of WINDOW_FLAGS) {
    // Object & stringified envelope for all 4 flags:
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: goodRecs, [flag]: false } }, V), `obj scenEnv ${flag}=false`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: JSON.stringify({ records: goodRecs, [flag]: false }) }, V), `str scenEnv ${flag}=false`);
    // Non-boolean malformed string 'yes'
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: goodRecs, [flag]: 'yes' } }, V), `scenEnv ${flag}='yes'`);
    // Nested window / windowInfo inside scenario envelope
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: goodRecs, window: { [flag]: false } } }, V), `scenEnv window.${flag}=false`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: goodRecs, windowInfo: { [flag]: false } } }, V), `scenEnv windowInfo.${flag}=false`);
    // Explicitly tested on non-first scenarios too (e.g. deckScrollLive)
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), deckScrollLive: { records: goodRecs, [flag]: false } }, V), `deckScrollLive scenEnv ${flag}=false`);

    // Also enforced in single-scenario mode:
    assertInvalidRejected(evaluateGlGates({ battleNoBackdrop: { records: goodRecs, [flag]: false } }, { ...V, scenario: 'battleNoBackdrop' }), `single scenarioEnv ${flag}=false`);
  }

  // pageErrors on scenario envelope:
  for (const pe of [{ pageErrors: ['boom'] }, { pageErrorsTotal: 3 }, { pageerrorCount: 1 }]) {
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: goodRecs, ...pe } }, V), `scenEnv pe obj ${JSON.stringify(pe)}`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: JSON.stringify({ records: goodRecs, ...pe }) }, V), `scenEnv pe str ${JSON.stringify(pe)}`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: goodRecs, window: pe } }, V), `scenEnv window pe ${JSON.stringify(pe)}`);
  }

  // Positive controls: explicit true booleans on scenario envelopes pass cleanly and do not create false conflict.
  const posMap = {
    battleNoBackdrop: { records: goodRecs, windowValid: true, chromeLockHeld: true },
    battleTwoLiveBackdrop: { records: goodRecs, windowValid: true, uiPassDepthBalanced: true },
    deckScrollPrebaked: JSON.stringify({ records: goodRecs, wrapperLosslessPass: true }),
    deckScrollLive: { records: goodRecs, window: { windowValid: true } },
  };
  const pos = evaluateGlGates(posMap, V);
  assert.equal(pos.gateStatus, 'pass', JSON.stringify(pos.reasonCodes));
  assert.equal(pos.pass, true);
  assert.equal(pos.fullM1FourScenarioCertificate, true);
});

test('R2-3: explicitly present non-plain-object windowInfo / window containers are rejected', () => {
  const badVals = ['not-an-object', 123, 42, [], ['x'], true, 'window'];

  for (const val of badVals) {
    assertInvalidRejected(evaluateGlGates(goodMap(), { ...V, windowInfo: val }), `options.windowInfo=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates(goodMap(), { ...V, window: val }), `options.window=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), windowInfo: val }, V), `envelope.windowInfo=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates({ records: goodMap(), window: val }, V), `envelope.window=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), windowInfo: val }, V), `map.windowInfo=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), window: val }, V), `map.window=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: recs(20), windowInfo: val } }, V), `scenEnv.windowInfo=${JSON.stringify(val)}`);
    assertInvalidRejected(evaluateGlGates({ ...goodMap(), battleNoBackdrop: { records: recs(20), window: val } }, V), `scenEnv.window=${JSON.stringify(val)}`);
  }

  const r1 = evaluateGlGates(goodMap(), { ...V, windowInfo: 'not-an-object' });
  assert.equal(r1.gateStatus, 'invalid');
  assert.ok(r1.reasonCodes.some((c) => c.startsWith('window-container-invalid:')), JSON.stringify(r1.reasonCodes));

  const r2 = evaluateGlGates({ records: goodMap(), window: 42 }, V);
  assert.ok(r2.reasonCodes.some((c) => c.startsWith('window-container-invalid:')));
});

test('R2-4: envelope containing both records and scenario keys/aliases is rejected as ambiguous-input-shape', () => {
  const r1 = evaluateGlGates({ records: goodMap(), battleNoBackdrop: '{broken' }, V);
  assertInvalidRejected(r1, 'records + broken scenario key');
  assert.equal(r1.gateStatus, 'invalid');
  assert.ok(r1.reasonCodes.includes('ambiguous-input-shape'));

  const r2 = evaluateGlGates({ records: recs(20), battleNoBackdrop: recs(20) }, { ...V, scenario: 'battleNoBackdrop' });
  assertInvalidRejected(r2, 'records + scenario key with single scenario option');
  assert.ok(r2.reasonCodes.includes('ambiguous-input-shape'));

  // All canonical scenario keys & aliases:
  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    for (const k of new Set([canonical, ...aliases])) {
      const r = evaluateGlGates({ records: goodMap(), [k]: recs(10) }, V);
      assertInvalidRejected(r, `ambiguous records + ${k}`);
      assert.ok(r.reasonCodes.includes('ambiguous-input-shape'));
    }
  }

  // Stringified top-level ambiguous envelope
  const rStr = evaluateGlGates(JSON.stringify({ records: goodMap(), 'battle-no-backdrop': recs(10) }), V);
  assertInvalidRejected(rStr, 'stringified ambiguous envelope');
  assert.ok(rStr.reasonCodes.includes('ambiguous-input-shape'));

  // Positive control: normal { records: goodMap() } envelope WITHOUT scenario keys passes cleanly.
  const okEnv = evaluateGlGates({ records: goodMap() }, V);
  assert.equal(okEnv.pass, true, JSON.stringify(okEnv.reasonCodes));
  assert.equal(okEnv.fullM1FourScenarioCertificate, true);
});

test('R2-5: FBO validFboBindCalls and target-split cross-checks with 100% compatibility with wrapper snapshot output', () => {
  // Mismatch on validFboBindCalls when provided (10 claimed vs 2+0=2 actual):
  const rValidMismatch = evaluateGlGates([{
    ...makeFrame(20),
    fboBindCalls: 10,
    fboSwitches: 2,
    redundantFboBinds: 0,
    invalidTargetFboBinds: 8,
    validFboBindCalls: 10,
  }], { ...V, scenario: 'battleNoBackdrop' });
  assertInvalidRejected(rValidMismatch, 'validFboBindCalls=10 vs 2');

  // Sum identity fboBindCalls - invalidTarget !== fboSwitches + redundant:
  assertInvalidRejected(evaluateGlGates([{
    ...makeFrame(20),
    fboBindCalls: 10,
    fboSwitches: 2,
    redundantFboBinds: 0,
    invalidTargetFboBinds: 5,
    validFboBindCalls: 5,
  }], { ...V, scenario: 'battleNoBackdrop' }), 'valid partition mismatch');

  // Switch target split sum mismatch:
  assertInvalidRejected(evaluateGlGates([{
    ...makeFrame(20),
    fboBindCalls: 10,
    fboSwitches: 4,
    redundantFboBinds: 6,
    fboSwitchesFramebuffer: 1,
    fboSwitchesDrawFramebuffer: 1,
    fboSwitchesReadFramebuffer: 1,
  }], { ...V, scenario: 'battleNoBackdrop' }), 'switch target split mismatch');

  // Call target split sum mismatch:
  assertInvalidRejected(evaluateGlGates([{
    ...makeFrame(20),
    fboBindCalls: 10,
    fboSwitches: 3,
    redundantFboBinds: 7,
    invalidTargetFboBinds: 0,
    fboBindCallsFramebuffer: 4,
    fboBindCallsDrawFramebuffer: 4,
    fboBindCallsReadFramebuffer: 4, // sum=12 != 10
  }], { ...V, scenario: 'battleNoBackdrop' }), 'call target split mismatch');

  // End-to-end: REAL wrapper snapshotCounters() output (includes validFboBindCalls, invalidTargetFboBinds > 0,
  // all 3 target bind/switch fields and 0-instance instanced draws) MUST pass 100%.
  const { api, gl } = createRealWrapperEnvForTest();
  const fboA = { tag: 'fboA' };
  const snaps = [];
  for (let f = 0; f < 10; f += 1) {
    api.resetCounters(); // preserves real binding state
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fboA); // redundant on f>=1
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, { tag: 'rb' + f });
    gl.bindFramebuffer(0x8CAA, null); // invalid target -> invalidTargetFboBinds +1
    api.runInUiPass('batch', () => {
      gl.drawArraysInstanced(4, 0, 3, 8);
      gl.drawArraysInstanced(4, 0, 3, 0); // 0-instance legal draw
      gl.drawArrays(4, 0, 3);
    });
    const snap = api.snapshotCounters();
    assert.equal(snap.validFboBindCalls, snap.fboSwitches + snap.redundantFboBinds);
    assert.equal(snap.validFboBindCalls, snap.fboBindCalls - snap.invalidTargetFboBinds);
    snaps.push(JSON.stringify(snap));
  }

  const res = evaluateGlGates({
    battleNoBackdrop: snaps,
    battleTwoLiveBackdrop: snaps,
    deckScrollPrebaked: snaps,
    deckScrollLive: snaps,
  }, V);
  assert.equal(res.gateStatus, 'pass', JSON.stringify(res.reasonCodes) + ' ' + JSON.stringify(res.invalidReasonCodes));
  assert.equal(res.pass, true);
  assert.equal(res.fullM1FourScenarioCertificate, true);
});

function createRealWrapperEnvForTest() {
  const proto = {
    drawArrays() {},
    drawArraysInstanced() {},
    drawElements() {},
    drawElementsInstanced() {},
    bindFramebuffer() {},
    useProgram() {},
    uniform1f() {},
    getParameter() { return 8192; },
    getError() { return 0; },
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  const script = buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false });
  vm.runInNewContext(script, sb);
  const gl = Object.create(proto);
  Object.assign(gl, {
    FRAMEBUFFER: 0x8D40,
    DRAW_FRAMEBUFFER: 0x8CA9,
    READ_FRAMEBUFFER: 0x8CA8,
    ARRAY_BUFFER: 0x8892,
  });
  sb.__auditGlGate.wrapContext(gl);
  sb.__auditGlGate.resetAllStateForTesting();
  return { api: sb.__auditGlGate, gl };
}
