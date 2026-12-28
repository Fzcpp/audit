import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as runMountir from '../../tools/mountir/run-mountir.mjs';
import { buildMountirMeasurementBundle, renderMeasurementBundleMarkdown } from '../../tools/mountir/mountir-bundle.mjs';
import { buildMarkdownReport } from '../../tools/mountir/render-report.mjs';

const AUDIT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeOwnRustResults({ withM300 = false } = {}) {
  const dprEvidence = {};
  const hudBurst = {};
  const scroll = {};
  const realAir1 = {};
  for (const dpr of ['1', '2']) {
    const d = Number(dpr);
    const samples = d === 1 ? [4.25, 0.31] : [6.5, 0.52];
    const slotSamples = d === 1 ? [0.012, 0.015] : [0.021, 0.024];
    const kpEvidence = { ownKernel: { kernelBoxCount: 211, kernelCounters: { mountTreeCalls: 1 } } };
    if (withM300) kpEvidence.glyphAtlasLazyBakeMeasureTextCallsTotal = 0;
    dprEvidence[dpr] = {
      dpr: d,
      coldMount: {
        peakFrameMsWindow: Math.max(...samples),
        frameMsSamplesWithFirstFrame: samples,
        rowT: d === 1 ? 31.5 : 44.25,
        wallToSettled: d === 1 ? 210.5 : 290.25,
        coldSyncMs: d === 1 ? 22.4 : 18.75,
        mountTiming: { syncTotalMs: d === 1 ? 22.5 : 18.8 },
        kernelPathEvidence: kpEvidence,
      },
      viewportActual: {
        innerWidth: 390, innerHeight: 844, devicePixelRatio: d,
        canvasCssWidth: 390, canvasCssHeight: 844,
        canvasBackingWidth: 390 * d, canvasBackingHeight: 844 * d,
        crossOriginIsolated: false,
      },
      gpuInfo: {
        vendor: 'Google Inc. (Google)', renderer: 'WebKit WebGL',
        unmaskedVendor: 'Google Inc. (Google)',
        unmaskedRenderer: 'ANGLE (Google, Vulkan SwiftShader)',
        version: 'WebGL 2.0 (OpenGL ES 3.0 Chromium)',
      },
      kernelModeLive: 'own-rust',
      ownRustBoot: { textProviderKind: 'font-shaper-rs' },
      pageErrors: [],
    };
    if (withM300) {
      dprEvidence[dpr].texSubImage2DCalls = d === 1 ? 4 : 5;
      // M300-R2: page API glyphAtlasState.lazyBakedGlyphCount total after the cold window
      // (DPR1 measured 0, DPR2 measured 2 — distinct values prove per-DPR pass-through).
      dprEvidence[dpr].glyphAtlasLazyBakedGlyphCount = d === 1 ? 0 : 2;
    }
    hudBurst[dpr] = {
      dpr: d,
      iterations: 600,
      kernelPathEvidence: {
        wasmInstantiateCallsTotal: 1, wasmInstantiateStreamingCallsTotal: 0,
        kernelStepWrappedCallsTotal: 0, canvasMeasureTextCallsTotalDuringScenario: 0,
        runtimeMetricsDelta: { l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0 },
      },
      batchAmortizedK100: {
        runs: slotSamples.map((v, idx) => ({ repetition: idx, K: 100, totalMs: v * 100, amortizedPerSlotMs: v })),
        amortizedMsStats: { mean: 0.013, max: Math.max(...slotSamples) },
      },
      burst600TierCountsDelta: {
        l1: 1200, l2: 0, l3: 0, patchSlots: 1200, kernelSteps: 0, measureTextCalls: 0, pinnedComponents: 0, circuitOpened: 0, fullTreeScans: 0,
      },
      ownKernelEvidence: {
        kernelLoaded: true,
        source: 'own-kernel-controller counters (MountIRKernelBridge.snapshotCounters)',
        countersBefore600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        countersAfter600Burst: { mountTreeCalls: 1, updateDeltaCalls: 0, auditStepCalls: 1 },
        deltaDuring600Burst: { mountTreeCalls: 0, updateDeltaCalls: 0, auditStepCalls: 0 },
        totalCallsDuring600Burst: 0, maxPerFrameCallsDelta: 0,
        deltaDuringBatchK100: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
        deltaDuringCalibrationK1000: { updateDeltaCalls: 0, auditStepCalls: 0, mountTreeCalls: 0 },
      },
      pageBoot: { kernelModeLive: 'own-rust', ownRustBoot: { textProviderKind: 'font-shaper-rs' } },
      pageErrors: [],
    };
    if (withM300) hudBurst[dpr].texSubImage2DCalls = 0;
    scroll[dpr] = { dpr: d };
    if (withM300) scroll[dpr].texSubImage2DCalls = 2;
    realAir1[dpr] = { clashRoyaleAir1: { magic: 'AIR1' } };
    if (withM300) {
      realAir1[dpr].clashRoyaleAir1 = {
        magic: 'AIR1',
        texSubImage2DCalls: 3,
        glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
        glyphAtlasLazyBakeMeasureTextCallsTotal: 3,
        glyphAtlasLazyBakedGlyphCount: 3,
        glyphAtlasLazyBakedGlyphCountTotal: 3,
        glyphAtlasAccountingConsistent: true,
      };
    }
  }
  return {
    schema: 'audit-m35-mountir-results/v2',
    generatedAt: '2026-12-25T12:00:00.000Z',
    kernelMode: 'own-rust',
    windowDeclaration: '本地 Windows 非独占参考窗实测；非正式达标窗。',
    browserVersion: '140.0.7339.16',
    chromeExecutable: 'playwright-default',
    environment: { platform: 'win32', release: 'test', node: 'v22.14.0', host: 'test-host' },
    slot: { lockScope: 'local-windows-.team/slots' },
    ownRust: {
      kernelMode: 'own-rust',
      kernelWasm: { path: 'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm', bytes: 677514, sha256: 'f'.repeat(64) },
      fontShaperWasm: { path: 'crates/audit-font-shaper/dist/audit_font_shaper.wasm', bytes: 120527, sha256: 'e'.repeat(64) },
      font: { path: '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf', bytes: 759720, sha256: 'd'.repeat(64), source: 'os-system-font (read-only, not committed)' },
      textProviderKind: 'font-shaper-rs',
    },
    dprEvidence, hudBurst, scroll, realAir1,
  };
}

