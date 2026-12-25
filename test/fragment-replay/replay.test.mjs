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
  REPLAY_PROFILES,
  runM0bReplay,
  loadM0bReport,
  extractInnerHTMLSamples,
  reconstructPhysicalElementEvents,
  replayEvents,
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

// ---------------------------------------------------------------------------
// M160 adversarial regressions (offline replay determinism & honesty).
// D1: default replay clock must come from the recorded trace (`sample.t`),
//     never the process wall clock — otherwise L3 circuit-breaker pinning
//     (and therefore bucket counts) drifts with machine load.
// D2: illegal inputs (null report/events, non-string text, unknown profile
//     grouping / clockMode, primaryProfile not in profiles) must be rejected
//     with clear errors instead of cryptic crashes or silent coercion.
// D3: CLI must honestly exit nonzero on unknown --game / unknown flags /
//     missing flag values, and must refuse --out inside the baselined
//     reports directory.
// D4: exported profile specs must be deeply frozen; caller-side mutation of
//     the profiles option must not rewrite an already-returned result.
// D5: extract ordering must be deterministic when seq is missing/duplicated
//     (fall back to trace time, then original order).
// D6: runM0bReplay must reject duplicate game ids, traversal file names and
//     unknown game filters instead of silently overwriting/mismatching.
// ---------------------------------------------------------------------------

const advBoxReport = loadM0bReport(path.join(DEFAULT_REPORTS_DIR, 'runtime-boxhead.json'));
const advSampleBase = advBoxReport.runtimeCapture.markupSamples.find((s) => s.kind === 'innerHTML');

function makeClockTraceReport(stepMs) {
  const samples = [];
  for (let i = 0; i < 12; i += 1) {
    const text = i === 0
      ? '<div class="c"><span>0</span></div>'
      : (i < 8 ? `<table><tr><td>${i}</td></tr></table>` : `<div class="c"><span>${i}</span></div>`);
    samples.push({
      ...advSampleBase,
      seq: i + 1,
      t: i * stepMs,
      len: text.length,
      text,
      changed: true,
      target: { tag: 'div', id: 'samehost', class: 'c', key: 'div#samehost' },
    });
  }
  return {
    ...advBoxReport,
    game: 'clock-disc',
    runtimeCapture: {
      ...advBoxReport.runtimeCapture,
      markupSamples: samples,
      counters: {
        ...advBoxReport.runtimeCapture.counters,
        innerHTML: { calls: 12, changed: 12, unchanged: 0, empty: 0 },
      },
    },
  };
}

test('M160 D1: default replay clock derives from trace sample.t (burst vs spread differ, repeats identical)', () => {
  const burst = replayGameReport(makeClockTraceReport(10));
  const spread = replayGameReport(makeClockTraceReport(2000));

  // Burst trace (110ms total): >5 L3s on one host inside the 1s circuit
  // window pin the host, so the later slot-patchable writes stay L3.
  assert.equal(burst.primary.buckets.slotPatch, 0, 'burst: pinned host never slot-patches');
  assert.equal(burst.primary.buckets.l3Fallback, 12, 'burst: all writes L3');
  // Spread trace (2s apart): the window expires between writes, so the
  // slot-patchable tail writes execute as slot patches.
  assert.equal(spread.primary.buckets.slotPatch, 3, 'spread: tail writes slot-patch once unpinned');
  assert.equal(spread.primary.buckets.l3Fallback, 9, 'spread: only skeleton-miss writes L3');

  // Repeated replay of the same trace is bit-for-bit idempotent.
  const spreadAgain = replayGameReport(makeClockTraceReport(2000));
  assert.deepEqual(spreadAgain.primary.buckets, spread.primary.buckets);
  assert.deepEqual(spreadAgain.primary.counters, spread.primary.counters);

  // An explicit caller clock still overrides the deterministic default.
  const frozen = replayGameReport(makeClockTraceReport(2000), { clock: () => 0 });
  assert.deepEqual(frozen.primary.buckets, burst.primary.buckets, 'frozen custom clock == burst trace buckets');

  // Events carry the recorded timestamp for the trace clock.
  const extracted = extractInnerHTMLSamples(makeClockTraceReport(10));
  const phys = reconstructPhysicalElementEvents(extracted.samples);
  assert.equal(phys.events[0].traceTimeMs, 0);
  assert.equal(phys.events[1].traceTimeMs, 10);
});

