import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateSync } from 'node:zlib';

import {
  decodePng,
  encodePng,
  computeDiffStats,
  diffPixels,
  maxChannelDiff,
  inkMass,
  diffBoundingBox,
  perRegionStats,
  evaluatePixelGate,
  PngFormatError,
} from '../../tools/air-gate/png-diff.mjs';
import {
  checkDiagnosticsSnapshot,
  assertDiagnosticsSnapshot,
  summarizeFrame,
  evaluateDiagnosticsGate,
} from '../../tools/air-gate/diagnostics-check.mjs';
import {
  decodeInstances,
  validateInstances,
  validateRenderedRuns,
  validateRenderPlan,
  detectZeroSizeAnomalies,
  assertNoDomUiEvidence,
  evaluateRenderRunGate,
} from '../../tools/air-gate/render-run-check.mjs';
import { createVirtualClock, createFrameDriver } from '../../tools/air-gate/virtual-clock.mjs';
import { computeRecall, strictRecallPass, evaluateRecallGate } from '../../tools/air-gate/recall.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';

// ---- synthetic PNG fixture helpers (independent chunk writer) ----

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32Local(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32Local(out.subarray(4, 8 + data.length)), false);
  return out;
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function predictor(filter, left, up, upLeft) {
  if (filter === 0) return 0;
  if (filter === 1) return left;
  if (filter === 2) return up;
  if (filter === 3) return Math.floor((left + up) / 2);
  return paeth(left, up, upLeft);
}

function makePng({ width, height, colorType, bitDepth = 8, interlace = 0, reconRows, filter = 0 }) {
  const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : 4;
  const bpp = channels;
  const rawParts = [];
  let prior = new Uint8Array(width * channels);
  for (let y = 0; y < height; y++) {
    const recon = reconRows[y];
    const filt = new Uint8Array(recon.length);
    for (let i = 0; i < recon.length; i++) {
      const left = i >= bpp ? recon[i - bpp] : 0;
      const up = prior[i];
      const upLeft = i >= bpp ? prior[i - bpp] : 0;
      filt[i] = (recon[i] - predictor(filter, left, up, upLeft)) & 0xff;
    }
    rawParts.push(new Uint8Array([filter]), filt);
    prior = recon;
  }
  const raw = new Uint8Array(rawParts.reduce((s, p) => s + p.length, 0));
  let pos = 0;
  for (const part of rawParts) {
    raw.set(part, pos);
    pos += part.length;
  }
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, width, false);
  dv.setUint32(4, height, false);
  ihdr[8] = bitDepth;
  ihdr[9] = colorType;
  ihdr[12] = interlace;
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  const parts = [sig, chunk('IHDR', ihdr), chunk('IDAT', new Uint8Array(deflateSync(raw))), chunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let o = 0;
  for (const part of parts) {
    out.set(part, o);
    o += part.length;
  }
  return out;
}

function rgbaImage(width, height, fill) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    data[i * 4] = fill[0];
    data[i * 4 + 1] = fill[1];
    data[i * 4 + 2] = fill[2];
    data[i * 4 + 3] = fill[3];
  }
  return { width, height, data };
}

function validSnapshot(overrides = {}) {
  return {
    engine: 'air-native',
    ready: true,
    frameCount: 3,
    layoutCount: 1,
    drawnBoxes: 1,
    drawnTextRuns: 1,
    drawnGlyphs: 2,
    drawCalls: 2,
    nonBlankSample: { alphaPixelRatio: 0.5 },
    renderedRuns: [
      { kind: 'text', rect: [0, 0, 10, 10], text: 'Hi', instanceIndex: 0 },
      { kind: 'box', rect: [0, 0, 5, 5], instanceIndex: 1 },
    ],
    lastFrame: {
      frameMs: 16,
      layoutMs: null,
      buildMs: null,
      uploadMs: null,
      drawMs: 2,
      instanceCount: 2,
      drawCalls: 1,
      textureUploads: 0,
    },
    timing: { bootPrewarmMs: 5, mountMs: null, firstFrameMs: 12 },
    ...overrides,
  };
}

function instanceBuffer(specs) {
  const buffer = new Float32Array(specs.length * INSTANCE_STRIDE_FLOATS);
  specs.forEach((spec, i) => {
    writeInstance(buffer, i, {
      aPosSize: spec.posSize ?? [0, 0, 10, 10],
      aParams: spec.params ?? [RENDER_KIND.BOX, 0, -1, 0],
      aColor: spec.color ?? [1, 0, 0, 1],
    });
  });
  return buffer;
}

// ---- png-diff: decode ----

test('png: encodePng/decodePng round-trips RGBA pixels', () => {
  const img = rgbaImage(3, 2, [10, 20, 30, 255]);
  img.data[4] = 99;
  const decoded = decodePng(encodePng(img));
  assert.equal(decoded.width, 3);
  assert.equal(decoded.height, 2);
  assert.equal(decoded.colorType, 6);
  assert.deepEqual([...decoded.data], [...img.data]);
});

test('png: decodePng expands 8-bit grayscale to RGBA', () => {
  const png = makePng({
    width: 2, height: 1, colorType: 0,
    reconRows: [new Uint8Array([7, 200])],
  });
  const decoded = decodePng(png);
  assert.deepEqual([...decoded.data], [7, 7, 7, 255, 200, 200, 200, 255]);
});

test('png: decodePng expands 8-bit RGB to RGBA with opaque alpha', () => {
  const png = makePng({
    width: 2, height: 1, colorType: 2,
    reconRows: [new Uint8Array([1, 2, 3, 4, 5, 6])],
  });
  const decoded = decodePng(png);
  assert.deepEqual([...decoded.data], [1, 2, 3, 255, 4, 5, 6, 255]);
});

