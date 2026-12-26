// M382 tests: wire the M374 official-golden -> vsChrome metrics bridge into the
// M373 runVsChromeArm driver (deps.vsChrome.officialGoldenCorpus).
//
// Every fixture here is a SYNTHETIC test fixture: no Chrome/Playwright process
// is launched, no reports/ or out/ file is written, no lock/slot is touched,
// no file is written to disk at all and no hard-gate threshold is relaxed.
// The pixelmatch stub is a local deterministic stand-in; RGBA images are tiny
// 80x60 synthetic canvases matching the synthetic 80x60 formal manifest.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  M1FormalWindowDriverError,
  createM1FormalWindowDrivers,
} from '../../tools/m1/formal-window-drivers.mjs';
import {
  buildM1WindowPlan,
  runM1FormalWindow,
} from '../../tools/m1/formal-window-orchestrator.mjs';
import {
  computeOfficialGoldenVsChromeMetrics,
  buildOfficialGoldenVsChromeArmFromResults,
} from '../../tools/m1/official-golden-metrics.mjs';
import {
  buildGoldenEvidenceForAdapter,
  buildOfficialGoldenVsChromeArm,
} from '../../tools/m1/official-golden-capture.mjs';
import {
  makeFormalEnvManifest,
  makeLinuxReferenceEnvManifest,
  makeValidOuterMeta,
} from './helpers.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const DRIVER_SRC = path.join(AUDIT_ROOT, 'tools', 'm1', 'formal-window-drivers.mjs');

const FIXED_GENERATED_AT = '2026-12-26T00:00:00.000Z';
const GOLDEN_SOURCE = 'synthetic official golden corpus fixture (m382 non-measured)';
const CORPUS_HASH = 'c'.repeat(64);

const VW = 80;
const VH = 60;
const BG = [13, 21, 38];
const WHITE = [240, 240, 240];

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function expectDriverError(fn, code, driver) {
  let error;
  try {
    await fn();
  } catch (caught) {
    error = caught;
  }
  assert.ok(error instanceof M1FormalWindowDriverError, `expected M1FormalWindowDriverError, got ${error && error.stack ? error.stack : String(error)}`);
  assert.equal(error.code, code, `error code mismatch: ${error.message}`);
  if (driver !== undefined) assert.equal(error.driver, driver, `error driver mismatch: ${error.message}`);
  assert.ok(error.message.startsWith(`[m1-driver:${code}]`), `message must carry structured prefix: ${error.message}`);
  return error;
}

function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  assert.equal(Object.isFrozen(value), true, '返回值必须深冻结');
  if (Array.isArray(value)) {
    for (const item of value) assertDeepFrozen(item, seen);
    return;
  }
  for (const key of Object.keys(value)) assertDeepFrozen(value[key], seen);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// ---------------------------------------------------------------------------
// Synthetic fixtures (NOT measured; built from the real arm builders' shapes)
// ---------------------------------------------------------------------------

function makeSyntheticManifest() {
  return makeFormalEnvManifest((m) => {
    m.viewport = { width: VW, height: VH };
  });
}

function makeImage(width, height, draw) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 4;
      const [r, g, b] = draw(x, y);
      data[at] = r;
      data[at + 1] = g;
      data[at + 2] = b;
      data[at + 3] = 255;
    }
  }
  return { width, height, data };
}

function pixelmatchStub(a, b, diff, width, height, opts = {}) {
  const threshold = typeof opts.threshold === 'number' ? opts.threshold : 0.1;
  let changed = 0;
  for (let i = 0; i < width * height; i += 1) {
    const at = i * 4;
    const delta = Math.max(
      Math.abs(a[at] - b[at]),
      Math.abs(a[at + 1] - b[at + 1]),
      Math.abs(a[at + 2] - b[at + 2]),
    ) / 255;
    if (delta > threshold) {
      changed += 1;
      if (diff) {
        diff[at] = 255;
        diff[at + 1] = 0;
        diff[at + 2] = 0;
        diff[at + 3] = 255;
      }
    }
  }
  return changed;
}

function sceneText(scene) {
  return scene === 'battle' ? '1:45' : '卡组';
}

function goldenDraw(dpr) {
  const x0 = 12 * dpr;
  const x1 = 38 * dpr;
  const y0 = 11 * dpr;
  const y1 = 21 * dpr;
  return (x, y) => (x >= x0 && x < x1 && y >= y0 && y < y1 ? WHITE : BG);
}

function goldenImage(dpr) {
  return makeImage(VW * dpr, VH * dpr, goldenDraw(dpr));
}

function spotDraw(dpr, x0, y0, size) {
  return (x, y) => {
    if (x >= x0 && x < x0 + size && y >= y0 && y < y0 + size) return WHITE;
    return goldenDraw(dpr)(x, y);
  };
}

function makeEvidence(scene, dpr, metadataOverrides = {}) {
  const metadata = {
    scene,
    dpr,
    viewport: { width: VW, height: VH },
    textBoxes: [{
      id: `${scene}:text:0`,
      text: sceneText(scene),
      visibleTextRect: [10, 10, 30, 12],
      fontSizeCss: 12,
      baselineCss: 21,
    }],
    ...metadataOverrides,
  };
  return buildGoldenEvidenceForAdapter(metadata);
}

