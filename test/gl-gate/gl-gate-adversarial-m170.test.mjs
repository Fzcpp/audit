// M170 adversarial audit regressions for tools/gl-gate (pure Node, no browser).
// Covers: hostile accessor (getter toggle) flat frames, deep-frozen alias
// table, non-string scenario option, formal-gate honesty labels on the local
// mock, and parseArgs missing-value handling.
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';

import {
  evaluateGlGates,
  GL_GATE_SCENARIO_ALIASES,
} from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import {
  buildAuditGlCounterInitScript,
  normalizeUiPassKind,
} from '../../tools/gl-gate/gl-counter-init.mjs';
import {
  runLocalMockSelfCheck,
  parseArgs,
} from '../../tools/gl-gate/run-gl-gate-verify.mjs';

const V = {
  windowValid: true,
  chromeLockHeld: true,
  uiPassDepthBalanced: true,
  wrapperLosslessPass: true,
};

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

const recs = (ui, n = 6) => Array.from({ length: n }, () => JSON.stringify(makeFrame(ui)));

test('M170: flat-frame accessor toggle cannot cross the gate (single materialization)', () => {
  // Hostile frame: identities-visible value 1000 for the first N reads, then 5.
  // Every flip point must behave like the plain 1000-draw frame (fail) or the
  // plain 5-draw frame (pass) — never "validated at 1000, counted at 5 -> pass".
  for (let flipAfter = 0; flipAfter <= 14; flipAfter += 1) {
    let reads = 0;
    const evil = makeFrame(1000);
    Object.defineProperty(evil, 'glDrawCallsUi', {
      enumerable: true,
      configurable: true,
      get() {
        reads += 1;
        return reads <= flipAfter ? 1000 : 5;
      },
    });
    const res = evaluateGlGates([evil], { ...V, scenario: 'battleNoBackdrop' });
    if (flipAfter === 0) {
      // Constant 5 for glDrawCallsUi but 1000-derived sub-counters: the frame is
      // internally inconsistent, so 'invalid' (never a threshold 'pass') is correct.
      assert.equal(res.gateStatus, 'invalid', `flipAfter=${flipAfter} must be invalid, never pass (got ${res.gateStatus})`);
      assert.equal(res.pass, false);
    } else {
      assert.equal(res.gateStatus, 'fail', `flipAfter=${flipAfter} must fail like the plain 1000-draw frame (got ${res.gateStatus}/${res.pass})`);
      assert.equal(res.pass, false);
      assert.equal(res.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 1000);
    }
  }
});

