// Shared synthetic fixtures for the M421 test files. Every value here is
// SYNTHETIC (no real browser/lock/reports evidence) and lives in os.tmpdir().

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildM1FormalEnvManifest } from '../../tools/m1/formal-env-manifest-builder.mjs';
import { createM1FormalWindowDrivers } from '../../tools/m1/formal-window-drivers.mjs';
import { M1_WINDOW_DRIVER_NAMES } from '../../tools/m1/formal-window-orchestrator.mjs';

export const SYNTHETIC_DISCLAIMER = 'synthetic fixture only (not real measured evidence)';
export const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
export const SYNTHETIC_CORPUS_HASH = 'a'.repeat(64);
export const SYNTHETIC_GOLDEN_SOURCE = 'synthetic official golden corpus fixture (m421 non-measured)';

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function makeEnvFacts(overrides = {}) {
  return {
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
    ...overrides,
  };
}

export function makeEnvManifest(mutator) {
  const facts = makeEnvFacts();
  if (typeof mutator === 'function') mutator(facts);
  const built = buildM1FormalEnvManifest(facts);
  assert.equal(built.ok, true, `fixture env manifest must build: ${JSON.stringify(built.errors)}`);
  return built.manifest;
}

export function makeOutcomeFacts(overrides = {}) {
  return {
    exitCode: 0,
    pageErrorsTotal: 0,
    contextsOpenAtEnd: 0,
    openContextsAfterClose: 0,
    contextTrackingValid: true,
    functionalPass: true,
    sampleCounts: {
      'cold-deck': 16,
      'cold-battle': 16,
      'steady-deck': 32,
      'steady-battle': 32,
    },
    loadSamples: [12.5, 14],
    browserRootPid: 4321,
    ...overrides,
  };
}

export function makeRunnerDeps(envManifest = makeEnvManifest()) {
  const vsPerDpr = {
    1: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
    2: { paint: 0.001, blob: 0, ink: 0.1, inkMass: 0.05, textRectsCount: 5, evaluatedInkMassBands: 3, textMismatches: 0 },
  };
  return {
    prepare: {
      manifest: cloneJson(envManifest),
      environment: cloneJson(envManifest),
      evidenceLayers: {
        measured: [SYNTHETIC_DISCLAIMER],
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
          method: 'synthetic fixture: uiPassDepth scope around drawArrays/drawArraysInstanced',
        },
      },
    },
    coldMount: {
      section: {
        frameMs: { max: 18.25, samples: [16.2, 17.1, 18.25] },
        rowT: 23.4,
        wallToSettled: 45.6,
        syncMs: 5.1,
      },
    },
    hudL1: {
      section: {
        kernelStep: 0,
        measureText: 0,
        slotJsMs: { median: 0.012, max: 0.031, samples: [0.008, 0.01, 0.012, 0.015, 0.031] },
      },
    },
    box: {
      arm: {
        source: 'chrome-dom-boxes',
        environment: cloneJson(envManifest),
        perDpr: {
          1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
          2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
        },
      },
    },
    vsChrome: {
      officialGolden: {
        manifest: {
          schemaVersion: 'audit-m1-official-golden-corpus/1',
          kind: 'audit-m1-official-golden-corpus',
          goldenKind: 'official-golden',
          goldenProvenance: 'official-chrome',
          goldenSource: SYNTHETIC_GOLDEN_SOURCE,
          corpusHash: SYNTHETIC_CORPUS_HASH,
        },
        environment: cloneJson(envManifest),
        perDprMetrics: cloneJson(vsPerDpr),
      },
    },
    irVsOld: {
      arm: {
        arm: 'old-pipeline',
        settled: true,
        environment: cloneJson(envManifest),
        perDpr: {
          1: { deltaGt4: 0, maxDelta: 1 },
          2: { deltaGt4: 0, maxDelta: 1 },
        },
      },
    },
    glDraw: {
      section: {
        battleNoBackdrop: 12,
        battleTwoBackdrops: 60,
        scrollPrebakedBackdrop: 20,
        scrollLiveBackdrop: 48,
        counting: {
          source: 'm1-gl-counter-init wrapped-context synthetic fixture',
          method: 'uiPassDepth scope around drawArrays/drawArraysInstanced; Three draws excluded',
          threeExcluded: true,
        },
      },
    },
    scroll: {
      section: {
        liveBackdrop: { drawMsMean: 1.4 },
        prebakedBackdrop: { drawMsMean: 0.8 },
        gpuMs: 1.1,
        frameIntervalP95: 20.1,
      },
    },
  };
}