function lowMassEvidence(scene, dpr) {
  // 2x2 CSS text rect at 1px font -> band mass under the official low-mass
  // skip, so evaluatedInkMassBands is honestly 0 (must fail closed).
  return buildGoldenEvidenceForAdapter({
    scene,
    dpr,
    viewport: { width: VW, height: VH },
    textBoxes: [{
      id: `${scene}:text:0`,
      text: '1',
      visibleTextRect: [10, 10, 2, 2],
      fontSizeCss: 1,
      baselineCss: 12,
    }],
  });
}

function makeEntries({ candidateMutator } = {}) {
  const entries = [];
  for (const scene of ['battle', 'deck']) {
    for (const dpr of [1, 2]) {
      const golden = goldenImage(dpr);
      let candidate = goldenImage(dpr);
      if (typeof candidateMutator === 'function') {
        const replaced = candidateMutator(scene, dpr, golden);
        if (replaced) candidate = replaced;
      }
      entries.push({
        evidence: makeEvidence(scene, dpr),
        goldenImage: golden,
        candidateImage: candidate,
        candidateTextContents: [{ id: `${scene}:text:0`, text: sceneText(scene) }],
      });
    }
  }
  return entries;
}

function makeOfficialGoldenManifest(overrides = {}) {
  return {
    schemaVersion: 'audit-m1-official-golden-corpus/1',
    kind: 'audit-m1-official-golden-corpus',
    goldenKind: 'official-golden',
    goldenProvenance: 'official-chrome',
    goldenSource: GOLDEN_SOURCE,
    corpusHash: CORPUS_HASH,
    ...overrides,
  };
}

function makeOfficialGoldenCorpus(manifest, { entries, decodePng } = {}) {
  const corpus = {
    manifest: makeOfficialGoldenManifest(),
    environment: cloneJson(manifest),
    entries: entries || makeEntries(),
    pixelmatch: pixelmatchStub,
  };
  if (decodePng !== undefined) corpus.decodePng = decodePng;
  return corpus;
}

function expectedArm(corpus) {
  const computed = computeOfficialGoldenVsChromeMetrics({
    entries: corpus.entries,
    pixelmatch: corpus.pixelmatch,
  });
  return buildOfficialGoldenVsChromeArmFromResults({
    manifest: corpus.manifest,
    environment: corpus.environment,
    results: computed.results,
  });
}

function makeMountirResults() {
  const dprEvidence = {};
  const hudBurst = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    dprEvidence[dpr] = {
      coldMount: {
        frameMsSamplesWithFirstFrame: [12.5, 13.5],
        peakFrameMsWindow: 13.5,
        rowT: 23.4 + d,
        wallToSettled: 45.6 + d,
        coldSyncMs: 5.1,
        kernelPathEvidence: { measureTextCallsDuringMountIR: 0 },
      },
      viewportActual: {
        devicePixelRatio: d,
        canvasCssWidth: VW,
        canvasCssHeight: VH,
        canvasBackingWidth: VW * d,
        canvasBackingHeight: VH * d,
        innerWidth: VW,
        innerHeight: VH,
      },
      gpuInfo: {
        vendor: 'Google Inc. (AMD)',
        unmaskedVendor: 'Google Inc. (AMD)',
        renderer: 'WebKit WebGL',
        unmaskedRenderer: 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001638) Direct3D11 vs_5_0 ps_5_0, D3D11)',
        version: 'WebGL 2.0',
      },
      pageErrors: [],
      texSubImage2DCalls: 0,
    };
    hudBurst[dpr] = {
      kernelPathEvidence: { canvasMeasureTextCallsTotalDuringScenario: 0, kernelStepWrappedCallsTotal: 0 },
      batchAmortizedK100: { runs: [{ amortizedPerSlotMs: 0.012 }, { amortizedPerSlotMs: 0.015 }] },
      burst600TierCountsDelta: {
        l1: 50 * d,
        l2: 4 * d,
        l3: 0,
        patchSlots: 50 * d,
        kernelSteps: 0,
        measureTextCalls: 0,
        pinnedComponents: 0,
        circuitOpened: 0,
        fullTreeScans: 10 * d,
      },
    };
  }
  return {
    browserVersion: '159.0.8154.113',
    environment: { platform: 'win32', remoteLinux: false },
    dprEvidence,
    hudBurst,
    generatedAt: FIXED_GENERATED_AT,
  };
}

function makeBoxArm(manifest) {
  return {
    source: 'chrome-dom-boxes',
    environment: cloneJson(manifest),
    perDpr: {
      1: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
      2: { maxBoxDelta: 0.25, rectDiffCount: 0, onlyReference: 0, onlyAdapted: 0, compared: 211, textMismatches: 0 },
    },
  };
}

function makeIrVsOldArm(manifest) {
  return {
    arm: 'old-pipeline',
    settled: true,
    environment: cloneJson(manifest),
    perDpr: {
      1: { deltaGt4: 0, maxDelta: 1 },
      2: { deltaGt4: 0, maxDelta: 1 },
    },
  };
}

function makeGlDraw() {
  return {
    battleNoBackdrop: 12,
    battleTwoBackdrops: 60,
    scrollPrebakedBackdrop: 20,
    scrollLiveBackdrop: 48,
    counting: {
      source: 'm1-gl-counter-init wrapped-context synthetic fixture',
      method: 'uiPassDepth scope around drawArrays/drawArraysInstanced; Three draws excluded',
      threeExcluded: true,
    },
  };
}

