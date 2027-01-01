import test from 'node:test';
import assert from 'node:assert/strict';
import { compareStressBoxes, evaluateStressGate } from '../../tools/air-stress-visual/metrics.mjs';
import { validateOutDir, parseArgs, buildDiffHeatmap, SHARED_ARTIFACT_SELECTION } from '../../tools/air-stress-visual/run-visual-stress.mjs';
import { createStillAdapterHostHtml, buildStressMounts } from '../../tools/air-stress-visual/chrome-helper.mjs';

const W = 64;
const H = 32;
function mkImg(color = [20, 26, 40]) {
  const data = new Uint8Array(W * H * 4);
  for (let i = 0; i < W * H; i++) { data[i * 4] = color[0]; data[i * 4 + 1] = color[1]; data[i * 4 + 2] = color[2]; data[i * 4 + 3] = 255; }
  return { width: W, height: H, data };
}
const RECTS = [{ x: 8, y: 6, w: 24, h: 12 }, { x: 36, y: 10, w: 20, h: 10 }];

test('box tolerance 0.5px: 0.4px passes, 0.6px fails, exact 0.5px passes', () => {
  const orig = [{ id: 'a', x: 10, y: 20, w: 100, h: 30 }, { id: 'b', x: 50, y: 60, w: 80, h: 24 }];
  const p04 = [{ id: 'a', x: 10.4, y: 20, w: 100, h: 30 }, { id: 'b', x: 50, y: 60.4, w: 80, h: 24 }];
  const p05 = [{ id: 'a', x: 10.5, y: 20, w: 100, h: 30 }, { id: 'b', x: 50, y: 60, w: 80, h: 24 }];
  const p06 = [{ id: 'a', x: 10.6, y: 20, w: 100, h: 30 }, { id: 'b', x: 50, y: 60, w: 80, h: 24 }];
  const r04 = compareStressBoxes(orig, p04, { boxChannelOk: true });
  assert.equal(r04.boxMeasured, true);
  assert.equal(r04.boxGatePass, true);
  assert.ok(Math.abs(r04.boxDeltaPxMax - 0.4) < 1e-9);
  assert.equal(r04.boxesOverTolerance, 0);
  const r05 = compareStressBoxes(orig, p05, { boxChannelOk: true });
  assert.equal(r05.boxGatePass, true);
  assert.ok(Math.abs(r05.boxDeltaPxMax - 0.5) < 1e-9);
  const r06 = compareStressBoxes(orig, p06, { boxChannelOk: true });
  assert.equal(r06.boxMeasured, true);
  assert.equal(r06.boxGatePass, false);
  assert.equal(r06.boxesOverTolerance, 1);
  assert.ok(Math.abs(r06.boxDeltaPxMax - 0.6) < 1e-9);
  assert.equal(r06.legacy3pxWouldPassCount, 1, '0.6px delta would pass legacy 3px tolerance');
  assert.throws(() => compareStressBoxes(orig, p04, { boxTolerancePx: 1 }), /boxTolerancePx/);
});

test('missing box channel: boxMeasured=false, boxDeltaPxMax=null, boxGatePass=null (never fake 0)', () => {
  const orig = [{ id: 'a', x: 10, y: 20, w: 100, h: 30 }];
  const rUnavail = compareStressBoxes(orig, null, { boxChannelOk: false });
  assert.equal(rUnavail.boxMeasured, false);
  assert.equal(rUnavail.boxDeltaPxMax, null);
  assert.equal(rUnavail.boxGatePass, null);
  assert.equal(rUnavail.pass, false);
  assert.deepEqual(rUnavail.unmeasured, ['boxChannel']);
  const rEmptyAudit = compareStressBoxes(orig, [], { boxChannelOk: true });
  assert.equal(rEmptyAudit.boxMeasured, false);
  assert.equal(rEmptyAudit.boxDeltaPxMax, null);
  const rEmptyOrig = compareStressBoxes([], [{ id: 'a', x: 10, y: 20, w: 100, h: 30 }], { boxChannelOk: true });
  assert.equal(rEmptyOrig.boxMeasured, false);
  assert.equal(rEmptyOrig.boxDeltaPxMax, null);
  // ID set mismatch -> unmeasured, null delta
  const rMismatch = compareStressBoxes(orig, [{ id: 'other', x: 10, y: 20, w: 100, h: 30 }], { boxChannelOk: true });
  assert.equal(rMismatch.boxMeasured, false);
  assert.equal(rMismatch.boxDeltaPxMax, null);
  assert.deepEqual(rMismatch.missingBoxIds, ['a']);
  assert.deepEqual(rMismatch.extraBoxIds, ['other']);
  // Gate treats unmeasured box channel as not failing the pixel verdict but boxGatePass stays null.
  const g = evaluateStressGate({ referencePng: mkImg(), candidatePng: mkImg(), textRects: RECTS, pageErrors: 0, origBoxes: orig, auditBoxes: null, boxChannelOk: false });
  assert.equal(g.gatePass, true);
  assert.equal(g.boxMeasured, false);
  assert.equal(g.boxGatePass, null);
  assert.equal(g.boxDeltaPxMax, null);
  // requireBoxChannel makes it fail closed.
  const gReq = evaluateStressGate({ referencePng: mkImg(), candidatePng: mkImg(), textRects: RECTS, pageErrors: 0, origBoxes: orig, auditBoxes: null, boxChannelOk: false }, { requireBoxChannel: true });
  assert.equal(gReq.gatePass, false);
  // Measured box failure fails gatePass.
  const gBoxFail = evaluateStressGate({ referencePng: mkImg(), candidatePng: mkImg(), textRects: RECTS, pageErrors: 0, origBoxes: orig, auditBoxes: [{ id: 'a', x: 10.9, y: 20, w: 100, h: 30 }], boxChannelOk: true });
  assert.equal(gBoxFail.boxMeasured, true);
  assert.equal(gBoxFail.boxGatePass, false);
  assert.equal(gBoxFail.gatePass, false);
});

