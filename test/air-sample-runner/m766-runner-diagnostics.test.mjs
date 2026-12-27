// M766 (M760 #4): runner report per-source diagnostics — bounded pendingSources
// (docImages + svg), svg.lastError / textures.lastError strings, gate.pendingSince,
// resourceMap counters and the imageResources.baseUrl block must survive shaping in
// diagnostics.imageResources instead of being silently dropped (M728 reduced the lists
// to counts). Recorded-only like M728: they never fail the report by themselves;
// missing/junk values stay null, lists are capped at 5 with the full count kept, and
// entry URLs / error strings are truncated. Shapes mirror boot.mjs buildMediaSnapshot
// (docImages {id,src,url,startedAt,ageMs}, svg {key,startedAt,ageMs}, lastError strings,
// resourceMap counters, baseUrl {url,cached,resolves,liveDocImages,scanPending}).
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

function sampleWithImageResources(imageResources) {
  const base = makePassingSample();
  return { ...base, diagnostics: { ...base.diagnostics, imageResources } };
}

const FULL_IMAGE_RESOURCES = {
  state: 'pending',
  pending: 9,
  gatedFrames: 4,
  gate: { timeoutMs: 5000, pendingSince: 12345, elapsedMs: 1600, timedOut: true, oldestPendingAgeMs: 1600, timeouts: 1, failOpenFrames: 12 },
  docImages: {
    loadCalls: 30, decoded: 20, failed: 0, pending: 9, fetchCalls: 30, decodeCalls: 20, dataUrlCalls: 10,
    pendingSources: [
      { id: 1, src: 'a.png', url: 'http://127.0.0.1/game/a.png', startedAt: 1000, ageMs: 1600 },
      { id: 2, src: 'b.png', url: 'http://127.0.0.1/game/b.png', startedAt: 1100, ageMs: 1500 },
      { id: 3, src: 'c.png', url: 'http://127.0.0.1/game/c.png', startedAt: 1200, ageMs: 1400 },
      { id: 4, src: 'd.png', url: 'http://127.0.0.1/game/d.png', startedAt: 1300, ageMs: 1300 },
      { id: 5, src: 'e.png', url: 'http://127.0.0.1/game/e.png', startedAt: 1400, ageMs: 1200 },
      { id: 6, src: 'f.png', url: 'http://127.0.0.1/game/f.png', startedAt: 1500, ageMs: 1100 },
      { id: 7, src: 'g.png', url: 'http://127.0.0.1/game/g.png', startedAt: 1600, ageMs: 1000 },
    ],
  },
  svg: {
    entries: 3, pending: 2, ready: 1, error: 0, decodeInFlight: 2, decodedTotal: 1, failedTotal: 0,
    lastError: 'decodeImage failed: bad svg',
    pendingSources: [
      { key: 'icon-a', startedAt: 1100, ageMs: 1500 },
      { key: 'icon-b', startedAt: 1200, ageMs: 1400 },
    ],
    renderPlanSupported: false,
  },
  textures: { uploaded: 20, failed: 1, lastError: 'no free boot image texture page', pages: 1, poolFree: 0, poolRetired: 0, reused: 0, highWater: 1 },
  resourceMap: { size: 36, syncedSvg: 3, syncedDoc: 20, aliasedDoc: 5, replaced: 1, removed: 2 },
  baseUrl: { url: 'http://127.0.0.1:0/game/boxhead/', cached: true, resolves: 4, liveDocImages: 22, scanPending: false },
};