function makeScroll() {
  return {
    liveBackdrop: { drawMsMean: 1.4 },
    prebakedBackdrop: { drawMsMean: 0.8 },
    gpuMs: 1.1,
    frameIntervalP95: 20.1,
  };
}

function makeGreenOuterMeta(overrides = {}) {
  return {
    ...cloneJson(makeValidOuterMeta()),
    windowValid: true,
    exclusiveWindow: true,
    windowValidFailedChecks: [],
    ...overrides,
  };
}

function makeFullDeps(manifest, corpus) {
  const gl = makeGlDraw();
  return {
    prepare: { manifest: cloneJson(manifest), glCounting: cloneJson(gl.counting) },
    mountir: { results: makeMountirResults() },
    box: { arm: makeBoxArm(manifest) },
    vsChrome: { officialGoldenCorpus: corpus },
    irVsOld: { arm: makeIrVsOldArm(manifest) },
    glDraw: { section: gl },
    scroll: { section: makeScroll() },
    outerMeta: makeGreenOuterMeta(),
  };
}

// ---------------------------------------------------------------------------
// 1. Wiring / purity teeth
// ---------------------------------------------------------------------------

test('m382: driver delegates corpus metrics to M374 bridge (no inlined formula/thresholds), LF-only', () => {
  const source = fs.readFileSync(DRIVER_SRC, 'utf8');
  assert.equal(source.includes('\r'), false, 'formal-window-drivers.mjs must be LF-only');
  assert.ok(source.includes("from './official-golden-metrics.mjs'"), 'runVsChromeArm corpus 路径必须导入 M374 official-golden-metrics 桥');
  assert.ok(source.includes('computeOfficialGoldenVsChromeMetrics('), '必须调用 M374 computeOfficialGoldenVsChromeMetrics');
  assert.ok(source.includes('buildOfficialGoldenVsChromeArmFromResults('), '必须调用 M374 buildOfficialGoldenVsChromeArmFromResults');
  assert.equal(
    /computePaintBlob|computeInkShift|computeInkMass|GOLDEN_THRESHOLDS|compare-metrics/.test(source),
    false,
    '驱动层不得内联 M374/compare-metrics 指标公式或阈值',
  );
  assert.equal(/officialGoldenCorpus/.test(source), true, '必须声明 officialGoldenCorpus 来源键');
});

// ---------------------------------------------------------------------------
// 2. RGBA happy path
// ---------------------------------------------------------------------------

test('m382: runVsChromeArm officialGoldenCorpus RGBA entries compute metrics via M374 -> M335 arm (frozen independent copy, exact direct equality)', async () => {
  const manifest = makeSyntheticManifest();
  const corpus = makeOfficialGoldenCorpus(manifest);
  // RGBA inputs never touch decodePng.
  corpus.decodePng = () => { throw new Error('decodePng must not run for RGBA images'); };
  const expected = expectedArm(corpus);
  const drivers = createM1FormalWindowDrivers({
    prepare: { manifest },
    vsChrome: { officialGoldenCorpus: corpus },
  });
  const candidateBytesBefore = Array.from(corpus.entries[0].candidateImage.data.slice(0, 32));
  const out = await drivers.runVsChromeArm({ windowId: 'win-m382-rgba' });
  assertDeepFrozen(out);
  assert.deepEqual(out, cloneJson(expected));
  assert.equal(out.goldenKind, 'official-golden');
  assert.equal(out.goldenProvenance, 'official-chrome');
  assert.equal(out.goldenSource, GOLDEN_SOURCE);
  assert.equal(out.goldenCorpusHash, CORPUS_HASH);
  assert.deepEqual(out.goldenEnvironment, manifest);
  // battle + deck at each DPR -> measured counts summed across scenes (2/2).
  assert.deepEqual(out.perDpr['1'], {
    paint: 0,
    blob: 0,
    ink: 0,
    inkMass: 0,
    textRectsCount: 2,
    evaluatedInkMassBands: 2,
    textMismatches: 0,
  });
  assert.deepEqual(out.perDpr['2'], cloneJson(out.perDpr['1']));
  // Independent copy: caller inputs untouched/unfrozen, pixel buffers unchanged.
  assert.deepEqual(Array.from(corpus.entries[0].candidateImage.data.slice(0, 32)), candidateBytesBefore);
  for (const entry of corpus.entries) {
    assert.equal(Object.isFrozen(entry), false, '驱动不得冻结调用方 entry');
    assert.equal(Object.isFrozen(entry.candidateImage), false, '驱动不得冻结调用方图像');
    assert.equal(Object.isFrozen(entry.evidence), false, '驱动不得冻结调用方 evidence');
  }
  assert.equal(Object.isFrozen(corpus), false, '驱动不得冻结调用方 corpus 配置');
  assert.notEqual(out.goldenEnvironment, corpus.environment);
  assert.notEqual(out.goldenEnvironment, manifest);
  // Repeated calls return fresh frozen copies without mutating inputs.
  const again = await drivers.runVsChromeArm({ windowId: 'win-m382-rgba' });
  assert.deepEqual(again, out);
  assert.notEqual(again, out);
  assert.notEqual(again.goldenEnvironment, out.goldenEnvironment);

  // Omitted candidateTextContents must not fabricate textMismatches.
  const noTextEntries = makeEntries();
  for (const entry of noTextEntries) delete entry.candidateTextContents;
  const noTextCorpus = makeOfficialGoldenCorpus(manifest, { entries: noTextEntries });
  const noTextArm = await createM1FormalWindowDrivers({
    prepare: { manifest },
    vsChrome: { officialGoldenCorpus: noTextCorpus },
  }).runVsChromeArm({});
  assert.equal(hasOwn(noTextArm.perDpr['1'], 'textMismatches'), false);
  assert.equal(hasOwn(noTextArm.perDpr['2'], 'textMismatches'), false);
  assert.deepEqual(noTextArm.perDpr['1'], {
    paint: 0,
    blob: 0,
    ink: 0,
    inkMass: 0,
    textRectsCount: 2,
    evaluatedInkMassBands: 2,
  });

  // M335 direct builder equivalence through the driver's M374 wrapper.
  const direct = buildOfficialGoldenVsChromeArm({
    manifest: corpus.manifest,
    environment: corpus.environment,
    perDprMetrics: computeOfficialGoldenVsChromeMetrics({
      entries: corpus.entries,
      pixelmatch: pixelmatchStub,
    }).perDpr,
  });
  assert.deepEqual(out, cloneJson(direct));
});

