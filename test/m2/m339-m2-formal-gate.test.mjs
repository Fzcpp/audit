// M339: M2 formal gate schema (`audit-m2-formal-gate-report/1`) + fail-closed evaluator tests.
// All numbers in makeGoodReport() are fabricated to exercise schema/gate logic;
// they are NOT measured evidence and must never be published as an M2 window result.
// The attempt-5 outerMeta test reads the committed real clean-window metadata
// (reports/baseline/outerMeta-attempt-5.json) only to prove shape compatibility.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_THRESHOLDS,
  M2_GATE_IDS,
  M2_FORMAL_GATE_IDS,
  M2_INTERVAL_ZONES,
  M2_FORMAL_VERIFIED_FIELDS,
  M2_FORMAL_REQUIRED_OUTER_META_FIELDS,
  M2_FORMAL_EVIDENCE_LAYER_KEYS,
  M2_FORMAL_GAMES,
  M2_FORMAL_PREFERRED_GAMES,
  M2_FORMAL_REQUIRED_REGION,
  M2_FORMAL_REQUIRED_LIVE_FIELDS,
  M2_FORMAL_ENV_RULES,
  M2_FORMAL_CIRCUIT_RULES,
  M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION,
  snapshotM2Report,
  validateM2ReportSchema,
  validateM2ReportSnapshot,
} from '../../tools/m2/formal-gate-schema.mjs';
import {
  evaluateM2FormalGateReport,
  renderM2FormalVerdictMarkdown,
  toM2FormalCircuitSection,
  M2_FORMAL_VERDICT_SCHEMA_VERSION,
  M2_FORMAL_REQUIRED_GATE_COUNT,
} from '../../tools/m2/formal-gate-evaluator.mjs';
import {
  runNodeCircuitDrill,
  runWindowResetDrill,
  runBrowserCircuitDrill,
  buildCircuitDrillSection,
  CIRCUIT_DRILL_SCHEMA_VERSION,
} from '../../tools/m2/circuit-drill.mjs';

const AUDIT_DIR = fileURLToPath(new URL('../..', import.meta.url));

function makeValidOuterMeta(overrides = {}) {
  return {
    drainTimedOut: false,
    slotsBeforeLock: 0,
    preSlotsBeforeLock: 0,
    postSlotsBeforeRelease: 0,
    preChromeCount: 0,
    postChromeCount: 0,
    foreignChromeMax: 0,
    foreignAccountingConsistent: true,
    lockCreatedByWrapper: true,
    lockHeldThroughout: true,
    lockHeldThroughoutOuterRun: true,
    lockMissingDuringRunCount: 0,
    outerLockMissingCount: 0,
    lockReleased: true,
    lockExistsAfterRelease: false,
    scriptExitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextLeakMax: 0,
    contextTrackingValid: true,
    probesPass: true,
    preLockProbeRequired: true,
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05,
    outerPostDriftRatio: 0.97,
    postDriftRatio: 1.05,
    allLoadsOk: true,
    maxLoadPctObserved: 8.5,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    windowValid: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makePageErrors() {
  return {
    perGame: M2_FORMAL_GAMES.map((gameId) => ({
      gameId,
      measured: true,
      pageErrors: 0,
      nonFavicon404: 0,
      unhandledRejections: 0,
      whiteScreens: 0,
      crashes: 0,
    })),
    pageErrorsTotal: 0,
    nonFavicon404Total: 0,
    unhandledRejectionsTotal: 0,
    whiteScreenCount: 0,
    crashCount: 0,
    missingGames: [],
  };
}

function makeGoodReport() {
  return {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: '2026-12-26T00:00:00.000Z',
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: makeValidOuterMeta(),
    coldDeck: {
      frameMs: { median: 15.2, p95: 18.4, samples: [12.1, 14.0, 15.2, 16.8, 18.4] },
      wallToSettled: { median: 30.5, p95: 38.2, samples: [25.0, 28.1, 30.5, 33.7, 38.2] },
      syncMs: 5.1,
      rowT: 23.4,
      nativeDist: {
        frameMs: { median: 18.1, p95: 21.7 },
        wallToSettled: { median: 24.0, p95: 29.3 },
        syncMs: 4.2,
        rowT: 19.8,
      },
    },
    p0: {
      games: ['clash-royale', 'boxhead'],
      snapshot: {
        ignoreRects: false,
        compared: 34,
        passed: 34,
        onlyReference: 0,
        onlyAdapted: 0,
        truncated: 0,
      },
      events: {
        compared: 28,
        passed: 28,
        truncated: 0,
      },
    },
    pageErrors: makePageErrors(),
    circuitDrill: {
      windowMs: 1000,
      pinThreshold: 5,
      l3FallbackCount: 8,
      pinnedToL3: true,
      pinnedAtFallback: 6,
      irAttemptsWhilePinned: 0,
      offscreenUnpinVerified: true,
      pinnedAfterOffscreen: false,
      probeComplexity: {
        complexity: 'O(changed-slots)',
        wholeTreeSignaturePerFrame: false,
        changedSlotsCounts: [0, 100, 200, 400],
        probeIterations: [0, 100, 200, 400],
      },
    },
    env: {
      os: { platform: 'win32', arch: 'x64' },
      chrome: { version: '159.0.8154.113' },
      gpu: {
        vendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      },
      git: { sha: '0123456789abcdef0123456789abcdef01234567' },
      bundles: {
        runtimeSha256: 'a'.repeat(64),
        compatSha256: 'b'.repeat(64),
      },
      wasm: {
        layoutKernelSha256: 'c'.repeat(64),
        fontSha256: 'd'.repeat(64),
      },
    },
    evidenceLayers: {
      measured: ['synthetic test fixture only (not real evidence)'],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    intervalRuling: {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    },
    disclosure: {
      ignoreRects: false,
      regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }],
      liveFields: [
        { probe: 'battleState', field: 'timerText' },
        { probe: 'hudState', field: 'timeText' },
      ],
    },
  };
}

function cloneReport(mutator) {
  const report = structuredClone(makeGoodReport());
  if (typeof mutator === 'function') mutator(report);
  return report;
}

function parsePathTokens(dottedPath) {
  const tokens = [];
  for (const part of dottedPath.split('.')) {
    const m = /^([^[]+)((?:\[\d+\])*)$/.exec(part);
    if (!m) {
      tokens.push(part);
      continue;
    }
    tokens.push(m[1]);
    for (const b of m[2].matchAll(/\[(\d+)\]/g)) tokens.push(Number(b[1]));
  }
  return tokens;
}

function deletePath(obj, dottedPath) {
  const tokens = parsePathTokens(dottedPath);
  let cur = obj;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const part = tokens[i];
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return obj;
    cur = cur[part];
  }
  if (cur !== null && typeof cur === 'object') delete cur[tokens[tokens.length - 1]];
  return obj;
}

function setPath(obj, dottedPath, value) {
  const tokens = parsePathTokens(dottedPath);
  let cur = obj;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    const part = tokens[i];
    if (cur[part] === null || typeof cur[part] !== 'object') cur[part] = {};
    cur = cur[part];
  }
  cur[tokens[tokens.length - 1]] = value;
  return obj;
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function schemaErrors(result) {
  assert.ok(Array.isArray(result.errors), 'schema result exposes errors array');
  return result.errors;
}

function assertSchemaRejected(result, path, label = '', code = null) {
  assert.equal(result.ok, false, `${label} schema 必须拒绝`);
  const errors = schemaErrors(result);
  assert.ok(errors.length > 0, `${label} 必须有错误条目`);
  if (path) {
    const hit = errors.find((e) => e.path === path || e.path.startsWith(`${path}[`));
    assert.ok(
      hit,
      `${label} 应报告路径 ${path}，实际 ${JSON.stringify(errors.map((e) => e.path))}`,
    );
    if (code) assert.equal(hit.code, code, `${label} 路径 ${path} 的 code`);
  }
}

function gateById(verdict, gateId) {
  const gate = verdict.gates.find((g) => g.gateId === gateId);
  assert.ok(gate, `gate ${gateId} 必须存在于裁决结果`);
  return gate;
}

function rejectionCodes(verdict) {
  return verdict.rejectedReasons.map((r) => r.code);
}

function assertFormalRejected(verdict, label = '') {
  assert.equal(verdict.formalPass, false, `${label} formalPass 必须 false`);
  assert.equal(verdict.accepted, false, `${label} accepted 必须 false`);
  const codes = rejectionCodes(verdict);
  assert.ok(codes.includes('gate-failed') || codes.includes('schema-invalid'), `${label} 拒绝原因应有 gate-failed/schema-invalid，实际 ${codes.join(',')}`);
}

function mutatePageError(gameId, perField, totalKey, totalValue) {
  return cloneReport((r) => {
    const entry = r.pageErrors.perGame.find((g) => g.gameId === gameId);
    assert.ok(entry, `fixture must contain ${gameId}`);
    entry[perField] = 1;
    r.pageErrors[totalKey] = totalValue;
  });
}

// ---------------------------------------------------------------------------
// Schema tests.
// ---------------------------------------------------------------------------

test('schema: 合成 good 报告通过校验，常量与冻结阈值符合 M2 硬门', () => {
  const result = validateM2ReportSchema(makeGoodReport());
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.errorCount, 0);
  assert.deepEqual(result.errors, []);
  assert.equal(result.schemaVersion, M2_FORMAL_SCHEMA_VERSION);
  assert.equal(M2_FORMAL_SCHEMA_VERSION, 'audit-m2-formal-gate-report/1');
  assert.equal(M2_FORMAL_REPORT_KIND, 'audit-m2-formal-gate-report');
  assert.equal(M2_FORMAL_MILESTONE, 'M2');

  assert.deepEqual(M2_THRESHOLDS, {
    frameMs: { target: 20, upper: 25 },
    wallToSettled: { target: 40, upper: 50 },
  });
  assert.equal(Object.isFrozen(M2_THRESHOLDS), true);
  assert.equal(Object.isFrozen(M2_THRESHOLDS.frameMs), true);
  assert.equal(Object.isFrozen(M2_THRESHOLDS.wallToSettled), true);

  assert.deepEqual([...M2_FORMAL_EVIDENCE_LAYER_KEYS], ['measured', 'estimatedOrInference', 'unverified']);
  assert.deepEqual([M2_INTERVAL_ZONES.targetPass, M2_INTERVAL_ZONES.upperEdge, M2_INTERVAL_ZONES.noGo], ['target-pass', 'upper-edge', 'no-go']);
  assert.equal(M2_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('lockCreatedByWrapper'), true);
  assert.equal(M2_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('scriptExitCode'), true);
  assert.equal(M2_FORMAL_REQUIRED_OUTER_META_FIELDS.includes('sampleCounts'), true);
  assert.equal(M2_FORMAL_GAMES.length, 9);
  assert.deepEqual([...M2_FORMAL_PREFERRED_GAMES], ['clash-royale', 'boxhead']);
  assert.deepEqual({ ...M2_FORMAL_REQUIRED_REGION }, { gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' });
  assert.deepEqual(M2_FORMAL_REQUIRED_LIVE_FIELDS.map((f) => `${f.probe}.${f.field}`), ['battleState.timerText', 'hudState.timeText']);
  assert.equal(M2_FORMAL_ENV_RULES.osPlatform, 'win32');
  assert.equal(M2_FORMAL_ENV_RULES.chromeMajor, 159);
  assert.equal(M2_FORMAL_CIRCUIT_RULES.windowMs, 1000);
  assert.equal(M2_FORMAL_CIRCUIT_RULES.pinThreshold, 5);
  assert.equal(M2_FORMAL_CIRCUIT_RULES.pinAtFallbackOrdinal, 6);
  assert.equal(Object.keys(M2_GATE_IDS).length, 15);
  assert.equal(M2_GATE_IDS, M2_FORMAL_GATE_IDS);
  assert.equal(M2_FORMAL_REQUIRED_GATE_COUNT, 15);

  const requiredVerified = [
    'schemaVersion', 'kind', 'milestone', 'windowValid', 'exclusiveWindow', 'outerMeta',
    'outerMeta.drainTimedOut', 'outerMeta.scriptExitCode', 'outerMeta.probes.preWindow',
    'coldDeck.frameMs.median', 'coldDeck.frameMs.p95', 'coldDeck.wallToSettled.median',
    'coldDeck.wallToSettled.p95', 'coldDeck.syncMs', 'coldDeck.rowT', 'coldDeck.nativeDist.frameMs',
    'p0.snapshot.onlyReference', 'p0.snapshot.onlyAdapted', 'p0.snapshot.compared', 'p0.snapshot.truncated',
    'p0.events.compared', 'pageErrors.perGame', 'pageErrors.missingGames', 'circuitDrill.pinnedToL3',
    'circuitDrill.probeComplexity.probeIterations', 'env.chrome.version', 'env.gpu.renderer',
    'env.git.sha', 'env.bundles.runtimeSha256', 'env.bundles.compatSha256', 'env.wasm.layoutKernelSha256',
    'evidenceLayers.measured', 'intervalRuling.frameMs.upperEdgePass', 'disclosure.regions.scope', 'disclosure.liveFields.field',
  ];
  assert.ok(Array.isArray(M2_FORMAL_VERIFIED_FIELDS));
  for (const path of requiredVerified) {
    assert.ok(M2_FORMAL_VERIFIED_FIELDS.includes(path), `VERIFIED_FIELDS 缺少 ${path}`);
  }
});

test('schema: 缺任一顶层必需段/字段均以 missing-field 拒绝', () => {
  const topLevel = [
    'schemaVersion', 'kind', 'milestone', 'generatedAt', 'windowValid', 'exclusiveWindow',
    'outerMeta', 'coldDeck', 'p0', 'pageErrors', 'circuitDrill', 'env', 'evidenceLayers',
    'intervalRuling', 'disclosure',
  ];
  for (const key of topLevel) {
    const report = cloneReport((r) => deletePath(r, key));
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, key, `删除 ${key}`, 'missing-field');
  }
});

test('schema: 报告身份字段拒绝非 M2 正式报告（版本/kind/milestone/generatedAt）', () => {
  const cases = [
    ['schemaVersion', 1, '旧报告版本'],
    ['schemaVersion', 'audit-m1-formal-gate-report/1', 'M1 版本'],
    ['schemaVersion', 'audit-m2-formal-gate-report/2', '未知版本'],
    ['kind', 'audit-m1-formal-gate-report', 'M1 kind'],
    ['kind', '', '空 kind'],
    ['milestone', 'M1', '错误里程碑'],
    ['generatedAt', '', '空生成时间'],
    ['generatedAt', 'not-a-date', '不可解析时间'],
    ['generatedAt', 123, '非字符串时间'],
  ];
  for (const [path, value, label] of cases) {
    const result = validateM2ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertSchemaRejected(result, path, label);
  }
});

test('schema: windowValid/exclusiveWindow 必须是严格布尔 true', () => {
  for (const field of ['windowValid', 'exclusiveWindow']) {
    for (const value of [false, 'true', 1, 0, null, {}, []]) {
      const report = cloneReport((r) => { r[field] = value; });
      const result = validateM2ReportSchema(report);
      assertSchemaRejected(result, field, `${field}=${JSON.stringify(value)}`);
    }
  }
});

test('schema: coldDeck 缺失值/类型错/NaN/Infinity/负数/乱序/samples 畸形均拒绝，-0 视为 0 接受', () => {
  const mutations = [
    ['coldDeck', null, 'null'],
    ['coldDeck', [], 'array'],
    ['coldDeck.frameMs', '15', 'string'],
    ['coldDeck.frameMs', null, 'null'],
    ['coldDeck.frameMs.median', '15', 'string'],
    ['coldDeck.frameMs.median', Number.NaN, 'NaN'],
    ['coldDeck.frameMs.median', Number.POSITIVE_INFINITY, 'Infinity'],
    ['coldDeck.frameMs.median', -1, 'negative'],
    ['coldDeck.frameMs.median', null, 'null'],
    ['coldDeck.frameMs.p95', '18', 'string'],
    ['coldDeck.frameMs.p95', Number.NaN, 'NaN'],
    ['coldDeck.frameMs.p95', undefined, 'undefined'],
    ['coldDeck.frameMs.samples', [], 'empty samples'],
    ['coldDeck.frameMs.samples', ['1'], 'string sample'],
    ['coldDeck.frameMs.samples', [Number.NaN], 'NaN sample'],
    ['coldDeck.wallToSettled', null, 'null'],
    ['coldDeck.wallToSettled.median', '30', 'string'],
    ['coldDeck.wallToSettled.p95', Number.NEGATIVE_INFINITY, '-Infinity'],
    ['coldDeck.syncMs', '5', 'string'],
    ['coldDeck.syncMs', Number.NaN, 'NaN'],
    ['coldDeck.syncMs', -0.1, 'negative'],
    ['coldDeck.syncMs', null, 'null'],
    ['coldDeck.rowT', '23', 'string'],
    ['coldDeck.rowT', Number.POSITIVE_INFINITY, 'Infinity'],
    ['coldDeck.rowT', -1, 'negative'],
    ['coldDeck.nativeDist', null, 'null'],
    ['coldDeck.nativeDist', 'native', 'string'],
    ['coldDeck.nativeDist.frameMs.median', '18', 'string'],
    ['coldDeck.nativeDist.frameMs.p95', Number.NaN, 'NaN'],
    ['coldDeck.nativeDist.wallToSettled', null, 'null'],
    ['coldDeck.nativeDist.syncMs', -1, 'negative optional'],
    ['coldDeck.nativeDist.rowT', '19', 'string optional'],
  ];
  for (const [path, value, label] of mutations) {
    const report = cloneReport((r) => {
      if (value === undefined) deletePath(r, path);
      else setPath(r, path, value);
    });
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, path, `${path}=${label}`);
  }

  const unordered = cloneReport((r) => { r.coldDeck.frameMs = { median: 30, p95: 20 }; });
  const unorderedResult = validateM2ReportSchema(unordered);
  assertSchemaRejected(unorderedResult, 'coldDeck.frameMs', 'frameMs median>p95', 'invalid-order');

  const unorderedWall = cloneReport((r) => { r.coldDeck.wallToSettled = { median: 45, p95: 30 }; });
  assertSchemaRejected(validateM2ReportSchema(unorderedWall), 'coldDeck.wallToSettled', 'wall median>p95', 'invalid-order');

  const unorderedNative = cloneReport((r) => { r.coldDeck.nativeDist.frameMs = { median: 30, p95: 10 }; });
  assertSchemaRejected(validateM2ReportSchema(unorderedNative), 'coldDeck.nativeDist.frameMs', 'native median>p95', 'invalid-order');

  const negativeZero = cloneReport((r) => {
    r.coldDeck.frameMs = { median: -0, p95: 0 };
    r.coldDeck.wallToSettled = { median: -0, p95: -0 };
    r.coldDeck.syncMs = -0;
    r.coldDeck.rowT = -0;
  });
  assert.equal(validateM2ReportSchema(negativeZero).ok, true, '负零按 0 处理且不崩溃');
});