test('image dimension mismatch fails closed without stretching', () => {
  const a = mkImg();
  const b = { width: W + 2, height: H, data: new Uint8Array((W + 2) * H * 4).fill(255) };
  const g = evaluateStressGate({ referencePng: a, candidatePng: b, textRects: RECTS, pageErrors: 0, boxChannelOk: false });
  assert.equal(g.gatePass, false);
  assert.equal(g.dimensionMismatch, true);
  assert.equal(g.reason, 'dimension-mismatch');
  assert.equal(g.ink, null);
  assert.equal(g.inkMass, null);
  assert.equal(g.paint, null);
  assert.equal(g.blob, null);
  assert.ok(g.unmeasured.includes('pixel-metrics'));
});

test('pageErrors > 0 fails the gate; missing pageErrors fails closed', () => {
  const img = mkImg();
  const ok = evaluateStressGate({ referencePng: img, candidatePng: img, textRects: RECTS, pageErrors: [], boxChannelOk: false });
  assert.equal(ok.gatePass, true);
  const err = evaluateStressGate({ referencePng: img, candidatePng: img, textRects: RECTS, pageErrors: ['boom'], boxChannelOk: false });
  assert.equal(err.gatePass, false);
  assert.ok(err.failures.some((f) => f.metric === 'pageErrors'));
  const missing = evaluateStressGate({ referencePng: img, candidatePng: img, textRects: RECTS, boxChannelOk: false });
  assert.equal(missing.gatePass, false);
  assert.ok(missing.reasons.some((r) => r.includes('pageErrors')));
});

test('out path guard refuses reports/ in any case variant (Reports, REPORTS, mixed) and missing --out', () => {
  assert.throws(() => validateOutDir(undefined), /--out/);
  assert.throws(() => validateOutDir(''), /--out/);
  for (const bad of [
    'reports/out',
    'REPORTS/out',
    'Reports/out',
    'd:/Projects2027/lowpoly-game/reports/x',
    'D:/Projects2027/lowpoly-game/Reports/x',
    'D:/Projects2027/lowpoly-game/rEpOrTs/x',
    'out/../reports/x',
  ]) {
    assert.throws(() => validateOutDir(bad), /reports/i, `expected refusal for ${bad}`);
  }
  const ok = validateOutDir('D:/Projects2027/lowpoly-game/.tower/worktrees/wt-827/out/vis-selftest');
  assert.match(ok.replace(/\\/g, '/'), /\/out\/vis-selftest$/);
  // CLI parsing refuses unknown args and accepts --self-test-detector.
  const opts = parseArgs(['--out', 'out/x', '--self-test-detector', '--dpr', '1']);
  assert.equal(opts.selfTestDetector, true);
  assert.equal(opts.dpr, 1);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument/);
  assert.equal(SHARED_ARTIFACT_SELECTION.sizeLabel, '1000x800');
  assert.deepEqual(SHARED_ARTIFACT_SELECTION.fixtures, ['hud-bottom-hints', 'badges-and-overlays']);
});

test('heatmap marks AA deltas yellow and significant deltas red; identical images are gray only', () => {
  const a = mkImg();
  const b = mkImg();
  const same = buildDiffHeatmap(a, b, 8);
  assert.equal(same.aaDiffPixels, 0);
  assert.equal(same.significantDiffPixels, 0);
  const c = mkImg();
  // one small delta of 3 -> AA bucket; one large delta of 60 -> significant
  c.data[0] = 23; c.data[4] = 80;
  const hm = buildDiffHeatmap(a, c, 8);
  assert.equal(hm.aaDiffPixels, 1);
  assert.equal(hm.significantDiffPixels, 1);
  assert.ok(hm.png.length > 40);
});

test('still=1 forwarding rewrites gameBase to ./game/?still=1 (no duplicate key) and mounts map deterministically', () => {
  const sample = '<script type="module">import { bootAirAdapter } from "../__engine/air-adapter.bundle.mjs";bootAirAdapter({"gameId":"x","title":"x","entry":"index.html","engineBase":"../__engine/","gameBase":"./game/","mode":"air1-webgl2"});</script>';
  const res = createStillAdapterHostHtml(sample);
  assert.equal(res.applied, true);
  assert.equal(res.html.includes('"gameBase":"./game/?still=1"'), true);
  assert.equal(res.html.includes('"gameBase":"./game/"'), false);
  assert.equal(res.html.split('"gameBase"').length - 1, 1, 'gameBase key must appear exactly once');
  assert.throws(() => createStillAdapterHostHtml('<script>foo()</script>'), /bootAirAdapter/);
  assert.throws(() => createStillAdapterHostHtml('<script>bootAirAdapter({"gameBase":"./other/"})</script>'), /gameBase/);
  const mounts = buildStressMounts({ origRoot: '/r/fixtures', adapterBuildRoot: '/r/adapter', fixtureIds: ['a', 'b'] });
  const prefixes = mounts.map((m) => m.prefix);
  assert.ok(prefixes.includes('/orig/a/') && prefixes.includes('/orig/b/'));
  assert.ok(prefixes.includes('/audit/a/') && prefixes.includes('/audit/b/'));
  assert.ok(prefixes.includes('/audit/__engine/') && prefixes.includes('/__engine'));
  assert.ok(prefixes.indexOf('/audit/a/') < prefixes.indexOf('/audit'));
  assert.ok(prefixes.indexOf('/audit/__engine/') < prefixes.indexOf('/audit'));
});