for (const filter of [0, 1, 2, 3, 4]) {
  test(`png: decodePng reconstructs filter type ${filter} scanlines`, () => {
    const width = 4;
    const height = 3;
    const reconRows = [];
    for (let y = 0; y < height; y++) {
      const row = new Uint8Array(width * 4);
      for (let i = 0; i < row.length; i++) row[i] = (y * 37 + i * 11 + 5) & 0xff;
      reconRows.push(row);
    }
    const png = makePng({ width, height, colorType: 6, reconRows, filter });
    const decoded = decodePng(png);
    const expected = [];
    for (const row of reconRows) expected.push(...row);
    assert.deepEqual([...decoded.data], expected);
  });
}

test('png: decodePng rejects a bad signature', () => {
  const png = encodePng(rgbaImage(1, 1, [0, 0, 0, 255]));
  png[0] = 0;
  assert.throws(() => decodePng(png), PngFormatError);
});

test('png: decodePng rejects palette color type', () => {
  const png = makePng({ width: 1, height: 1, colorType: 3, reconRows: [new Uint8Array([0])] });
  assert.throws(() => decodePng(png), /color type 3/);
});

test('png: decodePng rejects 16-bit depth', () => {
  const png = makePng({ width: 1, height: 1, colorType: 6, bitDepth: 16, reconRows: [new Uint8Array([0, 0, 0, 0])] });
  assert.throws(() => decodePng(png), /bit depth 16/);
});

test('png: decodePng rejects interlaced images', () => {
  const png = makePng({ width: 1, height: 1, colorType: 6, interlace: 1, reconRows: [new Uint8Array([0, 0, 0, 0])] });
  assert.throws(() => decodePng(png), /interlaced/);
});

test('png: decodePng rejects CRC corruption', () => {
  const png = encodePng(rgbaImage(2, 2, [1, 2, 3, 255]));
  const idatAt = png.findIndex((b, i) => b === 73 && png[i + 1] === 68 && png[i + 2] === 65 && png[i + 3] === 84);
  assert.ok(idatAt > 0);
  png[idatAt + 6] ^= 0xff;
  assert.throws(() => decodePng(png), /CRC/);
});

test('png: decodePng rejects truncated input', () => {
  const png = encodePng(rgbaImage(2, 2, [1, 2, 3, 255]));
  assert.throws(() => decodePng(png.subarray(0, 20)), PngFormatError);
});

test('png: encodePng output is deterministic across calls', () => {
  const img = rgbaImage(4, 4, [9, 8, 7, 255]);
  const a = encodePng(img);
  const b = encodePng(img);
  assert.deepEqual([...a], [...b]);
});

// ---- png-diff: metrics + gate ----

test('diff: identical images produce zero diff and null bbox', () => {
  const a = rgbaImage(4, 4, [10, 10, 10, 255]);
  const b = rgbaImage(4, 4, [10, 10, 10, 255]);
  const stats = computeDiffStats(a, b);
  assert.equal(stats.diffPixels, 0);
  assert.equal(stats.maxChannelDiff, 0);
  assert.equal(stats.diffBoundingBox, null);
  assert.equal(diffPixels(a, b), 0);
});

test('diff: single changed pixel is located by bbox and max diff', () => {
  const a = rgbaImage(4, 4, [0, 0, 0, 255]);
  const b = rgbaImage(4, 4, [0, 0, 0, 255]);
  b.data[(1 * 4 + 2) * 4] = 80;
  const stats = computeDiffStats(a, b);
  assert.equal(stats.diffPixels, 1);
  assert.equal(stats.maxChannelDiff, 80);
  assert.deepEqual(
    [stats.diffBoundingBox.minX, stats.diffBoundingBox.minY, stats.diffBoundingBox.maxX, stats.diffBoundingBox.maxY],
    [2, 1, 2, 1],
  );
  assert.equal(maxChannelDiff(a, b), 80);
  assert.equal(diffBoundingBox(a, b).width, 1);
});

test('diff: tolerance boundary counts only diffs strictly above tolerance', () => {
  const a = rgbaImage(2, 1, [100, 100, 100, 255]);
  const b = rgbaImage(2, 1, [100, 100, 100, 255]);
  b.data[0] = 110; // diff 10 == tolerance -> not counted
  b.data[4] = 111; // diff 11 > tolerance -> counted
  const stats = computeDiffStats(a, b, { tolerance: 10 });
  assert.equal(stats.diffPixels, 1);
  assert.equal(stats.maxChannelDiff, 11);
});

test('diff: inkMass scales max-channel diffs over (255 * pixels)', () => {
  const a = rgbaImage(2, 1, [0, 0, 0, 255]);
  const b = rgbaImage(2, 1, [0, 0, 0, 255]);
  b.data[0] = 255; // one pixel fully different on one channel
  const value = inkMass(a, b);
  assert.ok(Math.abs(value - 1 / 2) < 1e-12, `inkMass ${value}`);
});

test('diff: size mismatch throws RangeError', () => {
  assert.throws(() => computeDiffStats(rgbaImage(2, 2, [0, 0, 0, 255]), rgbaImage(3, 2, [0, 0, 0, 255])), RangeError);
});

test('diff: accepts encoded PNG bytes directly', () => {
  const a = encodePng(rgbaImage(2, 2, [0, 0, 0, 255]));
  const b = encodePng(rgbaImage(2, 2, [5, 0, 0, 255]));
  assert.equal(diffPixels(a, b), 4);
  assert.equal(maxChannelDiff(a, b), 5);
});