test('schema: outerMeta 缺失字段/类型错/别名与探针畸形均拒绝', () => {
  const topCases = [
    ['outerMeta', null, 'null'],
    ['outerMeta', [], 'array'],
    ['outerMeta', 'meta', 'string'],
    ['outerMeta.drainTimedOut', 'false', 'string bool'],
    ['outerMeta.drainTimedOut', 0, 'number bool'],
    ['outerMeta.slotsBeforeLock', 0.5, 'non integer'],
    ['outerMeta.slotsBeforeLock', -1, 'negative'],
    ['outerMeta.postSlotsBeforeRelease', 1, 'nonzero'],
    ['outerMeta.outerLockMissingCount', 1, 'nonzero'],
    ['outerMeta.foreignAccountingConsistent', false, 'false'],
    ['outerMeta.preLockProbeRequired', false, 'false'],
    ['outerMeta.maxLoadPctObserved', Number.NaN, 'NaN'],
    ['outerMeta.maxLoadPctObserved', -1, 'negative'],
    ['outerMeta.probes', null, 'null'],
    ['outerMeta.probes.preWindow', null, 'null'],
    ['outerMeta.probes.preWindow.pass', 'true', 'string'],
    ['outerMeta.probes.preWindow.ratioValues', [], 'empty ratios'],
    ['outerMeta.probes.preWindow.ratioValues', ['1'], 'string ratio'],
    ['outerMeta.probes.postWindow.ratioValues', [Number.NaN], 'NaN ratio'],
    ['outerMeta.probes.preLock.maxDeviationPct', '4', 'string'],
    ['outerMeta.sampleCounts', null, 'null'],
    ['outerMeta.sampleCounts.cold-deck', '16', 'string'],
    ['outerMeta.sampleCounts.steady-battle', -1, 'negative'],
    ['outerMeta.inLockPostDriftRatio', -1, 'negative drift'],
    ['outerMeta.postDriftRatio', 0, 'zero drift'],
  ];
  for (const [path, value, label] of topCases) {
    const report = cloneReport((r) => setPath(r, path, value));
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, path, `${path}=${label}`);
  }

  const deleteCases = [
    'outerMeta.drainTimedOut',
    'outerMeta.lockCreatedByWrapper',
    'outerMeta.lockReleased',
    'outerMeta.lockExistsAfterRelease',
    'outerMeta.contextTrackingValid',
    'outerMeta.functionalPass',
    'outerMeta.probesPass',
    'outerMeta.allLoadsOk',
    'outerMeta.scriptExitCode',
    'outerMeta.pageErrorsTotal',
    'outerMeta.contextsOpenAtEnd',
    'outerMeta.probes',
    'outerMeta.sampleCounts',
    'outerMeta.sampleCounts.cold-battle',
    'outerMeta.probes.preWindow',
    'outerMeta.probes.preWindow.ratioValues',
    'outerMeta.probes.postWindow.pass',
    'outerMeta.probes.preLock',
    'outerMeta.probes.preLock.maxDeviationPct',
    'outerMeta.probes.preLock.ratioValues',
  ];
  for (const path of deleteCases) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }

  // lockHeldThroughout alias: outer-run alias alone suffices; both missing fail.
  const aliasOnly = cloneReport((r) => { delete r.outerMeta.lockHeldThroughout; });
  assert.equal(validateM2ReportSchema(aliasOnly).ok, true, 'lockHeldThroughoutOuterRun 别名可满足');
  const bothHeldMissing = cloneReport((r) => {
    delete r.outerMeta.lockHeldThroughout;
    delete r.outerMeta.lockHeldThroughoutOuterRun;
  });
  assertSchemaRejected(validateM2ReportSchema(bothHeldMissing), 'outerMeta.lockHeldThroughout', '两别名均缺', 'missing-field');

  // drift alternative: both inLock/outer can be replaced by postDriftRatio only.
  const singleDrift = cloneReport((r) => {
    delete r.outerMeta.inLockPostDriftRatio;
    delete r.outerMeta.outerPostDriftRatio;
  });
  assert.equal(validateM2ReportSchema(singleDrift).ok, true, 'postDriftRatio 单字段可满足');

  const noDrift = cloneReport((r) => {
    delete r.outerMeta.postDriftRatio;
    delete r.outerMeta.inLockPostDriftRatio;
    delete r.outerMeta.outerPostDriftRatio;
  });
  const noDriftResult = validateM2ReportSchema(noDrift);
  assertSchemaRejected(noDriftResult, 'outerMeta.inLockPostDriftRatio', '缺 inLock drift', 'missing-field');
  assertSchemaRejected(noDriftResult, 'outerMeta.outerPostDriftRatio', '缺 outer drift', 'missing-field');
});

test('schema: p0 games/snapshot/events 缺失、重复、乱序、越界与 ignoreRects 均拒绝', () => {
  const cases = [
    ['p0', null, 'p0 null'],
    ['p0.games', null, 'games null'],
    ['p0.games', [], 'games empty'],
    ['p0.games', ['clash-royale'], 'missing preferred boxhead'],
    ['p0.games', ['clash-royale', 'boxhead', 'unknown-game'], 'unknown game'],
    ['p0.games', ['clash-royale', 'boxhead', 'clash-royale'], 'duplicate game'],
    ['p0.games', ['clash-royale', 42], 'non-string game'],
    ['p0.snapshot', null, 'snapshot null'],
    ['p0.snapshot.ignoreRects', true, 'ignoreRects true'],
    ['p0.snapshot.ignoreRects', 'false', 'ignoreRects string'],
    ['p0.snapshot.compared', 0, 'compared zero'],
    ['p0.snapshot.compared', -1, 'compared negative'],
    ['p0.snapshot.compared', '34', 'compared string'],
    ['p0.snapshot.passed', 35, 'passed > compared'],
    ['p0.snapshot.passed', -1, 'passed negative'],
    ['p0.snapshot.passed', Number.NaN, 'passed NaN'],
    ['p0.snapshot.onlyReference', -1, 'onlyReference negative'],
    ['p0.snapshot.onlyReference', '0', 'onlyReference string'],
    ['p0.snapshot.onlyAdapted', null, 'onlyAdapted null'],
    ['p0.snapshot.truncated', -1, 'truncated negative'],
    ['p0.events', null, 'events null'],
    ['p0.events.compared', 0, 'events compared zero'],
    ['p0.events.passed', 29, 'events passed > compared'],
    ['p0.events.passed', '28', 'events passed string'],
    ['p0.events.truncated', -1, 'events truncated negative'],
  ];
  for (const [path, value, label] of cases) {
    const report = cloneReport((r) => setPath(r, path, value));
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, path, label);
  }

  for (const path of ['p0', 'p0.games', 'p0.snapshot', 'p0.snapshot.compared', 'p0.snapshot.passed', 'p0.snapshot.onlyReference', 'p0.snapshot.onlyAdapted', 'p0.snapshot.truncated', 'p0.events', 'p0.events.truncated']) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }

  const ignoreRectsTrue = validateM2ReportSchema(cloneReport((r) => { r.p0.snapshot.ignoreRects = true; }));
  assertSchemaRejected(ignoreRectsTrue, 'p0.snapshot.ignoreRects', 'ignoreRects true code', 'invalid-value');
});

test('schema: pageErrors 九款覆盖、重复/未知、类型错与 missingGames 畸形均拒绝', () => {
  const muts = [
    ['pageErrors', null, 'pageErrors null', null],
    ['pageErrors.perGame', null, 'perGame null', null],
    ['pageErrors.perGame', 'nine', 'perGame string', null],
    ['pageErrors.perGame[0].measured', 'true', 'measured string', null],
    ['pageErrors.perGame[0].pageErrors', '0', 'count string', null],
    ['pageErrors.perGame[0].pageErrors', Number.NaN, 'count NaN', null],
    ['pageErrors.perGame[0].pageErrors', -1, 'count negative', null],
    ['pageErrors.perGame[0].nonFavicon404', undefined, 'count missing', null],
    ['pageErrors.perGame[0].unhandledRejections', null, 'count null', null],
    ['pageErrors.perGame[0].whiteScreens', 0.5, 'count non integer', null],
    ['pageErrors.perGame[0].crashes', Number.POSITIVE_INFINITY, 'count Infinity', null],
    ['pageErrors.pageErrorsTotal', '0', 'total string', null],
    ['pageErrors.nonFavicon404Total', -1, 'total negative', null],
    ['pageErrors.unhandledRejectionsTotal', null, 'total null', null],
    ['pageErrors.whiteScreenCount', Number.NaN, 'total NaN', null],
    ['pageErrors.crashCount', undefined, 'total missing', null],
    ['pageErrors.missingGames', 'none', 'missingGames string', null],
    ['pageErrors.missingGames', ['unknown-game'], 'missingGames unknown', null],
    ['pageErrors.missingGames', [42], 'missingGames non-string', null],
  ];
  for (const [path, value, label] of muts) {
    const report = cloneReport((r) => {
      if (value === undefined) deletePath(r, path);
      else setPath(r, path, value);
    });
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, path, label);
  }

  const removeOne = cloneReport((r) => {
    r.pageErrors.perGame = r.pageErrors.perGame.filter((g) => g.gameId !== 'sheep-sheep');
  });
  const removeResult = validateM2ReportSchema(removeOne);
  assertSchemaRejected(removeResult, 'pageErrors.perGame', '缺一款游戏', 'missing-game');

  const dupGame = cloneReport((r) => {
    r.pageErrors.perGame.push({ ...r.pageErrors.perGame[0] });
  });
  const dupResult = validateM2ReportSchema(dupGame);
  assertSchemaRejected(dupResult, 'pageErrors.perGame[9].gameId', '重复游戏', 'duplicate-value');

  const unknownGame = cloneReport((r) => {
    r.pageErrors.perGame[0].gameId = 'unknown-game';
  });
  const unknownResult = validateM2ReportSchema(unknownGame);
  assertSchemaRejected(unknownResult, 'pageErrors.perGame[0].gameId', '未知游戏', 'invalid-value');

  for (const path of ['pageErrors', 'pageErrors.perGame', 'pageErrors.pageErrorsTotal', 'pageErrors.missingGames']) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }
});

test('schema: circuitDrill 参数/布尔/探针数组类型与乱序/重复/长度不一致均拒绝', () => {
  const cases = [
    ['circuitDrill', null, 'null'],
    ['circuitDrill.windowMs', 999, 'windowMs != 1000'],
    ['circuitDrill.windowMs', '1000', 'windowMs string'],
    ['circuitDrill.pinThreshold', 4, 'pinThreshold != 5'],
    ['circuitDrill.l3FallbackCount', -1, 'negative l3FallbackCount'],
    ['circuitDrill.pinnedToL3', 'true', 'string pinnedToL3'],
    ['circuitDrill.pinnedAtFallback', '6', 'string pinnedAtFallback'],
    ['circuitDrill.irAttemptsWhilePinned', -1, 'negative irAttempts'],
    ['circuitDrill.offscreenUnpinVerified', 1, 'number offscreenUnpinVerified'],
    ['circuitDrill.pinnedAfterOffscreen', null, 'null pinnedAfterOffscreen'],
    ['circuitDrill.probeComplexity', null, 'null probe'],
    ['circuitDrill.probeComplexity.complexity', 'O(n^2)', 'wrong complexity'],
    ['circuitDrill.probeComplexity.complexity', 1, 'number complexity'],
    ['circuitDrill.probeComplexity.wholeTreeSignaturePerFrame', true, 'whole-tree true'],
    ['circuitDrill.probeComplexity.wholeTreeSignaturePerFrame', 'false', 'whole-tree string'],
    ['circuitDrill.probeComplexity.changedSlotsCounts', [0, 100], 'too few points'],
    ['circuitDrill.probeComplexity.changedSlotsCounts', [10, 100, 200, 400], 'first not zero'],
    ['circuitDrill.probeComplexity.changedSlotsCounts', [0, 200, 100, 400], 'unsorted'],
    ['circuitDrill.probeComplexity.changedSlotsCounts', [0, 100, 100, 400], 'duplicate point'],
    ['circuitDrill.probeComplexity.changedSlotsCounts', [0, -1, 100, 400], 'negative point'],
    ['circuitDrill.probeComplexity.changedSlotsCounts', ['0', 100, 200, 400], 'string point'],
    ['circuitDrill.probeComplexity.probeIterations', [0, 100, 200], 'length mismatch'],
    ['circuitDrill.probeComplexity.probeIterations', [0, 100, '200', 400], 'string iteration'],
    ['circuitDrill.probeComplexity.probeIterations', [0, -1, 200, 400], 'negative iteration'],
  ];
  for (const [path, value, label] of cases) {
    const result = validateM2ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertSchemaRejected(result, path, label);
  }
  for (const path of ['circuitDrill', 'circuitDrill.windowMs', 'circuitDrill.pinThreshold', 'circuitDrill.l3FallbackCount', 'circuitDrill.pinnedToL3', 'circuitDrill.pinnedAtFallback', 'circuitDrill.irAttemptsWhilePinned', 'circuitDrill.offscreenUnpinVerified', 'circuitDrill.pinnedAfterOffscreen', 'circuitDrill.probeComplexity', 'circuitDrill.probeComplexity.complexity', 'circuitDrill.probeComplexity.wholeTreeSignaturePerFrame', 'circuitDrill.probeComplexity.changedSlotsCounts', 'circuitDrill.probeComplexity.probeIterations']) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }
  const unsorted = validateM2ReportSchema(cloneReport((r) => { r.circuitDrill.probeComplexity.changedSlotsCounts = [0, 200, 100, 400]; }));
  assertSchemaRejected(unsorted, 'circuitDrill.probeComplexity.changedSlotsCounts[2]', '乱序测点 code', 'invalid-order');
  const lenMismatch = validateM2ReportSchema(cloneReport((r) => { r.circuitDrill.probeComplexity.probeIterations = [0, 100, 200]; }));
  assertSchemaRejected(lenMismatch, 'circuitDrill.probeComplexity.probeIterations', '长度不一致 code', 'invalid-value');
});