test('M300 texSubImage2DCallsFromDelta: missing/unreadable/negative records null, measured zero kept', () => {
  const { texSubImage2DCallsFromDelta } = runMountir;
  assert.equal(typeof texSubImage2DCallsFromDelta, 'function');
  assert.equal(texSubImage2DCallsFromDelta(null, 5), null);
  assert.equal(texSubImage2DCallsFromDelta(5, null), null);
  assert.equal(texSubImage2DCallsFromDelta(undefined, undefined), null);
  assert.equal(texSubImage2DCallsFromDelta(5, 3), null, 'negative delta (probe reset) must not fabricate');
  assert.equal(texSubImage2DCallsFromDelta(5.5, 9), null, 'non-integer reading must not fabricate');
  assert.equal(texSubImage2DCallsFromDelta('5', 9), null);
  assert.equal(texSubImage2DCallsFromDelta(5, 5), 0, 'true zero window is a measured value');
  assert.equal(texSubImage2DCallsFromDelta(5, 8), 3);
});

test('M300 probe init script wraps the WebGL2 prototype once and counts calls (teeth)', () => {
  const script = runMountir.TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT;
  assert.equal(typeof script, 'string');
  let origCalls = 0;
  const fakeProto = {
    texSubImage2D(...args) { origCalls += 1; return args.length; },
  };
  const fakeWindow = {};
  const install = new Function('window', 'WebGL2RenderingContext', script);
  install(fakeWindow, { prototype: fakeProto });
  assert.ok(fakeWindow.__mountIRTexSubImage2DProbe, 'probe installed on window');
  assert.equal(fakeWindow.__mountIRTexSubImage2DProbe.count, 0);
  fakeProto.texSubImage2D.call({}, 'a');
  fakeProto.texSubImage2D.call({}, 'b', 'c');
  assert.equal(origCalls, 2, 'original method still invoked');
  assert.equal(fakeWindow.__mountIRTexSubImage2DProbe.count, 2, 'probe counted both calls');
  // Idempotent: a second install must not double-wrap (one call -> +1, not +2).
  install(fakeWindow, { prototype: fakeProto });
  fakeProto.texSubImage2D.call({});
  assert.equal(fakeWindow.__mountIRTexSubImage2DProbe.count, 3, 'second install is a no-op');
});

