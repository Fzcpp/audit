// M349: pure-Node toothy tests for the M2 §2.1 page-errors formal section
// builder. No browser is launched and nothing is written under audit/reports/.
// Fixtures are synthetic; they exercise schema/gate/builder logic only.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
  M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
  M2_PAGEERROR_ACCEPTED_ENVELOPE_SCHEMAS,
  M2_PAGEERROR_FORMAL_GAMES,
  M2_PAGEERROR_ALLOWED_ARMS,
  M2_PAGEERROR_PER_GAME_FIELDS,
  M2_PAGEERROR_TOTAL_FIELDS,
  isFavicon404Url,
  buildM2PageErrorSection,
} from '../../tools/m2/pageerror-formal.mjs';
import {
  M2_FORMAL_SCHEMA_VERSION,
  M2_FORMAL_REPORT_KIND,
  M2_FORMAL_MILESTONE,
  M2_FORMAL_GAMES,
  M2_FORMAL_GATE_IDS,
  validateM2ReportSchema,
} from '../../tools/m2/formal-gate-schema.mjs';
import { evaluateM2FormalGateReport } from '../../tools/m2/formal-gate-evaluator.mjs';
import { summarizePageErrors } from '../../tools/m2/compare.mjs';
import {
  M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
  M2_MEASUREMENT_BUNDLE_KIND,
  produceM2FormalGateReport,
} from '../../tools/m2/formal-gate-producer.mjs';

const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const NINE = [...M2_PAGEERROR_FORMAL_GAMES];

// ---------------------------------------------------------------------------
// Fixtures (synthetic).
// ---------------------------------------------------------------------------

function makeTrace(gameId, arm, overrides = {}) {
  return {
    gameId,
    arm,
    steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
    flowError: null,
    completedArm: true,
    expectedSteps: 1,
    pageErrors: [],
    http404s: [],
    unhandledRejections: [],
    whiteScreens: [],
    crashes: [],
    ...overrides,
  };
}

function makeTraces(mutator) {
  const traces = [];
  for (const gameId of NINE) {
    for (const arm of ['native', 'bridge-guard']) {
      traces.push(makeTrace(gameId, arm));
    }
  }
  if (typeof mutator === 'function') mutator(traces);
  return traces;
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '输出对象必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function toNullProto(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(toNullProto);
  const out = Object.create(null);
  for (const key of Object.keys(value)) out[key] = toNullProto(value[key]);
  return out;
}

function gateById(verdict, gateId) {
  const gate = verdict.gates.find((g) => g.gateId === gateId);
  assert.ok(gate, `gate ${gateId} 必须存在于裁决结果`);
  return gate;
}

function rejectionCodes(verdict) {
  return (verdict.rejectedReasons || []).map((r) => r.code);
}

function assertRejected(result, code, path) {
  assert.equal(result.ok, false, `期望拒绝（${code}），实际 ok=true`);
  assert.equal(result.section, null, '拒绝时不得产出 section');
  assert.ok(Array.isArray(result.errors) && result.errors.length > 0, '拒绝必须带结构化 errors');
  assert.ok(
    result.errors.some((e) => e.code === code && (path === undefined || e.path === path)),
    `期望错误 ${code} @ ${path}，实际 ${JSON.stringify(result.errors)}`,
  );
}

function assertAccepted(result) {
  assert.equal(result.ok, true, `期望接受，实际 errors=${JSON.stringify(result.errors)}`);
  assert.deepEqual(result.errors, []);
  assert.ok(result.section, '接受时必须产出 section');
  return result.section;
}

// Full M2 formal report fixture (mirrors the M339/M346 fixture shape) so the
// built section can be cross-checked against validateM2ReportSchema and the
// M339 evaluator / M346 producer.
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
    allLoadsOk: true,
    maxLoadPctObserved: 8.5,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    probes: {
      preLock: { pass: true, maxDeviationPct: 6.2, ratioValues: [1.02, 0.99, 1.01] },
      preWindow: { pass: true, ratioValues: [1.03, 0.98, 1.04, 1.02, 1.01] },
      postWindow: { pass: true, ratioValues: [1.05, 1.02, 1.08, 0.97, 1.03] },
    },
    inLockPostDriftRatio: 1.05,
    outerPostDriftRatio: 0.97,
    postDriftRatio: 1.05,
    windowValid: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makeColdDeck(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makeP0(overrides = {}) {
  return {
    games: ['clash-royale', 'boxhead'],
    snapshot: {
      ignoreRects: false,
      compared: 34,
      passed: 34,
      onlyReference: 0,
      onlyAdapted: 0,
      truncated: 0,
    },
    events: { compared: 28, passed: 28, truncated: 0 },
    ...overrides,
  };
}

function makeCircuitDrill(overrides = {}) {
  return {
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
    ...overrides,
  };
}

function makeEnv(overrides = {}) {
  return {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113' },
    gpu: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    git: { sha: '0123456789abcdef0123456789abcdef01234567' },
    bundles: { runtimeSha256: 'a'.repeat(64), compatSha256: 'b'.repeat(64) },
    wasm: { layoutKernelSha256: 'c'.repeat(64), fontSha256: 'd'.repeat(64) },
    ...overrides,
  };
}

function makeEvidenceLayers(overrides = {}) {
  return {
    measured: ['synthetic test fixture only (not real evidence)'],
    estimatedOrInference: [],
    unverified: ['synthetic fixture only; no real browser window claims'],
    ...overrides,
  };
}

function makeDisclosure(overrides = {}) {
  return {
    ignoreRects: false,
    regions: [{ gameId: 'random-dice', selector: '#floaters', scope: 'child-subtree' }],
    liveFields: [
      { probe: 'battleState', field: 'timerText' },
      { probe: 'hudState', field: 'timeText' },
    ],
    ...overrides,
  };
}

function makeReportWithPageErrors(pageErrors, overrides = {}) {
  return {
    schemaVersion: M2_FORMAL_SCHEMA_VERSION,
    kind: M2_FORMAL_REPORT_KIND,
    milestone: M2_FORMAL_MILESTONE,
    generatedAt: FIXED_GENERATED_AT,
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: makeValidOuterMeta(),
    coldDeck: makeColdDeck(),
    p0: makeP0(),
    pageErrors,
    circuitDrill: makeCircuitDrill(),
    env: makeEnv(),
    evidenceLayers: makeEvidenceLayers(),
    intervalRuling: {
      frameMs: { zone: 'target-pass', upperEdgePass: false },
      wallToSettled: { zone: 'target-pass', upperEdgePass: false },
    },
    disclosure: makeDisclosure(),
    ...overrides,
  };
}

function makeBundleWithPageErrors(pageErrors) {
  return {
    schemaVersion: M2_MEASUREMENT_BUNDLE_SCHEMA_VERSION,
    kind: M2_MEASUREMENT_BUNDLE_KIND,
    coldDeck: makeColdDeck(),
    p0: makeP0(),
    pageErrors,
    circuitDrill: makeCircuitDrill(),
    env: makeEnv(),
    evidenceLayers: makeEvidenceLayers(),
    disclosure: makeDisclosure(),
  };
}

// ---------------------------------------------------------------------------
// Constants & happy path.
// ---------------------------------------------------------------------------

test('M349 constants: 9 M2 games, five per-game fields, five total fields, five arms (incl. M343 opt-in-again)', () => {
  assert.deepEqual(NINE, [...M2_FORMAL_GAMES]);
  assert.equal(NINE.length, 9);
  assert.deepEqual([...M2_PAGEERROR_PER_GAME_FIELDS], [
    'pageErrors', 'nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes',
  ]);
  assert.deepEqual(
    M2_PAGEERROR_TOTAL_FIELDS.map(([total, per]) => [total, per]),
    [
      ['pageErrorsTotal', 'pageErrors'],
      ['nonFavicon404Total', 'nonFavicon404'],
      ['unhandledRejectionsTotal', 'unhandledRejections'],
      ['whiteScreenCount', 'whiteScreens'],
      ['crashCount', 'crashes'],
    ],
  );
  assert.deepEqual(
    [...M2_PAGEERROR_ALLOWED_ARMS],
    ['native', 'native-again', 'bridge-guard', 'opt-in', 'opt-in-again'],
  );
  for (const arm of ['native', 'native-again', 'opt-in', 'opt-in-again']) {
    assert.ok(M2_PAGEERROR_ALLOWED_ARMS.includes(arm), `M343 OPTIN_DUAL_ARMS 臂 ${arm} 必须被允许`);
  }
  assert.equal(Object.isFrozen(M2_PAGEERROR_ALLOWED_ARMS), true);
  assert.equal(Object.isFrozen(M2_PAGEERROR_FORMAL_GAMES), true);
  assert.equal(Object.isFrozen(M2_PAGEERROR_PER_GAME_FIELDS), true);
  assert.equal(M2_PAGEERROR_SWEEP_SCHEMA_VERSION, 'm2-pageerror-sweep/1');
  assert.equal(M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION, 'm2-optin-dual-run-raw/1');
  assert.deepEqual(
    [...M2_PAGEERROR_ACCEPTED_ENVELOPE_SCHEMAS],
    ['m2-pageerror-sweep/1', 'm2-optin-dual-run-raw/1'],
  );
  assert.equal(Object.isFrozen(M2_PAGEERROR_ACCEPTED_ENVELOPE_SCHEMAS), true);
});

test('happy path: 9 games all channels zero -> allZero true, 9/9 measured, M339 schema + evaluator + producer pass', () => {
  const traces = makeTraces();
  const before = cloneJson(traces);
  const result = buildM2PageErrorSection(traces);
  const section = assertAccepted(result);

  assert.equal(section.allZero, true);
  assert.deepEqual(section.missingGames, []);
  assert.deepEqual(section.missingReasons, {});
  assert.equal(section.perGame.length, 9);
  assert.deepEqual(section.perGame.map((e) => e.gameId), NINE);
  for (const entry of section.perGame) {
    assert.deepEqual(entry, {
      gameId: entry.gameId,
      measured: true,
      pageErrors: 0,
      nonFavicon404: 0,
      unhandledRejections: 0,
      whiteScreens: 0,
      crashes: 0,
    });
  }
  for (const [totalKey] of M2_PAGEERROR_TOTAL_FIELDS) {
    assert.equal(section[totalKey], 0, `${totalKey} 应为 0`);
  }
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);

  // Envelope form with schemaVersion produces the exact same section.
  const envelope = assertAccepted(buildM2PageErrorSection({
    schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
    traces,
  }));
  assert.deepEqual(envelope, section);
  // Input was not mutated.
  assert.deepEqual(traces, before);

  // M339 schema accepts the section verbatim.
  const report = makeReportWithPageErrors(section);
  const schema = validateM2ReportSchema(report);
  assert.equal(schema.ok, true, JSON.stringify(schema.errors));

  // M339 evaluator: page-errors gate green, formalPass true.
  const verdict = evaluateM2FormalGateReport(report);
  assert.equal(verdict.formalPass, true, JSON.stringify(verdict.rejectedReasons));
  const gate = gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep);
  assert.equal(gate.status, 'pass');
  assert.equal(gate.reason, 'ok');

  // M346 producer accepts the section inside a measurement bundle.
  const produced = produceM2FormalGateReport({
    outerMeta: makeValidOuterMeta(),
    bundle: makeBundleWithPageErrors(section),
    generatedAt: FIXED_GENERATED_AT,
  });
  assert.equal(produced.ok, true, JSON.stringify(produced.errors));
  assert.equal(produced.verdict.formalPass, true, JSON.stringify(produced.verdict.rejectedReasons));
  assert.equal(produced.report.pageErrors.allZero, true);
});