test('schema: env manifest 缺失/版本非完整四段/GPU 缺失/sha 与 git 格式错均拒绝', () => {
  const cases = [
    ['env', null, 'env null'],
    ['env.os', null, 'os null'],
    ['env.os.platform', '', 'os platform empty'],
    ['env.chrome', null, 'chrome null'],
    ['env.chrome.version', '159', 'major only'],
    ['env.chrome.version', '159.0.8154', 'three parts'],
    ['env.chrome.version', '159.0.8154.113.1', 'five parts'],
    ['env.chrome.version', 159, 'number version'],
    ['env.gpu', null, 'gpu null'],
    ['env.gpu', {}, 'gpu empty'],
    ['env.gpu', { renderer: '', unmaskedRenderer: '' }, 'gpu empty fingerprints'],
    ['env.gpu.vendor', 5, 'vendor number'],
    ['env.git', null, 'git null'],
    ['env.git.sha', 'abc', 'short sha'],
    ['env.git.sha', 'a'.repeat(64), '64 hex git sha'],
    ['env.git.sha', 'g'.repeat(40), 'non-hex git sha'],
    ['env.git.typoraBaselineSha', 'short', 'optional baseline sha bad'],
    ['env.bundles', null, 'bundles null'],
    ['env.bundles.runtimeSha256', 'a'.repeat(63), 'runtime 63 hex'],
    ['env.bundles.compatSha256', 'z'.repeat(64), 'compat non-hex'],
    ['env.wasm', null, 'wasm null'],
    ['env.wasm.layoutKernelSha256', 'c'.repeat(32), 'wasm short'],
    ['env.wasm.fontSha256', '', 'wasm empty'],
  ];
  for (const [path, value, label] of cases) {
    const report = cloneReport((r) => setPath(r, path, value));
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, path, label);
  }
  for (const path of ['env', 'env.os', 'env.os.platform', 'env.chrome', 'env.chrome.version', 'env.gpu', 'env.git', 'env.git.sha', 'env.bundles', 'env.bundles.runtimeSha256', 'env.bundles.compatSha256', 'env.wasm', 'env.wasm.layoutKernelSha256', 'env.wasm.fontSha256']) {    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }
});

test('schema: evidenceLayers 缺失/空 measured/非字符串数组均拒绝', () => {
  const cases = [
    ['evidenceLayers', null, 'null'],
    ['evidenceLayers.measured', [], 'measured empty'],
    ['evidenceLayers.measured', 'ok', 'measured string'],
    ['evidenceLayers.measured', [1], 'measured number item'],
    ['evidenceLayers.measured', [''], 'measured empty item'],
    ['evidenceLayers.estimatedOrInference', 'none', 'estimated string'],
    ['evidenceLayers.estimatedOrInference', [''], 'estimated empty item'],
    ['evidenceLayers.unverified', null, 'unverified null'],
  ];
  for (const [path, value, label] of cases) {
    const result = validateM2ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertSchemaRejected(result, path, label);
  }
  for (const path of ['evidenceLayers', 'evidenceLayers.measured', 'evidenceLayers.estimatedOrInference', 'evidenceLayers.unverified']) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }
});

test('schema: intervalRuling 缺失/未知 zone/异形旗标/上沿旗标缺审批记录均拒绝', () => {
  const cases = [
    ['intervalRuling', null, 'null'],
    ['intervalRuling.frameMs', null, 'frameMs null'],
    ['intervalRuling.frameMs.zone', 'perfect', 'unknown zone'],
    ['intervalRuling.frameMs.zone', 1, 'number zone'],
    ['intervalRuling.frameMs.upperEdgePass', 'true', 'string flag'],
    ['intervalRuling.frameMs.upperEdgePass', null, 'null flag'],
    ['intervalRuling.wallToSettled', null, 'wall null'],
    ['intervalRuling.wallToSettled.zone', 'upper', 'unknown wall zone'],
    ['intervalRuling.wallToSettled.approvedBy', '', 'empty approvedBy'],
    ['intervalRuling.wallToSettled.decisionRef', 5, 'number decisionRef'],
  ];
  for (const [path, value, label] of cases) {
    const result = validateM2ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertSchemaRejected(result, path, label);
  }
  for (const path of ['intervalRuling', 'intervalRuling.frameMs', 'intervalRuling.frameMs.zone', 'intervalRuling.frameMs.upperEdgePass', 'intervalRuling.wallToSettled', 'intervalRuling.wallToSettled.zone', 'intervalRuling.wallToSettled.upperEdgePass']) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }

  const flagOnTarget = cloneReport((r) => { r.intervalRuling.frameMs.upperEdgePass = true; });
  const flagOnTargetResult = validateM2ReportSchema(flagOnTarget);
  assertSchemaRejected(flagOnTargetResult, 'intervalRuling.frameMs.upperEdgePass', 'target-pass 上声明 upperEdgePass', 'invalid-value');

  const flagWithoutRefs = cloneReport((r) => {
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true };
  });
  const noRefsResult = validateM2ReportSchema(flagWithoutRefs);
  assertSchemaRejected(noRefsResult, 'intervalRuling.frameMs.approvedBy', '上沿缺 approvedBy', 'missing-field');
  assertSchemaRejected(noRefsResult, 'intervalRuling.frameMs.decisionRef', '上沿缺 decisionRef', 'missing-field');

  const validRuling = cloneReport((r) => {
    r.intervalRuling.frameMs = {
      zone: 'upper-edge',
      upperEdgePass: true,
      approvedBy: 'Chief',
      decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE',
    };
  });
  assert.equal(validateM2ReportSchema(validRuling).ok, true, '上沿旗标 + 审批记录齐备应通过 schema');

  const unapprovedUpper = cloneReport((r) => {
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: false };
  });
  assert.equal(validateM2ReportSchema(unapprovedUpper).ok, true, 'upper-edge 未批准可由 schema 通过（由 evaluator 判 fail）');
});

test('schema: disclosure regions/liveFields/ignoreRects 畸形、重复与非法 scope 均拒绝', () => {
  const cases = [
    ['disclosure', null, 'null'],
    ['disclosure.ignoreRects', true, 'ignoreRects true'],
    ['disclosure.ignoreRects', 'false', 'ignoreRects string'],
    ['disclosure.regions', 'none', 'regions string'],
    ['disclosure.regions[0]', null, 'region null'],
    ['disclosure.regions[0].gameId', '', 'region gameId empty'],
    ['disclosure.regions[0].selector', 5, 'region selector number'],
    ['disclosure.regions[0].scope', 'subtree', 'region scope wrong'],
    ['disclosure.regions[0].scope', 'element', 'region scope element'],
    ['disclosure.regions[0].label', '', 'region label empty'],
    ['disclosure.liveFields', null, 'liveFields null'],
    ['disclosure.liveFields[0]', 'timerText', 'live item string'],
    ['disclosure.liveFields[0].probe', '', 'live probe empty'],
    ['disclosure.liveFields[0].field', 5, 'live field number'],
  ];
  for (const [path, value, label] of cases) {
    const result = validateM2ReportSchema(cloneReport((r) => setPath(r, path, value)));
    assertSchemaRejected(result, path, label);
  }
  for (const path of ['disclosure', 'disclosure.ignoreRects', 'disclosure.regions', 'disclosure.liveFields']) {
    const result = validateM2ReportSchema(cloneReport((r) => deletePath(r, path)));
    assertSchemaRejected(result, path, `删除 ${path}`, 'missing-field');
  }

  const dupRegion = cloneReport((r) => { r.disclosure.regions.push({ ...r.disclosure.regions[0] }); });
  assertSchemaRejected(validateM2ReportSchema(dupRegion), 'disclosure.regions[1]', '重复 region', 'duplicate-value');
  const dupLive = cloneReport((r) => { r.disclosure.liveFields.push({ ...r.disclosure.liveFields[0] }); });
  assertSchemaRejected(validateM2ReportSchema(dupLive), 'disclosure.liveFields[2]', '重复 live field', 'duplicate-value');
  const ignoreTrue = validateM2ReportSchema(cloneReport((r) => { r.disclosure.ignoreRects = true; }));
  assertSchemaRejected(ignoreTrue, 'disclosure.ignoreRects', 'ignoreRects true code', 'invalid-value');
});

test('schema: snake_case 别名一律不认（缺规范字段即拒绝）', () => {
  const aliasCases = [
    ['coldDeck.wallToSettled', 'wall_to_settled'],
    ['coldDeck.frameMs', 'frame_ms'],
    ['coldDeck.nativeDist', 'native_dist'],
    ['p0.snapshot.onlyReference', 'only_reference'],
    ['p0.snapshot.onlyAdapted', 'only_adapted'],
    ['p0.snapshot.ignoreRects', 'ignore_rects'],
    ['intervalRuling', 'interval_ruling'],
    ['circuitDrill', 'circuit_drill'],
    ['pageErrors', 'page_errors'],
    ['env.bundles.runtimeSha256', 'runtime_sha256'],
    ['disclosure.liveFields', 'live_fields'],
    ['outerMeta.scriptExitCode', 'script_exit_code'],
  ];
  for (const [canonical, alias] of aliasCases) {
    const report = cloneReport((r) => {
      const parentPath = canonical.includes('.') ? canonical.slice(0, canonical.lastIndexOf('.')) : null;
      const key = canonical.slice(canonical.lastIndexOf('.') + 1);
      if (parentPath === null) {
        const value = r[canonical];
        delete r[canonical];
        r[alias] = value;
      } else {
        let parent = r;
        for (const part of parentPath.split('.')) parent = parent[part];
        const value = parent[key];
        delete parent[key];
        parent[alias] = value;
      }
    });
    const result = validateM2ReportSchema(report);
    assertSchemaRejected(result, canonical, `snake_case 别名 ${alias} 顶替 ${canonical}`, 'missing-field');
  }
});

test('schema: 非对象、抛错 getter、状态 getter 只读一次、循环引用与深冻结输入安全', () => {
  for (const bad of [null, undefined, [], 'report', 42, true]) {
    const result = validateM2ReportSchema(bad);
    assert.equal(result.ok, false);
    assertSchemaRejected(result, '$', `非对象 ${String(bad)}`, 'invalid-report');
  }

  const getterReport = makeGoodReport();
  Object.defineProperty(getterReport, 'windowValid', {
    enumerable: true,
    get() { throw new Error('windowValid getter boom'); },
  });
  let getterResult;
  assert.doesNotThrow(() => { getterResult = validateM2ReportSchema(getterReport); });
  assertSchemaRejected(getterResult, 'windowValid', '顶层 getter 抛错', 'unreadable-field');

  const nestedGetter = makeGoodReport();
  Object.defineProperty(nestedGetter.p0.snapshot, 'compared', {
    enumerable: true,
    get() { throw new Error('compared getter boom'); },
  });
  let nestedResult;
  assert.doesNotThrow(() => { nestedResult = validateM2ReportSchema(nestedGetter); });
  assertSchemaRejected(nestedResult, 'p0.snapshot.compared', '嵌套 getter 抛错', 'unreadable-field');

  // Stateful getter: snapshot reads each own field exactly once, so validation
  // cannot see one value in one check and another value in the next.
  const stateful = makeGoodReport();
  let reads = 0;
  Object.defineProperty(stateful.coldDeck.frameMs, 'median', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 10 : 999;
    },
  });
  const first = validateM2ReportSchema(stateful);
  assert.equal(reads, 1, 'median getter 必须只读取一次');
  assert.equal(first.ok, true, '首读 10 应与 p95 18.4 顺序合法');
  const second = validateM2ReportSchema(stateful);
  assert.equal(reads, 2);
  assertSchemaRejected(second, 'coldDeck.frameMs', '第二读 999 与 p95 18.4 乱序', 'invalid-order');

  const cyclic = makeGoodReport();
  cyclic.outerMeta.self = cyclic;
  let cyclicResult;
  assert.doesNotThrow(() => { cyclicResult = validateM2ReportSchema(cyclic); });
  assertSchemaRejected(cyclicResult, 'outerMeta.self', '循环引用', 'circular-reference');

  // Object.create(null) trees are accepted; prototype-inherited fields are not read.
  const nullProto = makeGoodReport();
  nullProto.outerMeta = Object.assign(Object.create(null), nullProto.outerMeta);
  nullProto.coldDeck = Object.assign(Object.create(null), nullProto.coldDeck);
  assert.equal(validateM2ReportSchema(nullProto).ok, true, 'null 原型对象应正常通过');

  const inherited = makeGoodReport();
  inherited.outerMeta = Object.create(makeValidOuterMeta());
  const inheritedResult = validateM2ReportSchema(inherited);
  assertSchemaRejected(inheritedResult, 'outerMeta.drainTimedOut', '原型继承字段不算自有数据', 'missing-field');

  const frozen = deepFreeze(makeGoodReport());
  const before = JSON.stringify(frozen);
  const frozenResult = validateM2ReportSchema(frozen);
  assert.equal(frozenResult.ok, true);
  assert.equal(JSON.stringify(frozen), before, 'schema 校验不得修改输入');

  const snap = snapshotM2Report(makeGoodReport());
  assert.equal(snap.snapshotErrors.length, 0);
  assert.equal(validateM2ReportSnapshot(snap.value, snap.snapshotErrors).ok, true);
});

// ---------------------------------------------------------------------------
// Evaluator tests.
// ---------------------------------------------------------------------------

test('evaluator: 合成 good 报告通过全部 15 项 M2 门并返回正式 PASS', () => {
  const verdict = evaluateM2FormalGateReport(makeGoodReport());
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  assert.equal(verdict.accepted, true);
  assert.equal(verdict.verdictSchemaVersion, M2_FORMAL_VERDICT_SCHEMA_VERSION);
  assert.equal(verdict.verdictSchemaVersion, 'audit-m2-formal-gate-verdict/1');
  assert.equal(verdict.reportSchemaVersion, 'audit-m2-formal-gate-report/1');
  assert.equal(verdict.schema.ok, true);
  assert.deepEqual(verdict.schema.errors, []);
  assert.equal(verdict.window.windowValid, true);
  assert.equal(verdict.window.exclusiveWindow, true);
  assert.equal(verdict.window.source, 'outerMeta-verified');
  assert.equal(verdict.window.verifiedWindowValid, true);
  assert.equal(verdict.window.verifiedExclusiveWindow, true);
  assert.equal(verdict.window.selfDeclaredWindowValid, true);
  assert.equal(verdict.window.selfDeclaredExclusiveWindow, true);
  assert.equal(verdict.window.conflict, false);
  assert.equal(verdict.window.outerMetaPresent, true);
  assert.deepEqual(verdict.window.failedChecks, []);
  assert.equal(verdict.summary.overallPass, true);
  assert.equal(verdict.summary.partial, false);
  assert.equal(verdict.summary.scope, 'full');
  assert.equal(verdict.summary.totalCount, 15);
  assert.equal(verdict.summary.passedCount, 15);
  assert.equal(verdict.summary.failedCount, 0);
  assert.equal(verdict.summary.missingCount, 0);
  assert.equal(verdict.summary.notMeasuredCount, 0);
  assert.equal(verdict.summary.upperEdgeUsed, false);
  assert.equal(verdict.summary.noGo, false);
  assert.deepEqual(verdict.rejectedReasons, []);
  assert.equal(verdict.gates.length, M2_FORMAL_REQUIRED_GATE_COUNT);
  assert.equal(verdict.gates.length, 15);
  assert.ok(verdict.gates.every((g) => g.status === 'pass'), JSON.stringify(verdict.gates.filter((g) => g.status !== 'pass')));
  assert.deepEqual(verdict.gates.map((g) => g.gateId).sort(), Object.values(M2_FORMAL_GATE_IDS).sort());
  assert.deepEqual(verdict.thresholds, M2_THRESHOLDS);
  assert.deepEqual(verdict.warnings, []);

  assert.equal(verdict.interval.frameMs.zone, 'target-pass');
  assert.equal(verdict.interval.frameMs.median, 15.2);
  assert.equal(verdict.interval.frameMs.p95, 18.4);
  assert.equal(verdict.interval.frameMs.worst, 18.4);
  assert.equal(verdict.interval.frameMs.target, 20);
  assert.equal(verdict.interval.frameMs.upper, 25);
  assert.equal(verdict.interval.wallToSettled.zone, 'target-pass');
  assert.equal(verdict.interval.wallToSettled.worst, 38.2);
  assert.equal(verdict.interval.upperEdgeUsed, false);
  assert.equal(verdict.interval.noGo, false);

  assert.equal(verdict.disclosure.frameMs.median, 15.2);
  assert.equal(verdict.disclosure.wallToSettled.p95, 38.2);
  assert.equal(verdict.disclosure.syncMs, 5.1);
  assert.equal(verdict.disclosure.rowT, 23.4);
  assert.equal(verdict.disclosure.nativeDist.frameMs.median, 18.1);
  assert.equal(verdict.disclosure.p0.snapshot.compared, 34);
  assert.equal(verdict.disclosure.p0.snapshot.passed, 34);
  assert.equal(verdict.disclosure.p0.events.compared, 28);
  assert.equal(verdict.disclosure.pageErrors.perGameCount, 9);
  assert.equal(verdict.disclosure.circuitDrill.pinnedAtFallback, 6);
  assert.equal(verdict.disclosure.env.chromeVersion, '159.0.8154.113');
  assert.equal(verdict.disclosure.env.gitSha, '0123456789abcdef0123456789abcdef01234567');
  assert.deepEqual(verdict.disclosure.regions, [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }]);
  assert.deepEqual(verdict.disclosure.liveFields, [{ probe: 'battleState', field: 'timerText' }, { probe: 'hudState', field: 'timeText' }]);
  assert.equal(verdict.disclosure.ignoreRects, false);
  assert.deepEqual(verdict.disclosure.evidenceLayers.measured, ['synthetic test fixture only (not real evidence)']);
  assert.ok(Array.isArray(verdict.verifiedFields));
  assert.ok(verdict.verifiedFields.includes('coldDeck.frameMs.median'));

  const md = renderM2FormalVerdictMarkdown(verdict);
  assert.ok(md.includes('PASS'));
  assert.ok(md.includes('audit-m2-formal-gate-report/1'));
  assert.ok(md.includes('cold-deck-frame-ms'));
  assert.ok(md.includes('circuit-probe-complexity'));
  assert.ok(!md.includes('REJECT'));
});