test('M300 bundle legacy results: texSubImage2DCalls null everywhere, measured layer silent, unverified honest', () => {
  const bundle = buildMountirMeasurementBundle(makeOwnRustResults({ withM300: false }));
  for (const dpr of ['1', '2']) {
    const per = bundle.coldMount.perDpr[dpr];
    assert.equal(per.texSubImage2DCalls, null, `DPR${dpr} cold texSubImage2DCalls null on legacy results`);
    assert.equal(per.hudBurstTexSubImage2DCalls, null);
    assert.equal(per.scrollTexSubImage2DCalls, null);
    assert.equal(per.glyphAtlasLazyBakeMeasureTextCallsTotal, null);
    assert.equal(per.glyphAtlasLazyBakedGlyphCount, null);
    assert.equal(per.realAir1.texSubImage2DCalls, null);
    assert.equal(per.realAir1.glyphAtlasLazyBakeMeasureTextCallsTotal, null);
    assert.equal(per.realAir1.glyphAtlasLazyBakedGlyphCount, null, 'missing page-API count records null on legacy results');
    assert.equal(per.realAir1.glyphAtlasLazyBakedGlyphCountTotal, null);
  }
  assert.equal(bundle.evidenceLayers.measured.some((s) => s.includes('texSubImage2D 子上传次数')), false, 'legacy bundle must not claim measured texSub counts');
  assert.ok(bundle.evidenceLayers.unverified.some((s) => s.includes('逐次计数未落盘')), 'legacy bundle keeps the honest unverified note');
  const md = renderMeasurementBundleMarkdown(bundle);
  assert.equal(md.includes('texSubImage2DCalls (M300)'), false, 'legacy bundle markdown omits M300 rows');
});