// ---------------------------------------------------------------------------
// Aggregation & non-zero semantics.
// ---------------------------------------------------------------------------

test('aggregation: sums event arrays/ints/booleans across arms and games into per-game + totals', () => {
  const traces = makeTraces((list) => {
    const clashNative = list.find((t) => t.gameId === 'clash-royale' && t.arm === 'native');
    clashNative.pageErrors = [{ message: 'TypeError: boom' }, { message: 'ReferenceError: x' }];
    clashNative.http404s = [
      { url: 'http://127.0.0.1:8080/clash-royale/missing.png', status: 404 },
      'http://127.0.0.1:8080/clash-royale/assets/card.webp',
    ];
    clashNative.unhandledRejections = ['Unhandled promise rejection'];
    clashNative.whiteScreens = true;
    clashNative.crashes = [{ reason: 'page crashed' }];
    const clashBridge = list.find((t) => t.gameId === 'clash-royale' && t.arm === 'bridge-guard');
    clashBridge.pageErrors = ['bridge pageerror'];
    clashBridge.unhandledRejections = 2;
    clashBridge.whiteScreens = 1;
    const boxNative = list.find((t) => t.gameId === 'boxhead' && t.arm === 'native');
    boxNative.http404s = [{ url: '/boxhead/nope.js', status: 404 }];
    boxNative.crashes = false;
    const metroNative = list.find((t) => t.gameId === 'metro-dash' && t.arm === 'native');
    metroNative.whiteScreens = [{ reason: 'blank canvas' }, 'all white'];
    metroNative.expectedSteps = 1;
  });

  const section = assertAccepted(buildM2PageErrorSection(traces));
  const byId = Object.fromEntries(section.perGame.map((e) => [e.gameId, e]));

  assert.deepEqual(byId['clash-royale'], {
    gameId: 'clash-royale',
    measured: true,
    pageErrors: 3,
    nonFavicon404: 2,
    unhandledRejections: 3,
    whiteScreens: 2,
    crashes: 1,
  });
  assert.equal(byId.boxhead.nonFavicon404, 1);
  assert.equal(byId.boxhead.crashes, 0);
  assert.equal(byId['metro-dash'].whiteScreens, 2);
  assert.equal(section.pageErrorsTotal, 3);
  assert.equal(section.nonFavicon404Total, 3);
  assert.equal(section.unhandledRejectionsTotal, 3);
  assert.equal(section.whiteScreenCount, 4);
  assert.equal(section.crashCount, 1);
  assert.equal(section.allZero, false);
  assert.deepEqual(section.missingGames, []);

  // Gate is red for the right reason (nonzero, not missing/invalid).
  const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(section));
  assert.equal(verdict.formalPass, false);
  assert.ok(rejectionCodes(verdict).includes('page-errors-not-green'));
  const gate = gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep);
  assert.equal(gate.status, 'fail');
  assert.equal(gate.reason, 'nonzero');
  assert.deepEqual(gate.measured.sums, {
    pageErrorsTotal: 3,
    nonFavicon404Total: 3,
    unhandledRejectionsTotal: 3,
    whiteScreenCount: 4,
    crashCount: 1,
  });
});

test('allZero flips false when any single channel is nonzero in any game/arm', () => {
  const channels = [
    ['pageErrors', ['boom'], 'pageErrorsTotal'],
    ['http404s', ['http://127.0.0.1:8080/crossy-road/asset.png'], 'nonFavicon404Total'],
    ['unhandledRejections', ['rejection'], 'unhandledRejectionsTotal'],
    ['whiteScreens', true, 'whiteScreenCount'],
    ['crashes', ['crash'], 'crashCount'],
  ];
  for (const [channel, value, totalKey] of channels) {
    const traces = makeTraces((list) => {
      const target = list.find((t) => t.gameId === 'sheep-sheep' && t.arm === 'native');
      target[channel] = value;
    });
    const section = assertAccepted(buildM2PageErrorSection(traces));
    assert.equal(section.allZero, false, `${channel} nonzero 必须使 allZero=false`);
    assert.equal(section[totalKey], 1, `${channel} 必须汇总到 ${totalKey}`);
    const entry = section.perGame.find((e) => e.gameId === 'sheep-sheep');
    assert.equal(entry.measured, true);
    assert.deepEqual(section.missingGames, []);

    const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(section));
    assert.equal(verdict.formalPass, false);
    assert.equal(gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep).status, 'fail');
  }
});