test('m766 diagnostics: bounded pendingSources/lastError/gate.pendingSince/resourceMap/baseUrl are exposed', () => {
  const summary = shapeDiagnosticsSummary(sampleWithImageResources(FULL_IMAGE_RESOURCES));
  const ir = summary.imageResources;

  // gate.pendingSince rides beside the M728 gate counters (raw boot ms timestamp).
  assert.equal(ir.gate.pendingSince, 12345);
  assert.equal(ir.gate.timedOut, true);
  assert.equal(ir.gate.timeouts, 1);
  assert.equal(ir.gate.elapsedMs, 1600);

  // docImages pendingSources: first 5 entries, full count preserved, verbatim fields.
  assert.equal(ir.docImages.pendingSources.length, 5);
  assert.equal(ir.docImages.pendingSourcesTotal, 7);
  assert.deepEqual(ir.docImages.pendingSources[0], {
    id: 1,
    src: 'a.png',
    url: 'http://127.0.0.1/game/a.png',
    startedAt: 1000,
    ageMs: 1600,
  });
  assert.equal(ir.docImages.pendingSources[4].id, 5);

  // svg pendingSources + lastError string.
  assert.deepEqual(ir.svg.pendingSources, [
    { key: 'icon-a', startedAt: 1100, ageMs: 1500 },
    { key: 'icon-b', startedAt: 1200, ageMs: 1400 },
  ]);
  assert.equal(ir.svg.pendingSourcesTotal, 2);
  assert.equal(ir.svg.lastError, 'decodeImage failed: bad svg');

  // textures lastError string rides beside the upload counters.
  assert.equal(ir.textures.lastError, 'no free boot image texture page');
  assert.equal(ir.textures.uploaded, 20);
  assert.equal(ir.textures.failed, 1);

  // resourceMap counters + baseUrl block (previously dropped entirely).
  assert.deepEqual(ir.resourceMap, { size: 36, syncedSvg: 3, syncedDoc: 20, aliasedDoc: 5, replaced: 1, removed: 2 });
  assert.deepEqual(ir.baseUrl, {
    url: 'http://127.0.0.1:0/game/boxhead/',
    cached: true,
    resolves: 4,
    liveDocImages: 22,
    scanPending: false,
  });
});

test('m766 diagnostics: pendingSince null-when-idle and clear lastErrors stay null', () => {
  const summary = shapeDiagnosticsSummary(sampleWithImageResources({
    state: 'ready',
    pending: 0,
    gatedFrames: 0,
    gate: { timeoutMs: null, pendingSince: null, elapsedMs: 0, timedOut: false, oldestPendingAgeMs: null, timeouts: 0, failOpenFrames: 0 },
    docImages: { pending: 0, pendingSources: [] },
    svg: { entries: 0, pending: 0, ready: 0, error: 0, lastError: null, pendingSources: [], renderPlanSupported: false },
    textures: { uploaded: 0, failed: 0, lastError: null, pages: 0 },
    resourceMap: { size: 0 },
    baseUrl: { url: null, cached: false, resolves: 0, liveDocImages: 0, scanPending: true },
  }));
  assert.equal(summary.imageResources.gate.pendingSince, null);
  assert.equal(summary.imageResources.gate.timedOut, false);
  assert.equal(summary.imageResources.svg.lastError, null);
  assert.equal(summary.imageResources.textures.lastError, null);
  assert.deepEqual(summary.imageResources.docImages.pendingSources, []);
  assert.equal(summary.imageResources.docImages.pendingSourcesTotal, 0);
  assert.deepEqual(summary.imageResources.svg.pendingSources, []);
  assert.equal(summary.imageResources.resourceMap.size, 0);
  assert.equal(summary.imageResources.baseUrl.url, null);
  assert.equal(summary.imageResources.baseUrl.cached, false);
  assert.equal(summary.imageResources.baseUrl.scanPending, true);
});

test('m766 diagnostics: missing pending lists stay null (never fabricated from counters)', () => {
  const summary = shapeDiagnosticsSummary(sampleWithImageResources({
    state: 'pending',
    pending: 3,
    gate: { timedOut: true },
    docImages: { pending: 2 },
    svg: { pending: 1, entries: 2 },
    textures: { uploaded: 1 },
  }));
  assert.equal(summary.imageResources.docImages.pendingSources, null);
  assert.equal(summary.imageResources.docImages.pendingSourcesTotal, null);
  assert.equal(summary.imageResources.svg.pendingSources, null);
  assert.equal(summary.imageResources.svg.pendingSourcesTotal, null);
  assert.equal(summary.imageResources.svg.lastError, null);
  assert.equal(summary.imageResources.textures.lastError, null);
  assert.equal(summary.imageResources.gate.pendingSince, null);
  assert.equal(summary.imageResources.resourceMap, null);
  assert.equal(summary.imageResources.baseUrl, null);
});