test('diff: per-region stats partition the total diff count', () => {
  const a = rgbaImage(4, 4, [0, 0, 0, 255]);
  const b = rgbaImage(4, 4, [0, 0, 0, 255]);
  b.data[(0 * 4 + 0) * 4] = 200;
  b.data[(3 * 4 + 3) * 4] = 200;
  const stats = computeDiffStats(a, b, { regions: { columns: 2, rows: 2 } });
  assert.equal(stats.regions.length, 4);
  assert.equal(stats.regions.reduce((s, r) => s + r.diffPixels, 0), stats.diffPixels);
  assert.equal(stats.regions.reduce((s, r) => s + r.totalPixels, 0), 16);
  assert.equal(perRegionStats(a, b).length, 4);
});

test('gate: evaluatePixelGate passes at limits and fails above them', () => {
  const a = rgbaImage(2, 2, [0, 0, 0, 255]);
  const stats = computeDiffStats(a, rgbaImage(2, 2, [0, 0, 0, 255]));
  const pass = evaluatePixelGate(stats, { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0 });
  assert.equal(pass.pass, true);
  const fail = evaluatePixelGate({ ...stats, diffPixels: 9 }, { maxDiffPixels: 0, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1 });
  assert.equal(fail.pass, false);
  assert.ok(fail.reasons.some((r) => r.includes('diffPixels')));
});

test('gate: evaluatePixelGate reports missing thresholds', () => {
  const stats = computeDiffStats(rgbaImage(1, 1, [0, 0, 0, 255]), rgbaImage(1, 1, [0, 0, 0, 255]));
  const verdict = evaluatePixelGate(stats, {});
  assert.equal(verdict.pass, false);
  assert.ok(verdict.reasons.length >= 4);
});

// ---- diagnostics-check ----

test('diagnostics: valid snapshot passes the gate check', () => {
  const result = checkDiagnosticsSnapshot(validSnapshot());
  assert.equal(result.ok, true);
  assert.equal(result.pass, true);
  assert.doesNotThrow(() => assertDiagnosticsSnapshot(validSnapshot()));
});

test('diagnostics: occluded field on a rendered run fails (mutation)', () => {
  const snap = validSnapshot();
  snap.renderedRuns[0].occluded = false;
  const result = checkDiagnosticsSnapshot(snap);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('occluded')));
});

test('diagnostics: missing renderedRuns fails', () => {
  const snap = validSnapshot();
  delete snap.renderedRuns;
  const result = checkDiagnosticsSnapshot(snap);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('renderedRuns')));
});

test('diagnostics: empty renderedRuns fails by default but satisfies shape when not required', () => {
  const snap = validSnapshot({ renderedRuns: [] });
  assert.equal(checkDiagnosticsSnapshot(snap).ok, false);
  assert.equal(checkDiagnosticsSnapshot(snap, { requireRenderedRuns: false }).ok, true);
});

test('diagnostics: explicit null lastFrame timing passes, undefined fails', () => {
  const withNull = validSnapshot();
  assert.equal(checkDiagnosticsSnapshot(withNull).ok, true);
  const withUndefined = validSnapshot();
  withUndefined.lastFrame.frameMs = undefined;
  const result = checkDiagnosticsSnapshot(withUndefined);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('lastFrame.frameMs')));
});

test('diagnostics: omitted lastFrame timing field fails', () => {
  const snap = validSnapshot();
  delete snap.lastFrame.drawMs;
  assert.equal(checkDiagnosticsSnapshot(snap).ok, false);
});

test('diagnostics: negative or NaN timing values fail', () => {
  const neg = validSnapshot();
  neg.timing.mountMs = -1;
  assert.equal(checkDiagnosticsSnapshot(neg).ok, false);
  const nan = validSnapshot();
  nan.lastFrame.frameMs = Number.NaN;
  assert.equal(checkDiagnosticsSnapshot(nan).ok, false);
});

test('diagnostics: wrong engine tag fails', () => {
  assert.equal(checkDiagnosticsSnapshot(validSnapshot({ engine: 'other' })).ok, false);
});

test('diagnostics: summarizeFrame counts run kinds and copies timing', () => {
  const summary = summarizeFrame(validSnapshot());
  assert.equal(summary.renderedRunCount, 2);
  assert.equal(summary.textRunCount, 1);
  assert.equal(summary.boxRunCount, 1);
  assert.equal(summary.imageRunCount, 0);
  assert.equal(summary.lastFrame.drawMs, 2);
  assert.equal(summary.timing.bootPrewarmMs, 5);
  assert.equal(summary.completeness, 1);
});

test('diagnostics: evaluateDiagnosticsGate enforces ready and minFrameCount', () => {
  assert.equal(evaluateDiagnosticsGate(validSnapshot({ ready: false }), { requireReady: true }).pass, false);
  assert.equal(evaluateDiagnosticsGate(validSnapshot(), { requireReady: true, minFrameCount: 2 }).pass, true);
  assert.equal(evaluateDiagnosticsGate(validSnapshot({ frameCount: 1 }), { minFrameCount: 2 }).pass, false);
});

// ---- render-run-check ----

test('render: decodeInstances reads contract offsets (kind from aParams)', () => {
  const buffer = instanceBuffer([
    { posSize: [1, 2, 30, 40], params: [RENDER_KIND.GLYPH, 3, -1, 0] },
    { posSize: [5, 6, 7, 8], params: [RENDER_KIND.BOX, 0, 2, 1] },
  ]);
  const instances = decodeInstances(buffer);
  assert.equal(instances.length, 2);
  assert.equal(instances[0].kind, RENDER_KIND.GLYPH);
  assert.equal(instances[0].texOrAtlasPage, 3);
  assert.deepEqual([...instances[0].posSize], [1, 2, 30, 40]);
  assert.equal(instances[1].auxHandle, 2);
});