// ---------------------------------------------------------------------------
// 3. Injected decodePng path
// ---------------------------------------------------------------------------

test('m382: officialGoldenCorpus raw PNG bytes via injected decodePng equal the RGBA arm; missing/failing/malformed decoder fails closed', async () => {
  const manifest = makeSyntheticManifest();
  const entries = makeEntries();
  const battle1 = entries.find((e) => e.evidence.scene === 'battle' && e.evidence.dpr === 1);
  const deck2 = entries.find((e) => e.evidence.scene === 'deck' && e.evidence.dpr === 2);
  const battle1CandidateRgba = battle1.candidateImage;
  const deck2GoldenRgba = deck2.goldenImage;
  const battleBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const deckBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 1, 2, 3, 4, 5, 6, 7]);
  battle1.candidateImage = battleBytes;
  deck2.goldenImage = deckBytes;
  const byteMap = new Map([
    [battleBytes, battle1CandidateRgba],
    [deckBytes, deck2GoldenRgba],
  ]);
  const decodeCalls = [];
  const decodePng = (bytes) => {
    decodeCalls.push(bytes);
    const img = byteMap.get(bytes);
    if (!img) throw new Error('unknown synthetic PNG marker');
    return { width: img.width, height: img.height, data: new Uint8ClampedArray(img.data) };
  };
  const decodedArm = await createM1FormalWindowDrivers({
    prepare: { manifest },
    vsChrome: { officialGoldenCorpus: makeOfficialGoldenCorpus(manifest, { entries, decodePng }) },
  }).runVsChromeArm({ windowId: 'win-m382-decode' });
  assert.equal(decodeCalls.length, 2, 'decodePng must be called exactly for raw byte images');
  assert.equal(decodeCalls[0], battleBytes);
  assert.equal(decodeCalls[1], deckBytes);
  assertDeepFrozen(decodedArm);

  const rgbaArm = await createM1FormalWindowDrivers({
    prepare: { manifest },
    vsChrome: { officialGoldenCorpus: makeOfficialGoldenCorpus(manifest) },
  }).runVsChromeArm({});
  assert.deepEqual(decodedArm, rgbaArm);

  // Raw bytes without injected decodePng fail closed.
  const noDecoderErr = await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: { officialGoldenCorpus: makeOfficialGoldenCorpus(manifest, { entries }) },
    }).runVsChromeArm({}),
    'official-golden-metrics-invalid',
    'runVsChromeArm',
  );
  assert.match(noDecoderErr.message, /decodePng/);

  // Decoder throwing fails closed with a structured driver error (never raw throw).
  const decodeBoom = await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        officialGoldenCorpus: makeOfficialGoldenCorpus(manifest, {
          entries,
          decodePng: () => { throw new Error('decode boom'); },
        }),
      },
    }).runVsChromeArm({}),
    'official-golden-metrics-invalid',
    'runVsChromeArm',
  );
  assert.match(decodeBoom.message, /decodePng failed: decode boom/);

  // Decoder returning a malformed RGBA image fails closed.
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        officialGoldenCorpus: makeOfficialGoldenCorpus(manifest, {
          entries,
          decodePng: () => ({ width: 2, height: 2, data: new Uint8Array(3) }),
        }),
      },
    }).runVsChromeArm({}),
    'official-golden-metrics-invalid',
    'runVsChromeArm',
  );
});

// ---------------------------------------------------------------------------
// 4. prepareWindow disclosure derivation from static corpus manifest
// ---------------------------------------------------------------------------