test('M300 bundle new results: per-DPR texSub/lazy counters pass through incl. page-API lazyBakedGlyphCount', () => {
  const bundle = buildMountirMeasurementBundle(makeOwnRustResults({ withM300: true }));
  const p1 = bundle.coldMount.perDpr['1'];
  const p2 = bundle.coldMount.perDpr['2'];
  assert.equal(p1.texSubImage2DCalls, 4);
  assert.equal(p2.texSubImage2DCalls, 5);
  assert.equal(p1.hudBurstTexSubImage2DCalls, 0, 'measured zero preserved');
  assert.equal(p1.scrollTexSubImage2DCalls, 2);
  assert.equal(p1.glyphAtlasLazyBakeMeasureTextCallsTotal, 0);
  assert.equal(p1.glyphAtlasLazyBakedGlyphCount, 0, 'cold DPR1 page-API total preserved (true zero)');
  assert.equal(p2.glyphAtlasLazyBakedGlyphCount, 2, 'cold DPR2 page-API total passes through per DPR');
  assert.deepEqual(p1.realAir1, {
    texSubImage2DCalls: 3,
    glyphAtlasLazyBakeMeasureTextCallsDelta: 3,
    glyphAtlasLazyBakeMeasureTextCallsTotal: 3,
    glyphAtlasLazyBakedGlyphCount: 3,
    glyphAtlasLazyBakedGlyphCountTotal: 3,
    glyphAtlasAccountingConsistent: true,
  });
  assert.ok(bundle.evidenceLayers.measured.some((s) => s.includes('GL texSubImage2D 子上传次数')), 'measured layer discloses texSub counts');
  assert.ok(bundle.evidenceLayers.measured.some((s) => s.includes('glyph atlas 懒烘计数')), 'measured layer discloses lazy counters');
  assert.equal(bundle.evidenceLayers.unverified.some((s) => s.includes('逐次计数未落盘')), false, 'measured bundle drops the legacy unverified note');
  const md = renderMeasurementBundleMarkdown(bundle);
  assert.ok(md.includes('texSubImage2DCalls (M300)'), 'bundle markdown renders M300 rows');
  assert.ok(md.includes('cold=4'), 'bundle markdown shows DPR1 cold count');
  assert.ok(md.includes('air1LazyTotal=3'), 'bundle markdown shows lazy total');
  assert.ok(md.includes('coldLazyBakedGlyphCount=0'), 'bundle markdown shows cold lazyBakedGlyphCount');
  assert.ok(md.includes('air1LazyBakedGlyphCount=3'), 'bundle markdown shows AIR1 lazyBakedGlyphCount');
});

test('M300 bundle malformed texSub values fail closed to null instead of throwing or fabricating', () => {
  const results = makeOwnRustResults({ withM300: true });
  results.dprEvidence['1'].texSubImage2DCalls = 'many';
  results.dprEvidence['2'].texSubImage2DCalls = -1;
  results.hudBurst['1'].texSubImage2DCalls = 1.5;
  results.dprEvidence['1'].glyphAtlasLazyBakedGlyphCount = 'three';
  results.realAir1['1'].clashRoyaleAir1.glyphAtlasLazyBakedGlyphCount = 2.5;
  const bundle = buildMountirMeasurementBundle(results);
  assert.equal(bundle.coldMount.perDpr['1'].texSubImage2DCalls, null);
  assert.equal(bundle.coldMount.perDpr['2'].texSubImage2DCalls, null);
  assert.equal(bundle.coldMount.perDpr['1'].hudBurstTexSubImage2DCalls, null);
  assert.equal(bundle.coldMount.perDpr['1'].glyphAtlasLazyBakedGlyphCount, null, 'malformed page-API count fails closed to null');
  assert.equal(bundle.coldMount.perDpr['2'].glyphAtlasLazyBakedGlyphCount, 2, 'well-formed sibling DPR still passes through');
  assert.equal(bundle.coldMount.perDpr['1'].realAir1.glyphAtlasLazyBakedGlyphCount, null, 'fractional AIR1 baked count fails closed to null');
});