test('evaluator: 区间上沿精确边界（20/25/40/50 闭区间）与 upper-edge-pass 旗标', () => {
  // target 闭区间：正好等于 20 / 40 仍是 target-pass。
  for (const [median, p95] of [[20, 20], [19, 20], [19.5, 20], [0, 20]]) {
    const verdict = evaluateM2FormalGateReport(cloneReport((r) => {
      r.coldDeck.frameMs = { median, p95 };
    }));
    assert.equal(verdict.formalPass, true, `frameMs ${median}/${p95} 应 target-pass: ${JSON.stringify(verdict.rejectedReasons)}`);
    assert.equal(verdict.interval.frameMs.zone, 'target-pass');
    assert.equal(gateById(verdict, M2_GATE_IDS.coldDeckFrameMs).status, 'pass');
  }
  for (const [median, p95] of [[40, 40], [39.9, 40], [39, 40]]) {
    const verdict = evaluateM2FormalGateReport(cloneReport((r) => {
      r.coldDeck.wallToSettled = { median, p95 };
    }));
    assert.equal(verdict.formalPass, true, `wall ${median}/${p95} 应 target-pass: ${JSON.stringify(verdict.rejectedReasons)}`);
    assert.equal(verdict.interval.wallToSettled.zone, 'target-pass');
  }

  // (20, 25]：无显式旗标 -> fail；有旗标 + 审批记录 -> pass，且警告提示上沿口径。
  const upperReports = [
    ['median 20.0000001', { median: 20.0000001, p95: 25 }],
    ['p95 20.01', { median: 19, p95: 20.01 }],
    ['正好 25（上沿闭合）', { median: 25, p95: 25 }],
  ];
  for (const [label, dist] of upperReports) {
    const bare = evaluateM2FormalGateReport(cloneReport((r) => { r.coldDeck.frameMs = { ...dist }; }));
    assertFormalRejected(bare, `frameMs ${label} 未审批`);
    assert.equal(bare.interval.frameMs.zone, 'upper-edge', label);
    assert.equal(bare.interval.frameMs.approvalValid, false, label);
    assert.equal(gateById(bare, M2_GATE_IDS.coldDeckFrameMs).reason, 'upper-edge-not-approved', label);
    assert.equal(gateById(bare, M2_GATE_IDS.intervalRuling).status, 'fail', label);
    assert.ok(rejectionCodes(bare).includes('upper-edge-not-approved'), `${label}: rejected code`);
    assert.equal(bare.gates.some((g) => g.status === 'not-measured'), false, `${label}: window 有效应实测门`);

    const approved = evaluateM2FormalGateReport(cloneReport((r) => {
      r.coldDeck.frameMs = { ...dist };
      r.intervalRuling.frameMs = {
        zone: 'upper-edge',
        upperEdgePass: true,
        approvedBy: 'Chief',
        decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE',
      };
    }));
    assert.equal(approved.formalPass, true, `frameMs ${label} 已审批应通过: ${JSON.stringify(approved.rejectedReasons)}`);
    assert.equal(approved.interval.frameMs.zone, 'upper-edge', label);
    assert.equal(approved.interval.frameMs.approvalValid, true, label);
    assert.equal(approved.interval.upperEdgeUsed, true, label);
    assert.equal(approved.summary.upperEdgeUsed, true, label);
    assert.equal(gateById(approved, M2_GATE_IDS.coldDeckFrameMs).reason, 'upper-edge-pass', label);
    assert.equal(gateById(approved, M2_GATE_IDS.intervalRuling).status, 'pass', label);
    assert.ok(approved.warnings.some((w) => w.includes('upper-edge-pass')), `${label}: 上沿警告`);
  }

  // >25 / >50：一律 No-Go，即使声明 zone=upper-edge + upperEdgePass=true 也不可豁免。
  const noGoCases = [
    ['frameMs 25.0000001', (r) => { r.coldDeck.frameMs = { median: 25.0000001, p95: 25.0000001 }; }, 'frameMs', 25],
    ['frameMs p95 25.01', (r) => { r.coldDeck.frameMs = { median: 20, p95: 25.01 }; }, 'frameMs', 25],
    ['wall 50.0000001', (r) => { r.coldDeck.wallToSettled = { median: 45, p95: 50.0000001 }; }, 'wallToSettled', 50],
  ];
  for (const [label, mutate, metric, boundary] of noGoCases) {
    const report = cloneReport((r) => {
      mutate(r);
      r.intervalRuling[metric] = {
        zone: 'upper-edge',
        upperEdgePass: true,
        approvedBy: 'Chief',
        decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE',
      };
    });
    const verdict = evaluateM2FormalGateReport(report);
    assertFormalRejected(verdict, label);
    assert.equal(verdict.interval[metric].zone, 'no-go', label);
    assert.equal(gateById(verdict, metric === 'frameMs' ? M2_GATE_IDS.coldDeckFrameMs : M2_GATE_IDS.coldDeckWallToSettled).reason, 'threshold-exceeded', label);
    assert.equal(gateById(verdict, M2_GATE_IDS.intervalRuling).reason, 'no-go', label);
    assert.ok(rejectionCodes(verdict).includes('interval-no-go'), `${label}: interval-no-go`);
    assert.ok(verdict.interval[metric].worst > boundary, label);
  }

  // 正好 50 属于 (40,50] 上沿（上沿闭合）：显式审批即 pass，未审批仍 fail。
  const wallExactly50 = cloneReport((r) => { r.coldDeck.wallToSettled = { median: 50, p95: 50 }; });
  const wall50Bare = evaluateM2FormalGateReport(wallExactly50);
  assertFormalRejected(wall50Bare, 'wall 正好 50 未审批');
  assert.equal(wall50Bare.interval.wallToSettled.zone, 'upper-edge');
  assert.equal(gateById(wall50Bare, M2_GATE_IDS.coldDeckWallToSettled).reason, 'upper-edge-not-approved');
  const wall50Approved = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.wallToSettled = { median: 50, p95: 50 };
    r.intervalRuling.wallToSettled = {
      zone: 'upper-edge',
      upperEdgePass: true,
      approvedBy: 'Chief',
      decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE',
    };
  }));
  assert.equal(wall50Approved.formalPass, true, JSON.stringify(wall50Approved.rejectedReasons));
  assert.equal(wall50Approved.interval.wallToSettled.zone, 'upper-edge');

  // wallToSettled (40, 50] 上沿：未审批 fail，审批 pass。
  const wallUpper = evaluateM2FormalGateReport(cloneReport((r) => { r.coldDeck.wallToSettled = { median: 40.01, p95: 49.9 }; }));
  assertFormalRejected(wallUpper, 'wall 上沿未审批');
  assert.equal(wallUpper.interval.wallToSettled.zone, 'upper-edge');
  assert.equal(gateById(wallUpper, M2_GATE_IDS.coldDeckWallToSettled).reason, 'upper-edge-not-approved');
  const wallUpperApproved = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.wallToSettled = { median: 40.01, p95: 49.9 };
    r.intervalRuling.wallToSettled = { zone: 'upper-edge', upperEdgePass: true, approvedBy: '用户', decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE' };
  }));
  assert.equal(wallUpperApproved.formalPass, true, JSON.stringify(wallUpperApproved.rejectedReasons));
  assert.equal(wallUpperApproved.interval.wallToSettled.zone, 'upper-edge');

  // 双口径同时上沿，只批一个仍 fail；两个都批才 pass。
  const halfApproved = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.frameMs = { median: 22, p95: 24 };
    r.coldDeck.wallToSettled = { median: 45, p95: 49 };
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE' };
  }));
  assertFormalRejected(halfApproved, '只批 frameMs');
  assert.equal(halfApproved.interval.frameMs.approvalValid, true);
  assert.equal(halfApproved.interval.wallToSettled.approvalValid, false);
  assert.equal(gateById(halfApproved, M2_GATE_IDS.coldDeckWallToSettled).reason, 'upper-edge-not-approved');
  const bothApproved = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.frameMs = { median: 22, p95: 24 };
    r.coldDeck.wallToSettled = { median: 45, p95: 49 };
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE' };
    r.intervalRuling.wallToSettled = { zone: 'upper-edge', upperEdgePass: true, approvedBy: 'Chief', decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE' };
  }));
  assert.equal(bothApproved.formalPass, true, JSON.stringify(bothApproved.rejectedReasons));
});

test('evaluator: intervalRuling 缺失/zone 不一致/target-pass 乱旗一律拒绝', () => {
  const missing = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'intervalRuling')));
  assertFormalRejected(missing, 'intervalRuling 缺失');
  assert.equal(missing.schema.ok, false);
  assert.ok(missing.schema.errors.some((e) => e.path === 'intervalRuling' && e.code === 'missing-field'));
  const codes = rejectionCodes(missing);
  assert.ok(codes.includes('schema-invalid'));
  assert.ok(codes.includes('interval-ruling-missing'), `实际 codes=${codes.join(',')}`);
  assert.ok(codes.includes('gate-failed'));
  const gate = gateById(missing, M2_GATE_IDS.intervalRuling);
  assert.equal(gate.status, 'fail');
  assert.equal(gate.reason, 'missing');

  // measured upper-edge，但 declared target-pass -> mismatch。
  const mismatch = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.frameMs = { median: 22, p95: 24 };
  }));
  assertFormalRejected(mismatch, 'zone 不一致');
  assert.equal(mismatch.schema.ok, true, 'zone 字符串合法应通过 schema');
  assert.equal(gateById(mismatch, M2_GATE_IDS.intervalRuling).reason, 'mismatch');
  assert.ok(rejectionCodes(mismatch).includes('interval-ruling-invalid'), `实际 codes=${rejectionCodes(mismatch).join(',')}`);
  assert.ok(rejectionCodes(mismatch).includes('upper-edge-not-approved'));

  // target-pass 却声明 upperEdgePass=true。
  const flagOnTarget = evaluateM2FormalGateReport(cloneReport((r) => {
    r.intervalRuling.frameMs = {
      zone: 'target-pass',
      upperEdgePass: true,
      approvedBy: 'Chief',
      decisionRef: 'DECISIONS.md#ADR-M2-UPPER-EDGE',
    };
  }));
  assertFormalRejected(flagOnTarget, 'target-pass 乱旗');
  assert.equal(flagOnTarget.schema.ok, false);
  assert.ok(flagOnTarget.schema.errors.some((e) => e.path === 'intervalRuling.frameMs.upperEdgePass' && e.code === 'invalid-value'));
  assert.equal(gateById(flagOnTarget, M2_GATE_IDS.intervalRuling).reason, 'mismatch');
  assert.ok(rejectionCodes(flagOnTarget).includes('interval-ruling-invalid'));

  // 上沿缺审批字段 -> schema invalid + upper-edge-not-approved。
  const noRefs = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.frameMs = { median: 22, p95: 24 };
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true };
  }));
  assertFormalRejected(noRefs, '上沿缺审批记录');
  assert.equal(noRefs.schema.ok, false);
  assert.ok(noRefs.schema.errors.some((e) => e.path === 'intervalRuling.frameMs.approvedBy'));
  assert.ok(noRefs.schema.errors.some((e) => e.path === 'intervalRuling.frameMs.decisionRef'));
  assert.equal(noRefs.interval.frameMs.approvalValid, false);
  assert.ok(rejectionCodes(noRefs).includes('upper-edge-not-approved'));
});