test('m382: prepareWindow derives disclosure.golden from static deps.vsChrome.officialGoldenCorpus.manifest and rejects non official-golden manifests', async () => {
  const manifest = makeSyntheticManifest();
  const results = makeMountirResults();
  const corpus = makeOfficialGoldenCorpus(manifest);
  const gl = makeGlDraw();
  const drivers = createM1FormalWindowDrivers({
    prepare: { manifest, glCounting: gl.counting },
    mountir: { results },
    vsChrome: { officialGoldenCorpus: corpus },
  });
  const out = await drivers.prepareWindow({ windowId: 'win-m382-derive' });
  assertDeepFrozen(out);
  assert.deepEqual(out.disclosure.golden, {
    provenance: 'official-chrome',
    goldenKind: 'official-golden',
    goldenSource: GOLDEN_SOURCE,
    goldenCorpusHash: CORPUS_HASH,
  });
  assert.equal(out.environment.chrome.version, manifest.chrome.version);
  assert.deepEqual(out.environment.viewport, { width: VW, height: VH });
  assert.deepEqual(out.disclosure.dprReadback, {
    1: { devicePixelRatio: 1, renderScale: 1 },
    2: { devicePixelRatio: 2, renderScale: 2 },
  });

  const domCorpus = makeOfficialGoldenCorpus(manifest);
  domCorpus.manifest = makeOfficialGoldenManifest({ goldenKind: 'dom-mirror' });
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest, glCounting: gl.counting },
      mountir: { results },
      vsChrome: { officialGoldenCorpus: domCorpus },
    }).prepareWindow({}),
    'golden-kind-invalid',
    'prepareWindow',
  );

  const missingKindCorpus = makeOfficialGoldenCorpus(manifest);
  delete missingKindCorpus.manifest.goldenKind;
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest, glCounting: gl.counting },
      mountir: { results },
      vsChrome: { officialGoldenCorpus: missingKindCorpus },
    }).prepareWindow({}),
    'golden-kind-missing',
    'prepareWindow',
  );

  // A corpus config without a static manifest cannot fabricate disclosure.golden.
  const noManifestCorpus = makeOfficialGoldenCorpus(manifest);
  delete noManifestCorpus.manifest;
  const incomplete = await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest, glCounting: gl.counting },
      mountir: { results },
      vsChrome: { officialGoldenCorpus: noManifestCorpus },
    }).prepareWindow({}),
    'prepare-disclosure-incomplete',
    'prepareWindow',
  );
  assert.deepEqual(incomplete.details.missing, ['golden']);
});

// ---------------------------------------------------------------------------
// 5. Fail-closed mutation table (driver-level)
// ---------------------------------------------------------------------------