test('m766 diagnostics: long URLs/keys/errors are truncated, junk entries dropped', () => {
  const longUrl = `http://127.0.0.1/${'x'.repeat(400)}.png`;
  const longError = 'e'.repeat(500);
  const summary = shapeDiagnosticsSummary(sampleWithImageResources({
    docImages: {
      pending: 3,
      pendingSources: [
        { id: 1, src: longUrl, url: longUrl, startedAt: 1000, ageMs: 100 },
        null,
        'junk-entry',
        { id: 'two', src: 42, url: null, startedAt: 'now', ageMs: Number.NaN },
      ],
    },
    svg: {
      lastError: longError,
      pendingSources: [{ key: 'k'.repeat(400), startedAt: 1000, ageMs: 100 }],
    },
    textures: { lastError: { code: 'UPLOAD_FAILED', message: 'boom' } },
  }));
  assert.equal(summary.imageResources.docImages.pendingSources.length, 2);
  assert.equal(summary.imageResources.docImages.pendingSourcesTotal, 4);
  assert.equal(summary.imageResources.docImages.pendingSources[0].src.length, 240);
  assert.equal(summary.imageResources.docImages.pendingSources[0].url.length, 240);
  assert.deepEqual(summary.imageResources.docImages.pendingSources[1], {
    id: 'two', src: null, url: null, startedAt: null, ageMs: null,
  });
  assert.equal(summary.imageResources.svg.lastError.length, 240);
  assert.equal(summary.imageResources.svg.pendingSources[0].key.length, 240);
  assert.equal(summary.imageResources.textures.lastError, 'UPLOAD_FAILED: boom');
});

test('m766 diagnostics: junk pendingSources/lastError/baseUrl values stay null (never fabricated, never throws)', () => {
  const summary = shapeDiagnosticsSummary(sampleWithImageResources({
    gate: { pendingSince: '12345', timedOut: 'yes' },
    docImages: { pendingSources: 'a.png,b.png' },
    svg: { lastError: 42, pendingSources: { key: 'not-an-array' } },
    textures: { lastError: {} },
    resourceMap: { size: '36' },
    baseUrl: { url: 42, cached: 'true', resolves: Number.POSITIVE_INFINITY, liveDocImages: {}, scanPending: 1 },
  }));
  assert.equal(summary.imageResources.gate.pendingSince, null);
  assert.equal(summary.imageResources.gate.timedOut, null);
  assert.equal(summary.imageResources.docImages.pendingSources, null);
  assert.equal(summary.imageResources.docImages.pendingSourcesTotal, null);
  assert.equal(summary.imageResources.svg.lastError, null);
  assert.equal(summary.imageResources.svg.pendingSources, null);
  assert.equal(summary.imageResources.textures.lastError, null);
  assert.equal(summary.imageResources.resourceMap.size, null);
  assert.equal(summary.imageResources.baseUrl.url, null);
  assert.equal(summary.imageResources.baseUrl.cached, null);
  assert.equal(summary.imageResources.baseUrl.resolves, null);
  assert.equal(summary.imageResources.baseUrl.liveDocImages, null);
  assert.equal(summary.imageResources.baseUrl.scanPending, null);
});

test('m766 report: per-source evidence is recorded but does not fail a passing report', () => {
  const report = buildSampleReport({
    gameId: 'boxhead',
    baseUrl: 'http://127.0.0.1:0',
    sample: sampleWithImageResources(FULL_IMAGE_RESOURCES),
    probe: makePassingProbe(),
    screenshotBytes: makePassingScreenshotBytes(),
    consoleMessages: [],
    pageErrors: [],
  }, { minFrames: 3 });
  assert.equal(report.diagnostics.imageResources.gate.pendingSince, 12345);
  assert.equal(report.diagnostics.imageResources.docImages.pendingSources[0].src, 'a.png');
  assert.equal(report.diagnostics.imageResources.svg.lastError, 'decodeImage failed: bad svg');
  assert.equal(report.diagnostics.imageResources.resourceMap.size, 36);
  assert.equal(report.diagnostics.imageResources.baseUrl.url, 'http://127.0.0.1:0/game/boxhead/');
  assert.equal(report.pass, true);
});