test('evaluator: 缺 outerMeta / 自报 windowValid 冲突 / options 不能补窗口证据', () => {
  const noMeta = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'outerMeta')));
  assertFormalRejected(noMeta, '缺 outerMeta');
  assert.equal(noMeta.schema.ok, false);
  assert.ok(noMeta.schema.errors.some((e) => e.path === 'outerMeta' && e.code === 'missing-field'));
  assert.equal(noMeta.window.source, 'self-declared');
  assert.equal(noMeta.window.windowValid, false);
  assert.equal(noMeta.window.exclusiveWindow, false);
  assert.equal(noMeta.window.outerMetaPresent, false);
  const codes = rejectionCodes(noMeta);
  for (const code of ['schema-invalid', 'outer-meta-missing', 'window-not-outer-meta-verified', 'window-invalid', 'exclusive-window-unverified']) {
    assert.ok(codes.includes(code), `缺 outerMeta 应含 ${code}，实际 ${codes.join(',')}`);
  }
  assert.deepEqual(
    noMeta.gates.filter((g) => g.status === 'not-measured').map((g) => g.gateId).sort(),
    [M2_GATE_IDS.coldDeckFrameMs, M2_GATE_IDS.coldDeckWallToSettled].sort(),
  );
  for (const id of [M2_GATE_IDS.coldDeckFrameMs, M2_GATE_IDS.coldDeckWallToSettled]) {
    assert.equal(gateById(noMeta, id).reason, 'unverified-window');
  }

  // options.outerMeta 不能替代报告自带 outerMeta。
  const opted = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'outerMeta')), { outerMeta: makeValidOuterMeta() });
  assert.equal(opted.formalPass, false);
  assert.equal(opted.window.source, 'self-declared');
  assert.equal(opted.window.outerMetaPresent, false);
  assert.ok(rejectionCodes(opted).includes('outer-meta-missing'));
  assert.ok(opted.warnings.some((w) => w.includes('options.outerMeta')));

  // outerMeta 存在但类型合法却触发 §4.3 失败项：自报 true 冲突。
  const conflictCases = [
    ['drainTimedOut=true', (r) => { r.outerMeta.drainTimedOut = true; }, 'drainTimedOutFalse'],
    ['slotsBeforeLock=1', (r) => { r.outerMeta.slotsBeforeLock = 1; }, 'slotsBeforeLockZero'],
    ['preSlotsBeforeLock=1', (r) => { r.outerMeta.preSlotsBeforeLock = 1; }, 'preSlotsBeforeLockZero'],
    ['preChromeCount=1', (r) => { r.outerMeta.preChromeCount = 1; }, 'preChromeCountZero'],
    ['postChromeCount=1', (r) => { r.outerMeta.postChromeCount = 1; }, 'postChromeCountZero'],
    ['foreignChromeMax=1', (r) => { r.outerMeta.foreignChromeMax = 1; }, 'foreignChromeMaxZero'],
    ['lockCreatedByWrapper=false', (r) => { r.outerMeta.lockCreatedByWrapper = false; }, 'lockCreatedByWrapper'],
    ['lockHeldThroughout=false', (r) => { r.outerMeta.lockHeldThroughout = false; r.outerMeta.lockHeldThroughoutOuterRun = false; }, 'lockHeldThroughout'],
    ['lockMissingDuringRunCount=1', (r) => { r.outerMeta.lockMissingDuringRunCount = 1; }, 'lockMissingDuringRunCountZero'],
    ['lockReleased=false', (r) => { r.outerMeta.lockReleased = false; }, 'lockReleased'],
    ['lockExistsAfterRelease=true', (r) => { r.outerMeta.lockExistsAfterRelease = true; }, 'lockExistsAfterReleaseFalse'],
    ['scriptExitCode=1', (r) => { r.outerMeta.scriptExitCode = 1; }, 'scriptExitCodeZero'],
    ['pageErrorsTotal=1', (r) => { r.outerMeta.pageErrorsTotal = 1; }, 'pageErrorsTotalZero'],
    ['contextsOpenAtEnd=1', (r) => { r.outerMeta.contextsOpenAtEnd = 1; }, 'contextsClosedCleanly'],
    ['openContextsAfterClose=1', (r) => { r.outerMeta.openContextsAfterClose = 1; }, 'contextsClosedCleanly'],
    ['contextLeakMax=1', (r) => { r.outerMeta.contextLeakMax = 1; }, 'contextsClosedCleanly'],
    ['contextTrackingValid=false', (r) => { r.outerMeta.contextTrackingValid = false; }, 'contextsClosedCleanly'],
    ['functionalPass=false', (r) => { r.outerMeta.functionalPass = false; }, 'functionalPass'],
    ['probesPass=false', (r) => { r.outerMeta.probesPass = false; }, 'probesPass'],
    ['preWindow ratio 漂移', (r) => { r.outerMeta.probes.preWindow.ratioValues = [1.0, 1.3]; }, 'preWindowProbeWithin25Pct'],
    ['postWindow pass=false', (r) => { r.outerMeta.probes.postWindow.pass = false; }, 'postWindowProbeWithin25Pct'],
    ['preLock maxDeviationPct=30', (r) => { r.outerMeta.probes.preLock.maxDeviationPct = 30; }, 'preLockProbeWithinThreshold'],
    ['inLockPostDriftRatio=1.3', (r) => { r.outerMeta.inLockPostDriftRatio = 1.3; }, 'postDriftWithinThreshold'],
    ['outerPostDriftRatio=0.7', (r) => { r.outerMeta.outerPostDriftRatio = 0.7; }, 'postDriftWithinThreshold'],
    ['maxLoadPctObserved=60', (r) => { r.outerMeta.maxLoadPctObserved = 60; }, 'allLoadsOk'],
    ['allLoadsOk=false', (r) => { r.outerMeta.allLoadsOk = false; }, 'allLoadsOk'],
    ['sampleCounts cold-deck=4', (r) => { r.outerMeta.sampleCounts['cold-deck'] = 4; }, 'sampleCountsMeetMinimum'],
    ['sampleCounts steady-battle=8', (r) => { r.outerMeta.sampleCounts['steady-battle'] = 8; }, 'sampleCountsMeetMinimum'],
  ];
  for (const [label, mutate, expectedCheck] of conflictCases) {
    const verdict = evaluateM2FormalGateReport(cloneReport(mutate));
    assert.equal(verdict.schema.ok, true, `${label}: 类型合法应通过 schema`);
    assertFormalRejected(verdict, label);
    assert.equal(verdict.window.windowValid, false, `${label}: 窗口应无效`);
    assert.equal(verdict.window.source, 'outerMeta-verified', label);
    assert.equal(verdict.window.conflict, true, `${label}: 自报 true 与 outerMeta 冲突`);
    assert.ok(verdict.window.failedChecks.includes(expectedCheck), `${label}: failedChecks 应含 ${expectedCheck}，实际 ${verdict.window.failedChecks.join(',')}`);
    const vCodes = rejectionCodes(verdict);
    assert.ok(vCodes.includes('window-invalid'), `${label}: window-invalid`);
    assert.ok(vCodes.includes('self-reported-window-conflict'), `${label}: self-reported-window-conflict`);
    assert.equal(verdict.summary.overallPass, false, label);
    for (const id of [M2_GATE_IDS.coldDeckFrameMs, M2_GATE_IDS.coldDeckWallToSettled]) {
      const g = gateById(verdict, id);
      assert.equal(g.status, 'not-measured', `${label}: 计时门 ${id} 应 not-measured`);
      assert.equal(g.reason, 'unverified-window', label);
    }
  }

  // outerMeta 字段类型/缺失错误走 schema 层。
  const schemaBadCases = [
    ['锁字段两别名均缺', (r) => { delete r.outerMeta.lockHeldThroughout; delete r.outerMeta.lockHeldThroughoutOuterRun; }, 'outerMeta.lockHeldThroughout', 'missing-field'],
    ['锁字段类型错', (r) => { r.outerMeta.lockHeldThroughout = 'true'; }, 'outerMeta.lockHeldThroughout', 'invalid-type'],
    ['postSlotsBeforeRelease=1', (r) => { r.outerMeta.postSlotsBeforeRelease = 1; }, 'outerMeta.postSlotsBeforeRelease', 'invalid-value'],
    ['outerLockMissingCount=1', (r) => { r.outerMeta.outerLockMissingCount = 1; }, 'outerMeta.outerLockMissingCount', 'invalid-value'],
    ['foreignAccountingConsistent=false', (r) => { r.outerMeta.foreignAccountingConsistent = false; }, 'outerMeta.foreignAccountingConsistent', 'invalid-value'],
    ['preLockProbeRequired=false', (r) => { r.outerMeta.preLockProbeRequired = false; }, 'outerMeta.preLockProbeRequired', 'invalid-value'],
    ['preLock 缺失', (r) => { delete r.outerMeta.probes.preLock; }, 'outerMeta.probes.preLock', 'missing-field'],
    ['preLock ratioValues 空', (r) => { r.outerMeta.probes.preLock.ratioValues = []; }, 'outerMeta.probes.preLock.ratioValues', 'invalid-value'],
  ];
  for (const [label, mutate, path, code] of schemaBadCases) {
    const verdict = evaluateM2FormalGateReport(cloneReport(mutate));
    assertFormalRejected(verdict, label);
    assertSchemaRejected(verdict.schema, path, label, code);
  }
});

test('evaluator: options 只准收紧阈值（放宽/非法/snake_case 忽略；可收紧 target/upper）', () => {
  // 放宽阈值无效：超上沿仍 No-Go。
  const noGoReport = cloneReport((r) => {
    r.coldDeck.frameMs = { median: 25.01, p95: 25.01 };
    r.coldDeck.wallToSettled = { median: 50.01, p95: 50.01 };
    r.intervalRuling.frameMs = { zone: 'no-go', upperEdgePass: false };
    r.intervalRuling.wallToSettled = { zone: 'no-go', upperEdgePass: false };
  });
  const loosened = evaluateM2FormalGateReport(noGoReport, {
    thresholds: {
      frameMs: { target: 100, upper: 1000 },
      wallToSettled: { target: 500, upper: 1000 },
    },
  });
  assertFormalRejected(loosened, '放宽阈值');
  assert.deepEqual(loosened.thresholds, M2_THRESHOLDS);
  assert.equal(loosened.interval.frameMs.zone, 'no-go');
  assert.equal(loosened.interval.wallToSettled.zone, 'no-go');
  assert.equal(gateById(loosened, M2_GATE_IDS.coldDeckFrameMs).reason, 'threshold-exceeded');
  assert.ok(loosened.warnings.some((w) => w.includes('更宽松')));
  assert.ok(rejectionCodes(loosened).includes('interval-no-go'));

  // requireExclusiveWindow=false 不能放宽独占窗。
  const badLock = cloneReport((r) => { r.outerMeta.lockReleased = false; });
  const reqFalse = evaluateM2FormalGateReport(badLock, { requireExclusiveWindow: false });
  assertFormalRejected(reqFalse, 'requireExclusiveWindow=false');
  assert.equal(reqFalse.window.windowValid, false);
  assert.ok(reqFalse.warnings.some((w) => w.includes('requireExclusiveWindow=false')));

  // 收紧 upper：18.4 > 18 -> no-go。
  const tightUpper = evaluateM2FormalGateReport(makeGoodReport(), {
    thresholds: { frameMs: { target: 15, upper: 18 } },
  });
  assertFormalRejected(tightUpper, '收紧 upper');
  assert.deepEqual(tightUpper.thresholds.frameMs, { target: 15, upper: 18 });
  assert.deepEqual(tightUpper.thresholds.wallToSettled, { target: 40, upper: 50 });
  assert.equal(tightUpper.interval.frameMs.zone, 'no-go');
  assert.equal(gateById(tightUpper, M2_GATE_IDS.coldDeckFrameMs).reason, 'threshold-exceeded');
  assert.ok(tightUpper.warnings.some((w) => w.includes('更严格')));

  // 只收紧 upper 且低于官方 target -> target 同步夹到 upper。
  const clampedTarget = evaluateM2FormalGateReport(makeGoodReport(), {
    thresholds: { frameMs: { upper: 18 } },
  });
  assert.deepEqual(clampedTarget.thresholds.frameMs, { target: 18, upper: 18 });
  assertFormalRejected(clampedTarget, 'upper<target 夹紧');
  assert.ok(clampedTarget.warnings.some((w) => w.includes('同步 target')));

  // 收紧 target：worst 18.4 落入 (14, 25] -> upper-edge，需显式旗标。
  const tightTarget = evaluateM2FormalGateReport(makeGoodReport(), {
    thresholds: { frameMs: { target: 14 } },
  });
  assert.deepEqual(tightTarget.thresholds.frameMs, { target: 14, upper: 25 });
  assertFormalRejected(tightTarget, '收紧 target 后上沿');
  assert.equal(tightTarget.interval.frameMs.zone, 'upper-edge');
  assert.equal(gateById(tightTarget, M2_GATE_IDS.coldDeckFrameMs).reason, 'upper-edge-not-approved');

  // 非法/异形阈值：忽略并保持官方值。
  const invalidThresholds = evaluateM2FormalGateReport(makeGoodReport(), {
    thresholds: { frameMs: { target: '15', upper: Number.NaN }, wallToSettled: { target: -1, upper: null } },
  });
  assert.equal(invalidThresholds.formalPass, true, JSON.stringify(invalidThresholds.rejectedReasons));
  assert.deepEqual(invalidThresholds.thresholds, M2_THRESHOLDS);
  assert.ok(invalidThresholds.warnings.some((w) => w.includes('非非负有限数值')));

  // snake_case 阈值键被忽略（不收紧也不放宽）。
  const snakeThresholds = evaluateM2FormalGateReport(makeGoodReport(), {
    thresholds: { frame_ms: { target: 1, upper: 2 }, wall_to_settled: { target: 1, upper: 2 } },
  });
  assert.equal(snakeThresholds.formalPass, true, JSON.stringify(snakeThresholds.rejectedReasons));
  assert.deepEqual(snakeThresholds.thresholds, M2_THRESHOLDS);

  // options getter 抛错安全。
  const throwingOptions = {};
  Object.defineProperty(throwingOptions, 'thresholds', {
    enumerable: true,
    get() { throw new Error('thresholds getter boom'); },
  });
  let getterVerdict;
  assert.doesNotThrow(() => { getterVerdict = evaluateM2FormalGateReport(makeGoodReport(), throwingOptions); });
  assert.equal(getterVerdict.formalPass, true, JSON.stringify(getterVerdict.rejectedReasons));
  assert.deepEqual(getterVerdict.thresholds, M2_THRESHOLDS);
  assert.ok(getterVerdict.warnings.some((w) => w.includes('thresholds 无法读取')));
});

test('evaluator: P0 snapshot/events 缺陷矩阵（only/truncated/mismatch/ignoreRects/缺首选游戏）', () => {
  const cases = [
    ['snapshot passed<compared', (r) => { r.p0.snapshot.passed = 33; }, M2_GATE_IDS.p0Snapshot, 'mismatch', true],
    ['snapshot onlyReference=1', (r) => { r.p0.snapshot.onlyReference = 1; }, M2_GATE_IDS.p0Snapshot, 'only-reference', true],
    ['snapshot onlyAdapted=1', (r) => { r.p0.snapshot.onlyAdapted = 1; }, M2_GATE_IDS.p0Snapshot, 'only-adapted', true],
    ['snapshot truncated=1', (r) => { r.p0.snapshot.truncated = 1; }, M2_GATE_IDS.p0Snapshot, 'truncated', true],
    ['snapshot ignoreRects=true', (r) => { r.p0.snapshot.ignoreRects = true; }, M2_GATE_IDS.p0Snapshot, 'ignore-rects', false],
    ['events passed<compared', (r) => { r.p0.events.passed = 27; }, M2_GATE_IDS.p0Events, 'mismatch', true],
    ['events truncated=1', (r) => { r.p0.events.truncated = 1; }, M2_GATE_IDS.p0Events, 'truncated', true],
    ['p0.games 缺首选 boxhead', (r) => { r.p0.games = ['clash-royale']; }, M2_GATE_IDS.p0Snapshot, 'missing-games', false],
    ['p0.snapshot compared=0', (r) => { r.p0.snapshot.compared = 0; }, M2_GATE_IDS.p0Snapshot, 'missing', false],
  ];
  for (const [label, mutate, gateId, expectedReason, schemaOk] of cases) {
    const verdict = evaluateM2FormalGateReport(cloneReport(mutate));
    assertFormalRejected(verdict, label);
    assert.equal(verdict.schema.ok, schemaOk, `${label}: schema.ok`);
    const gate = gateById(verdict, gateId);
    assert.equal(gate.status, 'fail', `${label}: ${gateId} status`);
    assert.equal(gate.reason, expectedReason, `${label}: ${gateId} reason（实际 ${gate.reason} / ${gate.message}）`);
    assert.ok(rejectionCodes(verdict).includes('p0-not-full-pass'), `${label}: p0-not-full-pass`);
  }

  const eventsMissing = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'p0.events')));
  assertFormalRejected(eventsMissing, 'events 缺失');
  assert.ok(eventsMissing.schema.errors.some((e) => e.path === 'p0.events' && e.code === 'missing-field'));
  assert.equal(gateById(eventsMissing, M2_GATE_IDS.p0Events).reason, 'missing');
  assert.ok(rejectionCodes(eventsMissing).includes('p0-not-full-pass'));
});

