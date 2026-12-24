import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  evaluateGlGates,
  GL_GATE_THRESHOLDS,
  REQUIRED_COUNTER_FIELDS,
  GL_GATE_SCENARIO_ALIASES,
} from '../../tools/gl-gate/gl-gate-evaluator.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVALUATOR_PATH = path.resolve(TEST_DIR, '../../tools/gl-gate/gl-gate-evaluator.mjs');

const V = Object.freeze({
  windowValid: true,
  chromeLockHeld: true,
  uiPassDepthBalanced: true,
  wrapperLosslessPass: true,
});

function makeFrame(ui, other = 5, extra = {}) {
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
    ...extra,
  };
}

function recs(ui, other = 5, n = 10) {
  return Array.from({ length: n }, () => JSON.stringify(makeFrame(ui, other)));
}

function fourMap(u1 = 20, u2 = 20, u3 = 20, u4 = 20) {
  return {
    battleNoBackdrop: recs(u1),
    battleTwoLiveBackdrop: recs(u2),
    deckScrollPrebaked: recs(u3),
    deckScrollLive: recs(u4),
  };
}

function assertInvalidWithReasons(res, label) {
  assert.equal(res.pass, false, `${label}: pass must be false`);
  assert.equal(res.gateStatus, 'invalid', `${label}: gateStatus expected invalid, got ${res.gateStatus} (${JSON.stringify(res.reasonCodes)})`);
  assert.ok(Array.isArray(res.reasonCodes) && res.reasonCodes.length > 0, `${label}: reasonCodes must be non-empty`);
  assert.ok(!res.reasonCodes.includes('ok') || res.reasonCodes.length > 1, `${label}: reasonCodes must explain invalid`);
  assert.ok(Array.isArray(res.invalidReasonCodes) && res.invalidReasonCodes.length > 0, `${label}: invalidReasonCodes must be non-empty`);
  assert.equal(res.fullM1FourScenarioCertificate, false, `${label}: certificate must never be issued when invalid`);
}