// ---------------------------------------------------------------------------
// Semantic parity with the existing reference rollup (compare.mjs).
// ---------------------------------------------------------------------------

test('语义等价对拍 base: pageErrors totals & missing semantics match compare.mjs summarizePageErrors', () => {
  function buildBoth(errorsByGame, missingArm) {
    const traces = [];
    const gameResults = [];
    for (const gameId of NINE) {
      const byArm = {};
      for (const arm of ['native', 'native-again', 'bridge-guard']) {
        const trace = makeTrace(gameId, arm);
        const messages = (errorsByGame[gameId] && errorsByGame[gameId][arm]) || [];
        trace.pageErrors = messages.map((message) => ({ message }));
        if (missingArm && missingArm.gameId === gameId && missingArm.arm === arm) {
          trace.steps = [];
          trace.flowError = 'crash';
          trace.completedArm = false;
          trace.pageErrors = [];
        }
        traces.push(trace);
        byArm[arm] = trace;
      }
      gameResults.push({
        gameId,
        pageErrors: {
          native: byArm.native.pageErrors.length,
          nativeAgain: byArm['native-again'].pageErrors.length,
          bridge: byArm['bridge-guard'].pageErrors.length,
        },
        summaries: {
          native: { steps: byArm.native.steps.length },
          nativeAgain: { steps: byArm['native-again'].steps.length },
          bridge: { steps: byArm['bridge-guard'].steps.length },
        },
        flowErrors: {
          native: byArm.native.flowError,
          nativeAgain: byArm['native-again'].flowError,
          bridge: byArm['bridge-guard'].flowError,
        },
      });
    }
    return { traces, gameResults };
  }

  // All-zero case.
  {
    const { traces, gameResults } = buildBoth({}, null);
    const base = summarizePageErrors(gameResults);
    const section = assertAccepted(buildM2PageErrorSection(traces));
    assert.equal(base.allZero, true);
    assert.equal(section.allZero, true);
    assert.equal(base.totalPageErrors, section.pageErrorsTotal);
    for (const per of base.perGame) {
      const mine = section.perGame.find((e) => e.gameId === per.gameId);
      assert.equal(mine.pageErrors, per.total);
      assert.equal(mine.measured, !per.missing);
    }
  }

  // Nonzero pageErrors + one crashed arm (unknown, never 0).
  {
    const errorsByGame = {
      boxhead: { native: ['e1', 'e2'], 'bridge-guard': ['e3'] },
      'metro-dash': { 'native-again': ['e4'] },
    };
    const missingArm = { gameId: 'sheep-sheep', arm: 'bridge-guard' };
    const { traces, gameResults } = buildBoth(errorsByGame, missingArm);
    const base = summarizePageErrors(gameResults);
    const section = assertAccepted(buildM2PageErrorSection(traces));
    assert.equal(base.allZero, false);
    assert.equal(section.allZero, false);
    assert.equal(base.totalPageErrors, 4);
    assert.equal(section.pageErrorsTotal, 4);
    assert.deepEqual(section.missingGames, ['sheep-sheep']);
    assert.deepEqual(base.perGame.filter((p) => p.missing).map((p) => p.gameId), ['sheep-sheep']);
    for (const per of base.perGame) {
      const mine = section.perGame.find((e) => e.gameId === per.gameId);
      assert.equal(mine.pageErrors, per.total, `${per.gameId} pageErrors 与 base rollup 一致`);
      assert.equal(mine.measured, !per.missing, `${per.gameId} measured 与 base missing 等价`);
    }
  }
});

// ---------------------------------------------------------------------------
// Favicon 404 exception.
// ---------------------------------------------------------------------------

test('favicon 404: URL classifier excludes only whole-segment favicon variants and keeps real assets', () => {
  const faviconUrls = [
    'http://127.0.0.1:8080/boxhead/favicon.ico',
    'http://127.0.0.1:8080/favicon.ico',
    'favicon.ico',
    '/favicon.svg',
    '/favicon.png',
    '/favicon',
    '/boxhead/favicon',
    '/assets/favicon.png',
    '/assets/favicon-32x32.png',
    '/assets/favicon-16x16.ico',
    '/assets/favicon-48x48.svg',
    '/assets/FAVICON-32X32.PNG',
    'http://127.0.0.1:8080/favicon.ico?v=2',
    'https://example.test/app/FAVICON.ICO',
    'http://127.0.0.1:8080/favicon',
    '//cdn.example.test/favicon.ico',
  ];
  for (const url of faviconUrls) assert.equal(isFavicon404Url(url), true, `${url} 应识别为 favicon`);
  const nonFaviconUrls = [
    'http://127.0.0.1:8080/game.html',
    'http://127.0.0.1:8080/assets/icon.png',
    'http://127.0.0.1:8080/myfavicon.ico',
    'http://127.0.0.1:8080/faviconish.png',
    'http://127.0.0.1:8080/favicon-other.js',
    'http://127.0.0.1:8080/favicon-maker/game.js',
    'http://127.0.0.1:8080/favicon.ico.bak',
    'http://127.0.0.1:8080/favicon.ico2',
    'http://127.0.0.1:8080/favicon-32x32.png.bak',
    'http://127.0.0.1:8080/favicon-abc.png',
    'http://127.0.0.1:8080/favicon/',
    'http://127.0.0.1:8080/favicon/x.png',
    'http://127.0.0.1:8080/favicon.jpg',
    '',
  ];
  for (const url of nonFaviconUrls) assert.equal(isFavicon404Url(url), false, `${url} 不应识别为 favicon`);
  assert.equal(isFavicon404Url(null), false);
  assert.equal(isFavicon404Url(404), false);
});

test('favicon 404: favicon-only 404s are excluded (still allZero), non-favicon 404 counts', () => {
  const faviconOnly = makeTraces((list) => {
    const t = list.find((x) => x.gameId === 'boxhead' && x.arm === 'native');
    t.http404s = [
      'http://127.0.0.1:8080/boxhead/favicon.ico',
      { url: 'http://127.0.0.1:8080/favicon.ico?v=2', status: 404 },
      { url: '/favicon.svg' },
      '/assets/favicon-32x32.png',
    ];
  });
  const clean = assertAccepted(buildM2PageErrorSection(faviconOnly));
  assert.equal(clean.allZero, true);
  assert.equal(clean.nonFavicon404Total, 0);
  assert.equal(clean.perGame.find((e) => e.gameId === 'boxhead').nonFavicon404, 0);
  const cleanVerdict = evaluateM2FormalGateReport(makeReportWithPageErrors(clean));
  assert.equal(cleanVerdict.formalPass, true, JSON.stringify(cleanVerdict.rejectedReasons));

  const mixed = makeTraces((list) => {
    const t = list.find((x) => x.gameId === 'boxhead' && x.arm === 'native');
    t.http404s = [
      'http://127.0.0.1:8080/boxhead/favicon.ico',
      'http://127.0.0.1:8080/boxhead/assets/sprite.png',
      { url: 'http://127.0.0.1:8080/boxhead/assets/sound.ogg', status: 404 },
    ];
  });
  const dirty = assertAccepted(buildM2PageErrorSection(mixed));
  assert.equal(dirty.allZero, false);
  assert.equal(dirty.nonFavicon404Total, 2);
  assert.equal(dirty.perGame.find((e) => e.gameId === 'boxhead').nonFavicon404, 2);

  // Lookalike favicon paths are NOT favicons: a 404 for them counts and
  // breaks the green gate (whole-segment rule, not a loose /favicon prefix).
  for (const lookalike of [
    '/boxhead/favicon-other.js',
    '/boxhead/favicon-maker/game.js',
    '/boxhead/favicon.ico.bak',
    '/boxhead/favicon.ico2',
  ]) {
    const traces = makeTraces((list) => {
      list[0].http404s = [{ url: lookalike, status: 404 }];
    });
    const lookalikeSection = assertAccepted(buildM2PageErrorSection(traces));
    assert.equal(lookalikeSection.allZero, false, `${lookalike} 必须计入 nonFavicon404`);
    assert.equal(lookalikeSection.nonFavicon404Total, 1, `${lookalike}`);
    const lookalikeVerdict = evaluateM2FormalGateReport(makeReportWithPageErrors(lookalikeSection));
    assert.equal(lookalikeVerdict.formalPass, false, `${lookalike}`);
  }
  const dirtyVerdict = evaluateM2FormalGateReport(makeReportWithPageErrors(dirty));
  assert.equal(dirtyVerdict.formalPass, false);
  assert.equal(gateById(dirtyVerdict, M2_FORMAL_GATE_IDS.pageErrorsSweep).reason, 'nonzero');
});

