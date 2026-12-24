import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { evaluateGlGates } from '../../tools/gl-gate/gl-gate-evaluator.mjs';
import { buildAuditGlCounterInitScript } from '../../tools/gl-gate/gl-counter-init.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const EVALUATOR_PATH = path.resolve(TEST_DIR, '../../tools/gl-gate/gl-gate-evaluator.mjs');
const REPORT_MD_PATH = path.resolve(TEST_DIR, '../../reports/gl-gate/GL-GATE-VERIFY-REPORT.md');

const WIN_TRUE = Object.freeze({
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

function goodRecords() {
  return Array.from({ length: 8 }, () => ({ ...makeFrame(20) }));
}

function goodMap() {
  return {
    battleNoBackdrop: goodRecords().map((r) => JSON.stringify(r)),
    battleTwoLiveBackdrop: goodRecords().map((r) => JSON.stringify(r)),
    deckScrollPrebaked: goodRecords().map((r) => JSON.stringify(r)),
    deckScrollLive: goodRecords().map((r) => JSON.stringify(r)),
  };
}

function assertRejectedNoCert(res, label) {
  assert.equal(res.pass, false, `${label}: pass must be false (got ${JSON.stringify({ gateStatus: res.gateStatus, pass: res.pass, cert: res.fullM1FourScenarioCertificate })})`);
  assert.notEqual(res.fullM1FourScenarioCertificate, true, `${label}: certificate must not be issued`);
  assert.equal(res.fullM1FourScenarioCertificate, false);
  assert.ok(Array.isArray(res.reasonCodes) && res.reasonCodes.length > 0, `${label}: reasonCodes must be non-empty`);
}

// Deterministic PRNG (mulberry32) — reproducible seed, zero external dependencies.
function createRng(seed) {
  let state = seed >>> 0;
  return function next() {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('R3 P1: exact reproduction payloads for inner records metadata, scenario envelope ambiguity and frame nested containers are all rejected', () => {
  // Group 1: { records: innerMapWithMetadata } (object, stringified records, and various metadata shapes)
  const innerMetadataPayloads = [
    { windowValid: false },
    { window: { chromeLockHeld: false } },
    { pageErrors: ['boom'] },
    { pageErrorsTotal: 5 },
    { windowInfo: 'bad' },
    { chromeLockHeld: false },
    { wrapperLosslessPass: false },
    { uiPassDepthBalanced: false },
    { windowInfo: { windowValid: false } },
  ];

  for (const meta of innerMetadataPayloads) {
    const innerMap = { ...goodMap(), ...meta };
    // As plain inner object
    const r1 = evaluateGlGates({ records: innerMap }, WIN_TRUE);
    assertRejectedNoCert(r1, `records inner object with ${JSON.stringify(meta)}`);
    // As JSON string inside records
    const r2 = evaluateGlGates({ records: JSON.stringify(innerMap) }, WIN_TRUE);
    assertRejectedNoCert(r2, `records inner JSON string with ${JSON.stringify(meta)}`);
    // Single scenario mode: must also reject (pass:false, cert:false)
    const r3 = evaluateGlGates({ records: innerMap }, { ...WIN_TRUE, scenario: 'battleNoBackdrop' });
    assertRejectedNoCert(r3, `single scenario mode records inner with ${JSON.stringify(meta)}`);
  }

  // Exact reviewer stringified records example:
  assertRejectedNoCert(
    evaluateGlGates({ records: JSON.stringify({ ...goodMap(), windowValid: false }) }, WIN_TRUE),
    'exact reviewer JSON.stringify inner records windowValid:false',
  );

  // Group 2: scenario-level envelope mixing records with another scenario key/alias
  const scenAmbig = evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: { records: goodRecords(), deckScrollLive: '{broken' },
  }, WIN_TRUE);
  assertRejectedNoCert(scenAmbig, 'scenario envelope { records, deckScrollLive } ambiguous');
  assert.ok(scenAmbig.reasonCodes.some((c) => c.startsWith('ambiguous-input-shape')), JSON.stringify(scenAmbig.reasonCodes));

  // Also with scenario aliases inside scenario envelope
  const scenAmbigAlias = evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: { records: goodRecords(), 'battle-no-backdrop': goodRecords() },
  }, WIN_TRUE);
  assertRejectedNoCert(scenAmbigAlias, 'scenario envelope { records, battle-no-backdrop } ambiguous');

  // Group 3: the 5 frame-level reviewer payloads
  // ① frame { ...r, windowInfo: { wrapperLosslessPass: false } }
  assertRejectedNoCert(evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ ...r, windowInfo: { wrapperLosslessPass: false } })),
  }, WIN_TRUE), 'frame windowInfo.wrapperLosslessPass=false');

  // ② frame { ...r, window: { windowValid: false } } (both object and JSON.stringify string frames)
  assertRejectedNoCert(evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ ...r, window: { windowValid: false } })),
  }, WIN_TRUE), 'frame window.windowValid=false (object)');
  assertRejectedNoCert(evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => JSON.stringify({ ...r, window: { windowValid: false } })),
  }, WIN_TRUE), 'frame window.windowValid=false (JSON string)');

  // ③ frame { ...r, windowInfo: 'not-an-object' }
  const rBadFrameWinInfo = evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ ...r, windowInfo: 'not-an-object' })),
  }, WIN_TRUE);
  assertRejectedNoCert(rBadFrameWinInfo, 'frame windowInfo=not-an-object');
  assert.ok(rBadFrameWinInfo.reasonCodes.some((c) => c.startsWith('window-container-invalid:')));

  // ④ frame { gl: { ...r, windowValid: false }, windowValid: true }
  assertRejectedNoCert(evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ gl: { ...r, windowValid: false }, windowValid: true })),
  }, WIN_TRUE), 'frame inner gl.windowValid=false with outer true');

  // ⑤ frame { gl: { ...r, pageErrors: ['boom'] }, pageErrors: 0 }
  assertRejectedNoCert(evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ gl: { ...r, pageErrors: ['boom'] }, pageErrors: 0 })),
  }, WIN_TRUE), 'frame inner gl.pageErrors=[boom] with outer 0');

  // Extra non-overwrite variants on gl:
  assertRejectedNoCert(evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ gl: { ...r, wrapperLosslessPass: false, pageErrorsTotal: 4 }, wrapperLosslessPass: true, pageErrorsTotal: 0 })),
  }, WIN_TRUE), 'frame inner gl multiple metadata with outer clean values');
});