test('render: validateInstances rejects buffer length not multiple of stride', () => {
  const bad = new Float32Array(INSTANCE_STRIDE_FLOATS + 1);
  const result = validateInstances(bad);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('INSTANCE_STRIDE_FLOATS')));
  assert.throws(() => decodeInstances(bad), /not a multiple/);
});

test('render: validateInstances rejects unknown RENDER_KIND (mutation)', () => {
  const buffer = instanceBuffer([{ params: [99, 0, -1, 0] }]);
  const result = validateInstances(buffer);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('RENDER_KIND')));
});

test('render: validateInstances rejects non-integer tex page and negative size', () => {
  const badPage = validateInstances(instanceBuffer([{ params: [RENDER_KIND.BOX, 0.5, -1, 0] }]));
  assert.equal(badPage.ok, false);
  const badSize = validateInstances(instanceBuffer([{ posSize: [0, 0, -5, 10] }]));
  assert.equal(badSize.ok, false);
  assert.ok(badSize.errors.some((e) => e.includes('width/height')));
});

test('render: validateRenderedRuns rejects occluded and unknown kinds', () => {
  const occluded = validateRenderedRuns([{ kind: 'text', rect: [0, 0, 1, 1], text: 'x', occluded: true }]);
  assert.equal(occluded.ok, false);
  const unknown = validateRenderedRuns([{ kind: 'video', rect: [0, 0, 1, 1] }]);
  assert.equal(unknown.ok, false);
  const ok = validateRenderedRuns([{ kind: 'image', rect: [0, 0, 1, 1], instanceIndex: 0 }]);
  assert.equal(ok.ok, true);
});

test('render: validateRenderedRuns rejects negative rect extents', () => {
  const result = validateRenderedRuns([{ kind: 'box', rect: [0, 0, -1, 5] }]);
  assert.equal(result.ok, false);
  assert.ok(result.errors.some((e) => e.includes('width/height')));
});

test('render: validateRenderPlan verifies packed count against declared instanceCount', () => {
  const buffer = instanceBuffer([{ params: [RENDER_KIND.BOX, 0, -1, 0] }]);
  const good = validateRenderPlan({ instances: buffer, instanceCount: 1 });
  assert.equal(good.ok, true);
  assert.equal(good.instanceCount, 1);
  const bad = validateRenderPlan({ instances: buffer, instanceCount: 7 });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('packed')));
});

test('render: zero-size glyph instances are flagged as anomalies', () => {
  const buffer = instanceBuffer([
    { posSize: [0, 0, 0, 12], params: [RENDER_KIND.GLYPH, 0, -1, 0] },
    { posSize: [0, 0, 10, 10], params: [RENDER_KIND.BOX, 0, -1, 0] },
  ]);
  const anomalies = detectZeroSizeAnomalies(buffer);
  assert.equal(anomalies.length, 1);
  assert.equal(anomalies[0].index, 0);
  const strict = validateRenderPlan({ instances: buffer }, { strictZeroSize: true });
  assert.equal(strict.ok, false);
});

test('render: evaluateRenderRunGate combines plan and runs checks', () => {
  const buffer = instanceBuffer([{ params: [RENDER_KIND.BOX, 0, -1, 0] }]);
  const verdict = evaluateRenderRunGate({
    instances: buffer,
    instanceCount: 1,
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 0 }],
  });
  assert.equal(verdict.pass, true);
  const badVerdict = evaluateRenderRunGate({
    instances: buffer,
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10], occluded: false }],
  });
  assert.equal(badVerdict.pass, false);
});

test('dom: clean zero-DOM evidence passes', () => {
  const verdict = assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: [], queryLog: ['canvas.getContext'] });
  assert.equal(verdict.pass, true);
  assert.deepEqual(verdict.failures, []);
});

test('dom: visible non-canvas elements fail the zero-DOM check', () => {
  const verdict = assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: ['DIV#hud'], queryLog: [] });
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((f) => f.includes('non-canvas')));
});

test('dom: wrong canvas count and missing evidence fail closed', () => {
  assert.equal(assertNoDomUiEvidence({ canvasCount: 2, visibleNonCanvas: [], queryLog: [] }).pass, false);
  assert.equal(assertNoDomUiEvidence({}).pass, false);
  assert.equal(assertNoDomUiEvidence(null).pass, false);
});

test('dom: DOM query log entries fail the zero-DOM check', () => {
  const verdict = assertNoDomUiEvidence({
    canvasCount: 1,
    visibleNonCanvas: [],
    queryLog: ['document.querySelector(.hud)', 'getComputedStyle(el)'],
  });
  assert.equal(verdict.pass, false);
});

// ---- virtual-clock ----

test('clock: tick executes callbacks in request order with monotonic timestamps', () => {
  const clock = createVirtualClock({ startTimeMs: 100 });
  const order = [];
  clock.requestFrame((ts) => order.push(['a', ts]));
  clock.requestFrame((ts) => order.push(['b', ts]));
  const step = clock.tick(16);
  assert.equal(step.executed, 2);
  assert.deepEqual(order, [['a', 116], ['b', 116]]);
  assert.equal(clock.now(), 116);
  assert.equal(clock.pendingCount(), 0);
});

test('clock: cancelFrame prevents execution and reports presence', () => {
  const clock = createVirtualClock();
  let ran = false;
  const id = clock.requestFrame(() => {
    ran = true;
  });
  assert.equal(clock.pendingCount(), 1);
  assert.equal(clock.cancelFrame(id), true);
  assert.equal(clock.cancelFrame(id), false);
  clock.tick(16);
  assert.equal(ran, false);
});