test('favicon 404: numeric http404s count is rejected (URL needed for favicon rule) and malformed records rejected', () => {
  // Numeric count cannot carry the URL -> favicon exception impossible -> rejected.
  const numeric = makeTraces((list) => { list[0].http404s = 0; });
  assertRejected(buildM2PageErrorSection(numeric), 'invalid-type', 'traces[0].http404s');

  const badRecords = [
    [[{}], 'invalid-value', 'traces[0].http404s[0].url'],
    [[{ status: 404 }], 'invalid-value', 'traces[0].http404s[0].url'],
    [[{ url: '' }], 'invalid-value', 'traces[0].http404s[0].url'],
    [[{ url: '   ' }], 'invalid-value', 'traces[0].http404s[0].url'],
    [['   '], 'invalid-value', 'traces[0].http404s[0]'],
    [[{ url: '/a.png', status: 200 }], 'invalid-value', 'traces[0].http404s[0].status'],
    [[{ url: '/a.png', status: 500 }], 'invalid-value', 'traces[0].http404s[0].status'],
    [[{ url: '/a.png', status: NaN }], 'invalid-value', 'traces[0].http404s[0].status'],
    [[{ url: '/a.png', status: Infinity }], 'invalid-value', 'traces[0].http404s[0].status'],
    [[{ url: '/a.png', status: '404' }], 'invalid-value', 'traces[0].http404s[0].status'],
    [[404], 'invalid-type', 'traces[0].http404s[0]'],
    [[null], 'invalid-type', 'traces[0].http404s[0]'],
  ];
  for (const [value, code, path] of badRecords) {
    const traces = makeTraces((list) => { list[0].http404s = value; });
    assertRejected(buildM2PageErrorSection(traces), code, path);
  }
  // status undefined key is treated as absent (implied 404); explicit null is invalid.
  const explicitNull = makeTraces((list) => { list[0].http404s = [{ url: '/a.png', status: null }]; });
  assertRejected(buildM2PageErrorSection(explicitNull), 'invalid-value', 'traces[0].http404s[0].status');
  const noStatus = makeTraces((list) => { list[0].http404s = [{ url: '/a.png' }]; });
  const section = assertAccepted(buildM2PageErrorSection(noStatus));
  assert.equal(section.nonFavicon404Total, 1);
});

// ---------------------------------------------------------------------------
// Missing / crash / no-step semantics (unknown, never a green zero).
// ---------------------------------------------------------------------------

test('missing semantics: crash/flowError/no-step/failed-step/incomplete-arm -> measured=false, not green', () => {
  const cases = [
    ['flowError', { flowError: 'Protocol error: Target closed' }, 'flow-error'],
    ['no steps', { steps: [], expectedSteps: 0 }, 'no-steps'],
    ['steps missing', { steps: undefined, expectedSteps: undefined }, 'no-steps'],
    ['failed step', { steps: [{ index: 0, name: 's0', ok: false }] }, 'failed-step'],
    ['completedArm false', { completedArm: false }, 'arm-not-completed'],
    ['expectedSteps mismatch', { expectedSteps: 2 }, 'expected-steps-mismatch'],
    ['crash placeholder', { steps: [], flowError: 'crash', completedArm: false, expectedSteps: 1 }, 'flow-error'],
  ];
  for (const [label, overrides, expectedReason] of cases) {
    const traces = makeTraces((list) => {
      const t = list.find((x) => x.gameId === 'boxhead' && x.arm === 'native');
      Object.assign(t, overrides);
      if (overrides.steps === undefined) delete t.steps;
      if (overrides.expectedSteps === undefined) delete t.expectedSteps;
    });
    const result = buildM2PageErrorSection(traces);
    const section = assertAccepted(result);
    const entry = section.perGame.find((e) => e.gameId === 'boxhead');
    assert.equal(entry.measured, false, `${label}: 必须标记 measured=false`);
    assert.deepEqual(section.missingGames, ['boxhead'], `${label}`);
    assert.equal(section.allZero, false, `${label}: 不得判绿`);
    assert.ok(
      section.missingReasons.boxhead.some((r) => r.includes(expectedReason)),
      `${label}: missingReasons 应含 ${expectedReason}，实际 ${JSON.stringify(section.missingReasons.boxhead)}`,
    );
    assert.equal(result.warnings.length, 1);

    // M339 schema still accepts the section; the evaluator gate fails (unknown).
    const report = makeReportWithPageErrors(section);
    const schema = validateM2ReportSchema(report);
    assert.equal(schema.ok, true, `${label}: ${JSON.stringify(schema.errors)}`);
    const verdict = evaluateM2FormalGateReport(report);
    assert.equal(verdict.formalPass, false, `${label}: formalPass 必须 false`);
    const gate = gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep);
    assert.equal(gate.status, 'fail', `${label}: gate 必须 fail`);
    assert.ok(
      ['unknown', 'nonzero', 'inconsistent', 'missing', 'invalid'].includes(gate.reason),
      `${label}: 非法 gate reason ${gate.reason}`,
    );
    assert.ok(rejectionCodes(verdict).includes('page-errors-not-green'), `${label}`);
  }
});

test('missing semantics: each of the five channels absent marks the game missing (never 0)', () => {
  const inputKeys = ['pageErrors', 'http404s', 'unhandledRejections', 'whiteScreens', 'crashes'];
  const outputKeys = ['pageErrors', 'nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes'];
  for (let i = 0; i < inputKeys.length; i += 1) {
    const traces = makeTraces((list) => {
      const t = list.find((x) => x.gameId === 'fruit-ninja' && x.arm === 'native');
      delete t[inputKeys[i]];
    });
    const section = assertAccepted(buildM2PageErrorSection(traces));
    const entry = section.perGame.find((e) => e.gameId === 'fruit-ninja');
    assert.equal(entry.measured, false, `缺 ${inputKeys[i]} 必须 measured=false`);
    assert.deepEqual(section.missingGames, ['fruit-ninja']);
    assert.equal(section.allZero, false);
    assert.ok(
      section.missingReasons['fruit-ninja'].some((r) => r === `native:unmeasured:${outputKeys[i]}`),
      `缺 ${inputKeys[i]} 应记 native:unmeasured:${outputKeys[i]}，实际 ${JSON.stringify(section.missingReasons['fruit-ninja'])}`,
    );
    const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(section));
    assert.equal(verdict.formalPass, false);
    const gate = gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep);
    assert.equal(gate.status, 'fail');
    assert.ok(gate.message.includes('measured=false') || gate.message.includes('unknown'));
  }
});