test('M170: { gl: ... } frame accessor toggle cannot cross the gate either', () => {
  let reads = 0;
  const inner = makeFrame(1000);
  Object.defineProperty(inner, 'glDrawCallsUi', {
    enumerable: true,
    configurable: true,
    get() {
      reads += 1;
      return reads <= 8 ? 1000 : 5;
    },
  });
  const res = evaluateGlGates([{ gl: inner }], { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(res.gateStatus, 'fail');
  assert.equal(res.pass, false);
  assert.equal(res.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 1000);
});

test('M170: GL_GATE_SCENARIO_ALIASES is deep-frozen; invented aliases are rejected', () => {
  assert.equal(Object.isFrozen(GL_GATE_SCENARIO_ALIASES), true);
  for (const canonical of Object.keys(GL_GATE_SCENARIO_ALIASES)) {
    assert.equal(Object.isFrozen(GL_GATE_SCENARIO_ALIASES[canonical]), true, `${canonical} alias array must be frozen`);
  }
  assert.throws(() => GL_GATE_SCENARIO_ALIASES.battleNoBackdrop.push('evil-invented-alias'), TypeError);
  assert.equal(GL_GATE_SCENARIO_ALIASES.battleNoBackdrop.includes('evil-invented-alias'), false);

  const res = evaluateGlGates(recs(20), { ...V, scenario: 'evil-invented-alias' });
  assert.equal(res.gateStatus, 'invalid');
  assert.equal(res.pass, false);
  assert.equal(res.fullM1FourScenarioCertificate, false);
});

test('M170: non-string scenario option fails closed instead of widening to full four-scenario certificate', () => {
  const four = {
    battleNoBackdrop: recs(20),
    battleTwoLiveBackdrop: recs(20),
    deckScrollPrebaked: recs(20),
    deckScrollLive: recs(20),
  };
  for (const sc of [42, true, {}, ['battleNoBackdrop']]) {
    const res = evaluateGlGates(four, { ...V, scenario: sc });
    assert.equal(res.gateStatus, 'invalid', `scenario=${JSON.stringify(sc)}`);
    assert.equal(res.pass, false);
    assert.equal(res.fullM1FourScenarioCertificate, false);
    assert.ok(res.reasonCodes.some((c) => c.startsWith('unknown-scenario')), `scenario=${JSON.stringify(sc)} reasonCodes=${JSON.stringify(res.reasonCodes)}`);
  }
});

test('M170: runLocalMockSelfCheck carries explicit formal-gate honesty labels', () => {
  const res = runLocalMockSelfCheck();
  assert.equal(res.mode, 'local-mock');
  assert.equal(res.browserStarted, false);
  assert.equal(res.windowValid, false);
  assert.equal(res.formalWindow, false, 'local mock must never be readable as a formal window');
  assert.equal(res.formalM1GlGateRunOnRealGames, false, 'local mock must never be readable as a real-game formal GL gate pass');
});

test('M170: normalizeUiPassKind matches the generated page script (BuildRun rejected consistently)', () => {
  assert.equal(normalizeUiPassKind('BuildRun'), null);
  assert.equal(normalizeUiPassKind('buildrun'), 'buildRun');
  assert.equal(normalizeUiPassKind('build-run'), 'buildRun');
  assert.equal(normalizeUiPassKind('buildRun'), 'buildRun');

  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(
    buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }),
    sb,
  );
  const api = sb.__auditGlGate;
  // The page script runs in a VM realm, so its TypeError is not the host
  // constructor; assert on the realm-independent error name instead.
  assert.throws(() => api.beginUiPass('BuildRun'), (err) => err && err.name === 'TypeError');
  assert.equal(api.getUiPassDepth(), 0);
  api.beginUiPass('buildrun');
  api.endUiPass();
  assert.equal(api.getUiPassDepth(), 0);
});

test('M170: parseArgs rejects missing option values with a clear error and never resolves empty out-dir to cwd', () => {
  assert.throws(() => parseArgs(['--host']), /Missing value for --host/);
  assert.throws(() => parseArgs(['--out-dir']), /Missing value for --out-dir/);
  assert.throws(() => parseArgs(['--out-dir=']), /Missing value for --out-dir/);
  assert.throws(() => parseArgs(['--host=']), /Invalid --host/);
});

test('M170-r1: throwing accessor getters return invalid instead of propagating (honest rejection)', () => {
  const throwing = (obj, key) => {
    Object.defineProperty(obj, key, {
      enumerable: true,
      configurable: true,
      get() { throw new Error('boom-' + key); },
    });
    return obj;
  };
  const assertHonestInvalid = (res, label) => {
    assert.equal(res.gateStatus, 'invalid', `${label}: throwing getter must yield invalid, got ${res.gateStatus}`);
    assert.equal(res.pass, false, label);
    assert.equal(res.fullM1FourScenarioCertificate, false, label);
    assert.equal(res.windowValid, false, `${label}: windowValid must be false after accessor failure`);
    assert.ok(
      res.reasonCodes.some((c) => c.startsWith('accessor-threw')),
      `${label}: reasonCodes must carry accessor-threw, got ${JSON.stringify(res.reasonCodes)}`,
    );
  };

  // (a) Frame counter getter throws (snapshot materialization path).
  const f1 = throwing(makeFrame(20), 'glDrawCallsUi');
  assertHonestInvalid(
    evaluateGlGates([f1], { ...V, scenario: 'battleNoBackdrop' }),
    'frame counter getter',
  );

  // (b) Frame window-flag getter throws (metadata scanner path).
  const f2 = throwing(makeFrame(20), 'windowValid');
  assertHonestInvalid(
    evaluateGlGates([f2], { ...V, scenario: 'battleNoBackdrop' }),
    'frame windowValid getter',
  );

  // (c) options.windowValid getter throws (options metadata scan path).
  const o3 = throwing({ ...V, scenario: 'battleNoBackdrop' }, 'windowValid');
  assertHonestInvalid(evaluateGlGates(recs(20), o3), 'options windowValid getter');

  // (d) Nested { gl: ... } inner counter getter throws.
  const inner4 = throwing(makeFrame(20), 'glDrawCallsUi');
  assertHonestInvalid(
    evaluateGlGates([{ gl: inner4 }], { ...V, scenario: 'battleNoBackdrop' }),
    'nested gl counter getter',
  );

  // (e) Throwing frame inside full four-scenario map mode stays invalid overall.
  const four = {
    battleNoBackdrop: [throwing(makeFrame(20), 'glDrawCallsUi')],
    battleTwoLiveBackdrop: recs(20),
    deckScrollPrebaked: recs(20),
    deckScrollLive: recs(20),
  };
  assertHonestInvalid(evaluateGlGates(four, { ...V }), 'map-mode frame getter');
});