test('clock: frames requested inside a callback run on the next tick, not re-entrantly', () => {
  const clock = createVirtualClock();
  const seen = [];
  clock.requestFrame((ts) => {
    seen.push(ts);
    clock.requestFrame((ts2) => seen.push(ts2));
  });
  clock.tick(10);
  assert.deepEqual(seen, [10]);
  assert.equal(clock.pendingCount(), 1);
  clock.tick(10);
  assert.deepEqual(seen, [10, 20]);
});

test('clock: runFrames advances deterministically even with no pending work', () => {
  const clock = createVirtualClock({ startTimeMs: 0 });
  const timestamps = clock.runFrames(3, 16);
  assert.deepEqual(timestamps, [16, 32, 48]);
  assert.equal(clock.now(), 48);
});

test('clock: invalid inputs throw', () => {
  assert.throws(() => createVirtualClock({ startTimeMs: -1 }), RangeError);
  const clock = createVirtualClock();
  assert.throws(() => clock.tick(-5), RangeError);
  assert.throws(() => clock.requestFrame('nope'), TypeError);
  assert.throws(() => clock.runFrames(1.5), RangeError);
});

test('clock: frame driver drives a fixed number of frames', () => {
  const clock = createVirtualClock({ startTimeMs: 0 });
  const drive = createFrameDriver(clock);
  const stamps = drive(3, 10);
  assert.equal(stamps.length, 3);
  assert.ok(stamps[0] < stamps[1] && stamps[1] < stamps[2]);
});

// ---- recall ----

function textRuns(texts) {
  return texts.map((text, i) => ({ kind: 'text', rect: [0, i * 10, 10, 10], text, instanceIndex: i }));
}

test('recall: perfect coverage yields recall 1 with no missing', () => {
  const result = computeRecall(['Hello', 'World'], textRuns(['World', 'Hello']));
  assert.equal(result.recall, 1);
  assert.equal(result.matched, 2);
  assert.deepEqual(result.missing, []);
  assert.deepEqual(result.falseExtra, []);
});

test('recall: missing text is reported deterministically sorted', () => {
  const result = computeRecall(['banana', 'apple', 'cherry'], textRuns(['apple']));
  assert.equal(result.recall, 1 / 3);
  assert.deepEqual(result.missing, ['banana', 'cherry']);
  assert.equal(result.missingCount, 2);
});

test('recall: duplicate expected runs use multiset accounting', () => {
  const result = computeRecall(['A', 'A', 'B'], textRuns(['A', 'B']));
  assert.equal(result.matched, 2);
  assert.deepEqual(result.missing, ['A']);
  assert.ok(Math.abs(result.recall - 2 / 3) < 1e-12);
});

test('recall: extra rendered text counts as falseExtra and lowers precision', () => {
  const result = computeRecall(['A'], textRuns(['A', 'Ghost']));
  assert.equal(result.recall, 1);
  assert.deepEqual(result.falseExtra, ['Ghost']);
  assert.equal(result.precision, 0.5);
});

test('recall: box/image runs are ignored for text recall', () => {
  const runs = [
    { kind: 'box', rect: [0, 0, 9, 9] },
    { kind: 'image', rect: [0, 0, 9, 9] },
    { kind: 'text', rect: [0, 0, 9, 9], text: 'Solo' },
  ];
  const result = computeRecall(['Solo'], runs);
  assert.equal(result.renderedTotal, 1);
  assert.equal(result.recall, 1);
});

test('recall: strictRecallPass enforces threshold and missing caps', () => {
  const result = computeRecall(['A', 'B'], textRuns(['A']));
  assert.equal(strictRecallPass(result, { threshold: 0.5 }).pass, true);
  assert.equal(strictRecallPass(result, { threshold: 0.9 }).pass, false);
  assert.equal(strictRecallPass(result, { threshold: 0.5, maxMissing: 0 }).pass, false);
  assert.equal(strictRecallPass(result, { requireNoMissing: true }).pass, false);
  assert.equal(strictRecallPass(result, { threshold: 2 }).pass, false);
});

test('recall: evaluateRecallGate combines accounting and verdict', () => {
  const good = evaluateRecallGate(['Hi'], textRuns(['Hi']), { threshold: 1 });
  assert.equal(good.pass, true);
  assert.equal(good.recall, 1);
  const bad = evaluateRecallGate(['Hi', 'There'], textRuns(['Hi']), { threshold: 1 });
  assert.equal(bad.pass, false);
  assert.deepEqual(bad.missing, ['There']);
});

// ---- round 1 review regressions: fail-closed gates ----

test('regression P1-1 recall: omitted thresholds apply strict default threshold 1', () => {
  const bad = evaluateRecallGate(['Hello'], [], undefined);
  assert.equal(bad.pass, false);
  assert.ok(bad.reasons.some((r) => r.includes('threshold')));
  const perfect = evaluateRecallGate(['Hello'], textRuns(['Hello']));
  assert.equal(perfect.pass, true);
  assert.equal(strictRecallPass({ recall: 0, missing: [], missingCount: 0 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1, missing: [], missingCount: 0 }, {}).pass, true);
});

test('regression P1-1 recall: strictRecallPass rejects NaN/incomplete/inconsistent metrics', () => {
  assert.equal(strictRecallPass({ recall: NaN, missingCount: 0 }, { threshold: 0.9 }).pass, false);
  assert.equal(strictRecallPass({ recall: Infinity, missing: [], missingCount: 0 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1.5, missing: [], missingCount: 0 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: -0.1, missing: [], missingCount: 0 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1, missing: ['A'], missingCount: 0 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1, missingCount: -1 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1, missingCount: 1.5 }, {}).pass, false);
});