test('missing semantics: one complete arm + one crashed arm -> game missing; M310 raw-traces shape is all-missing', () => {
  // M310 raw-traces only recorded pageErrors/flowError/completedArm/expectedSteps.
  const m310Shape = [];
  for (const gameId of NINE) {
    for (const arm of ['native', 'native-again', 'bridge-guard']) {
      m310Shape.push({
        gameId,
        arm,
        steps: [{ index: 0, name: 's0', action: 'waitMs', ok: true }],
        pageErrors: [],
        consoleErrors: [],
        flowError: null,
        bridgeStats: arm === 'bridge-guard' ? { installed: true } : null,
        installStatus: arm === 'bridge-guard' ? 'installed' : 'not-applicable',
        installError: null,
        bridgeArmOk: arm !== 'bridge-guard' ? true : true,
        completedArm: true,
        expectedSteps: 1,
      });
    }
  }
  const result = buildM2PageErrorSection({ traces: m310Shape });
  const section = assertAccepted(result);
  assert.equal(section.allZero, false, 'M310 raw-traces 缺少 4 个通道，绝不得判绿');
  assert.equal(section.missingGames.length, 9);
  assert.equal(section.pageErrorsTotal, 0);
  for (const entry of section.perGame) {
    assert.equal(entry.measured, false);
    for (const reason of ['nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes']) {
      assert.ok(
        section.missingReasons[entry.gameId].includes(`native:unmeasured:${reason}`),
        `${entry.gameId} 应记录 unmeasured:${reason}`,
      );
    }
  }
  const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(section));
  assert.equal(verdict.formalPass, false);
  assert.equal(gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep).status, 'fail');

  // One crashed arm alongside a complete arm still leaves the game unknown.
  const crashedBridge = makeTraces((list) => {
    const t = list.find((x) => x.gameId === 'flippy-knife' && x.arm === 'bridge-guard');
    Object.assign(t, { steps: [], flowError: 'browser crash', completedArm: false, pageErrors: [] });
  });
  const crashedSection = assertAccepted(buildM2PageErrorSection(crashedBridge));
  assert.equal(crashedSection.perGame.find((e) => e.gameId === 'flippy-knife').measured, false);
  assert.deepEqual(crashedSection.missingGames, ['flippy-knife']);
  assert.equal(crashedSection.allZero, false);
});

test('missing game with an observed pageError keeps the observed count but stays measured=false', () => {
  const traces = makeTraces((list) => {
    const t = list.find((x) => x.gameId === 'brick-breaker' && x.arm === 'native');
    t.pageErrors = ['TypeError: boom'];
    delete t.crashes;
  });
  const section = assertAccepted(buildM2PageErrorSection(traces));
  const entry = section.perGame.find((e) => e.gameId === 'brick-breaker');
  assert.equal(entry.measured, false);
  assert.equal(entry.pageErrors, 1);
  assert.equal(section.pageErrorsTotal, 1);
  assert.deepEqual(section.missingGames, ['brick-breaker']);
  assert.equal(section.allZero, false);
  const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(section));
  assert.equal(verdict.formalPass, false);
  const gate = gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep);
  assert.equal(gate.status, 'fail');
  assert.ok(gate.message.includes('brick-breaker'));
});

// ---------------------------------------------------------------------------
// 9-game completeness & duplicate/arm rules.
// ---------------------------------------------------------------------------

test('9-game completeness: missing game / unknown game / duplicate arm / unknown arm all reject', () => {
  const missingOne = makeTraces().filter((t) => t.gameId !== 'random-dice');
  const r1 = buildM2PageErrorSection(missingOne);
  assertRejected(r1, 'missing-game', 'traces');
  assert.ok(r1.errors.some((e) => e.message.includes('random-dice')));

  const extraGame = makeTraces((list) => {
    list.push(makeTrace('switch-lab', 'native'));
  });
  assertRejected(buildM2PageErrorSection(extraGame), 'unknown-game', `traces[${makeTraces().length}].gameId`);

  const duplicateArm = makeTraces((list) => {
    list.push(makeTrace('boxhead', 'native'));
  });
  assertRejected(buildM2PageErrorSection(duplicateArm), 'duplicate-arm', `traces[${makeTraces().length}].arm`);

  for (const badArm of ['nativeAgain', 'bridge', 'native_again', '']) {
    const traces = makeTraces((list) => {
      list[1] = makeTrace('clash-royale', badArm);
    });
    const result = buildM2PageErrorSection(traces);
    assert.equal(result.ok, false, `非法 arm ${JSON.stringify(badArm)} 必须拒绝`);
    assert.ok(
      result.errors.some((e) => ['unknown-arm', 'invalid-type'].includes(e.code)),
      JSON.stringify(result.errors),
    );
  }

  assertRejected(buildM2PageErrorSection([]), 'missing-game', 'traces');
});

test('arm set: all allowed arms (incl. M343 opt-in-again) are accepted and summed; a single arm per game is enough', () => {
  assert.equal(M2_PAGEERROR_ALLOWED_ARMS.length, 5);
  const traces = [];
  for (const gameId of NINE) {
    for (const arm of M2_PAGEERROR_ALLOWED_ARMS) traces.push(makeTrace(gameId, arm));
  }
  const section = assertAccepted(buildM2PageErrorSection(traces));
  assert.equal(section.perGame.every((e) => e.measured === true), true);
  assert.equal(section.allZero, true);

  // M343 OPTIN_DUAL_ARMS ABBA four-arm set alone is accepted and green when
  // every channel is recorded on every arm.
  const abbaTraces = [];
  for (const gameId of NINE) {
    for (const arm of ['native', 'opt-in', 'opt-in-again', 'native-again']) abbaTraces.push(makeTrace(gameId, arm));
  }
  const abbaSection = assertAccepted(buildM2PageErrorSection(abbaTraces));
  assert.equal(abbaSection.allZero, true);
  assert.equal(abbaSection.perGame.every((e) => e.measured === true), true);

  const singleArm = NINE.map((gameId) => makeTrace(gameId, 'native'));
  const singleSection = assertAccepted(buildM2PageErrorSection(singleArm));
  assert.equal(singleSection.allZero, true);
  assert.equal(singleSection.perGame.every((e) => e.measured === true), true);
});

// M343 raw trace shape (tools/m2/optin-arm.mjs runTrajectoryArm): ABBA arms,
// steps with nested snapshots, extra camelCase metadata, and only the
// pageErrors channel recorded.
function makeM343Traces(mutator) {
  const traces = [];
  for (const gameId of NINE) {
    for (const arm of ['native', 'opt-in', 'opt-in-again', 'native-again']) {
      const isOptIn = arm === 'opt-in' || arm === 'opt-in-again';
      const trace = {
        gameId,
        arm,
        role: isOptIn ? 'opt-in' : 'native',
        steps: [
          { index: 0, name: 'enter-battle', action: 'click', ok: true, snapshot: { screen: 'battle', nodes: 12 } },
          { index: 1, name: 'wait', action: 'waitMs', ok: true, snapshot: { screen: 'battle', nodes: 12 } },
        ],
        pageErrors: [],
        consoleErrors: [],
        flowError: null,
        completedArm: true,
        expectedSteps: 2,
        eventTap: { installed: true, version: 'm2-event-tap/1', order: 4, dropped: 0, events: [{ type: 'click' }] },
        optInReadback: { installed: true, status: 'installed', tierCounts: { l1: 3, l2: 1 }, fallbackEventsByReason: {} },
        optInInstall: { ok: true, installStatus: 'installed' },
        optInStats: isOptIn ? { tierCounts: { l1: 3, l2: 1 }, fallbackEventsByReason: {}, stats: { draws: 2 } } : null,
        optInArmOk: isOptIn,
        installStatus: isOptIn ? 'installed' : 'not-applicable',
        installError: null,
      };
      if (typeof mutator === 'function') mutator(trace, gameId, arm);
      traces.push(trace);
    }
  }
  return traces;
}