test('m382: 变异表——officialGoldenCorpus 输入缺陷全部 fail-closed（缺项/坏配置/缺图/尺寸/解码/证据/缺 corpusHash/dom-mirror/环境/text/低质量带/冲突源）', async () => {
  const manifest = makeSyntheticManifest();
  const run = (corpusInput) => createM1FormalWindowDrivers({
    prepare: { manifest },
    vsChrome: { officialGoldenCorpus: corpusInput },
  }).runVsChromeArm({});
  const mutate = (fn) => {
    const corpus = makeOfficialGoldenCorpus(manifest);
    fn(corpus);
    return corpus;
  };
  const cases = [
    ['缺 manifest', (c) => { delete c.manifest; }, 'missing-dependency', /officialGoldenCorpus 需要 manifest/],
    ['缺 environment', (c) => { delete c.environment; }, 'missing-dependency', /officialGoldenCorpus 需要 environment/],
    ['缺 entries', (c) => { delete c.entries; }, 'missing-dependency', /officialGoldenCorpus 需要 entries/],
    ['缺 pixelmatch', (c) => { delete c.pixelmatch; }, 'missing-dependency', /officialGoldenCorpus 需要 pixelmatch/],
    ['pixelmatch 非函数', (c) => { c.pixelmatch = 'nope'; }, 'invalid-option', /pixelmatch 必须为/],
    ['decodePng 非函数', (c) => { c.decodePng = 42; }, 'invalid-option', /decodePng 若提供必须为函数/],
    ['entries 空数组', (c) => { c.entries = []; }, 'invalid-option', /entries 必须为非空数组/],
    ['entries 非数组', (c) => { c.entries = 'x'; }, 'invalid-option', /entries 必须为非空数组/],
    ['未知配置键', (c) => { c.bogus = 1; }, 'unexpected-option', /未知配置项/],
    ['snake 别名 decode_png', (c) => { c.decode_png = () => null; }, 'invalid-option', /snake_case/],
    ['thresholds 覆盖', (c) => { c.thresholds = { ink: 99 }; }, 'threshold-override-rejected', /thresholds/],
    ['候选图缺失', (c) => { delete c.entries[0].candidateImage; }, 'official-golden-metrics-invalid', /candidateImage/],
    ['golden 图缺失', (c) => { delete c.entries[0].goldenImage; }, 'official-golden-metrics-invalid', /goldenImage/],
    ['候选图尺寸不匹配', (c) => { c.entries[0].candidateImage = makeImage(10, 10, () => BG); }, 'official-golden-metrics-invalid', /dimension mismatch/],
    ['golden 图尺寸不匹配', (c) => { c.entries[1].goldenImage = makeImage(10, 10, () => BG); }, 'official-golden-metrics-invalid', /dimension mismatch/],
    ['证据畸形（缺 dpr）', (c) => { delete c.entries[0].evidence.dpr; }, 'official-golden-metrics-invalid', /evidence\.dpr/],
    ['证据空 textNodes', (c) => {
      const ev = cloneJson(c.entries[0].evidence);
      ev.textNodes = [];
      c.entries[0].evidence = ev;
    }, 'official-golden-metrics-invalid', /textNodes/],
    ['缺 DPR2 场景', (c) => { c.entries = c.entries.filter((e) => e.evidence.dpr === 1); }, 'official-golden-metrics-invalid', /missing results for DPR=2/],
    ['重复 scene+DPR', (c) => { c.entries.push(c.entries[0]); }, 'official-golden-metrics-invalid', /duplicate result/],
    ['低质量 ink 带（evaluatedInkMassBands=0）', (c) => {
      for (const entry of c.entries) entry.evidence = lowMassEvidence(entry.evidence.scene, entry.evidence.dpr);
    }, 'official-golden-metrics-invalid', /evaluatedInkMassBands=0/],
    ['缺 corpusHash（M335 builder 输出 null）', (c) => { delete c.manifest.corpusHash; }, 'golden-corpus-hash-missing', /goldenCorpusHash/],
    ['corpusHash null', (c) => { c.manifest.corpusHash = null; }, 'golden-corpus-hash-missing', /goldenCorpusHash/],
    ['manifest goldenKind=dom-mirror', (c) => { c.manifest.goldenKind = 'dom-mirror'; }, 'official-golden-arm-invalid', /goldenKind/],
    ['manifest goldenKind 缺失', (c) => { delete c.manifest.goldenKind; }, 'official-golden-arm-invalid', /goldenKind/],
    ['manifest goldenProvenance=dom-mirror', (c) => { c.manifest.goldenProvenance = 'dom-mirror'; }, 'official-golden-arm-invalid', /goldenProvenance/],
    ['manifest goldenSource 缺失', (c) => { delete c.manifest.goldenSource; }, 'official-golden-arm-invalid', /goldenSource/],
    ['manifest corpusHash 非 64-hex', (c) => { c.manifest.corpusHash = 'not-a-hash'; }, 'official-golden-arm-invalid', /corpusHash/],
    ['environment Linux 参考窗', (c) => { c.environment = makeLinuxReferenceEnvManifest(); }, 'official-golden-arm-invalid', /not formal-clean/],
    ['environment 缺字体指纹', (c) => { delete c.environment.fonts; }, 'official-golden-arm-invalid', /not formal-clean/],
    ['environment GPU 与锚点不一致（仍 formal-clean）', (c) => {
      c.environment.gpu.unmaskedRenderer = 'ANGLE (AMD, AMD Radeon(TM) Graphics (0x00001699) Direct3D11 vs_5_0 ps_5_0, D3D11)';
    }, 'environment-mismatch', /environment/],
    ['environment chrome 版本与锚点不一致（仍 formal-clean）', (c) => {
      c.environment.chrome.version = '159.0.8154.999';
    }, 'environment-mismatch', /environment/],
    ['environment dprs 与锚点不一致', (c) => { c.environment.dprs = [1, 2, 3]; }, 'environment-mismatch', /dprs/],
    ['textMismatches>0', (c) => {
      c.entries.find((e) => e.evidence.scene === 'deck' && e.evidence.dpr === 2).candidateTextContents = [{ id: 'deck:text:0', text: 'WRONG' }];
    }, 'text-mismatch', /textMismatches/],
    ['pixelmatch 抛错', (c) => { c.pixelmatch = () => { throw new Error('pixelmatch boom'); }; }, 'official-golden-metrics-invalid', /pixelmatch boom/],
    ['entry getter 抛错', (c) => {
      Object.defineProperty(c.entries[0], 'candidateImage', { enumerable: true, configurable: true, get() { throw new Error('entry getter boom'); } });
    }, 'official-golden-metrics-invalid', /unreadable/],
    ['manifest getter 抛错', (c) => {
      const m = c.manifest;
      Object.defineProperty(m, 'goldenSource', { enumerable: true, configurable: true, get() { throw new Error('manifest getter boom'); } });
    }, 'official-golden-arm-invalid', /manifest/],
    ['environment getter 抛错', (c) => {
      const e = c.environment;
      Object.defineProperty(e, 'gpu', { enumerable: true, configurable: true, get() { throw new Error('env getter boom'); } });
    }, 'official-golden-arm-invalid', /environment/],
  ];
  for (const [label, fn, expectedCode, pattern] of cases) {
    const err = await expectDriverError(() => run(mutate(fn)), expectedCode, 'runVsChromeArm');
    assert.match(err.message, pattern, `${label}: ${err.message}`);
    void label;
  }
  // Hostile getter snapshots carry structured details.
  const hostileManifest = makeOfficialGoldenCorpus(manifest);
  Object.defineProperty(hostileManifest.manifest, 'goldenSource', {
    enumerable: true,
    configurable: true,
    get() { throw new Error('manifest getter boom'); },
  });
  const getterErr = await expectDriverError(() => run(hostileManifest), 'official-golden-arm-invalid', 'runVsChromeArm');
  assert.ok(Array.isArray(getterErr.details.errors) && getterErr.details.errors.some((e) => e.code === 'unreadable-field'));

  // Missing manifest anchor (no prepare.manifest and prepareWindow not run) fails closed.
  const anchorErr = await expectDriverError(
    () => createM1FormalWindowDrivers({ vsChrome: { officialGoldenCorpus: makeOfficialGoldenCorpus(manifest) } }).runVsChromeArm({}),
    'missing-dependency',
    'runVsChromeArm',
  );
  assert.match(anchorErr.message, /锚点/);

  // officialGoldenCorpus + any other vsChrome source is a conflicting source.
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        officialGoldenCorpus: makeOfficialGoldenCorpus(manifest),
        officialGolden: { manifest: makeOfficialGoldenManifest(), environment: cloneJson(manifest), perDprMetrics: {} },
      },
    }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        officialGoldenCorpus: makeOfficialGoldenCorpus(manifest),
        arm: { goldenKind: 'official-golden' },
      },
    }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
  await expectDriverError(
    () => createM1FormalWindowDrivers({
      prepare: { manifest },
      vsChrome: {
        officialGoldenCorpus: makeOfficialGoldenCorpus(manifest),
        runner: async () => ({}),
      },
    }).runVsChromeArm({}),
    'invalid-option',
    'runVsChromeArm',
  );
});