test('regression M27-r2 recall: fabricated recall contradicting expectedTotal/matched fails closed', () => {
  // The disclosed fake-green: recall 1 beside 99 missing, with an
  // expectedTotal/matched pair proving the true recall is 1/100.
  const fabricated = strictRecallPass({ recall: 1, missingCount: 99, expectedTotal: 100, matched: 1 }, {});
  assert.equal(fabricated.pass, false);
  assert.ok(fabricated.reasons.some((r) => r.includes('inconsistent with matched/expectedTotal')), fabricated.reasons.join('; '));
  // A missingCount that also contradicts expectedTotal - matched fails too.
  const wrongMissing = strictRecallPass({ recall: 0.5, missingCount: 99, expectedTotal: 100, matched: 50 }, { threshold: 0.5 });
  assert.equal(wrongMissing.pass, false);
  assert.ok(wrongMissing.reasons.some((r) => r.includes('inconsistent with expectedTotal - matched')), wrongMissing.reasons.join('; '));
  // expectedTotal present but matched omitted: the implied recall from
  // (expectedTotal - missingCount)/expectedTotal must still agree.
  const implied = strictRecallPass({ recall: 1, missingCount: 99, expectedTotal: 100 }, {});
  assert.equal(implied.pass, false);
  assert.ok(implied.reasons.some((r) => r.includes('inconsistent with (expectedTotal - missingCount)/expectedTotal')), implied.reasons.join('; '));
  // matched exceeding expectedTotal is inconsistent on its own.
  assert.equal(strictRecallPass({ recall: 1, missingCount: 0, expectedTotal: 10, matched: 11 }, {}).pass, false);
  // A consistent accounting passes under the strict default.
  const consistent = strictRecallPass(
    { recall: 1, missing: [], missingCount: 0, expectedTotal: 3, matched: 3 },
    {},
  );
  assert.equal(consistent.pass, true, consistent.reasons.join('; '));
  // Genuine partial recall below the strict default still fails on the
  // threshold itself (not on a cross-check false positive).
  const partial = strictRecallPass(
    { recall: 0.5, missingCount: 1, expectedTotal: 2, matched: 1 },
    {},
  );
  assert.equal(partial.pass, false);
  assert.ok(partial.reasons.some((r) => r.includes('below strict threshold')), partial.reasons.join('; '));
  // Malformed accounting counts fail closed instead of being ignored.
  assert.equal(strictRecallPass({ recall: 1, missingCount: 0, expectedTotal: -1 }, {}).pass, false);
  assert.equal(strictRecallPass({ recall: 1, missingCount: 0, expectedTotal: 2, matched: 1.5 }, {}).pass, false);
});

test('regression P1-1 recall: requireNoMissing respects missing array when missingCount omitted', () => {
  const result = strictRecallPass({ recall: 0.5, missing: ['A'] }, { requireNoMissing: true });
  assert.equal(result.pass, false);
  assert.ok(result.reasons.some((r) => r.includes('zero missing')));
  const clean = strictRecallPass({ recall: 1, missing: [] }, { requireNoMissing: true });
  assert.equal(clean.pass, true);
});

test('regression P1-1 recall: evaluateRecallGate rejects malformed expected/rendered inputs', () => {
  const runs = [{ kind: 'text', text: 'A', rect: [0, 0, 1, 1] }];
  assert.equal(evaluateRecallGate(null, runs, { threshold: 1 }).pass, false);
  assert.equal(evaluateRecallGate('Hello', runs, { threshold: 1 }).pass, false);
  assert.equal(evaluateRecallGate({ text: 'A' }, runs, { threshold: 1 }).pass, false);
  assert.equal(evaluateRecallGate([123], runs, { threshold: 1 }).pass, false);
  assert.equal(evaluateRecallGate(['A'], 'bad', { threshold: 1 }).pass, false);
  assert.equal(evaluateRecallGate(['A'], null, { threshold: 1 }).pass, false);
  assert.throws(() => computeRecall(null, runs), TypeError);
  assert.throws(() => computeRecall(['A'], 'bad'), TypeError);
});

test('regression P1-1 recall: empty expected fails closed unless explicitly opted in', () => {
  assert.equal(evaluateRecallGate([], textRuns([]), { threshold: 1 }).pass, false);
  const optedIn = evaluateRecallGate([], textRuns([]), { threshold: 1, allowEmptyExpected: true });
  assert.equal(optedIn.pass, true);
  assert.equal(optedIn.recall, 1);
});

test('regression P1-1 render: evaluateRenderRunGate rejects empty/missing/non-array evidence', () => {
  assert.equal(evaluateRenderRunGate({}).pass, false);
  assert.equal(evaluateRenderRunGate({ renderedRuns: 'bad' }, { requireRenderedRuns: true }).pass, false);
  assert.equal(evaluateRenderRunGate({ renderedRuns: 'bad' }).pass, false);
  assert.equal(evaluateRenderRunGate({ instances: null }).pass, false);
  assert.equal(evaluateRenderRunGate({ instanceCount: 7 }).pass, false);
  const buffer = instanceBuffer([{ params: [RENDER_KIND.BOX, 0, -1, 0] }]);
  assert.equal(evaluateRenderRunGate({ instances: buffer }, { requireRenderedRuns: true }).pass, false);
  assert.equal(
    evaluateRenderRunGate({ instances: buffer, renderedRuns: [] }, { requireRenderedRuns: true }).pass,
    false,
  );
  assert.equal(evaluateRenderRunGate({ instances: buffer }).pass, true);
});

test('regression P1-1 render: renderedRuns require instanceIndex per diagnostics contract', () => {
  const missing = [{ kind: 'text', rect: [0, 0, 10, 10], text: 'hi' }];
  const runCheck = validateRenderedRuns(missing);
  assert.equal(runCheck.ok, false);
  assert.ok(runCheck.errors.some((e) => e.includes('instanceIndex')));
  const gate = evaluateRenderRunGate({
    engine: 'air-native',
    renderedRuns: missing,
    lastFrame: { frameMs: undefined },
  });
  assert.equal(gate.pass, false);
  assert.ok(gate.reasons.some((r) => r.includes('instanceIndex')));
  const ok = evaluateRenderRunGate({
    engine: 'air-native',
    renderedRuns: [{ kind: 'text', rect: [0, 0, 10, 10], text: 'hi', instanceIndex: 0 }],
    lastFrame: { frameMs: null },
  });
  assert.equal(ok.pass, true);
});