test('M300 report committed results stay byte-identical and render M300 rows from committed counters; legacy results inject no M300 rows', () => {
  const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));
  const md = buildMarkdownReport(structuredClone(committed));
  const onDisk = fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'MOUNTIR-PROTOTYPE-REPORT.md'), 'utf8').replace(/\r\n?/g, '\n');
  assert.equal(md, onDisk, 'committed results render byte-identical to the on-disk report');

  // The committed results carry refreshed M300 counters; the rendered row must reproduce the
  // committed per-DPR values read independently from the JSON (no renderer helper reuse).
  const cold = (dpr) => committed.dprEvidence[dpr].texSubImage2DCalls;
  const hud = (dpr) => committed.hudBurst[dpr].texSubImage2DCalls;
  const scroll = (dpr) => committed.scroll[dpr].texSubImage2DCalls;
  const air = (dpr) => committed.realAir1[dpr].clashRoyaleAir1.texSubImage2DCalls;
  const committedCounters = {
    '1': { cold: 1, hud: 6, scroll: 1, air: 3 },
    '2': { cold: 1, hud: 21, scroll: 1, air: 6 },
  };
  for (const dpr of ['1', '2']) {
    assert.equal(cold(dpr), committedCounters[dpr].cold, `committed dprEvidence.${dpr}.texSubImage2DCalls`);
    assert.equal(hud(dpr), committedCounters[dpr].hud, `committed hudBurst.${dpr}.texSubImage2DCalls`);
    assert.equal(scroll(dpr), committedCounters[dpr].scroll, `committed scroll.${dpr}.texSubImage2DCalls`);
    assert.equal(air(dpr), committedCounters[dpr].air, `committed realAir1.${dpr}.clashRoyaleAir1.texSubImage2DCalls`);
  }
  assert.ok(
    md.includes(`| GL \`texSubImage2D\` 子上传次数（M300 窗口增量，WebGL2 原型探针） | cold=${cold('1')}, hudBurst=${hud('1')}, scroll=${scroll('1')}, realAir1=${air('1')} | cold=${cold('2')}, hudBurst=${hud('2')}, scroll=${scroll('2')}, realAir1=${air('2')} |`),
    'committed M300 row matches the committed counter values',
  );

  // Legacy pre-M300 shape: strip every M300 counter / probe field -> no M300 row and no
  // texSubImage2D / lazy-bake token may be injected by the renderer.
  const legacy = structuredClone(committed);
  delete legacy.kernelStepTeeth.texSubImage2DProbeTeethDelta;
  legacy.prototypeFunctionalChecks = (legacy.prototypeFunctionalChecks || [])
    .filter((c) => c.name !== 'texSubImage2DProbeTeethDelta1')
    .map((c) => {
      if (c.name !== 'kernelStepWrapperTeethSyntheticWasmDelta1' || !c.value || typeof c.value !== 'object') return c;
      const value = { ...c.value };
      delete value.texSubImage2DProbeTeethDelta;
      return { ...c, value };
    });
  for (const dpr of ['1', '2']) {
    delete legacy.dprEvidence[dpr].texSubImage2DCalls;
    delete legacy.dprEvidence[dpr].glyphAtlasLazyBakedGlyphCount;
    delete legacy.dprEvidence[dpr].coldMount.kernelPathEvidence.glyphAtlasLazyBakeMeasureTextCallsTotal;
    delete legacy.dprEvidence[dpr].coldMount.kernelPathEvidence.glyphAtlasLazyBakedGlyphCountTotal;
    delete legacy.hudBurst[dpr].texSubImage2DCalls;
    delete legacy.hudBurst[dpr].kernelPathEvidence.glyphAtlasLazyBakeMeasureTextCallsDuringScenario;
    delete legacy.scroll[dpr].texSubImage2DCalls;
    const airRec = legacy.realAir1[dpr].clashRoyaleAir1;
    for (const key of [
      'texSubImage2DCalls',
      'glyphAtlasLazyBakeMeasureTextCallsDelta',
      'glyphAtlasLazyBakeMeasureTextCallsTotal',
      'glyphAtlasLazyBakedGlyphCount',
      'glyphAtlasLazyBakedGlyphCountTotal',
      'glyphAtlasAccountingConsistent',
    ]) delete airRec[key];
  }
  const legacyMd = buildMarkdownReport(legacy);
  assert.equal(legacyMd.includes('texSubImage2D'), false, 'legacy report carries no texSubImage2D token');
  assert.equal(legacyMd.includes('glyph atlas 懒烘'), false, 'legacy report carries no M300 lazy-bake row');
  assert.equal(legacyMd.includes('| GL `texSubImage2D` 子上传次数'), false, 'legacy report has no M300 row');
  assert.notEqual(legacyMd, md, 'committed M300 rows are conditional on the committed counters');
});

