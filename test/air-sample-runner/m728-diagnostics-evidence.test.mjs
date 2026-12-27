// M728: follow-ups to M696/M713 — the standard sample report must surface the
// media/image evidence (imageResources: svg error counts, gate timeouts) and the
// assembly evidence (lastFrame instanceCount/drawCalls drawn counts) that M696 had
// to recover with a raw-diagnostics probe, plus layout/documentSync counters.
// Recorded-only (M622/M713 precedent): these blocks never fail the report by
// themselves; missing/junk values stay null. Per-source lists/lastError/
// resourceMap/baseUrl were dropped here under the M728 contract; M766 (M760 #4)
// now surfaces them bounded (pendingSources capped at 5 with the full count in
// ...Total, URLs/errors truncated, gate.pendingSince beside the counters) —
// the dedicated assertions below follow the M766 contract, M728 counters unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  shapeDiagnosticsSummary,
  buildSampleReport,
} from '../../tools/air-sample-runner/run-sample.mjs';
import {
  makePassingProbe,
  makePassingSample,
  makePassingScreenshotBytes,
} from './fixtures.mjs';

function sampleWithEvidence({ imageResources, assembly, layout, documentSync } = {}) {
  const base = makePassingSample();
  const diagnostics = { ...base.diagnostics };
  if (imageResources !== undefined) diagnostics.imageResources = imageResources;
  if (assembly !== undefined) diagnostics.assembly = assembly;
  if (layout !== undefined) diagnostics.layout = layout;
  if (documentSync !== undefined) diagnostics.documentSync = documentSync;
  return { ...base, diagnostics };
}

// Shapes mirroring the M696 boxhead probe (wt-696 boxhead-introspect.json): the
// standard report previously dropped every one of these values.
const BOXHEAD_ASSEMBLY = {
  version: 'air-assembly/1',
  diagnostics: {
    engine: 'air-native',
    ready: true,
    frameCount: 4,
    layoutCount: 3,
    drawnBoxes: 0,
    drawnTextRuns: 0,
    drawnGlyphs: 0,
    drawCalls: 0,
    errorCount: 0,
    lastFrame: {
      frameMs: 486.2, layoutMs: null, buildMs: 485.1, uploadMs: 0.1, drawMs: 0.9,
      instanceCount: 0, drawCalls: 0, textureUploads: 0,
    },
  },
  stats: { framesAttempted: 4, renderedFrames: 4, failedFrames: 0, lastInstanceCount: 0 },
};

const BOXHEAD_IMAGE_RESOURCES = {
  state: 'ready',
  pending: 0,
  gatedFrames: 10,
  gate: { timeoutMs: 5000, pendingSince: null, elapsedMs: 0, timedOut: false, oldestPendingAgeMs: null, timeouts: 0, failOpenFrames: 0 },
  docImages: { loadCalls: 22, decoded: 22, failed: 0, pending: 0, fetchCalls: 22, decodeCalls: 22, dataUrlCalls: 0, pendingSources: [] },
  svg: { entries: 14, pending: 0, ready: 0, error: 14, decodeInFlight: 0, decodedTotal: 0, failedTotal: 14, lastError: 'decodeImage failed', pendingSources: [], renderPlanSupported: false },
  textures: { uploaded: 22, failed: 0, lastError: null, pages: 1, poolFree: 0, poolRetired: 0, reused: 0, highWater: 1 },
  resourceMap: { size: 14 },
};