test('regression P1-1 render: validateRenderPlan requires buffer and checks expectedInstanceCount against packed count', () => {
  assert.equal(validateRenderPlan({}).ok, false);
  assert.equal(validateRenderPlan({ instanceCount: 7 }).ok, false);
  assert.equal(validateRenderPlan({ instances: null }).ok, false);
  const two = instanceBuffer([
    { params: [RENDER_KIND.BOX, 0, -1, 0] },
    { params: [RENDER_KIND.BOX, 0, -1, 0] },
  ]);
  const mismatch = validateRenderPlan({ instances: two, instanceCount: undefined }, { expectedInstanceCount: 1 });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((e) => e.includes('packed instance count 2')));
  const match = validateRenderPlan({ instances: two }, { expectedInstanceCount: 2 });
  assert.equal(match.ok, true);
  assert.equal(match.instanceCount, 2);
  assert.equal(validateRenderPlan({ instances: two }, { expectedInstanceCount: 1.5 }).ok, false);
});

test('regression P1-1 render: run instanceIndex must be within packed instanceCount', () => {
  const one = instanceBuffer([{ params: [RENDER_KIND.BOX, 0, -1, 0] }]);
  const outOfRange = evaluateRenderRunGate({
    instances: one,
    instanceCount: 1,
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 1 }],
  });
  assert.equal(outOfRange.pass, false);
  assert.ok(outOfRange.reasons.some((r) => r.includes('out of range')));
  const plan = validateRenderPlan({
    instances: one,
    renderedRuns: [{ kind: 'box', rect: [0, 0, 10, 10], instanceIndex: 3 }],
  });
  assert.equal(plan.ok, false);
  assert.ok(plan.errors.some((e) => e.includes('out of range')));
});

test('regression P1-2 png: NaN/Infinity/non-numeric pixel buffers are rejected', () => {
  const clean = { width: 2, height: 2, data: new Uint8Array(16).fill(0) };
  const nan = { width: 2, height: 2, data: new Float32Array(16).fill(NaN) };
  assert.throws(() => computeDiffStats(nan, clean), TypeError);
  assert.throws(() => diffPixels(nan, clean), TypeError);
  const inf = { width: 2, height: 2, data: new Float32Array(16).fill(Infinity) };
  assert.throws(() => computeDiffStats(clean, inf), TypeError);
  const withUndefined = { width: 2, height: 2, data: new Array(16).fill(undefined) };
  assert.throws(() => computeDiffStats(clean, withUndefined), TypeError);
  const withString = { width: 2, height: 2, data: new Array(16).fill('0') };
  assert.throws(() => computeDiffStats(clean, withString), TypeError);
  const outOfRange = { width: 2, height: 2, data: new Float32Array(16).fill(256) };
  assert.throws(() => computeDiffStats(clean, outOfRange), TypeError);
  const negative = { width: 2, height: 2, data: new Float32Array(16).fill(-1) };
  assert.throws(() => computeDiffStats(clean, negative), TypeError);
  const validFloat = { width: 2, height: 2, data: new Float32Array(16).fill(10) };
  assert.equal(computeDiffStats(validFloat, clean).diffPixels, 4);
});

test('regression P1-2 png: evaluatePixelGate rejects forged/inconsistent stats', () => {
  const thresholds = { maxDiffPixels: 0, maxDiffRatio: 0, maxChannelDiff: 0, maxInkMass: 0 };
  const forged = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 0, inkMass: 0, meanAbsDiff: NaN, totalPixels: 4 };
  const nanVerdict = evaluatePixelGate(forged, thresholds);
  assert.equal(nanVerdict.pass, false);
  assert.ok(nanVerdict.reasons.some((r) => r.includes('meanAbsDiff')));
  const base = { diffPixels: 0, diffRatio: 0, maxChannelDiff: 0, inkMass: 0, meanAbsDiff: 0, totalPixels: 1000 };
  const loose = { maxDiffPixels: 1000, maxDiffRatio: 1, maxChannelDiff: 255, maxInkMass: 1 };
  assert.equal(evaluatePixelGate({ ...base, diffRatio: 0.5 }, loose).pass, false);
  assert.equal(evaluatePixelGate({ ...base, inkMass: 1.5 }, loose).pass, false);
  assert.equal(evaluatePixelGate({ ...base, maxChannelDiff: 300 }, loose).pass, false);
  assert.equal(evaluatePixelGate({ ...base, diffPixels: 1001, diffRatio: 1 }, loose).pass, false);
  // M27: a counted diff pixel with zero magnitudes is forged/inconsistent
  // and fails closed; the consistent one-pixel shape passes. (The prior
  // `{ diffPixels: 1, diffRatio: 0.001 }` with all-zero magnitudes was the
  // fake-green this hardening removes.)
  assert.equal(evaluatePixelGate({ ...base, diffPixels: 1, diffRatio: 0.001 }, loose).pass, false);
  assert.equal(evaluatePixelGate({ ...base, diffPixels: 1, diffRatio: 0.001, maxChannelDiff: 1, inkMass: 1 / (255 * 1000), meanAbsDiff: 1 / (4 * 1000), tolerance: 0 }, loose).pass, true);
  assert.equal(evaluatePixelGate({ ...base, diffPixels: 2, diffRatio: 0.002, meanAbsDiff: -1 }, loose).pass, false);
  assert.equal(evaluatePixelGate({ ...base, totalPixels: 0 }, loose).pass, false);
});