test('evaluator: pageErrors 非零/unknown(missing)/自报合计不一致一律拒绝', () => {
  const nonzeroCases = [
    ['pageErrors=1', mutatePageError('clash-royale', 'pageErrors', 'pageErrorsTotal', 1), 'nonzero'],
    ['nonFavicon404=1', mutatePageError('boxhead', 'nonFavicon404', 'nonFavicon404Total', 1), 'nonzero'],
    ['unhandledRejections=1', mutatePageError('metro-dash', 'unhandledRejections', 'unhandledRejectionsTotal', 1), 'nonzero'],
    ['whiteScreens=1', mutatePageError('fruit-ninja', 'whiteScreens', 'whiteScreenCount', 1), 'nonzero'],
    ['crashes=1', mutatePageError('brick-breaker', 'crashes', 'crashCount', 1), 'nonzero'],
  ];
  for (const [label, report, expectedReason] of nonzeroCases) {
    const verdict = evaluateM2FormalGateReport(report);
    assertFormalRejected(verdict, label);
    assert.equal(verdict.schema.ok, true, `${label}: schema.ok`);
    const gate = gateById(verdict, M2_GATE_IDS.pageErrorsSweep);
    assert.equal(gate.status, 'fail', label);
    assert.equal(gate.reason, expectedReason, `${label}: reason ${gate.reason}`);
    assert.ok(rejectionCodes(verdict).includes('page-errors-not-green'), label);
    const reason = verdict.rejectedReasons.find((r) => r.code === 'page-errors-not-green');
    assert.equal(reason.reason, expectedReason, label);
  }

  // missing（measured=false + missingGames 登记）视为 unknown，不得判绿。
  const unknown = evaluateM2FormalGateReport(cloneReport((r) => {
    r.pageErrors.perGame.find((g) => g.gameId === 'random-dice').measured = false;
    r.pageErrors.missingGames = ['random-dice'];
  }));
  assertFormalRejected(unknown, 'missing=unknown');
  assert.equal(unknown.schema.ok, true);
  const unknownGate = gateById(unknown, M2_GATE_IDS.pageErrorsSweep);
  assert.equal(unknownGate.status, 'fail');
  assert.equal(unknownGate.reason, 'unknown', `实际 ${unknownGate.reason} / ${unknownGate.message}`);
  assert.deepEqual(unknownGate.measured.unknownGames, ['random-dice']);
  assert.ok(rejectionCodes(unknown).includes('page-errors-not-green'));

  // measured=false 但 missingGames 未登记 -> inconsistent。
  const unlistedMissing = evaluateM2FormalGateReport(cloneReport((r) => {
    r.pageErrors.perGame.find((g) => g.gameId === 'random-dice').measured = false;
  }));
  assertFormalRejected(unlistedMissing, 'missingGames 未登记');
  assert.equal(gateById(unlistedMissing, M2_GATE_IDS.pageErrorsSweep).reason, 'inconsistent');

  // 自报合计与 perGame 合计矛盾 -> inconsistent（不论 0 或非 0）。
  const mismatchZero = evaluateM2FormalGateReport(cloneReport((r) => {
    r.pageErrors.perGame.find((g) => g.gameId === 'clash-royale').pageErrors = 1;
  }));
  assertFormalRejected(mismatchZero, '合计 0 与逐项 1 矛盾');
  assert.equal(gateById(mismatchZero, M2_GATE_IDS.pageErrorsSweep).reason, 'inconsistent');

  const mismatchNonzero = evaluateM2FormalGateReport(cloneReport((r) => {
    r.pageErrors.pageErrorsTotal = 2;
  }));
  assertFormalRejected(mismatchNonzero, '合计 2 与逐项 0 矛盾');
  assert.equal(gateById(mismatchNonzero, M2_GATE_IDS.pageErrorsSweep).reason, 'inconsistent');

  // 缺一款游戏条目 -> schema missing-game + gate missing。
  const missingGame = evaluateM2FormalGateReport(cloneReport((r) => {
    r.pageErrors.perGame = r.pageErrors.perGame.filter((g) => g.gameId !== 'sheep-sheep');
  }));
  assertFormalRejected(missingGame, '缺游戏条目');
  assert.ok(missingGame.schema.errors.some((e) => e.path === 'pageErrors.perGame' && e.code === 'missing-game'));
  assert.equal(gateById(missingGame, M2_GATE_IDS.pageErrorsSweep).reason, 'missing');

  // 字段类型错 -> schema invalid + gate invalid。
  const badCount = evaluateM2FormalGateReport(cloneReport((r) => {
    r.pageErrors.perGame[0].pageErrors = '0';
  }));
  assertFormalRejected(badCount, 'perGame 计数类型错');
  assert.equal(badCount.schema.ok, false);
  assert.equal(gateById(badCount, M2_GATE_IDS.pageErrorsSweep).reason, 'invalid');
});

test('evaluator: circuitDrill 钉住/零重试/解钉/O(slots)/乱序与全树签名缺陷矩阵', () => {
  const cases = [
    ['pinnedToL3=false', (r) => { r.circuitDrill.pinnedToL3 = false; }, M2_GATE_IDS.circuitL3Pin, 'not-pinned', true],
    ['pinnedAtFallback=5', (r) => { r.circuitDrill.pinnedAtFallback = 5; }, M2_GATE_IDS.circuitL3Pin, 'pin-ordinal', true],
    ['l3FallbackCount=5', (r) => { r.circuitDrill.l3FallbackCount = 5; }, M2_GATE_IDS.circuitL3Pin, 'pin-not-triggered', true],
    ['windowMs=999', (r) => { r.circuitDrill.windowMs = 999; }, M2_GATE_IDS.circuitL3Pin, 'invalid-params', false],
    ['pinThreshold=4', (r) => { r.circuitDrill.pinThreshold = 4; }, M2_GATE_IDS.circuitL3Pin, 'invalid-params', false],
    ['irAttemptsWhilePinned=1', (r) => { r.circuitDrill.irAttemptsWhilePinned = 1; }, M2_GATE_IDS.circuitIrRetryZero, 'nonzero', true],
    ['offscreenUnpinVerified=false', (r) => { r.circuitDrill.offscreenUnpinVerified = false; }, M2_GATE_IDS.circuitOffscreenUnpin, 'unpin-not-verified', true],
    ['pinnedAfterOffscreen=true', (r) => { r.circuitDrill.pinnedAfterOffscreen = true; }, M2_GATE_IDS.circuitOffscreenUnpin, 'unpin-not-verified', true],
    ['complexity=O(n)', (r) => { r.circuitDrill.probeComplexity.complexity = 'O(n)'; }, M2_GATE_IDS.circuitProbeComplexity, 'complexity-label', false],
    ['wholeTreeSignaturePerFrame=true', (r) => { r.circuitDrill.probeComplexity.wholeTreeSignaturePerFrame = true; }, M2_GATE_IDS.circuitProbeComplexity, 'whole-tree-signature', false],
    ['probeIterations 非 O(slots)', (r) => { r.circuitDrill.probeComplexity.probeIterations = [0, 100, 150, 400]; }, M2_GATE_IDS.circuitProbeComplexity, 'not-linear', true],
    ['probeIterations 长度不一致', (r) => { r.circuitDrill.probeComplexity.probeIterations = [0, 100, 200]; }, M2_GATE_IDS.circuitProbeComplexity, 'invalid', false],
    ['changedSlotsCounts 乱序', (r) => { r.circuitDrill.probeComplexity.changedSlotsCounts = [0, 200, 100, 400]; }, M2_GATE_IDS.circuitProbeComplexity, 'invalid-order', false],
    ['changedSlotsCounts 首项非 0', (r) => { r.circuitDrill.probeComplexity.changedSlotsCounts = [10, 100, 200, 400]; r.circuitDrill.probeComplexity.probeIterations = [10, 100, 200, 400]; }, M2_GATE_IDS.circuitProbeComplexity, 'static-not-zero', false],
    ['静止测点仍有 iterations', (r) => { r.circuitDrill.probeComplexity.probeIterations = [1, 100, 200, 400]; }, M2_GATE_IDS.circuitProbeComplexity, 'static-not-zero', true],
  ];
  for (const [label, mutate, gateId, expectedReason, schemaOk] of cases) {
    const verdict = evaluateM2FormalGateReport(cloneReport(mutate));
    assertFormalRejected(verdict, label);
    assert.equal(verdict.schema.ok, schemaOk, `${label}: schema.ok`);
    const gate = gateById(verdict, gateId);
    assert.equal(gate.status, 'fail', `${label}: ${gateId} status`);
    assert.equal(gate.reason, expectedReason, `${label}: ${gateId} reason（实际 ${gate.reason} / ${gate.message}）`);
    assert.ok(rejectionCodes(verdict).includes('circuit-drill-failed'), `${label}: circuit-drill-failed`);
  }

  // 缺 circuitDrill 节 -> 4 项 circuit gate 全 fail missing + schema missing-field。
  const missing = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'circuitDrill')));
  assertFormalRejected(missing, '缺 circuitDrill');
  assert.ok(missing.schema.errors.some((e) => e.path === 'circuitDrill' && e.code === 'missing-field'));
  for (const id of [M2_GATE_IDS.circuitL3Pin, M2_GATE_IDS.circuitIrRetryZero, M2_GATE_IDS.circuitOffscreenUnpin, M2_GATE_IDS.circuitProbeComplexity]) {
    assert.equal(gateById(missing, id).status, 'fail');
    assert.equal(gateById(missing, id).reason, 'missing');
  }
  assert.ok(rejectionCodes(missing).includes('circuit-drill-failed'));

  // 最小 3 测点 [0,100,200] 仍可通过（O(slots) 线性证据成立）。
  const minimal = evaluateM2FormalGateReport(cloneReport((r) => {
    r.circuitDrill.probeComplexity.changedSlotsCounts = [0, 100, 200];
    r.circuitDrill.probeComplexity.probeIterations = [0, 100, 200];
  }));
  assert.equal(minimal.formalPass, true, JSON.stringify(minimal.rejectedReasons));
});

test('evaluator: env manifest 正式环境固定（win32 + Chrome 159 + AMD D3D11）与 sha 格式缺陷矩阵', () => {
  const cases = [
    ['Chrome 140 参考环境', (r) => { r.env.chrome.version = '140.0.7339.16'; }, M2_GATE_IDS.envManifest, 'chrome-mismatch', true],
    ['Chrome 160', (r) => { r.env.chrome.version = '160.0.1.2'; }, M2_GATE_IDS.envManifest, 'chrome-mismatch', true],
    ['os linux', (r) => { r.env.os.platform = 'linux'; }, M2_GATE_IDS.envManifest, 'os-mismatch', true],
    ['GPU SwiftShader', (r) => {
      r.env.gpu = {
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
      };
    }, M2_GATE_IDS.envManifest, 'gpu-mismatch', true],
    ['GPU 混入 SwiftShader 标记', (r) => {
      r.env.gpu.unmaskedRenderer = `${r.env.gpu.unmaskedRenderer} SwiftShader`;
    }, M2_GATE_IDS.envManifest, 'gpu-mismatch', true],
    ['Chrome 非完整四段', (r) => { r.env.chrome.version = '159.0'; }, M2_GATE_IDS.envManifest, 'invalid-field', false],
    ['git sha 非 40 hex', (r) => { r.env.git.sha = 'abc'; }, M2_GATE_IDS.envManifest, 'invalid-field', false],
    ['runtime sha 63 hex', (r) => { r.env.bundles.runtimeSha256 = 'a'.repeat(63); }, M2_GATE_IDS.envManifest, 'invalid-field', false],
    ['compat sha 非 hex', (r) => { r.env.bundles.compatSha256 = 'z'.repeat(64); }, M2_GATE_IDS.envManifest, 'invalid-field', false],
    ['wasm sha 短', (r) => { r.env.wasm.layoutKernelSha256 = 'c'.repeat(32); }, M2_GATE_IDS.envManifest, 'invalid-field', false],
    ['font wasm sha 空', (r) => { r.env.wasm.fontSha256 = ''; }, M2_GATE_IDS.envManifest, 'invalid-field', false],
  ];
  for (const [label, mutate, gateId, expectedReason, schemaOk] of cases) {
    const verdict = evaluateM2FormalGateReport(cloneReport(mutate));
    assertFormalRejected(verdict, label);
    assert.equal(verdict.schema.ok, schemaOk, `${label}: schema.ok`);
    const gate = gateById(verdict, gateId);
    assert.equal(gate.status, 'fail', label);
    assert.equal(gate.reason, expectedReason, `${label}: reason（实际 ${gate.reason} / ${gate.message}）`);
    assert.ok(rejectionCodes(verdict).includes('env-manifest-invalid'), `${label}: env-manifest-invalid`);
  }

  const missing = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'env')));
  assertFormalRejected(missing, '缺 env');
  assert.ok(missing.schema.errors.some((e) => e.path === 'env' && e.code === 'missing-field'));
  assert.equal(gateById(missing, M2_GATE_IDS.envManifest).reason, 'missing');
  assert.ok(rejectionCodes(missing).includes('env-manifest-invalid'));
});

test('evaluator: evidenceLayers 缺失/为空/非数组被 schema 与门双重拒绝', () => {
  const emptyMeasured = evaluateM2FormalGateReport(cloneReport((r) => { r.evidenceLayers.measured = []; }));
  assertFormalRejected(emptyMeasured, 'measured 空');
  assertSchemaRejected(emptyMeasured.schema, 'evidenceLayers.measured', 'measured 空', 'invalid-value');
  assert.equal(gateById(emptyMeasured, M2_GATE_IDS.evidenceLayers).reason, 'invalid');
  assert.ok(rejectionCodes(emptyMeasured).includes('evidence-layers-invalid'));

  const missingLayer = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'evidenceLayers.estimatedOrInference')));
  assertFormalRejected(missingLayer, 'estimatedOrInference 缺失');
  assertSchemaRejected(missingLayer.schema, 'evidenceLayers.estimatedOrInference', 'estimated 缺失', 'missing-field');
  assert.equal(gateById(missingLayer, M2_GATE_IDS.evidenceLayers).reason, 'invalid');
  assert.ok(rejectionCodes(missingLayer).includes('evidence-layers-invalid'));

  const missingSection = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'evidenceLayers')));
  assertFormalRejected(missingSection, 'evidenceLayers 缺失');
  assert.equal(gateById(missingSection, M2_GATE_IDS.evidenceLayers).reason, 'missing');
  assert.ok(rejectionCodes(missingSection).includes('evidence-layers-invalid'));
});

test('evaluator: disclosure 必须精确声明 #floaters child-subtree 与 timerText/timeText（多报/少报/错 scope/ignoreRects 均拒）', () => {
  const missingRegion = evaluateM2FormalGateReport(cloneReport((r) => { r.disclosure.regions = []; }));
  assertFormalRejected(missingRegion, '缺 #floaters 声明');
  assert.equal(missingRegion.schema.ok, true, 'schema 仅检查形状，必需集合由 evaluator 门裁决');
  assert.equal(gateById(missingRegion, M2_GATE_IDS.disclosureDeclared).reason, 'missing-region');
  assert.ok(rejectionCodes(missingRegion).includes('disclosure-invalid'));

  const extraRegion = evaluateM2FormalGateReport(cloneReport((r) => {
    r.disclosure.regions.push({ gameId: 'clash-royale', selector: '#extra', scope: 'child-subtree' });
  }));
  assertFormalRejected(extraRegion, '额外忽略区域');
  assert.equal(extraRegion.schema.ok, true);
  assert.equal(gateById(extraRegion, M2_GATE_IDS.disclosureDeclared).reason, 'extra-region');
  assert.ok(rejectionCodes(extraRegion).includes('disclosure-invalid'));

  const wrongScope = evaluateM2FormalGateReport(cloneReport((r) => { r.disclosure.regions[0].scope = 'subtree'; }));
  assertFormalRejected(wrongScope, 'scope 非 child-subtree');
  assertSchemaRejected(wrongScope.schema, 'disclosure.regions[0].scope', 'scope 错', 'invalid-value');
  assert.equal(gateById(wrongScope, M2_GATE_IDS.disclosureDeclared).reason, 'region-scope');

  const missingTimer = evaluateM2FormalGateReport(cloneReport((r) => {
    r.disclosure.liveFields = [{ probe: 'hudState', field: 'timeText' }];
  }));
  assertFormalRejected(missingTimer, '缺 timerText');
  assert.equal(missingTimer.schema.ok, true);
  assert.equal(gateById(missingTimer, M2_GATE_IDS.disclosureDeclared).reason, 'missing-live-field');

  const missingTime = evaluateM2FormalGateReport(cloneReport((r) => {
    r.disclosure.liveFields = [{ probe: 'battleState', field: 'timerText' }];
  }));
  assertFormalRejected(missingTime, '缺 timeText');
  assert.equal(gateById(missingTime, M2_GATE_IDS.disclosureDeclared).reason, 'missing-live-field');

  const extraLive = evaluateM2FormalGateReport(cloneReport((r) => {
    r.disclosure.liveFields.push({ probe: 'hudState', field: 'zombiesText' });
  }));
  assertFormalRejected(extraLive, '额外 live 字段');
  assert.equal(extraLive.schema.ok, true);
  assert.equal(gateById(extraLive, M2_GATE_IDS.disclosureDeclared).reason, 'extra-live-field');

  const ignoreRects = evaluateM2FormalGateReport(cloneReport((r) => { r.disclosure.ignoreRects = true; }));
  assertFormalRejected(ignoreRects, 'ignoreRects=true');
  assertSchemaRejected(ignoreRects.schema, 'disclosure.ignoreRects', 'ignoreRects', 'invalid-value');
  assert.equal(gateById(ignoreRects, M2_GATE_IDS.disclosureDeclared).reason, 'ignore-rects');

  const duplicate = evaluateM2FormalGateReport(cloneReport((r) => {
    r.disclosure.regions.push({ ...r.disclosure.regions[0] });
  }));
  assertFormalRejected(duplicate, '重复 region');
  assertSchemaRejected(duplicate.schema, 'disclosure.regions[1]', '重复 region', 'duplicate-value');
  assert.equal(gateById(duplicate, M2_GATE_IDS.disclosureDeclared).reason, 'duplicate');

  const missing = evaluateM2FormalGateReport(cloneReport((r) => deletePath(r, 'disclosure')));
  assertFormalRejected(missing, '缺 disclosure');
  assert.equal(gateById(missing, M2_GATE_IDS.disclosureDeclared).reason, 'missing');
  assert.ok(rejectionCodes(missing).includes('disclosure-invalid'));
});