test('R3 positive controls: explicit true flags (full or partial), pageErrors 0 / [], and real wrapper snapshotCounters() output all pass', () => {
  // Partial true flags in various containers (options provides complete flags, inner sources only have true or omit):
  const partialTrueMap = {
    ...goodMap(),
    window: { windowValid: true },
    windowInfo: { chromeLockHeld: true, pageErrors: 0 },
    pageErrors: [],
  };
  const pos1 = evaluateGlGates(partialTrueMap, WIN_TRUE);
  assert.equal(pos1.pass, true, JSON.stringify(pos1.reasonCodes));
  assert.equal(pos1.fullM1FourScenarioCertificate, true);

  // Inner records map with explicit true windowValid & pageErrors: 0
  const pos2 = evaluateGlGates({ records: { ...goodMap(), windowValid: true, chromeLockHeld: true, pageErrors: 0, pageErrorsTotal: 0 } }, WIN_TRUE);
  assert.equal(pos2.pass, true, JSON.stringify(pos2.reasonCodes));

  // Scenario envelope with explicit true & empty pageErrors arrays
  const pos3 = evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: { records: goodRecords(), windowValid: true, chromeLockHeld: true, pageErrors: [], pageErrorsTotal: 0 },
  }, WIN_TRUE);
  assert.equal(pos3.pass, true, JSON.stringify(pos3.reasonCodes));

  // Frame with clean inner gl metadata and outer true flags
  const pos4 = evaluateGlGates({
    ...goodMap(),
    battleNoBackdrop: goodRecords().map((r) => ({ gl: { ...r, windowValid: true, pageErrors: 0 }, windowValid: true, pageErrors: [] })),
  }, WIN_TRUE);
  assert.equal(pos4.pass, true, JSON.stringify(pos4.reasonCodes));

  // Real wrapper snapshotCounters() output (including invalidTargetFboBinds > 0 and 0-instance draws) via VM.
  const proto = {
    drawArrays() {}, drawArraysInstanced() {}, drawElements() {}, drawElementsInstanced() {},
    bindFramebuffer() {}, useProgram() {}, uniform1f() {},
    getParameter() { return 8192; }, getError() { return 0; },
  };
  const sb = { Uint8Array, Float32Array, WeakMap, WeakSet };
  vm.runInNewContext(buildAuditGlCounterInitScript({ patchPrototype: false, patchGetContext: false, autoWrapPrototype: false }), sb);
  const api = sb.__auditGlGate;
  const gl = Object.create(proto);
  Object.assign(gl, { FRAMEBUFFER: 0x8D40, DRAW_FRAMEBUFFER: 0x8CA9, READ_FRAMEBUFFER: 0x8CA8, ARRAY_BUFFER: 0x8892 });
  api.wrapContext(gl);
  api.resetAllStateForTesting();

  const snaps = [];
  for (let f = 0; f < 8; f += 1) {
    api.resetCounters();
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.bindFramebuffer(0x8CAA, null); // invalid target -> invalidTargetFboBinds > 0
    api.runInUiPass('batch', () => {
      gl.drawArraysInstanced(4, 0, 3, 6);
      gl.drawArraysInstanced(4, 0, 3, 0);
    });
    snaps.push(JSON.stringify(api.snapshotCounters()));
  }
  const resReal = evaluateGlGates({
    battleNoBackdrop: snaps, battleTwoLiveBackdrop: snaps, deckScrollPrebaked: snaps, deckScrollLive: snaps,
  }, WIN_TRUE);
  assert.equal(resReal.gateStatus, 'pass', JSON.stringify(resReal.reasonCodes));
  assert.equal(resReal.pass, true);
  assert.equal(resReal.fullM1FourScenarioCertificate, true);
});

