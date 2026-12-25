import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  compileConditionalTemplateBundle,
  matchConditionalHtml,
} from '../../tools/aot-bundler/conditional-fragments.mjs';
import {
  generateFuzzCase,
  compareFuzzCase,
  runFuzzRange,
  getFuzzModel,
} from '../../tools/aot-bundler/conditional-fuzz.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');

// Default in-repo fuzz size: objective oracle agreement over a small,
// seeded corpus. The large-scale (>=50k) shard run lives in
// tools/aot-bundler/run-conditional-fuzz.mjs and is opt-in only.
const DEFAULT_FUZZ_BASE_SEED = 20261225;
const DEFAULT_FUZZ_COUNT = 2000;

test('M118 fuzz: public match agrees with brute-force oracle on 2000 seeded cases (matched/variantSelection/slotValues/re-render)', () => {
  const summary = runFuzzRange(DEFAULT_FUZZ_BASE_SEED, DEFAULT_FUZZ_COUNT);
  assert.equal(
    summary.failureCount,
    0,
    `fuzz found mismatches, smallest repro seeds: ${summary.failures.map((f) => f.seed).join(', ')}; first: ${JSON.stringify(summary.failures[0] || null)}`,
  );
  assert.ok(summary.matchedTrue > 0, 'corpus must contain matched:true cases');
  assert.ok(summary.matchedFalse > 0, 'corpus must contain matched:false cases');
  assert.ok(summary.cleanCount > 0 && summary.mutatedCount > 0 && summary.foreignCount > 0);
  console.log(
    `[M118 fuzz] ${summary.count} cases seeds=[${summary.startSeed}..${summary.startSeed + summary.count - 1}] `
    + `matched:${summary.matchedTrue}/${summary.matchedFalse} clean/mut/foreign:${summary.cleanCount}/${summary.mutatedCount}/${summary.foreignCount} `
    + `failures:0 durationMs:${summary.durationMs}`,
  );
});

test('M118 fuzz: same process matching different models/templates in sequence never cross-contaminates (incl. capacity churn)', () => {
  // Interleave: same HTML against two different models, different HTMLs
  // against the same model, and mutate a returned result object. The public
  // path must be stateless across calls (failCache is per-match).
  const mIso = getFuzzModel(0);
  const mText = getFuzzModel(3);
  const mBare = getFuzzModel(2);

  const cases = [];
  for (let i = 0; i < 60; i += 1) cases.push(generateFuzzCase(DEFAULT_FUZZ_BASE_SEED + i));

  for (const c of cases) {
    const ownModel = getFuzzModel(c.modelIndex);
    const expected = compareFuzzCase(c);
    assert.equal(expected.ok, true, `seed ${c.seed} must agree with oracle: ${expected.failures.join('; ')}`);

    // Fresh isolated call (first use in this sequence position).
    const fresh = matchConditionalHtml(ownModel, c.html);
    assert.equal(fresh.matched, expected.pubMatched, `seed ${c.seed} fresh matched`);

    // Cross-model gauntlet: match the same HTML against every other model
    // archetype, then re-match against the owning model.
    for (let mi = 0; mi < 13; mi += 1) {
      if (mi === c.modelIndex) continue;
      matchConditionalHtml(getFuzzModel(mi), c.html);
    }
    const after = matchConditionalHtml(ownModel, c.html);
    assert.equal(after.matched, fresh.matched, `seed ${c.seed} matched stable after cross-model gauntlet`);
    if (fresh.matched) {
      assert.deepEqual(after.variantSelection, fresh.variantSelection, `seed ${c.seed} variantSelection stable`);
      assert.deepEqual(after.slotValues, fresh.slotValues, `seed ${c.seed} slotValues stable`);
    }
  }

  // Mutating a returned result must not leak into subsequent matches.
  const probe = cases.find((c) => c.source === 'clean');
  assert.ok(probe, 'need a clean probe case');
  const model = getFuzzModel(probe.modelIndex);
  const first = matchConditionalHtml(model, probe.html);
  assert.equal(first.matched, true);
  const snapshot = JSON.stringify(first.slotValues);
  if (first.slotValues && typeof first.slotValues === 'object') {
    for (const k of Object.keys(first.slotValues)) first.slotValues[k] = 'POISONED';
  }
  const second = matchConditionalHtml(model, probe.html);
  assert.equal(second.matched, true);
  assert.equal(JSON.stringify(second.slotValues), snapshot, 'caller mutation of a result must not poison later matches');
  void mIso; void mText; void mBare;
});