test('evaluator: 非对象/抛错 getter/状态 getter 单次读/原型继承/循环引用/深冻结与返回副本隔离', () => {
  for (const bad of [null, undefined, [], 'x', 42]) {
    let verdict;
    assert.doesNotThrow(() => { verdict = evaluateM2FormalGateReport(bad); });
    assert.equal(verdict.formalPass, false, `输入 ${String(bad)} 必须拒绝`);
    assert.equal(verdict.schema.ok, false);
    assert.equal(verdict.gates.length, 15);
    assert.ok(verdict.gates.every((g) => g.status === 'fail' || g.status === 'not-measured'));
    assert.ok(verdict.gates.some((g) => g.status === 'fail'));
    assert.ok(rejectionCodes(verdict).includes('schema-invalid'));
  }

  const throwing = makeGoodReport();
  Object.defineProperty(throwing, 'windowValid', {
    enumerable: true,
    get() { throw new Error('boom'); },
  });
  let throwingVerdict;
  assert.doesNotThrow(() => { throwingVerdict = evaluateM2FormalGateReport(throwing); });
  assert.equal(throwingVerdict.formalPass, false);
  assert.ok(throwingVerdict.schema.errors.some((e) => e.path === 'windowValid' && e.code === 'unreadable-field'));
  assert.equal(throwingVerdict.window.windowValid, false);

  // Stateful getter: one snapshot read per evaluation, so schema and gates see
  // the same value; a second evaluation reads the drifted value and rejects.
  const stateful = makeGoodReport();
  let reads = 0;
  Object.defineProperty(stateful.coldDeck.frameMs, 'median', {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? 10 : 999;
    },
  });
  const first = evaluateM2FormalGateReport(stateful);
  assert.equal(reads, 1, 'evaluator 对同一字段只能读一次（快照）');
  assert.equal(first.formalPass, true, JSON.stringify(first.rejectedReasons));
  assert.equal(first.interval.frameMs.median, 10);
  assert.equal(first.disclosure.frameMs.median, 10);
  const second = evaluateM2FormalGateReport(stateful);
  assert.equal(reads, 2);
  assert.equal(second.formalPass, false, '第二读 999 与 p95 18.4 乱序，schema 与门必须一致拒绝');
  assert.equal(second.schema.ok, false);
  assert.ok(second.schema.errors.some((e) => e.path === 'coldDeck.frameMs' && e.code === 'invalid-order'));

  // Object.create(null) report accepted; prototype-inherited report rejected.
  const nullProto = Object.assign(Object.create(null), makeGoodReport());
  assert.equal(evaluateM2FormalGateReport(nullProto).formalPass, true);
  const inheritedVerdict = evaluateM2FormalGateReport(Object.create(makeGoodReport()));
  assertFormalRejected(inheritedVerdict, '原型继承报告');
  assert.equal(inheritedVerdict.schema.ok, false);

  const cyclic = makeGoodReport();
  cyclic.outerMeta.self = cyclic;
  let cyclicVerdict;
  assert.doesNotThrow(() => { cyclicVerdict = evaluateM2FormalGateReport(cyclic); });
  assertFormalRejected(cyclicVerdict, '循环引用报告');
  assert.ok(cyclicVerdict.schema.errors.some((e) => e.path === 'outerMeta.self' && e.code === 'circular-reference'));

  const frozen = deepFreeze(makeGoodReport());
  const before = JSON.stringify(frozen);
  const frozenVerdict = evaluateM2FormalGateReport(frozen);
  assert.equal(frozenVerdict.formalPass, true, JSON.stringify(frozenVerdict.rejectedReasons));
  assert.equal(JSON.stringify(frozen), before, '评估不得修改输入报告');

  // Returned verdict owns fresh copies; mutating it cannot touch the input.
  const report = makeGoodReport();
  const reportBefore = JSON.stringify(report);
  const verdict = evaluateM2FormalGateReport(report);
  verdict.disclosure.regions[0].selector = '#mutated';
  verdict.disclosure.liveFields.push({ probe: 'x', field: 'y' });
  verdict.disclosure.p0.games.push('mutated');
  verdict.disclosure.evidenceLayers.measured.push('mutated');
  verdict.gates[0].measured.failedChecks.push('mutated');
  verdict.interval.frameMs.zone = 'mutated';
  assert.equal(JSON.stringify(report), reportBefore, '修改裁决返回对象不得影响输入报告');
  const verdictAgain = evaluateM2FormalGateReport(report);
  assert.equal(verdictAgain.formalPass, true);
  assert.equal(verdictAgain.disclosure.regions[0].selector, '#floaters');
});

test('evaluator: 已验证真实 outerMeta-attempt-5 结构可作为正式窗口证据；非 M2 报告不得假绿', () => {
  const outerMetaAttempt5 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/outerMeta-attempt-5.json`, 'utf8'));
  const withRealMeta = cloneReport((r) => { r.outerMeta = structuredClone(outerMetaAttempt5); });
  const verdict = evaluateM2FormalGateReport(withRealMeta);
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  assert.equal(verdict.window.source, 'outerMeta-verified');
  assert.equal(verdict.window.verifiedWindowValid, true);
  assert.equal(verdict.window.verifiedExclusiveWindow, true);
  assert.deepEqual(verdict.window.failedChecks, []);
  assert.deepEqual(verdict.schema.errors, []);

  const m0bFormal = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/baseline/m0b-clean-window-attempt-5-formal.json`, 'utf8'));
  const m0bVerdict = evaluateM2FormalGateReport(m0bFormal);
  assert.equal(m0bVerdict.formalPass, false);
  assert.equal(m0bVerdict.schema.ok, false);
  assert.ok(rejectionCodes(m0bVerdict).includes('schema-invalid'));

  const domP0 = JSON.parse(fs.readFileSync(`${AUDIT_DIR}/reports/dom-p0/dom-p0-results.json`, 'utf8'));
  const domP0Verdict = evaluateM2FormalGateReport(domP0);
  assert.equal(domP0Verdict.formalPass, false);
  assert.equal(domP0Verdict.schema.ok, false);
  assert.ok(rejectionCodes(domP0Verdict).includes('schema-invalid'));
});

test('evaluator: renderM2FormalVerdictMarkdown 输出 PASS/REJECT、门表与拒绝原因，null 输入安全', () => {
  const goodVerdict = evaluateM2FormalGateReport(makeGoodReport());
  const goodMd = renderM2FormalVerdictMarkdown(goodVerdict);
  assert.equal(typeof goodMd, 'string');
  assert.ok(goodMd.includes('PASS'));
  assert.ok(goodMd.includes('audit-m2-formal-gate-report/1'));
  assert.ok(goodMd.includes('cold-deck-frame-ms'));
  assert.ok(goodMd.includes('p0-snapshot'));
  assert.ok(!goodMd.includes('REJECT'));

  const badVerdict = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.frameMs = { median: 30, p95: 32 };
  }));
  const badMd = renderM2FormalVerdictMarkdown(badVerdict);
  assert.ok(badMd.includes('REJECT'));
  assert.ok(badMd.includes('cold-deck-frame-ms'));
  assert.ok(badMd.includes('REJECT'));
  assert.ok(rejectionCodes(badVerdict).includes('interval-no-go'));
  assert.ok(badMd.includes('interval-no-go'));

  assert.doesNotThrow(() => renderM2FormalVerdictMarkdown(null));
  assert.equal(renderM2FormalVerdictMarkdown(null).includes('REJECT'), true);
});

// ---------------------------------------------------------------------------
// R2 additions: P2-1 upperEdgePass-flag-only tooth test, P2-2 M340 circuit-drill
// adapter, and minor hardening (case-insensitive GPU markers, whitespace refs).
// ---------------------------------------------------------------------------

test('evaluator: 上沿唯一缺失 upperEdgePass=true 旗标（zone=upper-edge + approvedBy + decisionRef 齐全但 flag=false）必须拒绝（frameMs 与 wallToSettled 镜像）', () => {
  const cases = [
    ['frameMs', M2_GATE_IDS.coldDeckFrameMs, 'coldDeck.frameMs', { median: 22, p95: 24 }],
    ['wallToSettled', M2_GATE_IDS.coldDeckWallToSettled, 'coldDeck.wallToSettled', { median: 45, p95: 49 }],
  ];
  for (const [metric, timingGateId, distPath, dist] of cases) {
    const report = cloneReport((r) => {
      setPath(r, distPath, { ...dist });
      r.intervalRuling[metric] = {
        zone: 'upper-edge',
        upperEdgePass: false,
        approvedBy: 'Chief',
        decisionRef: 'DECISIONS#X',
      };
    });
    const verdict = evaluateM2FormalGateReport(report);
    assertFormalRejected(verdict, `${metric}: upperEdgePass=false`);
    assert.equal(verdict.schema.ok, true, `${metric}: 形状合法（唯一缺失是旗标值 false）`);
    assert.equal(verdict.interval[metric].zone, 'upper-edge', metric);
    assert.equal(verdict.interval[metric].declaredZone, 'upper-edge', metric);
    assert.equal(verdict.interval[metric].upperEdgePass, false, metric);
    assert.equal(verdict.interval[metric].approvedBy, 'Chief', metric);
    assert.equal(verdict.interval[metric].decisionRef, 'DECISIONS#X', metric);
    assert.equal(verdict.interval[metric].approvalValid, false, metric);
    const timingGate = gateById(verdict, timingGateId);
    assert.equal(timingGate.status, 'fail', `${metric}: ${timingGateId} status`);
    assert.equal(timingGate.reason, 'upper-edge-not-approved', `${metric}: ${timingGateId} reason（实际 ${timingGate.reason}）`);
    const rulingGate = gateById(verdict, M2_GATE_IDS.intervalRuling);
    assert.equal(rulingGate.status, 'fail', `${metric}: interval-ruling status`);
    assert.equal(rulingGate.reason, 'upper-edge-not-approved', `${metric}: interval-ruling reason（实际 ${rulingGate.reason}）`);
    const codes = rejectionCodes(verdict);
    assert.ok(codes.includes('upper-edge-not-approved'), `${metric}: upper-edge-not-approved`);
    assert.equal(codes.includes('interval-ruling-invalid'), false, `${metric}: zone 一致不应是 interval-ruling-invalid`);
    assert.equal(codes.includes('interval-no-go'), false, `${metric}: 上沿不是 no-go`);

    // Control: flipping only upperEdgePass to true turns the same report PASS,
    // proving the flag is the sole blocker (removing the flag check must turn this test red).
    const flipped = evaluateM2FormalGateReport(cloneReport((r) => {
      setPath(r, distPath, { ...dist });
      r.intervalRuling[metric] = {
        zone: 'upper-edge',
        upperEdgePass: true,
        approvedBy: 'Chief',
        decisionRef: 'DECISIONS#X',
      };
    }));
    assert.equal(flipped.formalPass, true, `${metric}: upperEdgePass=true 应通过: ${JSON.stringify(flipped.rejectedReasons)}`);
    assert.equal(flipped.interval[metric].approvalValid, true, metric);
  }
});

test('adapter: 真实 M340 circuit-drill/1 节经 toM2FormalCircuitSection 映射后 schema 通过且 4 项 circuit gates 通过；browser not-run 不算通过', async () => {
  assert.equal(M2_FORMAL_CIRCUIT_SOURCE_SCHEMA_VERSION, 'circuit-drill/1');
  const node = runNodeCircuitDrill();
  const win = runWindowResetDrill();
  assert.equal(node.ok, true, 'M340 node drill must be green');
  assert.equal(win.ok, true, 'M340 window drill must be green');
  const section = buildCircuitDrillSection(node, win, null);
  assert.equal(section.schemaVersion, CIRCUIT_DRILL_SCHEMA_VERSION);
  assert.equal(section.summary.ok, true);
  assert.equal(section.browser.status, 'not-run', 'M340 default browser arm is interface-only not-run');
  assert.equal(section.browser.ok, false);

  const flat = toM2FormalCircuitSection(section);
  assert.ok(flat && typeof flat === 'object', 'adapter must map a green M340 section');
  assert.deepEqual(Object.keys(flat).sort(), [
    'irAttemptsWhilePinned',
    'l3FallbackCount',
    'offscreenUnpinVerified',
    'pinThreshold',
    'pinnedAfterOffscreen',
    'pinnedAtFallback',
    'pinnedToL3',
    'probeComplexity',
    'windowMs',
  ]);
  assert.equal(flat.windowMs, 1000);
  assert.equal(flat.pinThreshold, 5);
  assert.equal(flat.l3FallbackCount, 8);
  assert.equal(flat.pinnedToL3, true);
  assert.equal(flat.pinnedAtFallback, 6);
  assert.equal(flat.irAttemptsWhilePinned, 0);
  assert.equal(flat.offscreenUnpinVerified, true);
  assert.equal(flat.pinnedAfterOffscreen, false);
  assert.equal(flat.probeComplexity.complexity, 'O(changed-slots)');
  assert.equal(flat.probeComplexity.wholeTreeSignaturePerFrame, false);
  assert.deepEqual(flat.probeComplexity.changedSlotsCounts, [0, 100, 1000]);
  assert.deepEqual(flat.probeComplexity.probeIterations, [0, 100, 1000]);
  assert.equal('browser' in flat, false, 'not-run browser arm must not be mapped to a browser pass field');
  assert.equal(JSON.stringify(flat).toLowerCase().includes('browser'), false, 'flat node makes no browser claim');

  // Unadapted M340 section embedded as circuitDrill is rejected (adapter is required).
  const unadapted = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = structuredClone(section); }));
  assertFormalRejected(unadapted, '未适配的 M340 节');
  assert.equal(unadapted.schema.ok, false);
  assert.ok(unadapted.schema.errors.some((e) => e.path === 'circuitDrill.windowMs' && e.code === 'missing-field'));
  for (const id of [M2_GATE_IDS.circuitL3Pin, M2_GATE_IDS.circuitIrRetryZero, M2_GATE_IDS.circuitOffscreenUnpin, M2_GATE_IDS.circuitProbeComplexity]) {
    assert.equal(gateById(unadapted, id).status, 'fail', `unadapted ${id}`);
  }

  // Adapted node: schema + all 4 circuit gates pass. The browser arm stays
  // not-run, so this proves only the node/fake-clock drill; no gate claims a browser pass.
  const verdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = structuredClone(flat); }));
  assert.equal(verdict.schema.ok, true, JSON.stringify(verdict.schema.errors));
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  for (const id of [M2_GATE_IDS.circuitL3Pin, M2_GATE_IDS.circuitIrRetryZero, M2_GATE_IDS.circuitOffscreenUnpin, M2_GATE_IDS.circuitProbeComplexity]) {
    assert.equal(gateById(verdict, id).status, 'pass', id);
  }
  assert.equal(verdict.disclosure.circuitDrill.pinnedAtFallback, 6);
  assert.equal(verdict.disclosure.circuitDrill.probeComplexity.probeIterations.length, 3);
  assert.equal(JSON.stringify(verdict.disclosure.circuitDrill).toLowerCase().includes('browser'), false);

  // Browser arm is never read as a pass: not-run + ok=true is rejected by the adapter.
  const notRunAsPass = structuredClone(section);
  notRunAsPass.browser.ok = true;
  assert.equal(toM2FormalCircuitSection(notRunAsPass), null, 'not-run browser arm claiming ok must never be promoted to a pass');

  // Browser arm never feeds the flat node: driven+green maps identically; driven+failing fails closed.
  const drivenPass = await runBrowserCircuitDrill({
    drivePage: async () => ({ checks: [{ id: 'browser-driven', ok: true, detail: 'synthetic driver pass' }] }),
  });
  assert.equal(drivenPass.status, 'driven');
  assert.equal(drivenPass.ok, true);
  const drivenGreenSection = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), drivenPass);
  assert.equal(drivenGreenSection.browser.status, 'driven');
  assert.deepEqual(toM2FormalCircuitSection(drivenGreenSection), flat, 'browser arm is not a flat-node input');

  const drivenFail = await runBrowserCircuitDrill({
    drivePage: async () => ({ checks: [{ id: 'browser-driven', ok: false, detail: 'synthetic driver fail' }] }),
  });
  assert.equal(drivenFail.status, 'driven');
  assert.equal(drivenFail.ok, false);
  const drivenFailSection = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), drivenFail);
  assert.equal(drivenFailSection.summary.ok, true, 'M340 summary.ok covers node+window only');
  assert.equal(toM2FormalCircuitSection(drivenFailSection), null, 'driven failing browser arm must fail closed');
});