test('M343 compatibility: 9×4 opt-in dual-run array + m2-optin-dual-run-raw/1 envelope accepted; missing channels stay unknown', () => {
  const traces = makeM343Traces();
  const arraySection = assertAccepted(buildM2PageErrorSection(traces));
  assert.equal(arraySection.perGame.length, 9);
  assert.equal(arraySection.allZero, false, 'M343 原始 trace 缺四通道，绝不得判绿');
  assert.equal(arraySection.missingGames.length, 9);
  assert.equal(arraySection.pageErrorsTotal, 0);
  for (const entry of arraySection.perGame) {
    assert.equal(entry.measured, false);
    for (const reason of ['nonFavicon404', 'unhandledRejections', 'whiteScreens', 'crashes']) {
      for (const arm of ['native', 'opt-in', 'opt-in-again', 'native-again']) {
        assert.ok(
          arraySection.missingReasons[entry.gameId].includes(`${arm}:unmeasured:${reason}`),
          `${entry.gameId} 应记录 ${arm}:unmeasured:${reason}，实际 ${JSON.stringify(arraySection.missingReasons[entry.gameId])}`,
        );
      }
    }
  }
  const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(arraySection));
  assert.equal(verdict.formalPass, false);
  assert.equal(gateById(verdict, M2_FORMAL_GATE_IDS.pageErrorsSweep).status, 'fail');

  // M343 raw envelope as written by tools/m2/local-dual-run.mjs writeLocalDualOutputs.
  const envelope = {
    schemaVersion: M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
    mission: 'M343',
    traces,
  };
  const envelopeSection = assertAccepted(buildM2PageErrorSection(envelope));
  assert.deepEqual(envelopeSection, arraySection);
  // Traces-only envelope (no schemaVersion) also accepted.
  assert.deepEqual(assertAccepted(buildM2PageErrorSection({ traces })), arraySection);

  // Four-arm M343 set with the remaining four channels recorded is complete.
  const addChannels = (trace) => {
    trace.http404s = [];
    trace.unhandledRejections = [];
    trace.whiteScreens = false;
    trace.crashes = false;
  };
  const complete = makeM343Traces(addChannels);
  const completeSection = assertAccepted(buildM2PageErrorSection({
    schemaVersion: M2_PAGEERROR_OPTIN_DUAL_RUN_RAW_SCHEMA_VERSION,
    mission: 'M343',
    traces: complete,
  }));
  assert.equal(completeSection.allZero, true);
  assert.deepEqual(completeSection.missingGames, []);
  assert.equal(completeSection.perGame.every((entry) => entry.measured === true), true);
  const greenVerdict = evaluateM2FormalGateReport(makeReportWithPageErrors(completeSection));
  assert.equal(greenVerdict.formalPass, true, JSON.stringify(greenVerdict.rejectedReasons));

  // opt-in-again is aggregated like any other arm: a pageerror on it counts.
  const withOptInAgainError = makeM343Traces((trace, gameId, arm) => {
    addChannels(trace);
    if (gameId === 'clash-royale' && arm === 'opt-in-again') trace.pageErrors = [{ message: 'opt-in bundle boom' }];
  });
  const errSection = assertAccepted(buildM2PageErrorSection(withOptInAgainError));
  const clashEntry = errSection.perGame.find((entry) => entry.gameId === 'clash-royale');
  assert.equal(clashEntry.measured, true);
  assert.equal(clashEntry.pageErrors, 1);
  assert.equal(errSection.pageErrorsTotal, 1);
  assert.equal(errSection.allZero, false);
  assert.deepEqual(errSection.missingGames, []);
  const errVerdict = evaluateM2FormalGateReport(makeReportWithPageErrors(errSection));
  assert.equal(errVerdict.formalPass, false);
  assert.equal(gateById(errVerdict, M2_FORMAL_GATE_IDS.pageErrorsSweep).reason, 'nonzero');

  // Arm aliases are not normalized here: only exact canonical names accepted.
  for (const alias of ['optin-again', 'opt_in_again', 'optin_again', 'audit']) {
    const aliased = makeTraces((list) => { list[1] = makeTrace('clash-royale', alias); });
    const result = buildM2PageErrorSection(aliased);
    assert.equal(result.ok, false, `arm alias ${alias} 不得被接受`);
    assert.ok(result.errors.some((e) => e.code === 'unknown-arm'), JSON.stringify(result.errors));
  }

  // M343 derived report and unknown raw versions remain rejected.
  assertRejected(
    buildM2PageErrorSection({ schemaVersion: 'm2-dom-p0-optin/1', mission: 'M343', gameResults: [] }),
    'unsupported-schema-version',
    '$.schemaVersion',
  );
  assertRejected(
    buildM2PageErrorSection({ schemaVersion: 'm2-optin-dual-run-raw/2', traces }),
    'unsupported-schema-version',
    '$.schemaVersion',
  );
});

// ---------------------------------------------------------------------------
// Malformed / hostile input rejection surface.
// ---------------------------------------------------------------------------

test('malformed envelope: invalid types, missing traces, unsupported schemaVersion (dual-run report rejected)', () => {
  for (const bad of [null, undefined, 0, 42, 'traces', true, Symbol('x')]) {
    assertRejected(buildM2PageErrorSection(bad), 'invalid-input', '$');
  }
  assertRejected(buildM2PageErrorSection({}), 'missing-field', '$.traces');
  assertRejected(buildM2PageErrorSection({ traces: 'not-array' }), 'invalid-type', 'traces');
  assertRejected(buildM2PageErrorSection({ traces: null }), 'invalid-type', 'traces');
  assertRejected(buildM2PageErrorSection('x'), 'invalid-input');

  // M310 dual-run report shape is not raw traces input.
  const dualReport = {
    schemaVersion: 'm2-dom-p0/1',
    gameResults: NINE.map((gameId) => ({
      gameId,
      pageErrors: { native: 0, nativeAgain: 0, bridge: 0 },
      summaries: { native: { steps: 1 }, nativeAgain: { steps: 1 }, bridge: { steps: 1 } },
      flowErrors: { native: null, nativeAgain: null, bridge: null },
    })),
    pageErrorSummary: { allZero: true, perGame: [] },
  };
  const dualResult = buildM2PageErrorSection(dualReport);
  assertRejected(dualResult, 'unsupported-schema-version', '$.schemaVersion');
  assert.ok(dualResult.errors[0].message.includes('m2-dom-p0/1'));

  // Other schemaVersion shapes rejected.
  assertRejected(buildM2PageErrorSection({ schemaVersion: 'm2-pageerror-sweep/2', traces: makeTraces() }), 'unsupported-schema-version', '$.schemaVersion');
  assertRejected(buildM2PageErrorSection({ schemaVersion: 1, traces: makeTraces() }), 'unsupported-schema-version', '$.schemaVersion');
  // M343 derived report shapes are rejected too (only raw traces are input).
  assertRejected(buildM2PageErrorSection({ schemaVersion: 'm2-dom-p0-optin/1', traces: makeTraces() }), 'unsupported-schema-version', '$.schemaVersion');
  assertRejected(buildM2PageErrorSection({ schemaVersion: 'm2-optin-dual-run-raw/2', traces: makeTraces() }), 'unsupported-schema-version', '$.schemaVersion');
  // Raw.json metadata keys (camelCase) are tolerated alongside traces.
  const rawEnvelope = { startedAt: '2026-12-26T00:00:00Z', finishedAt: '2026-12-26T00:01:00Z', environment: { host: 'x' }, traces: makeTraces() };
  assertAccepted(buildM2PageErrorSection(rawEnvelope));
});