// ---------------------------------------------------------------------------
// 6. End-to-end M369 runM1FormalWindow (synthetic non-measured)
// ---------------------------------------------------------------------------

test('m382: 端到端——officialGoldenCorpus→M374 桥→M335 臂→M347 装配→M1 producer/evaluator→真实 M369 runM1FormalWindow 17/17（合成夹具，明确非实测）', async () => {
  const manifest = makeSyntheticManifest();
  const corpus = makeOfficialGoldenCorpus(manifest);
  const deps = makeFullDeps(manifest, corpus);
  const drivers = createM1FormalWindowDrivers(deps);
  const plan = buildM1WindowPlan({ drivers, windowId: 'win-m382-e2e' });
  assert.equal(plan.ok, true, JSON.stringify(plan.errors));
  assert.equal(plan.ready, true);
  assert.deepEqual(plan.drivers.missing, []);

  const result = await runM1FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m382-e2e',
    drivers,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.executed, true);
  assert.equal(result.dryRun, false);
  assert.equal(result.windowId, 'win-m382-e2e');
  assert.equal(result.generatedAt, FIXED_GENERATED_AT);
  assert.equal(result.formalPass, true, JSON.stringify(result.verdict ? result.verdict.rejectedReasons : result.errors));
  assert.equal(result.overallPass, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 12);
  assert.ok(result.phases.every((p) => p.status === 'passed' && p.failure === null));

  const expected = expectedArm(corpus);
  assert.deepEqual(result.artifacts.vsChromeArm, cloneJson(expected));
  assert.equal(result.artifacts.vsChromeArm.goldenKind, 'official-golden');
  assert.equal(result.artifacts.vsChromeArm.goldenProvenance, 'official-chrome');
  assert.equal(result.artifacts.vsChromeArm.goldenSource, GOLDEN_SOURCE);
  assert.equal(result.artifacts.vsChromeArm.goldenCorpusHash, CORPUS_HASH);
  assert.deepEqual(result.artifacts.vsChromeArm.goldenEnvironment, manifest);
  assert.equal(result.artifacts.prep.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.artifacts.prep.disclosure.golden.goldenCorpusHash, CORPUS_HASH);

  assert.equal(result.bundle.schemaVersion, 'audit-m1-measurement-bundle/1');
  assert.equal('outerMeta' in result.bundle, false);
  assert.deepEqual(result.bundle.vsChrome, { paint: 0, blob: 0, inkMass: 0, ink: 0 });
  assert.equal(result.bundle.disclosure.golden.goldenKind, 'official-golden');
  assert.equal(result.bundle.disclosure.golden.goldenSource, GOLDEN_SOURCE);
  assert.equal(result.report.windowValid, true);
  assert.equal(result.report.exclusiveWindow, true);
  assert.deepEqual(result.report.vsChrome, { paint: 0, blob: 0, inkMass: 0, ink: 0 });
  assert.equal(result.verdict.formalPass, true);
  assert.equal(result.verdict.summary.totalCount, 17);
  assert.equal(result.verdict.summary.passedCount, 17);
  assert.equal(result.verdict.summary.failedCount, 0);
  assert.equal(result.verdict.summary.windowEvidenceSource, 'outerMeta-verified');
  assert.equal(result.verdict.summary.goldenKind, 'official-golden');
  assert.equal(result.verdict.summary.goldenProvenance, 'official-chrome');
  assert.deepEqual(result.verdict.rejectedReasons, []);
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: true,
    evaluatorFormalPass: true,
  });
  assertDeepFrozen(result);
});

test('m382: 端到端诚实 REJECT——corpus 候选图超门 paint/blob 照实经 arm/bundle/verdict，不被驱动洗绿', async () => {
  const manifest = makeSyntheticManifest();
  const entries = makeEntries({
    candidateMutator: (scene, dpr) => (scene === 'battle' && dpr === 1 ? makeImage(VW, VH, spotDraw(1, 55, 45, 6)) : null),
  });
  const corpus = makeOfficialGoldenCorpus(manifest, { entries });
  const deps = makeFullDeps(manifest, corpus);
  const drivers = createM1FormalWindowDrivers(deps);
  const result = await runM1FormalWindow({
    dryRun: false,
    generatedAt: FIXED_GENERATED_AT,
    windowId: 'win-m382-overgate',
    drivers,
  });
  assert.equal(result.ok, true, JSON.stringify(result.errors));
  assert.equal(result.executed, true);
  assert.equal(result.state.status, 'passed');
  assert.equal(result.state.passedCount, 12);
  assert.equal(result.formalPass, false);
  assert.equal(result.overallPass, false);
  assert.ok(result.bundle !== null && result.report !== null && result.verdict !== null);
  const overPaint = 36 / (VW * VH);
  assert.equal(result.artifacts.vsChromeArm.perDpr['1'].paint, overPaint);
  assert.equal(result.artifacts.vsChromeArm.perDpr['1'].blob, 36);
  assert.equal(result.artifacts.vsChromeArm.perDpr['2'].paint, 0);
  assert.equal(result.bundle.vsChrome.paint, overPaint, '超硬门数值照实输出，不钳制');
  assert.equal(result.bundle.vsChrome.blob, 36);
  assert.equal(result.report.vsChrome.paint, overPaint);
  assert.ok(result.verdict.rejectedReasons.some((r) => r.code === 'gate-failed'), JSON.stringify(result.verdict.rejectedReasons));
  assert.deepEqual(result.verdictCrossCheck, {
    performed: true,
    match: true,
    producerFormalPass: false,
    evaluatorFormalPass: false,
  });
  assertDeepFrozen(result);
});

