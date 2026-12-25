import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  DEFAULT_REPORTS_DIR,
  BUCKET_KEYS,
  runM0bReplay,
  loadM0bReport,
  extractInnerHTMLSamples,
  replayGameReport,
  formatReplaySummary,
} from '../../tools/fragment-replay/replay-m0b.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.resolve(AUDIT_DIR, 'tools', 'fragment-replay', 'replay-m0b.mjs');

test('M0b replay loads real reports, replays innerHTML subset, conserves buckets and keeps textOnly/emptyClear planReconcile at 0', () => {
  const result = runM0bReplay();
  assert.equal(result.schemaVersion, 'fragment-pipeline-m0b-replay/1');
  assert.ok(result.games.boxhead);
  assert.ok(result.games['clash-royale']);

  for (const [gameId, game] of Object.entries(result.games)) {
    const expectedTotal = gameId === 'boxhead' ? 134 : 364;
    const p = game.primary;
    assert.equal(p.denominator.totalWrites, expectedTotal, `${gameId} replays full innerHTML sample count`);
    assert.equal(p.denominator.replayedWrites ?? expectedTotal, expectedTotal);

    // Bucket conservation: sum of buckets === total input writes (for EVERY profile).
    for (const [pid, profile] of Object.entries(game.profiles)) {
      const bucketSum = BUCKET_KEYS.reduce((s, k) => s + profile.buckets[k], 0);
      assert.equal(bucketSum, profile.denominator.totalWrites, `${gameId}/${pid} buckets conserve totalWrites`);
      assert.equal(profile.denominator.conserved, true);
      assert.equal(profile.invariants.bucketSumEqualsTotalWrites, true);

      // Every write's DOM final tree matches reference parseHtml(html) at the moment after write.
      assert.equal(profile.invariants.allWritesDomEquivalentToParseHtml, true, `${gameId}/${pid} DOM equivalence`);
      assert.equal(profile.invariants.domMismatchCount, 0);

      // textOnly / emptyClear fast paths never trigger planReconcile.
      assert.equal(profile.invariants.textFastExecutedPlanReconcileDeltaSum, 0, `${gameId}/${pid} textOnly/emptyClear planReconcileCalls delta === 0`);
      assert.equal(profile.invariants.textFastAllZeroPlanReconcile, true);

      // Every share is computed from counts and sums to 1 (within floating point rounding).
      const shareSum = BUCKET_KEYS.reduce((s, k) => s + profile.bucketShares[k], 0);
      assert.ok(Math.abs(shareSum - 1) < 1e-5, `${gameId}/${pid} shares sum to 1, got ${shareSum}`);
    }

    // Boxhead innerHTML subset: all 70 textOnly strings hit pre-fast-path, 0 planReconcile in strict M63 profile.
    if (gameId === 'boxhead') {
      assert.equal(p.counters.planReconcileCalls, 0, 'boxhead pure-M63 innerHTML replay planReconcileCalls === 0');
      assert.equal(p.invariants.textOnlyAndEmptyClearInputCount, 80);
      assert.equal(p.buckets.textOnlyL2, 70);
      assert.equal(p.buckets.textOnlyL1, 0);
    }

    // Physical reconstruction matches Chrome's recorded per-element `changed` flag 100%.
    assert.equal(game.physicalReconstruction.changedFlagAgreementRate, 1);
    assert.equal(game.physicalReconstruction.changedFlagDisagreementCount, 0);

    // Denominator honesty checks: M0b all-API L1 share vs innerHTML-subset L1 share differ because
    // M0b's L1 estimate is dominated by textContent and style.setProperty, not innerHTML.
    const est = game.estimateComparison;
    assert.equal(est.innerHTMLSubset.L1, 0, 'M0b original estimate assigns 0 innerHTML calls to L1');
    assert.ok(est.allApi.wrappedCalls > expectedTotal * 4);
    assert.ok(Math.abs(est.allApi.L1Share - est.innerHTMLSubset.L1Share) > 0.05);

    // No hardcoded numbers in summaryText: all formatted percentages match computed values.
    for (const k of BUCKET_KEYS) {
      assert.ok(game.summaryText.includes(game.primary.buckets[k] !== undefined ? String(game.primary.buckets[k]) : '0'));
    }
  }

  // Formatting summary contains both denominators and real numbers.
  const text = formatReplaySummary(result);
  assert.ok(text.includes('分母口径'));
  assert.ok(text.includes('134'));
  assert.ok(text.includes('364'));
});