test('malformed traces: missing/invalid fields, steps, flags, getters reject with structured errors', () => {
  const base = () => makeTraces();

  const mutateFirst = (mutator) => {
    const list = base();
    mutator(list[0], list);
    return buildM2PageErrorSection(list);
  };

  assertRejected(mutateFirst((t) => { delete t.gameId; }), 'missing-field', 'traces[0].gameId');
  assertRejected(mutateFirst((t) => { t.gameId = ''; }), 'invalid-type', 'traces[0].gameId');
  assertRejected(mutateFirst((t) => { t.gameId = 5; }), 'invalid-type', 'traces[0].gameId');
  assertRejected(mutateFirst((t) => { delete t.arm; }), 'missing-field', 'traces[0].arm');
  assertRejected(mutateFirst((t) => { t.arm = 7; }), 'invalid-type', 'traces[0].arm');
  assertRejected(mutateFirst((t) => { t.steps = 'steps'; }), 'invalid-type', 'traces[0].steps');
  assertRejected(mutateFirst((t) => { t.steps = [null]; }), 'invalid-type', 'traces[0].steps[0]');
  assertRejected(mutateFirst((t) => { t.steps = [{}]; }), 'invalid-type', 'traces[0].steps[0].ok');
  assertRejected(mutateFirst((t) => { t.steps = [{ ok: 'true' }]; }), 'invalid-type', 'traces[0].steps[0].ok');
  assertRejected(mutateFirst((t) => { t.flowError = { message: 'x' }; }), 'invalid-type', 'traces[0].flowError');
  assertRejected(mutateFirst((t) => { t.completedArm = 'true'; }), 'invalid-type', 'traces[0].completedArm');
  assertRejected(mutateFirst((t) => { t.expectedSteps = -1; }), 'invalid-value', 'traces[0].expectedSteps');
  assertRejected(mutateFirst((t) => { t.expectedSteps = 1.5; }), 'invalid-value', 'traces[0].expectedSteps');
  assertRejected(mutateFirst((t) => { t.expectedSteps = NaN; }), 'invalid-value', 'traces[0].expectedSteps');
  assertRejected(mutateFirst((t) => { t.expectedSteps = '1'; }), 'invalid-value', 'traces[0].expectedSteps');
  assertRejected(mutateFirst((t) => { t.pageErrors = 'boom'; }), 'invalid-type', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = true; }), 'invalid-type', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = null; }), 'invalid-type', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = NaN; }), 'invalid-value', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = Infinity; }), 'invalid-value', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = -1; }), 'invalid-value', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = 1.5; }), 'invalid-value', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = '1'; }), 'invalid-type', 'traces[0].pageErrors');
  assertRejected(mutateFirst((t) => { t.pageErrors = [null]; }), 'invalid-type', 'traces[0].pageErrors[0]');
  assertRejected(mutateFirst((t) => { t.pageErrors = ['']; }), 'invalid-value', 'traces[0].pageErrors[0]');
  assertRejected(mutateFirst((t) => { t.pageErrors = [{}]; }), 'invalid-value', 'traces[0].pageErrors[0]');
  assertRejected(mutateFirst((t) => { t.pageErrors = [[1]]; }), 'invalid-type', 'traces[0].pageErrors[0]');
  assertRejected(mutateFirst((t) => { t.unhandledRejections = NaN; }), 'invalid-value', 'traces[0].unhandledRejections');
  assertRejected(mutateFirst((t) => { t.whiteScreens = 'no'; }), 'invalid-type', 'traces[0].whiteScreens');
  assertRejected(mutateFirst((t) => { t.whiteScreens = [undefined]; }), 'invalid-value', 'traces[0].whiteScreens[0]');
  assertRejected(mutateFirst((t) => { t.crashes = -0.5; }), 'invalid-value', 'traces[0].crashes');
  assertRejected(mutateFirst((t) => { t.crashes = Infinity; }), 'invalid-value', 'traces[0].crashes');
  assertRejected(mutateFirst((t) => { delete t.pageErrors; t.unhandledRejections = { count: 0 }; }), 'invalid-type', 'traces[0].unhandledRejections');

  // Non-object traces.
  const nonObject = makeTraces();
  nonObject[0] = 'trace';
  assertRejected(buildM2PageErrorSection(nonObject), 'invalid-type', 'traces[0]');
  const nullTrace = makeTraces();
  nullTrace[0] = null;
  assertRejected(buildM2PageErrorSection(nullTrace), 'invalid-type', 'traces[0]');

  // Sparse array hole in channels.
  const sparse = makeTraces();
  sparse[0].pageErrors = new Array(1);
  assertRejected(buildM2PageErrorSection(sparse), 'invalid-value', 'traces[0].pageErrors[0]');
});

test('malformed: throwing getters / proxy traps on consumed fields reject unreadable-field (no crash)', () => {
  const throwing = () => { throw new Error('boom'); };

  const envelopeGetter = { traces: makeTraces() };
  Object.defineProperty(envelopeGetter, 'traces', { enumerable: true, get: throwing });
  assertRejected(buildM2PageErrorSection(envelopeGetter), 'unreadable-field', '$.traces');

  const makeWithGetter = (apply) => {
    const list = makeTraces();
    apply(list[0]);
    return buildM2PageErrorSection(list);
  };

  assertRejected(makeWithGetter((t) => Object.defineProperty(t, 'gameId', { enumerable: true, get: throwing })), 'unreadable-field', 'traces[0].gameId');
  assertRejected(makeWithGetter((t) => Object.defineProperty(t, 'steps', { enumerable: true, get: throwing })), 'unreadable-field', 'traces[0].steps');
  assertRejected(makeWithGetter((t) => Object.defineProperty(t, 'pageErrors', { enumerable: true, get: throwing })), 'unreadable-field', 'traces[0].pageErrors');
  assertRejected(makeWithGetter((t) => Object.defineProperty(t, 'flowError', { enumerable: true, get: throwing })), 'unreadable-field', 'traces[0].flowError');
  assertRejected(makeWithGetter((t) => {
    t.http404s = [{ url: '/x.png' }];
    Object.defineProperty(t.http404s[0], 'url', { enumerable: true, get: throwing });
  }), 'unreadable-field', 'traces[0].http404s[0].url');
  assertRejected(makeWithGetter((t) => {
    Object.defineProperty(t.steps[0], 'ok', { enumerable: true, get: throwing });
  }), 'unreadable-field', 'traces[0].steps[0].ok');

  // Throwing array index getter.
  const list = makeTraces();
  const hostile = ['x'];
  Object.defineProperty(hostile, '0', { enumerable: true, get: throwing });
  list[0].pageErrors = hostile;
  assertRejected(buildM2PageErrorSection(list), 'unreadable-field', 'traces[0].pageErrors[0]');

  // Throwing ownKeys trap (Proxy) at trace level.
  const proxyList = makeTraces();
  proxyList[0] = new Proxy(makeTrace('clash-royale', 'native'), {
    ownKeys() { throw new Error('ownKeys trap'); },
  });
  assertRejected(buildM2PageErrorSection(proxyList), 'unreadable-field', 'traces[0]');

  // Ignored fields are never read: a throwing getter on an ignored key does not matter.
  const ignoredGetter = makeTraces();
  Object.defineProperty(ignoredGetter[0], 'consoleErrors', { enumerable: true, get: throwing });
  assertAccepted(buildM2PageErrorSection(ignoredGetter));
});