test('M118 fuzz: WRONG_TAIL negative controls grow polynomially (n doubled keeps batch CPU ratio < 50)', () => {
  // process.cpuUsage() quantizes coarsely on Windows (~15.6ms ticks), so a
  // single sub-millisecond call cannot be timed directly: each measurement
  // runs K repetitions inside one CPU window and divides. Exponential
  // backtracking would blow the doubling ratio far past 50; the memoized
  // matcher stays in the low single digits. This growth-order assertion
  // complements (never relaxes) the absolute CPU-time gates in
  // conditional-perf.test.mjs (300/500/800/1000ms, untouched there).
  function nowCpuMs() {
    const u = process.cpuUsage();
    return (u.user + u.system) / 1000;
  }
  function batchCpuMsPerCall(model, html, reps) {
    matchConditionalHtml(model, html);
    const per = [];
    for (let round = 0; round < 5; round += 1) {
      const t0 = nowCpuMs();
      for (let i = 0; i < reps; i += 1) matchConditionalHtml(model, html);
      per.push((nowCpuMs() - t0) / reps);
    }
    per.sort((a, b) => a - b);
    return Math.max(per[2], 1e-6);
  }

  const model = compileConditionalTemplateBundle('<div class="wrap"><span class="h">H</span><span class="t">TAIL_FIXED</span></div>', {
    conditionalSlots: [{
      name: 'items',
      position: 1,
      maxCount: 64,
      variantTemplates: ['<i class="a">__M0_EXPR_1__</i>', '<i class="a">__M0_EXPR_2__</i>', '<i class="a">__M0_EXPR_3__</i>'],
    }],
  });

  const rows = [];
  const times = {};
  for (const [n, reps] of [[16, 30], [32, 12], [64, 4]]) {
    const html = '<div class="wrap"><span class="h">H</span>'
      + Array.from({ length: n }, (_, i) => `<i class="a">v${i}</i>`).join('')
      + '<span class="t">WRONG_TAIL</span></div>';
    const r = matchConditionalHtml(model, html);
    assert.equal(r.matched, false, `n=${n} WRONG_TAIL must not match`);
    times[n] = batchCpuMsPerCall(model, html, reps);
    rows.push(`n=${n}:${times[n].toFixed(3)}ms/call`);
  }
  const ratio1632 = times[32] / times[16];
  const ratio3264 = times[64] / times[32];
  assert.ok(ratio1632 < 50, `growth ratio n=16->32 must be <50 (got ${ratio1632.toFixed(2)}; ${rows.join(', ')})`);
  assert.ok(ratio3264 < 50, `growth ratio n=32->64 must be <50 (got ${ratio3264.toFixed(2)}; ${rows.join(', ')})`);
  console.log(`[M118 growth] WRONG_TAIL 3-var maxCount:64 ${rows.join(', ')} ratios: 16->32=${ratio1632.toFixed(2)} 32->64=${ratio3264.toFixed(2)}`);
});

test('source guardrails on conditional-fuzz.mjs (pure LF, no node:, no eval/new Function)', () => {
  const src = fs.readFileSync(path.join(AUDIT_DIR, 'tools', 'aot-bundler', 'conditional-fuzz.mjs'), 'utf8');
  assert.equal(src.includes('\r'), false);
  assert.equal(/\bnode:/.test(src), false);
  assert.equal(/\beval\s*\(|new\s+Function\s*\(/.test(src), false);
});