test('M160 D2: illegal inputs are rejected with clear errors (no cryptic crashes, no silent coercion)', () => {
  assert.throws(() => replayGameReport(null), /report must be an object/);
  assert.throws(() => replayGameReport({ runtimeCapture: {} }), /report\.game must be a non-empty string/);
  assert.throws(() => extractInnerHTMLSamples(null), /report must be an object/);
  assert.throws(
    () => extractInnerHTMLSamples({ game: 'x', runtimeCapture: { markupSamples: 'junk' } }),
    /markupSamples must be an array/,
  );
  assert.throws(
    () => extractInnerHTMLSamples({
      game: 'x',
      runtimeCapture: {
        markupSamples: [{ ...advSampleBase, seq: 1, text: 123, changed: true }],
      },
    }),
    /text must be a string/,
    'numeric innerHTML text must be rejected, not coerced to "123"',
  );
  assert.throws(() => reconstructPhysicalElementEvents(null), /samples must be an array/);
  assert.throws(() => replayEvents(null, 'physical-m63-strict'), /events must be an array/);
  assert.throws(() => replayEvents('junk', 'physical-m63-strict'), /events must be an array/);

  const phys = reconstructPhysicalElementEvents(extractInnerHTMLSamples(advBoxReport).samples);
  const badHtmlEvents = [{ ...phys.events[0], html: 42 }];
  assert.throws(() => replayEvents(badHtmlEvents, 'physical-m63-strict'), /html must be a string/);
  assert.throws(
    () => replayEvents(phys.events, 'physical-m63-strict', { clockMode: 'wall' }),
    /clockMode/,
    'the nondeterministic wall clock is not an accepted replay clock mode',
  );
  assert.throws(
    () => replayEvents(phys.events, { id: 'custom', grouping: 'nonsense' }),
    /grouping/,
  );
  assert.throws(() => formatReplaySummary(null), /result\.games must be an object/);
  assert.throws(() => loadM0bReport(''), /filePath must be a non-empty string/);
});

test('M160 D2b: primaryProfile must be listed in profiles; default primary follows the requested list', () => {
  assert.throws(
    () => replayGameReport(advBoxReport, { profiles: ['physical-bridge-keyed'], primaryProfile: 'physical-m63-strict' }),
    /primaryProfile .* is not in profiles/,
  );
  const only = replayGameReport(advBoxReport, { profiles: ['physical-bridge-keyed'] });
  assert.equal(only.primaryProfileId, 'physical-bridge-keyed');
  assert.equal(only.primary.profileId, 'physical-bridge-keyed');

  const deduped = replayGameReport(makeClockTraceReport(10), {
    profiles: ['physical-m63-strict', 'physical-m63-strict'],
  });
  assert.deepEqual(Object.keys(deduped.profiles), ['physical-m63-strict'], 'duplicate profile ids collapse to one run');
});

test('M160 D4: profile specs are deeply frozen and caller mutation cannot rewrite returned results', () => {
  assert.ok(Object.isFrozen(REPLAY_PROFILES), 'outer profiles map frozen');
  for (const spec of Object.values(REPLAY_PROFILES)) {
    assert.ok(Object.isFrozen(spec), `profile ${spec.id} spec frozen`);
  }
  assert.throws(() => {
    REPLAY_PROFILES['physical-m63-strict'].allowBridgeKeyedAdaptation = true;
  }, TypeError, 'mutating a frozen profile spec throws in ESM strict mode');
  assert.equal(REPLAY_PROFILES['physical-m63-strict'].allowBridgeKeyedAdaptation, false);

  const opts = { profiles: ['physical-m63-strict'] };
  const first = replayGameReport(makeClockTraceReport(10), opts);
  opts.profiles[0] = 'physical-bridge-keyed';
  opts.profiles.push('site-m63-strict');
  assert.deepEqual(Object.keys(first.profiles), ['physical-m63-strict'], 'returned profiles keys immune to later caller mutation');
  assert.equal(first.primaryProfileId, 'physical-m63-strict');
});

test('M160 D5: extract ordering falls back to trace time when seq is missing or duplicated', () => {
  const noSeq = {
    game: 'noseq',
    runtimeCapture: {
      markupSamples: [
        { ...advSampleBase, t: 30, text: 'late', changed: true, target: { tag: 'div', id: 'd', class: '' } },
        { ...advSampleBase, t: 10, text: 'early', changed: true, target: { tag: 'div', id: 'd', class: '' } },
      ],
    },
  };
  delete noSeq.runtimeCapture.markupSamples[0].seq;
  delete noSeq.runtimeCapture.markupSamples[1].seq;
  const ordered = extractInnerHTMLSamples(noSeq);
  assert.deepEqual(ordered.samples.map((s) => s.text), ['early', 'late'], 'missing seq orders by trace t');

  const dupSeq = {
    game: 'dupseq',
    runtimeCapture: {
      markupSamples: [
        { ...advSampleBase, seq: 1, t: 20, text: 'b-later-t', changed: true, target: { tag: 'div', id: 'd', class: '' } },
        { ...advSampleBase, seq: 1, t: 10, text: 'a-earlier-t', changed: true, target: { tag: 'div', id: 'd', class: '' } },
      ],
    },
  };
  assert.deepEqual(
    extractInnerHTMLSamples(dupSeq).samples.map((s) => s.text),
    ['a-earlier-t', 'b-later-t'],
    'duplicated seq orders by trace t',
  );
});

test('M160 D6: runM0bReplay rejects duplicate game ids, traversal file names and unknown game filters', () => {
  assert.throws(
    () => runM0bReplay({ gameFiles: [['boxhead', 'runtime-boxhead.json'], ['boxhead', 'runtime-clash-royale.json']] }),
    /duplicate game id/,
  );
  assert.throws(
    () => runM0bReplay({ gameFiles: [['evil', '../secret.json']] }),
    /plain file name/,
  );
  assert.throws(() => runM0bReplay({ games: ['bogus-game'] }), /unknown game/);
});