test('m382: 端到端 fail-closed——corpus 缺候选图/尺寸不匹配/缺 corpusHash/decode 失败/text 不一致在 vs-chrome 阶段中止', async () => {
  const runE2e = (mutate) => {
    const manifest = makeSyntheticManifest();
    const corpus = makeOfficialGoldenCorpus(manifest);
    const deps = makeFullDeps(manifest, corpus);
    mutate(deps, corpus);
    return runM1FormalWindow({
      dryRun: false,
      generatedAt: FIXED_GENERATED_AT,
      windowId: 'win-m382-e2e-fail',
      drivers: createM1FormalWindowDrivers(deps),
    });
  };
  const cases = [
    [
      '缺候选图',
      (deps) => { delete deps.vsChrome.officialGoldenCorpus.entries[0].candidateImage; },
      /\[m1-driver:official-golden-metrics-invalid\] runVsChromeArm:/,
    ],
    [
      '尺寸不匹配',
      (deps) => { deps.vsChrome.officialGoldenCorpus.entries[1].candidateImage = makeImage(10, 10, () => BG); },
      /\[m1-driver:official-golden-metrics-invalid\] runVsChromeArm:/,
    ],
    [
      '缺 corpusHash',
      (deps) => { delete deps.vsChrome.officialGoldenCorpus.manifest.corpusHash; },
      /\[m1-driver:golden-corpus-hash-missing\] runVsChromeArm:/,
    ],
    [
      'text 内容不一致',
      (deps) => { deps.vsChrome.officialGoldenCorpus.entries[2].candidateTextContents = [{ id: 'deck:text:0', text: 'WRONG' }]; },
      /\[m1-driver:text-mismatch\] runVsChromeArm:/,
    ],
    [
      'decode 失败',
      (deps, corpus) => {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        corpus.entries[0].candidateImage = bytes;
        corpus.decodePng = () => { throw new Error('decode boom'); };
      },
      /\[m1-driver:official-golden-metrics-invalid\] runVsChromeArm:/,
    ],
  ];
  for (const [label, mutate, pattern] of cases) {
    const result = await runE2e(mutate);
    assert.equal(result.ok, false, label);
    assert.equal(result.executed, true, label);
    assert.equal(result.formalPass, false, label);
    assert.equal(result.state.failedPhaseId, 'vs-chrome', label);
    assert.equal(result.errors[0].phase, 'vs-chrome', label);
    assert.equal(result.errors[0].code, 'driver-threw', label);
    assert.match(result.errors[0].message, pattern, `${label}: ${result.errors[0].message}`);
    assert.equal(result.bundle, null, label);
    assert.equal(result.report, null, label);
    assert.equal(result.verdict, null, label);
    assert.equal(result.phases.find((p) => p.id === 'bundle-assembly').status, 'blocked', label);
    assert.equal(result.errors.length, 1, label);
    assert.equal(result.errors[0].phase, 'vs-chrome', label);
    assert.equal(typeof result.errors[0].message, 'string', label);
    assertDeepFrozen(result);
  }
  {
    // dom-mirror corpus manifest is rejected even earlier: prepareWindow derives
    // disclosure.golden statically from the corpus manifest and fails closed at pre-lock-prep.
    const result = await runE2e((deps) => { deps.vsChrome.officialGoldenCorpus.manifest.goldenKind = 'dom-mirror'; });
    assert.equal(result.ok, false);
    assert.equal(result.executed, true);
    assert.equal(result.formalPass, false);
    assert.equal(result.state.failedPhaseId, 'pre-lock-prep');
    assert.equal(result.errors[0].phase, 'pre-lock-prep');
    assert.equal(result.errors[0].code, 'driver-threw');
    assert.match(result.errors[0].message, /\[m1-driver:golden-kind-invalid\] prepareWindow:/);
    assert.equal(result.errors.length, 1);
    assert.equal(result.bundle, null);
    assert.equal(result.report, null);
    assert.equal(result.verdict, null);
    for (const id of ['cold-mount', 'hud-l1', 'box', 'vs-chrome', 'ir-vs-old', 'gl-draw', 'scroll', 'outer-meta', 'bundle-assembly', 'producer', 'evaluator']) {
      assert.equal(result.phases.find((p) => p.id === id).status, 'blocked', id);
    }
    assertDeepFrozen(result);
  }
});