test('M170-r1: parseArgs refuses a following flag as the option value instead of swallowing it', () => {
  assert.throws(() => parseArgs(['--out-dir', '--host']), /Missing value for --out-dir/);
  assert.throws(() => parseArgs(['--host', '--out-dir', 'x']), /Missing value for --host/);
  assert.throws(() => parseArgs(['--out-dir', '--local-mock']), /Missing value for --out-dir/);
  assert.throws(() => parseArgs(['--host', '--json']), /Missing value for --host/);
  // Normal value forms keep working.
  assert.equal(parseArgs(['--host', 'my-host']).host, 'my-host');
  assert.ok(parseArgs(['--out-dir', 'some-dir']).outDir.includes('some-dir'));
});

test('M170-r2: hostile error object (message/toString getter throws) still returns honest invalid', () => {
  const hostileMessage = {};
  Object.defineProperty(hostileMessage, 'message', {
    enumerable: true,
    get() { throw new Error('inner-boom'); },
  });
  const hostileToString = { toString() { throw new Error('tostr-boom'); } };
  const assertHonestInvalid = (res, label) => {
    assert.equal(res.gateStatus, 'invalid', `${label}: must yield invalid`);
    assert.equal(res.pass, false, label);
    assert.equal(res.fullM1FourScenarioCertificate, false, label);
    assert.equal(res.windowValid, false, `${label}: windowValid must be false`);
    assert.ok(
      res.reasonCodes.some((c) => c.startsWith('accessor-threw')),
      `${label}: reasonCodes must carry accessor-threw, got ${JSON.stringify(res.reasonCodes)}`,
    );
  };
  const f1 = makeFrame(20);
  Object.defineProperty(f1, 'glDrawCallsUi', {
    enumerable: true,
    configurable: true,
    get() { throw hostileMessage; },
  });
  assertHonestInvalid(
    evaluateGlGates([f1], { ...V, scenario: 'battleNoBackdrop' }),
    'hostile message getter error object',
  );
  const f2 = makeFrame(20);
  Object.defineProperty(f2, 'glDrawCallsUi', {
    enumerable: true,
    configurable: true,
    get() { throw hostileToString; },
  });
  assertHonestInvalid(
    evaluateGlGates([f2], { ...V, scenario: 'battleNoBackdrop' }),
    'hostile toString error object',
  );
});

test('M170-r2: parseArgs separate-form empty value and short flag are refused, not resolved to cwd', () => {
  assert.throws(() => parseArgs(['--out-dir', '']), /Missing value for --out-dir/);
  assert.throws(() => parseArgs(['--out-dir', '-h']), /Missing value for --out-dir/);
  assert.throws(() => parseArgs(['--out-dir', '-x']), /Missing value for --out-dir/);
  // Normal value forms keep working.
  assert.ok(parseArgs(['--out-dir', 'some-dir']).outDir.includes('some-dir'));
});