test('M300 report new keys render texSub/lazy rows with values', () => {
  const committed = JSON.parse(fs.readFileSync(path.join(AUDIT_DIR, 'reports', 'mountir', 'mountir-results.json'), 'utf8'));
  const results = structuredClone(committed);
  for (const dpr of ['1', '2']) {
    results.dprEvidence[dpr].texSubImage2DCalls = dpr === '1' ? 4 : 5;
    results.hudBurst[dpr].texSubImage2DCalls = 0;
    results.scroll[dpr].texSubImage2DCalls = 2;
    results.dprEvidence[dpr].coldMount.kernelPathEvidence.glyphAtlasLazyBakeMeasureTextCallsTotal = 0;
    results.dprEvidence[dpr].glyphAtlasLazyBakedGlyphCount = dpr === '1' ? 0 : 2;
    const air = results.realAir1[dpr].clashRoyaleAir1;
    air.texSubImage2DCalls = 3;
    air.glyphAtlasLazyBakeMeasureTextCallsDelta = 3;
    air.glyphAtlasLazyBakeMeasureTextCallsTotal = 3;
    air.glyphAtlasLazyBakedGlyphCount = 3;
    air.glyphAtlasAccountingConsistent = true;
  }
  const md = buildMarkdownReport(results);
  assert.ok(md.includes('GL `texSubImage2D` 子上传次数'), 'report renders the texSub row');
  assert.ok(md.includes('cold=4'), 'report shows DPR1 cold count');
  assert.ok(md.includes('hudBurst=0'), 'report shows measured zero hud count');
  assert.ok(md.includes('glyph atlas 懒烘'), 'report renders the lazy row');
  assert.ok(md.includes('realAir1=3'), 'report shows real-AIR1 lazy total');
  assert.ok(md.includes('coldBaked=0'), 'report shows DPR1 cold lazyBakedGlyphCount');
  assert.ok(md.includes('air1Baked=3'), 'report shows real-AIR1 lazyBakedGlyphCount delta');
});

test('M300 runner source wiring: probe installed on every measured page, teeth check present', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'mountir', 'run-mountir.mjs'), 'utf8');
  const installs = src.split('addInitScript(TEX_SUB_IMAGE_2D_PROBE_INIT_SCRIPT)').length - 1;
  assert.ok(installs >= 5, `probe must be installed before page scripts on cold/hud/scroll/air1/teeth pages, got ${installs}`);
  assert.ok(src.includes('texSubImage2DCalls: texSubImage2DCallsFromDelta'), 'Node-side delta helper wired into scenario returns');
  assert.ok(src.includes('texSubImage2DCalls: texSubDelta'), 'real-AIR1 clash record carries texSubImage2DCalls');
  assert.ok(src.includes('texSubImage2DProbeTeethDelta: texSubTeethDelta'), 'teeth scenario records the probe delta');
  assert.ok(src.includes('texSubImage2DProbeTeethDelta1'), 'post-check asserts probe teeth');
  assert.ok(src.includes('window.__mountIRTexSubImage2DProbe'), 'scenario evaluates read the probe');
  // M300-R2 (P2-1): lazyBakedGlyphCount must be read from the page API in both the cold and
  // real-AIR1 evaluates, and recorded under the results keys the bundle/report consume.
  assert.ok(src.includes('state.lazyBakedGlyphCount'), 'runner reads glyphAtlasState.lazyBakedGlyphCount');
  assert.ok(src.includes('glyphAtlasLazyBakedGlyphCount: lazyBakedGlyphCount'), 'cold evaluate records the page-API count');
  assert.ok(src.includes('glyphAtlasLazyBakedGlyphCount: meta.glyphAtlasLazyBakedGlyphCount'), 'cold return carries the count');
  assert.ok(src.includes('glyphAtlasLazyBakedGlyphCount: glyphAtlasLazyBakedGlyphCountDelta'), 'real-AIR1 clash record carries the window delta');
  assert.ok(src.includes('glyphAtlasLazyBakedGlyphCountTotal: glyphAtlasLazyBakedGlyphCountTotal'), 'real-AIR1 clash record carries the page-API total');
});