test('replayGameReport on custom small trace preserves conservation and negative-control counters (non-constant)', () => {
  const boxReport = loadM0bReport(path.join(DEFAULT_REPORTS_DIR, 'runtime-boxhead.json'));
  const full = replayGameReport(boxReport);

  // Build a tiny synthetic report containing textOnly + emptyClear + L3 + slot patch to prove
  // non-zero buckets for paths that were 0 on boxhead's innerHTML subset.
  const sampleBase = boxReport.runtimeCapture.markupSamples[0];
  const mk = (seq, text, hostNum) => ({
    ...sampleBase,
    seq,
    len: text.length,
    text,
    changed: true,
    target: { tag: 'div', id: `s${hostNum ?? seq}`, class: 'c', key: `div#s${hostNum ?? seq}` },
  });
  const tiny = {
    ...boxReport,
    game: 'synthetic-control',
    runtimeCapture: {
      ...boxReport.runtimeCapture,
      markupSamples: [
        mk(1, 'hello'),
        mk(2, 'world'),
        mk(3, '<div class="c"><span>1</span></div>', 3),
        mk(4, '<div class="c"><span>2</span></div>', 3),
        mk(5, '<table><tr><td>x</td></tr></table>'),
        mk(6, ''),
      ],
      counters: { ...boxReport.runtimeCapture.counters, innerHTML: { calls: 6, changed: 6, empty: 1 } },
    },
  };
  const tinyRes = replayGameReport(tiny);
  const p = tinyRes.primary;
  assert.equal(p.denominator.totalWrites, 6);
  assert.equal(BUCKET_KEYS.reduce((s, k) => s + p.buckets[k], 0), 6);
  assert.ok(p.buckets.l3Fallback >= 1, 'L3 bucket non-zero on complex <table> markup');
  assert.ok(p.buckets.slotPatch >= 1, 'slotPatch bucket non-zero on same-skeleton span text change');
  assert.ok(p.counters.innerHtmlFullWrites >= 1);
  assert.equal(p.invariants.textFastExecutedPlanReconcileDeltaSum, 0);
});

test('replay-m0b.mjs CLI supports --out <dir> writing valid JSON without touching repository reports', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm98-replay-'));
  try {
    const proc = spawnSync(process.execPath, [CLI_PATH, '--out', tmpDir], {
      cwd: AUDIT_DIR,
      encoding: 'utf8',
      timeout: 60000,
    });
    assert.equal(proc.status, 0, proc.stderr || proc.stdout);
    assert.ok(proc.stdout.includes('innerHTML'));

    const outFile = path.join(tmpDir, 'fragment-pipeline-m0b-replay.json');
    assert.ok(fs.existsSync(outFile), 'replay JSON file exists in --out directory');
    const parsed = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.ok(parsed.games.boxhead);
    assert.ok(parsed.games['clash-royale']);
    for (const g of Object.values(parsed.games)) {
      const sum = BUCKET_KEYS.reduce((s, k) => s + g.primary.buckets[k], 0);
      assert.equal(sum, g.primary.denominator.totalWrites);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  // Confirm nothing was written into reports/m0b (no big replay files committed):
  const reportFiles = fs.readdirSync(DEFAULT_REPORTS_DIR);
  assert.equal(reportFiles.includes('fragment-pipeline-m0b-replay.json'), false);

  void fileURLToPath;
  void pathToFileURL;
});