test('R3 fuzz: >=1200 deterministic-seed negative injections across all nested positions have ZERO leaks (0 pass, 0 cert)', () => {
  const rng = createRng(20261225);
  const pick = (arr) => arr[Math.floor(rng() * arr.length) % arr.length];

  // 16 distinct injection positions spanning every envelope / sub-container / frame nesting path.
  const positions = [
    { name: 'options', inject: (pl, ctx) => { Object.assign(ctx.options, pl); return { input: goodMap(), options: ctx.options }; } },
    { name: 'options.window', inject: (pl, ctx) => { ctx.options.window = { ...(ctx.options.window || {}), ...pl }; return { input: goodMap(), options: ctx.options }; } },
    { name: 'options.windowInfo', inject: (pl, ctx) => { ctx.options.windowInfo = { ...(ctx.options.windowInfo || {}), ...pl }; return { input: goodMap(), options: ctx.options }; } },
    { name: 'envelope.top', inject: (pl) => ({ input: { records: goodMap(), ...pl }, options: { ...WIN_TRUE } }) },
    { name: 'envelope.window', inject: (pl) => ({ input: { records: goodMap(), window: { ...pl } }, options: { ...WIN_TRUE } }) },
    { name: 'envelope.windowInfo', inject: (pl) => ({ input: { records: goodMap(), windowInfo: { ...pl } }, options: { ...WIN_TRUE } }) },
    { name: 'envelope.records.innerMap', inject: (pl) => ({ input: { records: { ...goodMap(), ...pl } }, options: { ...WIN_TRUE } }) },
    { name: 'envelope.records.window', inject: (pl) => ({ input: { records: { ...goodMap(), window: { ...pl } } }, options: { ...WIN_TRUE } }) },
    { name: 'envelope.records.windowInfo', inject: (pl) => ({ input: { records: { ...goodMap(), windowInfo: { ...pl } } }, options: { ...WIN_TRUE } }) },
    { name: 'scenarioEnvelope', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = { records: m.battleNoBackdrop, ...pl }; return { input: m, options: { ...WIN_TRUE } }; } },
    { name: 'scenarioEnvelope.window', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = { records: m.battleNoBackdrop, window: { ...pl } }; return { input: m, options: { ...WIN_TRUE } }; } },
    { name: 'scenarioEnvelope.windowInfo', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = { records: m.battleNoBackdrop, windowInfo: { ...pl } }; return { input: m, options: { ...WIN_TRUE } }; } },
    { name: 'frame.top', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = goodRecords().map((r) => ({ ...r, ...pl })); return { input: m, options: { ...WIN_TRUE } }; } },
    { name: 'frame.window', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = goodRecords().map((r) => ({ ...r, window: { ...pl } })); return { input: m, options: { ...WIN_TRUE } }; } },
    { name: 'frame.windowInfo', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = goodRecords().map((r) => ({ ...r, windowInfo: { ...pl } })); return { input: m, options: { ...WIN_TRUE } }; } },
    { name: 'frame.gl.non-overwrite', inject: (pl) => { const m = goodMap(); m.battleNoBackdrop = goodRecords().map((r) => ({ gl: { ...r, ...pl }, windowValid: true, pageErrors: 0 })); return { input: m, options: { ...WIN_TRUE } }; } },
  ];

  const badPayloadGenerators = [
    () => ({ [pick(WINDOW_FLAGS)]: false }),
    () => ({ windowValid: false, chromeLockHeld: true }),
    () => ({ [pick(WINDOW_FLAGS)]: 'yes' }), // non-boolean flag value
    () => ({ [pick(WINDOW_FLAGS)]: 1 }), // non-boolean numeric flag
    () => ({ pageErrors: ['boom'] }),
    () => ({ pageErrorsTotal: pick([1, 5, 42]) }),
    () => ({ pageerrorCount: pick([1, 3]) }),
    () => ({ windowInfo: pick(['bad', 123, 42, []]) }), // malformed container
    () => ({ window: pick(['not-an-object', 99, []]) }), // malformed container
  ];

  let totalNegative = 0;
  let negativeLeaks = 0;
  const negativeDetails = [];

  for (let trial = 0; trial < 1280; trial += 1) {
    const pos = positions[Math.floor(rng() * positions.length)];
    const payload = pick(badPayloadGenerators)();
    const ctxObj = { options: { ...WIN_TRUE } };
    const { input, options } = pos.inject(payload, ctxObj);
    // Randomly alternate between map/single-scenario evaluation modes (never relax expectations of non-pass)
    const evalOpts = trial % 5 === 0
      ? { ...options, scenario: 'battleNoBackdrop' }
      : options;
    const res = evaluateGlGates(input, evalOpts);
    totalNegative += 1;
    const leaked = res.pass !== false || res.fullM1FourScenarioCertificate === true;
    if (leaked) {
      negativeLeaks += 1;
      negativeDetails.push({ trial, position: pos.name, payload, gateStatus: res.gateStatus, pass: res.pass, cert: res.fullM1FourScenarioCertificate });
    }
  }

  assert.equal(negativeLeaks, 0, `Negative fuzz leaked ${negativeLeaks}/${totalNegative} cases: ${JSON.stringify(negativeDetails.slice(0, 5))}`);
  assert.ok(totalNegative >= 1200);

  // Also 320 additional JSON-stringified frame injection trials (for randomized JSON frame form coverage):
  for (let trial = 0; trial < 320; trial += 1) {
    const payload = { [pick(WINDOW_FLAGS)]: false };
    const m = goodMap();
    m.battleNoBackdrop = goodRecords().map((r) => JSON.stringify({ ...r, ...payload }));
    const res = evaluateGlGates(m, WIN_TRUE);
    assert.equal(res.pass, false, `stringified frame fuzz leak at trial ${trial}`);
    assert.notEqual(res.fullM1FourScenarioCertificate, true);
  }

  // Positive fuzz: 200 injections of legal true flags or zero/empty pageErrors across the same positions -> 0 false rejections.
  const posPayloadGenerators = [
    () => ({ windowValid: true }),
    () => ({ chromeLockHeld: true }),
    () => ({ uiPassDepthBalanced: true }),
    () => ({ wrapperLosslessPass: true }),
    () => ({ windowValid: true, chromeLockHeld: true, uiPassDepthBalanced: true, wrapperLosslessPass: true }),
    () => ({ pageErrors: 0, pageErrorsTotal: 0 }),
    () => ({ pageErrors: [], pageErrorsTotal: 0 }),
  ];

  let positiveCount = 0;
  let falseRejections = 0;
  const falseRejDetails = [];
  for (let trial = 0; trial < 200; trial += 1) {
    const pos = positions[Math.floor(rng() * positions.length)];
    const payload = pick(posPayloadGenerators)();
    const ctxObj = { options: { ...WIN_TRUE } };
    const { input, options } = pos.inject(payload, ctxObj);
    const res = evaluateGlGates(input, options);
    positiveCount += 1;
    if (res.pass !== true) {
      falseRejections += 1;
      falseRejDetails.push({ trial, position: pos.name, payload, gateStatus: res.gateStatus, reasonCodes: res.reasonCodes.slice(0, 4) });
    }
  }
  assert.equal(positiveCount, 200);
  assert.equal(falseRejections, 0, `Positive fuzz false-rejected ${falseRejections}/200: ${JSON.stringify(falseRejDetails.slice(0, 5))}`);
});