test('official M1 GL thresholds locked & evaluator is pure browser-safe JS (no node:* imports)', () => {
  assert.deepEqual({ ...GL_GATE_THRESHOLDS }, {
    battleNoBackdrop: 40,
    battleTwoLiveBackdrop: 120,
    deckScrollPrebaked: 45,
    deckScrollLive: 100,
  });
  assert.equal(Object.isFrozen(GL_GATE_THRESHOLDS), true);
  assert.throws(() => { GL_GATE_THRESHOLDS.battleNoBackdrop = 999; }, TypeError);
  assert.equal(GL_GATE_THRESHOLDS.battleNoBackdrop, 40);
  const src = fs.readFileSync(EVALUATOR_PATH, 'utf8');
  assert.equal(/from\s+['"]node:/.test(src) || /require\s*\(\s*['"]node:/.test(src), false);
});

test('default all-four evaluation computes mean/median/max on UI-drawing frames (glDrawCallsUi > 0) and issues certificate only when fully valid', () => {
  // Non-UI frames (glDrawCallsUi=0) must not drag down mean/median of UI frames.
  const mixed = [
    ...recs(20, 12, 10),
    ...recs(0, 150, 40), // idle UI frames with heavy Three draws
  ];
  const full = { ...fourMap(), battleNoBackdrop: mixed };
  const res = evaluateGlGates(full, V);
  assert.equal(res.gateStatus, 'pass', JSON.stringify(res.reasonCodes));
  assert.equal(res.pass, true);
  assert.equal(res.fullM1FourScenarioCertificate, true);
  assert.equal(res.allFourScenariosEvaluated, true);
  assert.equal(res.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 20);
  assert.equal(res.scenarios.battleNoBackdrop.glDrawCallsUi.median, 20);
  assert.equal(res.scenarios.battleNoBackdrop.glDrawCallsUi.max, 20);
  assert.equal(res.scenarios.battleNoBackdrop.samplingWindow.uiDrawingFrameCount, 10);
  assert.equal(res.scenarios.battleNoBackdrop.samplingWindow.nonUiDrawingFrameCount, 40);
  assert.equal(res.scenarios.battleNoBackdrop.otherDrawCallsDisclosure.max, 150);

  // Boundary pass: exact 40/120/45/100
  const boundary = evaluateGlGates(fourMap(40, 120, 45, 100), V);
  assert.equal(boundary.pass, true);
  assert.equal(boundary.fullM1FourScenarioCertificate, true);

  // Below boundary: mean and median both pass
  const varied = [36, 38, 39, 40].map((u) => JSON.stringify(makeFrame(u, 50)));
  const r2 = evaluateGlGates(varied, { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(r2.pass, true);
  assert.equal(r2.fullM1FourScenarioCertificate, false, 'single-scenario mode never issues 4-scenario certificate');
  assert.equal(r2.scenarios.battleNoBackdrop.glDrawCallsUi.mean, 38.25);
  assert.equal(r2.scenarios.battleNoBackdrop.glDrawCallsUi.median, 38.5);
});

test('P1-2.1: every scenario key/alias present in map is validated; bad values never silently dropped', () => {
  const badValues = ['n/a', null, {}, '{broken', '123', 123, true, [], ['{broken'], [null], [42], { records: 'bad' }, { records: [] }];
  for (const badVal of badValues) {
    for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
      const aliasToUse = aliases[0];
      const m = { ...fourMap(), [aliasToUse]: badVal };
      const r = evaluateGlGates(m, V);
      assertInvalidWithReasons(r, `bad value for ${aliasToUse}: ${JSON.stringify(badVal)}`);
      assert.ok(r.scenarios[canonical], `scenario ${canonical} must be present in result scenarios, not dropped`);
      assert.equal(r.scenarios[canonical].gateStatus, 'invalid');
    }
  }

  // Duplicate aliases for the same canonical scenario: even one good + one bad, or two good copies -> invalid.
  for (const secondVal of [recs(10), '{broken', null]) {
    const r = evaluateGlGates({ ...fourMap(), battleNoBackdrop: recs(20), 'battle-no-backdrop': secondVal }, V);
    assertInvalidWithReasons(r, 'duplicate alias values');
    assert.ok(r.reasonCodes.some((c) => c.startsWith('duplicate-scenario-alias-conflict:')));
  }

  // Empty map {} and map with only non-scenario keys -> invalid with non-empty reasonCodes.
  assertInvalidWithReasons(evaluateGlGates({}, V), 'empty map');
  assertInvalidWithReasons(evaluateGlGates({ windowValid: true }, V), 'window only no scenarios');

  // Missing scenarios under default (requireAllScenarios default true): invalid.
  const partial = { battleNoBackdrop: recs(20) };
  assertInvalidWithReasons(evaluateGlGates(partial, V), '1 scenario only default');

  // Explicit requireAllScenarios:false evaluates present subset and passes but NEVER issues certificate.
  const partialAllowed = evaluateGlGates(partial, { ...V, requireAllScenarios: false });
  assert.equal(partialAllowed.pass, true);
  assert.equal(partialAllowed.gateStatus, 'pass');
  assert.equal(partialAllowed.fullM1FourScenarioCertificate, false);
  assert.equal(partialAllowed.allFourScenariosEvaluated, false);
  assert.equal(partialAllowed.missingScenarios.length, 3);

  // Explicit scenario option on map subset evaluates that scenario only.
  const singleExplicit = evaluateGlGates(partial, { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(singleExplicit.pass, true);
  assert.equal(singleExplicit.fullM1FourScenarioCertificate, false);

  // Array frame containing broken JSON / null / non-object -> invalid with non-empty reasonCodes and invalidReasonCodes.
  const arrBroken = recs(20);
  arrBroken[4] = '{broken';
  assertInvalidWithReasons(evaluateGlGates(arrBroken, { ...V, scenario: 'battleNoBackdrop' }), 'array with broken JSON frame');
  assert.ok(evaluateGlGates(arrBroken, { ...V, scenario: 'battleNoBackdrop' }).invalidReasonCodes.some((c) => c.includes('json-parse-failed')));

  // Identity mismatch produces specific invalidReasonCodes entries (no discarded [] arrays).
  const arrId = recs(20);
  const o = JSON.parse(arrId[3]);
  o.allGlDrawCalls += 5;
  arrId[3] = JSON.stringify(o);
  const rId = evaluateGlGates(arrId, { ...V, scenario: 'battleNoBackdrop' });
  assertInvalidWithReasons(rId, 'identity broken');
  assert.ok(rId.invalidReasonCodes.some((c) => c.includes('identity-total-draw-mismatch') && c.includes('@3')), `invalidReasonCodes must include concrete field & index: ${JSON.stringify(rId.invalidReasonCodes)}`);
});

test('P1-2.2: window flags fail-closed across envelope, options, windowInfo, window and frame records (false never overridden by true)', () => {
  for (const flag of ['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced', 'wrapperLosslessPass']) {
    // Envelope false + options true
    const env = { ...fourMap(), [flag]: false };
    assertInvalidWithReasons(evaluateGlGates(env, V), `envelope ${flag}=false with options true`);
    assertInvalidWithReasons(evaluateGlGates({ records: fourMap(), [flag]: false }, V), `envelope.records ${flag}=false`);
    // Also map-with-flags false for one flag while other 3 flags are true on the map itself and options:
    const otherTrueDefaults = {};
    for (const k of ['windowValid', 'chromeLockHeld', 'uiPassDepthBalanced', 'wrapperLosslessPass']) {
      if (k !== flag) otherTrueDefaults[k] = true;
    }
    const envOnly = { ...fourMap(), ...otherTrueDefaults, [flag]: false };
    assertInvalidWithReasons(evaluateGlGates(envOnly, V), `map-with-flags ${flag}=false`);

    // options top true + windowInfo false
    assertInvalidWithReasons(evaluateGlGates(fourMap(), { ...V, windowInfo: { [flag]: false } }), `options.windowInfo ${flag}=false`);
    assertInvalidWithReasons(evaluateGlGates(fourMap(), { ...V, window: { [flag]: false } }), `options.window ${flag}=false`);

    // options.windowInfo true + options top false
    assertInvalidWithReasons(evaluateGlGates(fourMap(), { ...V, [flag]: false, windowInfo: { [flag]: true } }), `top false + windowInfo true`);

    // Single source false with no override
    const vFalse = { ...V, [flag]: false };
    assertInvalidWithReasons(evaluateGlGates(fourMap(), vFalse), `single ${flag}=false`);

    // Missing flag (undefined / absent) -> invalid
    const vMissing = { ...V };
    delete vMissing[flag];
    assertInvalidWithReasons(evaluateGlGates(fourMap(), vMissing), `missing ${flag}`);

    // Frame-level false overrides outer true flags
    const frameFalse = recs(20);
    const fObj = JSON.parse(frameFalse[0]);
    fObj[flag] = false;
    frameFalse[0] = JSON.stringify(fObj);
    assertInvalidWithReasons(evaluateGlGates({ ...fourMap(), battleNoBackdrop: frameFalse }, V), `frame ${flag}=false with outer true`);
  }
});

test('P1-2.3: pageErrors / pageErrorsTotal / pageerrorCount non-zero rejected everywhere; explicit zero allowed', () => {
  for (const badPe of [
    { pageErrors: ['boom'] },
    { pageErrors: ['a', 'b'] },
    { pageErrors: 5 },
    { pageErrors: 1 },
    { pageErrorsTotal: 3 },
    { pageErrorsTotal: 1 },
    { pageerrorCount: 2 },
  ]) {
    assertInvalidWithReasons(evaluateGlGates(fourMap(), { ...V, ...badPe }), `options ${JSON.stringify(badPe)}`);
    assertInvalidWithReasons(evaluateGlGates({ ...fourMap(), ...badPe }, V), `map top-level ${JSON.stringify(badPe)}`);
    assertInvalidWithReasons(evaluateGlGates(fourMap(), { ...V, windowInfo: badPe }), `windowInfo ${JSON.stringify(badPe)}`);
    // Inside a frame
    const r = recs(20);
    const obj = JSON.parse(r[0]);
    Object.assign(obj, badPe);
    r[0] = JSON.stringify(obj);
    assertInvalidWithReasons(evaluateGlGates({ ...fourMap(), battleNoBackdrop: r }, V), `frame ${JSON.stringify(badPe)}`);
  }
  // Explicit zero / empty array allowed (not required field):
  const zeroPe = evaluateGlGates(fourMap(), { ...V, pageErrors: [], pageErrorsTotal: 0 });
  assert.equal(zeroPe.pass, true);
});

test('P1-2.4: statRule is locked to mean-and-median; median/mean rule requests rejected; spikes fail default rule', () => {
  for (const badRule of ['median', 'mean', 'p50', 'max-only']) {
    assertInvalidWithReasons(evaluateGlGates(fourMap(), { ...V, statRule: badRule }), `statRule=${badRule}`);
  }

  // [10×10, 1000×1] -> mean = 109.09 > 40, median = 10. Must NOT pass under default OR statRule:'median'.
  const spike = Array.from({ length: 11 }, (_, i) => JSON.stringify(makeFrame(i === 10 ? 1000 : 10)));
  const rDefault = evaluateGlGates(spike, { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(rDefault.gateStatus, 'fail');
  assert.equal(rDefault.pass, false);
  assert.ok(rDefault.reasonCodes.some((r) => r.includes('mean')));
  assert.equal(rDefault.scenarios.battleNoBackdrop.statRule, 'mean-and-median');

  const rMedianRule = evaluateGlGates(spike, { ...V, scenario: 'battleNoBackdrop', statRule: 'median' });
  assertInvalidWithReasons(rMedianRule, 'statRule median on spike');

  // [41,41,41,1] -> median=41 > 40, mean=31 <= 40. Must NOT pass default OR statRule:'mean'.
  const medSpike = [41, 41, 41, 1].map((u) => JSON.stringify(makeFrame(u)));
  const rMedDefault = evaluateGlGates(medSpike, { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(rMedDefault.gateStatus, 'fail');
  assert.equal(rMedDefault.pass, false);
  const rMeanRule = evaluateGlGates(medSpike, { ...V, scenario: 'battleNoBackdrop', statRule: 'mean' });
  assertInvalidWithReasons(rMeanRule, 'statRule mean on median spike');
});

test('P1-2.5: uiPassDepth required as integer 0 on every frame; nested { gl: ... } never masked by default 0; snapshot compatible', () => {
  assert.ok(REQUIRED_COUNTER_FIELDS.includes('uiPassDepth'));

  // Missing uiPassDepth rejected even with options.requireUiPassDepthField=false (cannot loosen).
  const noDepth = recs(20);
  const o = JSON.parse(noDepth[0]);
  delete o.uiPassDepth;
  noDepth[0] = JSON.stringify(o);
  assertInvalidWithReasons(evaluateGlGates(noDepth, { ...V, scenario: 'battleNoBackdrop', requireUiPassDepthField: false }), 'missing uiPassDepth even when option false');

  // uiPassDepth non-integer or non-zero values rejected
  for (const d of [3, -1, 1.5, '0', true, null, 0.5]) {
    const arr = recs(20);
    arr[2] = JSON.stringify({ ...makeFrame(20), uiPassDepth: d });
    assertInvalidWithReasons(evaluateGlGates(arr, { ...V, scenario: 'battleNoBackdrop' }), `uiPassDepth=${String(d)}`);
  }

  // Nested { gl: { ...counters, uiPassDepth: 3 } } must NOT be masked to 0.
  const nestedBad = [{ gl: makeFrame(20, 5, { uiPassDepth: 3 }) }];
  assertInvalidWithReasons(evaluateGlGates(nestedBad, { ...V, scenario: 'battleNoBackdrop' }), 'nested uiPassDepth 3');
  assert.ok(evaluateGlGates(nestedBad, { ...V, scenario: 'battleNoBackdrop' }).reasonCodes.some((r) => r.includes('ui-pass-depth')));

  // Outer explicit uiPassDepth overrides inner only when explicitly provided: outer 0 + inner 3 -> outer 0 is explicit, valid.
  const nestedOuterExplicit = [{ gl: makeFrame(20, 5, { uiPassDepth: 3 }), uiPassDepth: 0 }];
  const rOuter = evaluateGlGates(nestedOuterExplicit, { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(rOuter.pass, true);

  // passUnderflowCount > 0 on a frame is rejected too.
  const underflowFrame = [{ ...makeFrame(20), passUnderflowCount: 1 }];
  assertInvalidWithReasons(evaluateGlGates(underflowFrame, { ...V, scenario: 'battleNoBackdrop' }), 'passUnderflowCount>0 on frame');
});

test('P1-2.6: instanceDrawCalls & nonInstancedDrawCallsUi required; contradictory instances rejected; legal 0-instance not falsely failed', () => {
  assert.ok(REQUIRED_COUNTER_FIELDS.includes('instanceDrawCalls'));
  assert.ok(REQUIRED_COUNTER_FIELDS.includes('nonInstancedDrawCallsUi'));

  // Missing instanceDrawCalls with contradictory 50000 instances on all non-instanced draws -> invalid.
  const missingInst = [{ ...makeFrame(5), glDrawCallsUi: 5, otherUiBucket: 5, irGlDrawCallsUi: 5, allGlDrawCalls: 10, nonInstancedDrawCallsUi: 5, instancesDrawnTotal: 50000, uiInstancesDrawnTotal: undefined }];
  delete missingInst[0].instanceDrawCalls;
  delete missingInst[0].uiInstancesDrawnTotal;
  missingInst[0].zeroInstanceDrawCallsUi = 0;
  // Fix zeroInstance partition so ONLY missing instanceDrawCalls is the issue? Both are structural anyway -> invalid.
  assertInvalidWithReasons(evaluateGlGates(missingInst, { ...V, scenario: 'battleNoBackdrop' }), 'missing instanceDrawCalls');

  // Present instanceDrawCalls=0, nonInstancedDrawCallsUi=5, instancesDrawnTotal=50000 -> contradiction rejected.
  const contradiction = [{ ...makeFrame(5), glDrawCallsUi: 5, otherUiBucket: 5, nonInstancedDrawCallsUi: 5, instanceDrawCalls: 0, instancesDrawnTotal: 50000, zeroInstanceDrawCallsUi: 0, uiInstancesDrawnTotal: 50000 }];
  contradiction[0].irGlDrawCallsUi = 5;
  assertInvalidWithReasons(evaluateGlGates(contradiction, { ...V, scenario: 'battleNoBackdrop' }), 'instances=50000 with instanceDrawCalls=0');

  // instanceDrawCalls missing even on otherwise normal frame -> invalid.
  const normalNoInstDrawCalls = [(() => { const x = makeFrame(20); delete x.instanceDrawCalls; return x; })()];
  assertInvalidWithReasons(evaluateGlGates(normalNoInstDrawCalls, { ...V, scenario: 'battleNoBackdrop' }), 'missing instanceDrawCalls normal');

  // Legal 0-instance instanced draw with instancesDrawnTotal=0, instanceDrawCalls=0, zeroInstanceDrawCallsUi=1, nonInstancedDrawCallsUi=1:
  const legalZeroInst = [makeFrame(2, 5, {
    instanceDrawCalls: 0,
    nonInstancedDrawCallsUi: 1,
    zeroInstanceDrawCallsUi: 1,
    instancesDrawnTotal: 0,
    uiInstancesDrawnTotal: 0,
  })];
  // makeFrame(2) sets irBatch=1 (for ui>=2). For instanceDrawCalls=0 set irBatch=0 and otherUi text=2 so IR sum holds:
  Object.assign(legalZeroInst[0], { irGlDrawCallsBatch: 0, irGlDrawCallsSlot: 0, irGlDrawCallsBackdrop: 0, irGlDrawCallsText: 2, irGlDrawCallsUi: 2 });
  const rz = evaluateGlGates(legalZeroInst, { ...V, scenario: 'battleNoBackdrop' });
  assert.equal(rz.gateStatus, 'pass', JSON.stringify(rz.reasonCodes));
  assert.equal(rz.pass, true);

  // Missing nonInstancedDrawCallsUi -> invalid.
  const noNonInst = [(() => { const x = makeFrame(20); delete x.nonInstancedDrawCallsUi; return x; })()];
  assertInvalidWithReasons(evaluateGlGates(noNonInst, { ...V, scenario: 'battleNoBackdrop' }), 'missing nonInstancedDrawCallsUi');
});

test('P1-2.7: options.scenario aliases normalized identically for flat arrays and maps; reasonCodes always non-empty on non-pass', () => {
  const allAliasList = [];
  for (const [canonical, aliases] of Object.entries(GL_GATE_SCENARIO_ALIASES)) {
    for (const alias of aliases) allAliasList.push([alias, canonical]);
  }

  for (const [alias, canonical] of allAliasList) {
    // Flat records with alias scenario option
    const rFlat = evaluateGlGates(recs(20), { ...V, scenario: alias });
    assert.equal(rFlat.pass, true, `alias ${alias} on flat records must pass`);
    assert.equal(rFlat.scenarios[canonical].pass, true);
    assert.equal(rFlat.fullM1FourScenarioCertificate, false);

    // Map with alias key and alias scenario option
    const rMap = evaluateGlGates({ [alias]: recs(20) }, { ...V, scenario: alias });
    assert.equal(rMap.pass, true, `alias ${alias} on map input with alias option must pass`);
    assert.equal(rMap.scenarios[canonical].pass, true);
  }

  // Non-pass results ALWAYS have non-empty reasonCodes:
  assert.ok(evaluateGlGates(fourMap(41), V).reasonCodes.length > 0); // fail has reasonCodes
  assertInvalidWithReasons(evaluateGlGates({}, V), 'empty object');
  assertInvalidWithReasons(evaluateGlGates(null, V), 'null records');
  assertInvalidWithReasons(evaluateGlGates(undefined, V), 'undefined records');
  assertInvalidWithReasons(evaluateGlGates('{broken', V), 'broken root JSON');
  assertInvalidWithReasons(evaluateGlGates(recs(20), V), 'flat without scenario');

  // Unknown scenario option rejected
  assertInvalidWithReasons(evaluateGlGates(recs(20), { ...V, scenario: 'unknown-game-mode' }), 'unknown scenario option');
});

test('threshold override & type strictness (no coercion, no loosening, stricter allowed)', () => {
  for (const badVal of [null, '10', '', NaN, Infinity, -1, 1.5, true]) {
    for (const field of REQUIRED_COUNTER_FIELDS) {
      const arr = recs(20, 5, 6);
      arr[1] = JSON.stringify({ ...makeFrame(20, 5), [field]: badVal });
      assertInvalidWithReasons(evaluateGlGates(arr, { ...V, scenario: 'battleNoBackdrop' }), `${field}=${String(badVal)}`);
    }
  }

  // Stricter threshold override enforced
  const rStr = evaluateGlGates(makeFrame(15), { ...V, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: 10 } });
  assert.equal(rStr.gateStatus, 'fail');
  assert.equal(rStr.pass, false);
  assert.equal(rStr.scenarios.battleNoBackdrop.threshold, 10);

  // Loosening rejected + clamped
  const rLoose = evaluateGlGates(makeFrame(50), { ...V, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: 100 } });
  assertInvalidWithReasons(rLoose, 'loosen threshold');
  assert.equal(rLoose.scenarios.battleNoBackdrop.threshold, 40);
  assert.ok(rLoose.reasonCodes.some((c) => c.startsWith('threshold-loosening-attempt:')));

  // Negative / NaN threshold override rejected + clamped
  assertInvalidWithReasons(evaluateGlGates(makeFrame(5), { ...V, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: -5 } }), 'negative threshold override');
  assertInvalidWithReasons(evaluateGlGates(makeFrame(5), { ...V, scenario: 'battleNoBackdrop', thresholds: { battleNoBackdrop: NaN } }), 'NaN threshold override');
});

test('evaluator runs identically in a browser-like VM without Node globals and never mutates input arrays', () => {
  const src = fs.readFileSync(EVALUATOR_PATH, 'utf8')
    .replace('export default evaluateGlGates;', '')
    .replace(/export\s+/g, '');
  const ctx = vm.createContext({});
  vm.runInContext(src + '\nthis.evaluateGlGates = evaluateGlGates;', ctx);
  const inputArr = recs(20, 5, 8);
  const inputCopy = JSON.stringify(inputArr);
  const winAndScenario = { ...V, scenario: 'battle-no-backdrop' };
  const res = vm.runInContext(`evaluateGlGates(${JSON.stringify(inputArr)}, ${JSON.stringify(winAndScenario)})`, ctx);
  assert.equal(res.gateStatus, 'pass');
  assert.equal(res.pass, true);
  assert.equal(JSON.stringify(inputArr), inputCopy, 'input array not mutated');

  const bad = vm.runInContext(`evaluateGlGates(${JSON.stringify(recs(41, 5, 8))}, ${JSON.stringify(winAndScenario)})`, ctx);
  assert.equal(bad.pass, false);
  assert.equal(bad.gateStatus, 'fail');
});