test('m728 diagnostics: imageResources svg/gate/texture counters are surfaced (M766: lists bounded, resourceMap/lastError kept)', () => {
  const summary = shapeDiagnosticsSummary(sampleWithEvidence({
    imageResources: BOXHEAD_IMAGE_RESOURCES,
  }));
  assert.equal(summary.imageResources.state, 'ready');
  assert.equal(summary.imageResources.pending, 0);
  assert.equal(summary.imageResources.gatedFrames, 10);
  assert.equal(summary.imageResources.svg.entries, 14);
  assert.equal(summary.imageResources.svg.error, 14);
  assert.equal(summary.imageResources.svg.failedTotal, 14);
  assert.equal(summary.imageResources.svg.renderPlanSupported, false);
  assert.equal(summary.imageResources.docImages.decoded, 22);
  assert.equal(summary.imageResources.gate.timedOut, false);
  assert.equal(summary.imageResources.gate.timeouts, 0);
  assert.equal(summary.imageResources.textures.uploaded, 22);
  assert.equal(summary.imageResources.textures.failed, 0);
  // M766 (M760 #4) superseded the M728 "lists dropped" shaping: per-source lists are
  // now surfaced bounded (cap 5, full count in ...Total), svg.lastError/textures.lastError
  // ride beside the counters, resourceMap counters and gate.pendingSince are kept, and
  // the baseUrl block stays null when the boot omits it. The full M766 contract (cap,
  // truncation, junk dropping) is pinned in m766-runner-diagnostics.test.mjs; here the
  // boxhead probe's empty lists / lastError string / pendingSince=null pass through.
  assert.deepEqual(summary.imageResources.svg.pendingSources, []);
  assert.equal(summary.imageResources.svg.pendingSourcesTotal, 0);
  assert.deepEqual(summary.imageResources.docImages.pendingSources, []);
  assert.equal(summary.imageResources.docImages.pendingSourcesTotal, 0);
  assert.equal(summary.imageResources.svg.lastError, 'decodeImage failed');
  assert.equal(summary.imageResources.textures.lastError, null);
  assert.equal(summary.imageResources.gate.pendingSince, null);
  assert.deepEqual(summary.imageResources.resourceMap, {
    size: 14, syncedSvg: null, syncedDoc: null, aliasedDoc: null, replaced: null, removed: null,
  });
  assert.equal(summary.imageResources.baseUrl, null);
});

test('m728 diagnostics: gate timeout evidence (timedOut/failOpenFrames) is carried verbatim', () => {
  const summary = shapeDiagnosticsSummary(sampleWithEvidence({
    imageResources: {
      state: 'pending',
      pending: 3,
      gatedFrames: 12,
      gate: { timeoutMs: 1500, elapsedMs: 1600, timedOut: true, oldestPendingAgeMs: 1600, timeouts: 1, failOpenFrames: 12 },
      svg: { entries: 2, pending: 1, ready: 1, error: 0 },
      docImages: { pending: 2, pendingSources: [{ id: 1, src: 'a.png', ageMs: 1600 }] },
    },
  }));
  assert.equal(summary.imageResources.state, 'pending');
  assert.equal(summary.imageResources.pending, 3);
  assert.equal(summary.imageResources.gate.timedOut, true);
  assert.equal(summary.imageResources.gate.timeouts, 1);
  assert.equal(summary.imageResources.gate.failOpenFrames, 12);
  assert.equal(summary.imageResources.gate.oldestPendingAgeMs, 1600);
  assert.equal(summary.imageResources.docImages.pending, 2);
  // M766: the per-source pending list is surfaced bounded instead of dropped (cap 5,
  // full count in pendingSourcesTotal); this fixture's single entry rides verbatim
  // except missing url/startedAt, which stay null.
  assert.deepEqual(summary.imageResources.docImages.pendingSources, [
    { id: 1, src: 'a.png', url: null, startedAt: null, ageMs: 1600 },
  ]);
  assert.equal(summary.imageResources.docImages.pendingSourcesTotal, 1);
});

test('m728 diagnostics: assembly lastFrame counters expose instanceCount=0 (M696 boxhead shape)', () => {
  const summary = shapeDiagnosticsSummary(sampleWithEvidence({
    assembly: BOXHEAD_ASSEMBLY,
    layout: { captures: 4, boxes: 376, providerCalls: 7, hits: 7, runtimeHits: 7, runtimeQueries: 7, fallbackHits: 0, rootFallback: 0, misses: 0, attached: true, pairedNodes: 1121, runtimeQuery: true },
    documentSync: { pairedNodes: 1121, syncedRecords: 292, styleRecords: 2224 },
  }));
  assert.equal(summary.assembly.present, true);
  assert.equal(summary.assembly.engine, 'air-native');
  assert.equal(summary.assembly.frameCount, 4);
  assert.equal(summary.assembly.instanceCount, 0);
  assert.equal(summary.assembly.lastInstanceCount, 0);
  assert.equal(summary.assembly.drawnBoxes, 0);
  assert.equal(summary.assembly.drawnTextRuns, 0);
  assert.equal(summary.assembly.drawnGlyphs, 0);
  assert.equal(summary.assembly.drawCalls, 0);
  assert.equal(summary.assembly.textureUploads, 0);
  assert.equal(summary.layout.boxes, 376);
  assert.equal(summary.layout.pairedNodes, 1121);
  assert.equal(summary.layout.misses, 0);
  assert.equal('attached' in summary.layout, false);
  assert.equal(summary.documentSync.pairedNodes, 1121);
  assert.equal(summary.documentSync.syncedRecords, 292);
  assert.equal(summary.documentSync.styleRecords, 2224);
});