test('regression P1-3 clock: sibling cancelFrame within same tick returns true and prevents run', () => {
  const clock = createVirtualClock();
  let idB;
  const order = [];
  let cancelRet;
  clock.requestFrame(() => {
    order.push('A');
    cancelRet = clock.cancelFrame(idB);
  });
  idB = clock.requestFrame(() => order.push('B'));
  const step = clock.tick(10);
  assert.equal(cancelRet, true);
  assert.deepEqual(order, ['A']);
  assert.equal(step.executed, 1);
  assert.equal(step.results.length, 1);
  assert.equal(clock.pendingCount(), 0);
});

test('regression P1-3 clock: cancel from sibling leaves later callbacks intact', () => {
  const clock = createVirtualClock();
  const order = [];
  let idB;
  clock.requestFrame(() => {
    order.push('A');
    clock.cancelFrame(idB);
  });
  idB = clock.requestFrame(() => order.push('B'));
  clock.requestFrame(() => order.push('C'));
  const step = clock.tick(5);
  assert.deepEqual(order, ['A', 'C']);
  assert.equal(step.executed, 2);
  assert.equal(clock.pendingCount(), 0);
});

test('regression P1-3 driver: timestamps start at start+delta and elapsed equals frameCount*delta', () => {
  const clock = createVirtualClock({ startTimeMs: 100 });
  const drive = createFrameDriver(clock);
  const seen = [];
  const stamps = drive(3, 10, (ts) => seen.push(ts));
  assert.deepEqual(stamps, [110, 120, 130]);
  assert.deepEqual(seen, [110, 120, 130]);
  assert.equal(clock.now(), 130);
  assert.equal(clock.now() - 100, 30);
  const zero = drive(0, 10);
  assert.deepEqual(zero, []);
  assert.equal(clock.now(), 130);
  assert.throws(() => drive(-1, 10), RangeError);
  assert.throws(() => drive(1, -1), RangeError);
  assert.throws(() => drive(1, 10, 'nope'), TypeError);
});

test('regression P1-3 driver: perpetual runtime rAF loop does not extend tick count', () => {
  const clock = createVirtualClock({ startTimeMs: 0 });
  const runtimeHits = [];
  const loop = (ts) => {
    runtimeHits.push(ts);
    clock.requestFrame(loop);
  };
  clock.requestFrame(loop);
  const drive = createFrameDriver(clock);
  const stamps = drive(3, 10);
  assert.deepEqual(stamps, [10, 20, 30]);
  assert.deepEqual(runtimeHits, [10, 20, 30]);
  assert.equal(clock.now(), 30);
  assert.equal(clock.pendingCount(), 1);
});

test('regression P1-3 driver: multiple runtime callbacks per frame keep deterministic ticks', () => {
  const clock = createVirtualClock({ startTimeMs: 0 });
  const hitsA = [];
  const hitsB = [];
  const chain = (hits) => () => {
    hits.push(clock.now());
    clock.requestFrame(chain(hits));
  };
  clock.requestFrame(chain(hitsA));
  clock.requestFrame(chain(hitsB));
  let oneShotRan = null;
  clock.requestFrame(() => {
    oneShotRan = clock.now();
  });
  const drive = createFrameDriver(clock);
  const stamps = drive(3, 10);
  assert.deepEqual(stamps, [10, 20, 30]);
  assert.deepEqual(hitsA, [10, 20, 30]);
  assert.deepEqual(hitsB, [10, 20, 30]);
  assert.equal(oneShotRan, 10);
  assert.equal(clock.now(), 30);
  assert.equal(clock.pendingCount(), 2);
});

test('regression P2-1 dom: circular evidence fails closed without throwing', () => {
  const circular = {};
  circular.self = circular;
  let verdict;
  assert.doesNotThrow(() => {
    verdict = assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: [circular], queryLog: [] });
  });
  assert.equal(verdict.pass, false);
  assert.ok(verdict.failures.some((f) => f.includes('non-canvas')));
  let queryVerdict;
  assert.doesNotThrow(() => {
    queryVerdict = assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: [], queryLog: [circular] });
  });
  assert.equal(queryVerdict.pass, false);
  assert.ok(queryVerdict.failures.some((f) => f.includes('unserializable')));
});

test('regression P2-1 dom: broadened queryLog patterns cover common DOM calls', () => {
  const forbidden = [
    'document.getElementsByTagName("div")',
    'el.getBoundingClientRect()',
    'document.getElementsByClassName("hud")',
    'document.getElementsByName("x")',
    'document.body.appendChild(node)',
    'node.innerHTML = "<b>x</b>"',
    'el.setAttribute("id", "hud")',
  ];
  for (const entry of forbidden) {
    const verdict = assertNoDomUiEvidence({ canvasCount: 1, visibleNonCanvas: [], queryLog: [entry] });
    assert.equal(verdict.pass, false, `expected forbidden: ${entry}`);
  }
  const clean = assertNoDomUiEvidence({
    canvasCount: 1,
    visibleNonCanvas: [],
    queryLog: ['canvas.getContext("webgl2")', 'gl.drawArrays(gl.TRIANGLES, 0, 3)', 'ctx.fillRect(0, 0, 1, 1)'],
  });
  assert.equal(clean.pass, true);
  const circularKind = {};
  circularKind.self = circularKind;
  let runCheck;
  assert.doesNotThrow(() => {
    runCheck = validateRenderedRuns([{ kind: circularKind, rect: [0, 0, 1, 1], instanceIndex: 0 }]);
  });
  assert.equal(runCheck.ok, false);
});