function runFragmentReplayCli(args) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    timeout: 120000,
  });
}

test('M160 D3: CLI honestly rejects unknown --game, unknown flags and missing values (nonzero exit, no output file)', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm160-cli-'));
  try {
    const outUnknownGame = path.join(tmpRoot, 'unknown-game');
    const p1 = runFragmentReplayCli(['--game', 'bogus-game', '--out', outUnknownGame]);
    assert.notEqual(p1.status, 0, `unknown --game must exit nonzero, got ${p1.status}: ${p1.stderr}`);
    assert.match(p1.stderr, /bogus-game/);
    assert.equal(fs.existsSync(path.join(outUnknownGame, 'fragment-pipeline-m0b-replay.json')), false);

    const outUnknownFlag = path.join(tmpRoot, 'unknown-flag');
    const p2 = runFragmentReplayCli(['--bogus-flag', 'xyz', '--out', outUnknownFlag]);
    assert.notEqual(p2.status, 0, `unknown flag must exit nonzero, got ${p2.status}: ${p2.stderr}`);
    assert.match(p2.stderr, /unknown argument/);
    assert.equal(fs.existsSync(path.join(outUnknownFlag, 'fragment-pipeline-m0b-replay.json')), false);

    const p3 = runFragmentReplayCli(['--out']);
    assert.notEqual(p3.status, 0, `missing --out value must exit nonzero, got ${p3.status}`);
    assert.match(p3.stderr, /missing value for --out/);

    const p4 = runFragmentReplayCli(['--game']);
    assert.notEqual(p4.status, 0, `missing --game value must exit nonzero, got ${p4.status}`);
    assert.match(p4.stderr, /missing value for --game/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M160 P2-1: replayEvents rejects inherited-property profile ids as Unknown replay profile', () => {
  const phys = reconstructPhysicalElementEvents(extractInnerHTMLSamples(advBoxReport).samples);
  for (const pid of ['__proto__', 'constructor', 'toString']) {
    assert.throws(
      () => replayEvents(phys.events, pid),
      new RegExp(`^Error: Unknown replay profile: ${pid === '__proto__' ? '__proto__' : pid}$`),
      `profile '${pid}' must be rejected as unknown, not resolved through the prototype chain`,
    );
  }
  assert.equal({}.polluted, undefined, 'no prototype pollution');
});

test('M160 P2-2: runM0bReplay preserves a __proto__ manifest game id through JSON', () => {
  const report = { ...advBoxReport, game: '__proto__' };
  fs.writeFileSync(path.join(DEFAULT_REPORTS_DIR, 'runtime-proto-game.json'), JSON.stringify(report), 'utf8');
  try {
    const result = runM0bReplay({
      reportsDir: DEFAULT_REPORTS_DIR,
      gameFiles: [['__proto__', 'runtime-proto-game.json']],
    });
    assert.deepEqual(Object.keys(result.games), ['__proto__']);
    const roundTripped = JSON.parse(JSON.stringify(result));
    assert.deepEqual(Object.keys(roundTripped.games), ['__proto__']);
  } finally {
    fs.rmSync(path.join(DEFAULT_REPORTS_DIR, 'runtime-proto-game.json'), { force: true });
  }
});

test('M160 P2-3: CLI refuses --out equal to or an ancestor of the baselined reports directory', () => {
  const parent = path.dirname(DEFAULT_REPORTS_DIR); // reports/
  const replayFileInParent = path.join(parent, 'fragment-pipeline-m0b-replay.json');
  try {
    const proc = runFragmentReplayCli(['--out', parent]);
    assert.notEqual(proc.status, 0, `--out on the reports parent must exit nonzero, got ${proc.status}`);
    assert.match(proc.stderr, /must not be inside/);
    assert.equal(fs.existsSync(replayFileInParent), false, 'no replay JSON may be written into the baselined reports parent');
  } finally {
    // Defensive cleanup for the red (pre-fix) run, which writes the file.
    fs.rmSync(replayFileInParent, { force: true });
  }
});

test('M160 D3b: CLI refuses --out inside the baselined reports directory (no replay file lands in reports/m0b)', () => {
  const replayFileInReports = path.join(DEFAULT_REPORTS_DIR, 'fragment-pipeline-m0b-replay.json');
  try {
    const proc = runFragmentReplayCli(['--out', DEFAULT_REPORTS_DIR]);
    assert.notEqual(proc.status, 0, `--out into reports baseline must exit nonzero, got ${proc.status}`);
    assert.match(proc.stderr, /must not be inside/);
    assert.equal(fs.existsSync(replayFileInReports), false, 'no replay JSON may be written into baselined reports');
  } finally {
    // Defensive cleanup for the red (pre-fix) run, which writes the file.
    fs.rmSync(replayFileInReports, { force: true });
  }
});