test('m728 diagnostics: brick assembly counters (instanceCount>0) pass through the stats fallback', () => {
  const summary = shapeDiagnosticsSummary(sampleWithEvidence({
    assembly: {
      stats: {
        frameCount: 4,
        layoutCount: 1,
        lastInstanceCount: 574,
        lastFrame: { instanceCount: 574, drawCalls: 2, textureUploads: 0 },
      },
      diagnostics: {
        engine: 'air-native',
        frameCount: 4,
        layoutCount: 1,
        drawnBoxes: 24,
        drawnTextRuns: 49,
        drawnGlyphs: 237,
        drawCalls: 2,
        errorCount: 0,
        // No lastFrame on diagnostics: stats.lastFrame must supply the counters.
      },
    },
  }));
  assert.equal(summary.assembly.instanceCount, 574);
  assert.equal(summary.assembly.lastInstanceCount, 574);
  assert.equal(summary.assembly.drawCalls, 2);
  assert.equal(summary.assembly.drawnBoxes, 24);
  assert.equal(summary.assembly.drawnGlyphs, 237);
  assert.equal(summary.assembly.textureUploads, 0);
});

test('m728 diagnostics: absent or junk evidence stays null (never fabricated, never throws)', () => {
  const legacy = shapeDiagnosticsSummary(makePassingSample());
  assert.equal(legacy.imageResources, null);
  assert.equal(legacy.assembly, null);
  assert.equal(legacy.layout, null);
  assert.equal(legacy.documentSync, null);

  const junk = shapeDiagnosticsSummary(sampleWithEvidence({
    imageResources: {
      state: 42,
      pending: '3',
      gatedFrames: Number.NaN,
      gate: { timedOut: 'yes', timeouts: Number.POSITIVE_INFINITY },
      svg: null,
      docImages: [{ src: 'array-instead-of-object' }],
    },
    assembly: { diagnostics: { lastFrame: { instanceCount: '0' }, drawnBoxes: Number.NaN } },
    layout: 'not-an-object',
    documentSync: { pairedNodes: {} },
  }));
  assert.equal(junk.imageResources.state, null);
  assert.equal(junk.imageResources.pending, null);
  assert.equal(junk.imageResources.gatedFrames, null);
  assert.equal(junk.imageResources.gate.timedOut, null);
  assert.equal(junk.imageResources.gate.timeouts, null);
  assert.equal(junk.imageResources.svg, null);
  assert.equal(junk.imageResources.docImages, null);
  assert.equal(junk.assembly.instanceCount, null);
  assert.equal(junk.assembly.drawnBoxes, null);
  assert.equal(junk.layout, null);
  assert.equal(junk.documentSync.pairedNodes, null);

  const empty = shapeDiagnosticsSummary(null);
  assert.equal(empty.imageResources, null);
  assert.equal(empty.assembly, null);
});

test('m728 report: zero-instance/svg-error evidence is recorded but does not fail a passing report', () => {
  const sample = sampleWithEvidence({
    imageResources: BOXHEAD_IMAGE_RESOURCES,
    assembly: BOXHEAD_ASSEMBLY,
    layout: { boxes: 376, pairedNodes: 1121 },
    documentSync: { pairedNodes: 1121, syncedRecords: 292, styleRecords: 2224 },
  });
  const report = buildSampleReport({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:0',
    sample,
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.diagnostics.imageResources.svg.error, 14);
  assert.equal(report.diagnostics.assembly.instanceCount, 0);
  assert.equal(report.diagnostics.layout.boxes, 376);
  assert.equal(report.pass, true);
});
