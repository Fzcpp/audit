// Synthetic M1 formal gate report fixtures for the dry evaluator tests.
// Every number below is fabricated to exercise schema/gate logic. They are NOT
// measured evidence and must never be published as an M1 formal window result.

import {
  M1_FORMAL_SCHEMA_VERSION,
  M1_FORMAL_REPORT_KIND,
} from '../../tools/m1/formal-gate-schema.mjs';

export function makeValidOuterMeta(overrides = {}) {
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
    ...overrides,
  };
}

export function makeGoodReport() {
  return {
    schemaVersion: M1_FORMAL_SCHEMA_VERSION,
    kind: M1_FORMAL_REPORT_KIND,
    milestone: 'M1',
    generatedAt: '2026-12-25T00:00:00.000Z',
    windowValid: true,
    exclusiveWindow: true,
    outerMeta: makeValidOuterMeta(),
    environment: {
      chrome: { version: '159.0.8154.113', headless: true },
      gpu: {
        vendor: 'Google Inc. (AMD)',
        unmaskedVendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
      },
      viewport: { width: 390, height: 844 },
      dprs: [1, 2],
    },
    evidenceLayers: {
      measured: ['synthetic test fixture only (not real evidence)'],
      estimatedOrInference: [],
      unverified: ['synthetic fixture only; no real browser window claims'],
    },
    disclosure: {
      tierCounts: { slotPatch: 120, componentLocal: 8, domFallback: 0, pinnedL3: 0 },
      dprReadback: {
        1: { devicePixelRatio: 1, renderScale: 1 },
        2: { devicePixelRatio: 2, renderScale: 2 },
      },
      golden: { provenance: 'official-chrome', goldenKind: 'official-golden' },
      glCounting: {
        source: 'wrapped-context',
        threeExcluded: true,
        method: 'uiPassDepth scope around drawArrays/drawArraysInstanced; Three draws recorded in otherDrawCalls',
      },
    },
    coldMount: {
      frameMs: { max: 18.25, samples: [16.2, 17.1, 18.25, 15.5] },
      rowT: 23.4,
      wallToSettled: 45.6,
      syncMs: 5.1,
    },
    hudL1: {
      kernelStep: 0,
      measureText: 0,
      slotJsMs: { median: 0.012, max: 0.031, samples: [0.008, 0.01, 0.012, 0.015, 0.031] },
    },
    box: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0 },
    vsChrome: { paint: 0.001, blob: 0, inkMass: 0.05, ink: 0.1 },
    irVsOld: { deltaGt4: 0, maxDelta: 1 },
    glDraw: {
      battleNoBackdrop: 12,
      battleTwoBackdrops: 60,
      scrollPrebakedBackdrop: 20,
      scrollLiveBackdrop: 48,
    },
    scroll: {
      liveBackdrop: { drawMsMean: 1.4 },
      prebakedBackdrop: { drawMsMean: 0.8 },
      gpuMs: 1.1,
      frameIntervalP95: 20.1,
    },
  };
}

export function cloneReport(mutator) {
  const report = structuredClone(makeGoodReport());
  if (typeof mutator === 'function') mutator(report);
  return report;
}

export const GOOD_BUNDLE_SCHEMA_VERSION = 'audit-m1-measurement-bundle/1';

export function makeValidMeasurementBundle() {
  const r = makeGoodReport();
  return {
    schemaVersion: GOOD_BUNDLE_SCHEMA_VERSION,
    generatedAt: r.generatedAt,
    environment: structuredClone(r.environment),
    evidenceLayers: structuredClone(r.evidenceLayers),
    disclosure: structuredClone(r.disclosure),
    coldMount: structuredClone(r.coldMount),
    hudL1: structuredClone(r.hudL1),
    box: structuredClone(r.box),
    vsChrome: structuredClone(r.vsChrome),
    irVsOld: structuredClone(r.irVsOld),
    glDraw: structuredClone(r.glDraw),
    scroll: structuredClone(r.scroll),
  };
}

export function cloneBundle(mutator) {
  const bundle = structuredClone(makeValidMeasurementBundle());
  if (typeof mutator === 'function') mutator(bundle);
  return bundle;
}

export function makeFormalEnvManifest(mutator) {
  const manifest = {
    os: { platform: 'win32', arch: 'x64' },
    chrome: { version: '159.0.8154.113', headless: true },
    gpu: {
      vendor: 'Google Inc. (AMD)',
      unmaskedVendor: 'Google Inc. (AMD)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    viewport: { width: 390, height: 844 },
    dprs: [1, 2],
    fonts: [
      { fontKey: 'noto-regular', family: 'Noto Sans SC', weight: 400 },
      { fontKey: 'noto-bold', family: 'Noto Sans SC', weight: 700 },
    ],
  };
  if (typeof mutator === 'function') mutator(manifest);
  return manifest;
}

export function makeLinuxReferenceEnvManifest(mutator) {
  const manifest = {
    os: { platform: 'linux', arch: 'x64' },
    chrome: { version: '140.0.7339.16', headless: true },
    gpu: {
      vendor: 'Google Inc. (Google)',
      unmaskedVendor: 'Google Inc. (Google)',
      renderer: 'WebKit WebGL',
      unmaskedRenderer: 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero) (0x0000C0DE)), SwiftShader driver)',
    },
    viewport: { width: 390, height: 844 },
    dprs: [1, 2],
    fonts: [{ fontKey: 'noto-regular', family: 'Noto Sans CJK SC', weight: 400 }],
  };
  if (typeof mutator === 'function') mutator(manifest);
  return manifest;
}

export function makeVisualEvidenceInput(mutator) {
  const input = {
    manifest: makeFormalEnvManifest(),
    box: {
      source: 'chrome-dom-boxes',
      environment: makeFormalEnvManifest(),
      perDpr: {
        1: { maxBoxDelta: 0.12, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
        2: { maxBoxDelta: 0.31, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
      },
    },
    vsChrome: {
      goldenProvenance: 'official-chrome',
      goldenKind: 'official-golden',
      goldenEnvironment: makeFormalEnvManifest(),
      perDpr: {
        1: { paint: 0.001, blob: 2, ink: 0.32, inkMass: 0.024, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
        2: { paint: 0.002, blob: 5, ink: 0.41, inkMass: 0.06, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
      },
    },
    irVsOld: {
      arm: 'old-pipeline',
      settled: true,
      environment: makeFormalEnvManifest(),
      perDpr: {
        1: { deltaGt4: 0, maxDelta: 1 },
        2: { deltaGt4: 0, maxDelta: 2 },
      },
    },
  };
  if (typeof mutator === 'function') mutator(input);
  return input;
}

export function getPath(obj, dottedPath) {
  let cur = obj;
  for (const part of dottedPath.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function setPath(obj, dottedPath, value) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (cur[part] === null || typeof cur[part] !== 'object') cur[part] = {};
    cur = cur[part];
  }
  cur[parts[parts.length - 1]] = value;
  return obj;
}

export function deletePath(obj, dottedPath) {
  const parts = dottedPath.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const part = parts[i];
    if (cur === null || typeof cur !== 'object' || !Object.prototype.hasOwnProperty.call(cur, part)) return obj;
    cur = cur[part];
  }
  if (cur !== null && typeof cur === 'object') delete cur[parts[parts.length - 1]];
  return obj;
}

export function slotJsStats(median, max) {
  return { median, max, samples: [median, median, max] };
}

export function peakStats(max, samples) {
  return { max, samples: samples ?? [max] };
}

export function deepFreeze(value) {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}