test('R3 hygiene: evaluator stays pure LF, browser-safe (no node: import, no eval/new Function/Proxy), and report MD === render(JSON)', async () => {
  const src = fs.readFileSync(EVALUATOR_PATH, 'utf8');
  assert.equal(src.includes('\r'), false, 'CR character not allowed in evaluator (must be pure LF)');
  assert.equal(/from\s+['"]node:|require\s*\(\s*['"]node:/.test(src), false);
  assert.equal(/[^a-zA-Z]eval\s*\(|new\s+Function\s*\(/.test(src), false);
  assert.equal(/\bnew\s+Proxy\s*\(|\bProxy\s*\(/.test(src), false);

  // Report JSON and MD remain in sync with renderMarkdownReport (report template unchanged in R3).
  const { renderMarkdownReport } = await import('../../tools/gl-gate/run-gl-gate-verify.mjs');
  const jsonPath = path.resolve(TEST_DIR, '../../reports/gl-gate/gl-gate-verify.json');
  if (fs.existsSync(jsonPath) && fs.existsSync(REPORT_MD_PATH) && process.env.M101_GL_GATE_SKIP_COMMITTED_REPORT_ASSERT !== '1') {
    const j = JSON.parse(fs.readFileSync(jsonPath, 'utf8').replace(/\r\n?/g, '\n'));
    const md = fs.readFileSync(REPORT_MD_PATH, 'utf8').replace(/\r\n?/g, '\n');
    assert.equal(renderMarkdownReport(j), md);
  }
});