test('malformed: snake_case keys, __proto__ own keys, prototype inheritance rejected; Object.create(null) accepted', () => {
  // snake_case on envelope / trace / http404s record.
  assertRejected(buildM2PageErrorSection({ trace_list: makeTraces() }), 'snake-case-key', '$.trace_list');
  assertRejected(buildM2PageErrorSection({ traces: makeTraces(), schema_version: 'x' }), 'snake-case-key', '$.schema_version');

  const snakeTrace = makeTraces();
  snakeTrace[0].game_id = 'clash-royale';
  const r1 = buildM2PageErrorSection(snakeTrace);
  assertRejected(r1, 'snake-case-key', 'traces[0].game_id');

  const snakeChannelTrace = makeTraces();
  delete snakeChannelTrace[0].http404s;
  snakeChannelTrace[0].http_404s = [];
  assertRejected(buildM2PageErrorSection(snakeChannelTrace), 'snake-case-key', 'traces[0].http_404s');

  const snakeRecord = makeTraces();
  snakeRecord[0].http404s = [{ resource_url: '/a.png' }];
  assertRejected(buildM2PageErrorSection(snakeRecord), 'snake-case-key', 'traces[0].http404s[0].resource_url');

  // Snake_case key alongside valid fields is rejected (never silently ignored).
  const snakeExtra = makeTraces();
  snakeExtra[0].non_favicon_404 = 1;
  assertRejected(buildM2PageErrorSection(snakeExtra), 'snake-case-key', 'traces[0].non_favicon_404');

  // __proto__ own key (JSON.parse keeps it own) is rejected and cannot pollute.
  const protoTrace = JSON.parse('{"__proto__":{"polluted":true},"gameId":"clash-royale","arm":"native","steps":[{"ok":true}],"pageErrors":[],"http404s":[],"unhandledRejections":[],"whiteScreens":[],"crashes":[]}');
  const protoList = makeTraces();
  protoList[0] = protoTrace;
  assertRejected(buildM2PageErrorSection(protoList), 'forbidden-key', 'traces[0].__proto__');
  assert.equal({}.polluted, undefined, '不得污染 Object.prototype');

  // Prototype-inherited / class-instance objects rejected.
  const baseTrace = makeTrace('clash-royale', 'native');
  const inherited = Object.create(baseTrace);
  const protoList2 = makeTraces();
  protoList2[0] = inherited;
  assertRejected(buildM2PageErrorSection(protoList2), 'invalid-type', 'traces[0]');

  class TraceClass {}
  const classInstance = Object.assign(new TraceClass(), makeTrace('clash-royale', 'native'));
  const classList = makeTraces();
  classList[0] = classInstance;
  assertRejected(buildM2PageErrorSection(classList), 'invalid-type', 'traces[0]');

  // An object whose prototype chain carries gameId is rejected outright
  // (custom prototype -> not a plain object), so inherited fields are never
  // read as own evidence.
  const inheritedField = Object.assign(Object.create({ gameId: 'clash-royale' }), {
    arm: 'native',
    steps: [{ ok: true }],
    pageErrors: [],
    http404s: [],
    unhandledRejections: [],
    whiteScreens: [],
    crashes: [],
  });
  const inheritedFieldList = makeTraces();
  inheritedFieldList[0] = inheritedField;
  assertRejected(buildM2PageErrorSection(inheritedFieldList), 'invalid-type', 'traces[0]');

  // Plain object without its own gameId -> missing-field (never inherited lookup).
  const noGameId = makeTraces();
  delete noGameId[0].gameId;
  assertRejected(buildM2PageErrorSection(noGameId), 'missing-field', 'traces[0].gameId');

  // Object.create(null) input trees are accepted when every field is own.
  const nullProtoTraces = toNullProto(makeTraces());
  const nullSection = assertAccepted(buildM2PageErrorSection(nullProtoTraces));
  assert.equal(nullSection.allZero, true);
  const nullProtoEnvelope = toNullProto({
    schemaVersion: M2_PAGEERROR_SWEEP_SCHEMA_VERSION,
    traces: makeTraces(),
  });
  assert.equal(assertAccepted(buildM2PageErrorSection(nullProtoEnvelope)).allZero, true);
});

// ---------------------------------------------------------------------------
// Immutability / freeze / input copy.
// ---------------------------------------------------------------------------

test('result & section are deep-frozen fresh copies; caller input is never mutated', () => {
  const traces = makeTraces((list) => {
    list[0].pageErrors = [{ message: 'x' }];
  });
  const snapshot = cloneJson(traces);
  const result = buildM2PageErrorSection(traces);
  assertAccepted(result);
  assert.deepEqual(traces, snapshot, '输入不得被修改');
  assertDeepFrozen(result);
  assertDeepFrozen(result.section);
  assertDeepFrozen(result.errors);
  assertDeepFrozen(result.warnings);

  // Mutating the input afterwards must not leak into the returned section.
  traces[0].pageErrors.push({ message: 'later' });
  assert.equal(result.section.pageErrorsTotal, 1);

  // Mutation attempts on frozen output throw in strict mode.
  assert.throws(() => { result.section.perGame[0].pageErrors = 99; }, TypeError);
  assert.throws(() => { result.section.perGame.push({}); }, TypeError);
  assert.throws(() => { result.ok = false; }, TypeError);
  assert.throws(() => { result.section.missingGames.push('boxhead'); }, TypeError);

  // Rejected results are deep-frozen too.
  const bad = buildM2PageErrorSection(null);
  assertRejected(bad, 'invalid-input', '$');
  assertDeepFrozen(bad);
  assert.throws(() => { bad.errors.push({}); }, TypeError);
});

// ---------------------------------------------------------------------------
// Mutation table: every defect must flip the verdict (teeth).
// ---------------------------------------------------------------------------

test('mutation table: defects on a valid 9-game sweep never stay green', () => {
  const cases = [
    ['pageErrors event', (l) => { l[0].pageErrors = [{ message: 'boom' }]; }, 'nonzero'],
    ['non-favicon 404', (l) => { l[0].http404s = ['/x/a.png']; }, 'nonzero'],
    ['unhandled rejection int', (l) => { l[0].unhandledRejections = 1; }, 'nonzero'],
    ['white screen bool', (l) => { l[0].whiteScreens = true; }, 'nonzero'],
    ['crash event', (l) => { l[0].crashes = [{ reason: 'crash' }]; }, 'nonzero'],
    ['http404s channel dropped', (l) => { delete l[0].http404s; }, 'missing'],
    ['pageErrors channel dropped', (l) => { delete l[0].pageErrors; }, 'missing'],
    ['unhandledRejections channel dropped', (l) => { delete l[0].unhandledRejections; }, 'missing'],
    ['whiteScreens channel dropped', (l) => { delete l[0].whiteScreens; }, 'missing'],
    ['crashes channel dropped', (l) => { delete l[0].crashes; }, 'missing'],
    ['steps emptied', (l) => { l[0].steps = []; l[0].expectedSteps = 0; }, 'missing'],
    ['step failed', (l) => { l[0].steps = [{ ok: false }]; }, 'missing'],
    ['flowError set', (l) => { l[0].flowError = 'boom'; }, 'missing'],
    ['completedArm false', (l) => { l[0].completedArm = false; }, 'missing'],
    ['expectedSteps mismatch', (l) => { l[0].expectedSteps = 5; }, 'missing'],
    ['ref favicon only no longer hides real 404', (l) => { l[0].http404s = [{ url: '/favicon.ico' }, { url: '/game.css' }]; }, 'nonzero'],
    ['favicon-other.js 404 counts', (l) => { l[0].http404s = [{ url: '/boxhead/favicon-other.js' }]; }, 'nonzero'],
    ['favicon-maker path 404 counts', (l) => { l[0].http404s = [{ url: '/boxhead/favicon-maker/game.js' }]; }, 'nonzero'],
    ['favicon.ico.bak 404 counts', (l) => { l[0].http404s = [{ url: '/boxhead/favicon.ico.bak' }]; }, 'nonzero'],
    ['favicon.ico2 404 counts', (l) => { l[0].http404s = [{ url: '/boxhead/favicon.ico2' }]; }, 'nonzero'],
    ['opt-in-again arm pageerror', (l) => { l.push(makeTrace('boxhead', 'opt-in-again', { pageErrors: [{ message: 'boom' }] })); }, 'nonzero'],
  ];
  for (const [label, mutate, kind] of cases) {
    const traces = makeTraces(mutate);
    const result = buildM2PageErrorSection(traces);
    const section = assertAccepted(result);
    assert.equal(section.allZero, false, `${label}: allZero 必须为 false`);
    if (kind === 'nonzero') {
      assert.deepEqual(section.missingGames, [], `${label}: 应为 measured 非零而非 missing`);
      assert.equal(section.perGame.every((e) => e.measured === true), true, `${label}`);
    } else {
      assert.equal(section.perGame.some((e) => e.measured === false), true, `${label}: 应标记 measured=false`);
      assert.equal(section.missingGames.length > 0, true, `${label}`);
    }
    const verdict = evaluateM2FormalGateReport(makeReportWithPageErrors(section));
    assert.equal(verdict.formalPass, false, `${label}: M2 门不得绿`);
    assert.ok(rejectionCodes(verdict).includes('page-errors-not-green'), `${label}: ${JSON.stringify(rejectionCodes(verdict))}`);
  }
});