export function makeTempTeam(t, prefix = 'm421-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const teamDir = path.join(root, 'team');
  const slotsDir = path.join(teamDir, 'slots');
  fs.mkdirSync(slotsDir, { recursive: true });
  const lockPath = path.join(teamDir, 'chrome.lock');
  t.after(() => {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return { root, teamDir, slotsDir, lockPath };
}

export function makeVirtualClock(start = 1_700_000_000_000) {
  let current = start;
  const sleeps = [];
  return {
    now: () => current,
    sleep: async (ms) => {
      sleeps.push(ms);
      current += ms;
    },
    advance: (ms) => { current += ms; },
    sleeps,
  };
}

export function makeSpyFs() {
  const calls = {
    existsSync: 0,
    openSync: [],
    writeFileSync: [],
    writeSync: 0,
    renameSync: [],
    unlinkSync: 0,
    rmSync: 0,
  };
  const base = {
    existsSync: (...args) => {
      calls.existsSync += 1;
      return fs.existsSync(...args);
    },
    readFileSync: (...args) => fs.readFileSync(...args),
    openSync: (target, flags, ...rest) => {
      calls.openSync.push({ path: target, flags });
      return fs.openSync(target, flags, ...rest);
    },
    writeFileSync: (target, data, ...rest) => {
      calls.writeFileSync.push({ target: typeof target === 'number' ? 'fd' : String(target) });
      return fs.writeFileSync(target, data, ...rest);
    },
    writeSync: (...args) => {
      calls.writeSync += 1;
      return fs.writeSync(...args);
    },
    closeSync: (...args) => fs.closeSync(...args),
    renameSync: (from, to) => {
      calls.renameSync.push([from, to]);
      return fs.renameSync(from, to);
    },
    readdirSync: (...args) => fs.readdirSync(...args),
    unlinkSync: () => {
      calls.unlinkSync += 1;
      throw new Error('M421 launcher/lock driver must never call unlinkSync');
    },
    rmSync: () => {
      calls.rmSync += 1;
      throw new Error('M421 launcher/lock driver must never call rmSync');
    },
  };
  return { fs: base, calls };
}

export function releasedLockFiles(teamDir) {
  return fs.readdirSync(teamDir).filter((name) => name.startsWith('chrome.lock.released-'));
}

export function makeTrackedDrivers(deps) {
  const base = createM1FormalWindowDrivers(deps);
  const calls = [];
  const drivers = {};
  for (const name of M1_WINDOW_DRIVER_NAMES) {
    drivers[name] = async (ctx) => {
      calls.push({
        name,
        phaseId: ctx && ctx.phaseId !== undefined ? ctx.phaseId : null,
        inWindow: ctx && ctx.inWindow !== undefined ? ctx.inWindow : null,
        frozen: Object.isFrozen(ctx),
      });
      return base[name](ctx);
    };
  }
  return { drivers, calls };
}

export function makeFakeCallbacks(overrides = {}) {
  return {
    probeChrome: async () => 0,
    runProbes: async () => 100,
    runHostLoad: async () => 12,
    runOuterProbe: async () => 1000,
    probeBaseline: 100,
    ...overrides,
  };
}

export function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}