test('adapter: 畸形/fail-closed/篡改的 M340 节返回 null，映射错位或伪造成绩注入后 schema/gate 拒绝', () => {
  const base = buildCircuitDrillSection(runNodeCircuitDrill(), runWindowResetDrill(), null);
  const cloneSection = (mutate) => {
    const copy = structuredClone(base);
    mutate(copy);
    return copy;
  };
  const rejected = [
    ['null', null],
    ['undefined', undefined],
    ['array', []],
    ['string', 'circuit-drill/1'],
    ['number', 7],
    ['empty object', {}],
    ['wrong schemaVersion', cloneSection((s) => { s.schemaVersion = 'circuit-drill/2'; })],
    ['missing summary', cloneSection((s) => { delete s.summary; })],
    ['summary.ok false', cloneSection((s) => { s.summary.ok = false; })],
    ['summary.nodeOk false', cloneSection((s) => { s.summary.nodeOk = false; })],
    ['summary.windowOk false', cloneSection((s) => { s.summary.windowOk = false; })],
    ['summary.failedChecks non-empty', cloneSection((s) => { s.summary.failedChecks = ['x']; })],
    ['summary.probeSkipped true', cloneSection((s) => { s.summary.probeSkipped = true; })],
    ['summary.failedChecks missing', cloneSection((s) => { delete s.summary.failedChecks; })],
    ['windowDrill.ok false', cloneSection((s) => { s.windowDrill.ok = false; })],
    ['config.skipProbe true', cloneSection((s) => { s.config.skipProbe = true; })],
    ['probe.skipped true', cloneSection((s) => { s.probe.skipped = true; })],
    ['probe.status skipped', cloneSection((s) => { s.probe.status = 'skipped'; })],
    ['browser missing', cloneSection((s) => { delete s.browser; })],
    ['browser not-run ok=true', cloneSection((s) => { s.browser.ok = true; })],
    ['browser unknown status', cloneSection((s) => { s.browser = { status: 'invalid-result', ok: false, reason: 'x', checks: [] }; })],
    ['browser driven ok=false', cloneSection((s) => { s.browser = { status: 'driven', ok: false, reason: 'x', checks: [{ id: 'browser-driven', ok: false, detail: 'fail' }] }; })],
    ['browser driven empty checks', cloneSection((s) => { s.browser = { status: 'driven', ok: true, reason: null, checks: [] }; })],
    ['browser driven failing check', cloneSection((s) => { s.browser = { status: 'driven', ok: true, reason: null, checks: [{ id: 'browser-driven', ok: false, detail: 'fail' }] }; })],
    ['checks not array', cloneSection((s) => { s.checks = {}; })],
    ['checks entry not ok', cloneSection((s) => { s.checks.push({ id: 'extra-check', ok: false, detail: '', source: 'node' }); })],
    ['checks entry non-boolean ok', cloneSection((s) => { s.checks.push({ id: 'extra-check', ok: 'true', detail: '', source: 'node' }); })],
    ['checks duplicate id', cloneSection((s) => { s.checks.push({ ...s.checks[0] }); })],
    ['checks missing required probe check', cloneSection((s) => { s.checks = s.checks.filter((c) => c.id !== 'probe-linear-visits'); })],
    ['window checks missing required id', cloneSection((s) => { s.windowDrill.checks = s.windowDrill.checks.filter((c) => c.id !== 'window-spaced-never-pins'); })],
    ['window checks entry not ok', cloneSection((s) => { s.windowDrill.checks.push({ id: 'extra-window-check', ok: false, detail: '' }); })],
    ['config.windowMs string', cloneSection((s) => { s.config.windowMs = '1000'; })],
    ['config.pinThreshold missing', cloneSection((s) => { delete s.config.pinThreshold; })],
    ['forcedL3Events not array', cloneSection((s) => { s.drill.forcedL3Events = {}; })],
    ['firstPinnedIndex string', cloneSection((s) => { s.drill.firstPinnedIndex = '6'; })],
    ['pinnedPhase missing', cloneSection((s) => { delete s.drill.pinnedPhase; })],
    ['irAttemptsDelta negative', cloneSection((s) => { s.drill.pinnedPhase.irAttemptsDelta = -1; })],
    ['irAttemptsDelta float', cloneSection((s) => { s.drill.pinnedPhase.irAttemptsDelta = 0.5; })],
    ['detachResult false with green checks', cloneSection((s) => { s.drill.offscreen.detachResult = false; })],
    ['stateAfterDetachNull false with green checks', cloneSection((s) => { s.drill.offscreen.stateAfterDetachNull = false; })],
    ['remount tier 2 with green checks', cloneSection((s) => { s.drill.remount.tier = 2; })],
    ['remount changed false with green checks', cloneSection((s) => { s.drill.remount.changed = false; })],
    ['probe rows empty', cloneSection((s) => { s.probe.rows = []; })],
    ['probe rows not array', cloneSection((s) => { s.probe.rows = {}; })],
    ['probe row missing strideVisitsPerCall', cloneSection((s) => { delete s.probe.rows[1].strideVisitsPerCall; })],
    ['probe row non-integer changedSlots', cloneSection((s) => { s.probe.rows[1].changedSlots = '100'; })],
    ['probe.staticChangedSlotsZeroVisits false', cloneSection((s) => { s.probe.staticChangedSlotsZeroVisits = false; })],
    ['prototype-inherited section', Object.create(base)],
  ];
  for (const [label, input] of rejected) {
    assert.doesNotThrow(() => { assert.equal(toM2FormalCircuitSection(input), null, `adapter 必须拒绝 ${label}`); }, label);
  }

  // Real fail-closed M340 outputs: degraded window drill and --skip-probe.
  const degradedWindow = buildCircuitDrillSection(runNodeCircuitDrill(), null, null);
  assert.equal(degradedWindow.summary.ok, false);
  assert.equal(toM2FormalCircuitSection(degradedWindow), null, 'degraded window drill must fail closed');
  const skippedProbe = buildCircuitDrillSection(runNodeCircuitDrill({ skipProbe: true }), runWindowResetDrill(), null);
  assert.equal(skippedProbe.summary.probeSkipped, true);
  assert.equal(toM2FormalCircuitSection(skippedProbe), null, '--skip-probe section must fail closed');

  // Deep-frozen valid section maps and the input stays unchanged.
  const frozen = deepFreeze(structuredClone(base));
  const frozenBefore = JSON.stringify(frozen);
  const frozenFlat = toM2FormalCircuitSection(frozen);
  assert.equal(frozenFlat.windowMs, 1000);
  assert.equal(JSON.stringify(frozen), frozenBefore, 'adapter 不得修改输入节');

  // Object.create(null) section accepted; throwing getter returns null safely;
  // stateful getter is read exactly once (snapshot).
  const nullProto = Object.assign(Object.create(null), structuredClone(base));
  assert.deepEqual(toM2FormalCircuitSection(nullProto), toM2FormalCircuitSection(base));
  const throwing = cloneSection(() => {});
  Object.defineProperty(throwing.probe, 'rows', { enumerable: true, get() { throw new Error('boom'); } });
  assert.doesNotThrow(() => { assert.equal(toM2FormalCircuitSection(throwing), null, 'throwing getter must fail closed'); });
  const stateful = cloneSection(() => {});
  let reads = 0;
  Object.defineProperty(stateful.summary, 'ok', {
    enumerable: true,
    get() { reads += 1; return reads === 1; },
  });
  assert.equal(toM2FormalCircuitSection(stateful).windowMs, 1000);
  assert.equal(reads, 1, 'adapter snapshot reads each field exactly once');

  // Mapping-misalignment catchers: adapter must map each M339 field from the
  // designated M340 source (tampered sources are surfaced, never normalised to green).
  const strideTamper = cloneSection((s) => { s.probe.rows[1].strideVisitsPerCall = 150; });
  const strideFlat = toM2FormalCircuitSection(strideTamper);
  assert.deepEqual(strideFlat.probeComplexity.changedSlotsCounts, [0, 100, 1000], 'changedSlotsCounts ← probe.rows[].changedSlots');
  assert.deepEqual(strideFlat.probeComplexity.probeIterations, [0, 150, 1000], 'probeIterations ← probe.rows[].strideVisitsPerCall');
  const strideVerdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = strideFlat; }));
  assertFormalRejected(strideVerdict, 'strideVisitsPerCall 错位');
  assert.equal(strideVerdict.schema.ok, true);
  assert.equal(gateById(strideVerdict, M2_GATE_IDS.circuitProbeComplexity).reason, 'not-linear');

  const countsTamper = cloneSection((s) => {
    s.probe.rows[1].changedSlots = 150;
    s.probe.rows[1].strideVisitsPerCall = 150;
  });
  const countsFlat = toM2FormalCircuitSection(countsTamper);
  assert.deepEqual(countsFlat.probeComplexity.changedSlotsCounts, [0, 150, 1000]);
  assert.deepEqual(countsFlat.probeComplexity.probeIterations, [0, 150, 1000]);

  const shortEvents = cloneSection((s) => { s.drill.forcedL3Events = s.drill.forcedL3Events.slice(0, 5); });
  const shortFlat = toM2FormalCircuitSection(shortEvents);
  assert.equal(shortFlat.l3FallbackCount, 5, 'l3FallbackCount ← drill.forcedL3Events.length');
  const shortVerdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = shortFlat; }));
  assertFormalRejected(shortVerdict, 'forcedL3Events 截断');
  assert.equal(shortVerdict.schema.ok, true);
  assert.equal(gateById(shortVerdict, M2_GATE_IDS.circuitL3Pin).reason, 'pin-not-triggered');

  const pinTamper = cloneSection((s) => { s.drill.firstPinnedIndex = 5; });
  const pinFlat = toM2FormalCircuitSection(pinTamper);
  assert.equal(pinFlat.pinnedToL3, true);
  assert.equal(pinFlat.pinnedAtFallback, 5);
  const pinVerdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = pinFlat; }));
  assertFormalRejected(pinVerdict, 'firstPinnedIndex 篡改');
  assert.equal(pinVerdict.schema.ok, true);
  assert.equal(gateById(pinVerdict, M2_GATE_IDS.circuitL3Pin).reason, 'pin-ordinal');

  const noPinTamper = cloneSection((s) => { s.drill.firstPinnedIndex = null; });
  const noPinFlat = toM2FormalCircuitSection(noPinTamper);
  assert.equal(noPinFlat.pinnedToL3, false);
  assert.equal(noPinFlat.pinnedAtFallback, null, 'null firstPinnedIndex is mapped faithfully (schema rejects null, never fabricated as 6)');
  const noPinVerdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = noPinFlat; }));
  assertFormalRejected(noPinVerdict, 'firstPinnedIndex=null');
  assert.equal(noPinVerdict.schema.ok, false);

  const irTamper = cloneSection((s) => { s.drill.pinnedPhase.irAttemptsDelta = 2; });
  const irFlat = toM2FormalCircuitSection(irTamper);
  assert.equal(irFlat.irAttemptsWhilePinned, 2);
  const irVerdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = irFlat; }));
  assertFormalRejected(irVerdict, 'irAttemptsDelta 篡改');
  assert.equal(irVerdict.schema.ok, true);
  assert.equal(gateById(irVerdict, M2_GATE_IDS.circuitIrRetryZero).reason, 'nonzero');

  const paramTamper = cloneSection((s) => { s.config.windowMs = 999; });
  const paramFlat = toM2FormalCircuitSection(paramTamper);
  assert.equal(paramFlat.windowMs, 999, 'windowMs ← config.windowMs');
  const paramVerdict = evaluateM2FormalGateReport(cloneReport((r) => { r.circuitDrill = paramFlat; }));
  assertFormalRejected(paramVerdict, 'windowMs 篡改');
  assert.equal(paramVerdict.schema.ok, false);
  assert.ok(paramVerdict.schema.errors.some((e) => e.path === 'circuitDrill.windowMs' && e.code === 'invalid-value'));
  assert.equal(gateById(paramVerdict, M2_GATE_IDS.circuitL3Pin).reason, 'invalid-params');

  const thresholdTamper = cloneSection((s) => { s.config.pinThreshold = 4; });
  assert.equal(toM2FormalCircuitSection(thresholdTamper).pinThreshold, 4, 'pinThreshold ← config.pinThreshold');
});

test('evaluator: env GPU 禁止标记大小写不敏感匹配（Linux/小写 vulkan 等），合法 AMD D3D11 指纹不误伤', () => {
  const forbiddenCases = [
    ['大写 Linux 标记', 'ANGLE (AMD, AMD Radeon(TM) Graphics Direct3D11 vs_5_0 ps_5_0, D3D11) Linux'],
    ['小写 vulkan 标记', 'ANGLE (AMD, D3D11, vulkan 1.3)'],
    ['小写 llvmpipe 标记', 'ANGLE (AMD, D3D11) llvmpipe driver'],
    ['小写 swiftshader 标记', 'ANGLE (AMD, D3D11) swiftshader'],
  ];
  for (const [label, renderer] of forbiddenCases) {
    const verdict = evaluateM2FormalGateReport(cloneReport((r) => {
      r.env.gpu = { vendor: 'Google Inc. (AMD)', renderer: 'WebKit WebGL', unmaskedRenderer: renderer };
    }));
    assertFormalRejected(verdict, label);
    assert.equal(verdict.schema.ok, true, `${label}: schema 仅检查形状`);
    const gate = gateById(verdict, M2_GATE_IDS.envManifest);
    assert.equal(gate.status, 'fail', label);
    assert.equal(gate.reason, 'gpu-mismatch', `${label}: reason（实际 ${gate.reason} / ${gate.message}）`);
    assert.ok(rejectionCodes(verdict).includes('env-manifest-invalid'), label);
  }

  // Real Windows ANGLE AMD D3D11 renderer string stays green (no false hit from case folding).
  const legit = evaluateM2FormalGateReport(cloneReport((r) => {
    r.env.gpu = {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    };
  }));
  assert.equal(legit.formalPass, true, JSON.stringify(legit.rejectedReasons));
  assert.equal(gateById(legit, M2_GATE_IDS.envManifest).status, 'pass');
});

test('schema/evaluator: approvedBy/decisionRef 仅空白字符视为无效（schema invalid-type + 上沿仍 upper-edge-not-approved）', () => {
  const wsUpper = validateM2ReportSchema(cloneReport((r) => {
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true, approvedBy: '   ', decisionRef: '\t\n' };
  }));
  assertSchemaRejected(wsUpper, 'intervalRuling.frameMs.approvedBy', '空白 approvedBy', 'invalid-type');
  assertSchemaRejected(wsUpper, 'intervalRuling.frameMs.decisionRef', '空白 decisionRef', 'invalid-type');

  const wsTarget = validateM2ReportSchema(cloneReport((r) => {
    r.intervalRuling.wallToSettled.approvedBy = '  ';
  }));
  assertSchemaRejected(wsTarget, 'intervalRuling.wallToSettled.approvedBy', 'target-pass 空白 approvedBy', 'invalid-type');

  const verdict = evaluateM2FormalGateReport(cloneReport((r) => {
    r.coldDeck.frameMs = { median: 22, p95: 24 };
    r.intervalRuling.frameMs = { zone: 'upper-edge', upperEdgePass: true, approvedBy: '  ', decisionRef: '  ' };
  }));
  assertFormalRejected(verdict, '空白审批记录');
  assert.equal(verdict.schema.ok, false);
  assert.equal(verdict.interval.frameMs.approvalValid, false);
  assert.equal(verdict.interval.frameMs.approvedBy, null);
  assert.equal(verdict.interval.frameMs.decisionRef, null);
  assert.equal(gateById(verdict, M2_GATE_IDS.coldDeckFrameMs).reason, 'upper-edge-not-approved');
  assert.equal(gateById(verdict, M2_GATE_IDS.intervalRuling).reason, 'upper-edge-not-approved');
  assert.ok(rejectionCodes(verdict).includes('upper-edge-not-approved'));
});
