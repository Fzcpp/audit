import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createFontMetricsAuthority } from '../../src/font-authority/index.mjs';
import {
  buildLatinCjkFixtureFont,
  buildLigaFixtureFont,
  FIXTURE_FONTS,
} from '../../tools/font-authority-verify/fixtures.mjs';
import {
  buildFixtureCases,
  buildSystemCases,
  assertUniqueCaseIds,
  REQUIRED_COVERAGE,
  COVERAGE_TAGS,
  TOLERANCE_PX,
} from '../../tools/font-authority-verify/cases.mjs';
import {
  FontAuthorityHostAdapter,
  FAULT_KINDS,
  createFaultAdapter,
  verifyCase,
  runSelfCheck,
  summarizeResults,
} from '../../tools/font-authority-verify/verify.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const WASM_BYTES = fs.readFileSync(path.join(AUDIT_DIR, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'));
const WASM_MODULE = new WebAssembly.Module(WASM_BYTES);

function makeAuthority(fontBytes, options = {}) {
  const authority = createFontMetricsAuthority({
    wasmModule: WASM_MODULE,
    fontBytes,
    fontSizePx: 16,
    ...options,
  });
  assert.ok(authority.activeBinding, 'fixture authority must bind');
  return authority;
}

let shared = null;
function fixtureAdapters() {
  if (!shared) {
    shared = {
      latinAuthority: makeAuthority(buildLatinCjkFixtureFont(), { fontKey: 'fixture-latin-cjk', fontKeyId: 1 }),
      ligaAuthority: makeAuthority(buildLigaFixtureFont(), { fontKey: 'fixture-liga', fontKeyId: 2 }),
    };
    shared['latin-cjk'] = new FontAuthorityHostAdapter(shared.latinAuthority, {
      id: FIXTURE_FONTS['latin-cjk'].id,
      kind: FIXTURE_FONTS['latin-cjk'].kind,
    });
    shared.liga = new FontAuthorityHostAdapter(shared.ligaAuthority, {
      id: FIXTURE_FONTS.liga.id,
      kind: FIXTURE_FONTS.liga.kind,
    });
  }
  return shared;
}

function runFixtureCases(adapterOverrides = {}) {
  const adapters = fixtureAdapters();
  return buildFixtureCases().map((caseSpec) => {
    const base = adapters[caseSpec.font];
    const adapter = adapterOverrides[caseSpec.font]
      ? adapterOverrides[caseSpec.font](base)
      : base;
    return verifyCase(adapter, caseSpec);
  });
}

test('case matrix covers Latin, CJK, kerning, combining mark, empty string, lone surrogate and is deterministic with unique ids', () => {
  const cases = buildFixtureCases();
  assert.ok(cases.length >= 9, `expected >=9 fixture cases, got ${cases.length}`);
  assert.equal(assertUniqueCaseIds(cases), true);

  const tags = new Set(cases.flatMap((c) => c.coverage));
  for (const required of REQUIRED_COVERAGE) {
    assert.ok(tags.has(required), `coverage tag missing: ${required}`);
  }
  for (const tag of COVERAGE_TAGS) {
    assert.ok(tags.has(tag), `declared coverage tag has no case: ${tag}`);
  }

  const byId = new Map(cases.map((c) => [c.id, c]));
  assert.equal(byId.get('empty-string').text, '');
  assert.ok(byId.get('combining-acute').text.includes('\u0301'));
  assert.equal(byId.get('lone-high-surrogate').text, '\uD800');
  assert.equal(byId.get('lone-low-surrogate').text, '\uDC00');
  assert.equal(byId.get('combining-acute').kind, 'non-l1');
  assert.equal(byId.get('lone-high-surrogate').kind, 'non-l1');
  assert.equal(byId.get('liga-ffi').kind, 'liga-semantics');
  assert.equal(byId.get('liga-ffi').font, 'liga');

  const systemCases = buildSystemCases();
  assert.ok(systemCases.length >= 7, 'system case set includes L1, non-L1 and empty cases');
  assert.ok(systemCases.every((c) => c.font === 'latin-cjk' && c.kind !== 'liga-semantics'));
  assert.equal(assertUniqueCaseIds(systemCases), true);

  assert.equal(JSON.stringify(buildFixtureCases()), JSON.stringify(buildFixtureCases()));
  assert.equal(JSON.stringify(buildSystemCases()), JSON.stringify(buildSystemCases()));
});

test('pure-byte fixture fonts are deterministic and expose expected route semantics (no GSUB liga on Latin/CJK fixture, GSUB liga detected on liga fixture)', () => {
  const a = buildLatinCjkFixtureFont();
  const b = buildLatinCjkFixtureFont();
  assert.ok(a instanceof Uint8Array);
  assert.ok(a.byteLength > 200);
  assert.equal(a.byteLength, b.byteLength);
  for (let i = 0; i < a.byteLength; i += 1) {
    assert.equal(a[i], b[i], `fixture byte ${i} differs between builds`);
  }
  const ligaA = buildLigaFixtureFont();
  const ligaB = buildLigaFixtureFont();
  assert.deepEqual(Array.from(ligaA), Array.from(ligaB));

  assert.equal(FIXTURE_FONTS['latin-cjk'].id, 'fixture-latin-cjk');
  assert.equal(FIXTURE_FONTS.liga.id, 'fixture-liga');

  const latinAuth = makeAuthority(a);
  assert.notEqual(latinAuth.activeBinding.hasLiga, true, 'Latin/CJK fixture has no GSUB liga');
  assert.equal(latinAuth.routeFor('AV').route, 'l1-direct');
  assert.equal(latinAuth.routeFor('中文测试').route, 'l1-direct');

  const ligaAuth = makeAuthority(ligaA);
  assert.equal(ligaAuth.activeBinding.hasLiga, true, 'liga fixture carries GSUB liga');
  const ligaRoute = ligaAuth.routeFor('ffi');
  assert.equal(ligaRoute.route, 'browser-canvas-fallback');
  assert.equal(ligaRoute.reasonCode, 'gsub-ligature-sequence');
});

test('verifier passes every fixture case on genuine authority with pen/measure/TextBundle drift < 0.01px and full coverage', () => {
  assert.equal(TOLERANCE_PX, 0.01);
  const results = runFixtureCases();
  for (const r of results) {
    assert.equal(r.status, 'passed', `${r.id} failed: ${JSON.stringify(r.failures)}`);
    assert.ok(r.checks.length > 0, `${r.id} records checks`);
    assert.ok(Number.isFinite(r.metrics.width), `${r.id} width finite`);
  }

  for (const tag of REQUIRED_COVERAGE) {
    const tagResults = results.filter((r) => r.coverage.includes(tag));
    assert.ok(tagResults.length > 0, `coverage ${tag} has results`);
    assert.ok(tagResults.every((r) => r.status === 'passed'), `coverage ${tag} all passed`);
  }

  const l1Results = results.filter((r) => r.kind === 'l1');
  assert.ok(l1Results.length >= 5);
  for (const r of l1Results) {
    assert.equal(r.route.route, 'l1-direct', r.id);
    assert.ok(r.metrics.maxPenDeltaPx < 0.01, `${r.id} maxPenDeltaPx=${r.metrics.maxPenDeltaPx}`);
    assert.ok(r.metrics.maxAdvanceDeltaPx < 0.01, `${r.id} maxAdvanceDeltaPx=${r.metrics.maxAdvanceDeltaPx}`);
    assert.ok(r.metrics.maxWidthDeltaPx < 0.01, `${r.id} maxWidthDeltaPx=${r.metrics.maxWidthDeltaPx}`);
    for (const checkId of ['positions-same-source', 'advances-same-source', 'meter-width-consistency', 'plan-deltas', 'authority-identity', 'finite-values']) {
      const check = r.checks.find((c) => c.id === checkId);
      assert.ok(check && check.pass, `${r.id} check ${checkId} passed`);
    }
  }

  const empty = results.find((r) => r.id === 'empty-string');
  assert.equal(empty.metrics.count, 0);
  assert.equal(empty.metrics.width, 0);
  assert.equal(empty.metrics.maxPenDeltaPx, 0);
  assert.ok(empty.checks.some((c) => c.id === 'empty-string-shape' && c.pass));

  const summary = summarizeResults(results, { passed: true });
  assert.equal(summary.failed, 0);
  assert.equal(summary.passed, results.length);
  assert.equal(summary.requiredCoverageComplete, true);
  assert.equal(summary.pass, true);
  for (const tag of REQUIRED_COVERAGE) {
    assert.ok(summary.coverage[tag].total > 0, `${tag} total > 0`);
    assert.equal(summary.coverage[tag].failed, 0, `${tag} failed = 0`);
  }
  assert.ok(summary.maxPenDeltaPx < 0.01);
  assert.ok(summary.maxAdvanceDeltaPx < 0.01);
  assert.ok(summary.maxWidthDeltaPx < 0.01);
});

test('negative controls (red): injected pen.x / measure.width / TextBundle.width drift is detected with the expected check', () => {
  const base = fixtureAdapters()['latin-cjk'];
  const latinCase = buildFixtureCases().find((c) => c.id === 'latin-sentence');
  const expected = [
    ['pen-x-drift', 'positions-same-source'],
    ['measure-width-drift', 'meter-width-consistency'],
    ['text-bundle-width-drift', 'meter-width-consistency'],
  ];
  for (const [fault, expectedCheck] of expected) {
    assert.ok(FAULT_KINDS.includes(fault), `fault kind registered: ${fault}`);
    const r = verifyCase(createFaultAdapter(base, fault), latinCase);
    assert.equal(r.status, 'failed', `${fault} must be caught`);
    assert.ok(
      r.failures.some((f) => f.check === expectedCheck),
      `${fault} expected ${expectedCheck}, got ${JSON.stringify(r.failures.map((f) => f.check))}`,
    );
  }
});

test('threshold boundary: sub-0.01px drift passes, above-0.01px drift fails (tolerance is not vacuous)', () => {
  const base = fixtureAdapters()['latin-cjk'];
  const latinCase = buildFixtureCases().find((c) => c.id === 'latin-sentence');
  const below = verifyCase(createFaultAdapter(base, 'measure-width-drift', { deltaPx: 0.009 }), latinCase);
  assert.equal(below.status, 'passed', `0.009px drift should stay within <0.01px, failures=${JSON.stringify(below.failures)}`);
  assert.ok(below.metrics.maxWidthDeltaPx < 0.01);
  assert.ok(below.metrics.maxWidthDeltaPx > 0.008, `measured drift recorded (${below.metrics.maxWidthDeltaPx})`);

  const above = verifyCase(createFaultAdapter(base, 'measure-width-drift', { deltaPx: 0.011 }), latinCase);
  assert.equal(above.status, 'failed', '0.011px drift must fail <0.01px gate');
  assert.ok(above.metrics.maxWidthDeltaPx >= 0.01);
  assert.ok(above.failures.some((f) => f.check === 'meter-width-consistency'));
});

test('non-L1 paths (combining mark, lone surrogates) expose explicit reasonCodes everywhere and strict plan rejects; silent L1 claims are detected', () => {
  const base = fixtureAdapters()['latin-cjk'];
  const nonL1 = buildFixtureCases().filter((c) => c.kind === 'non-l1');
  assert.ok(nonL1.length >= 3);

  for (const caseSpec of nonL1) {
    const r = verifyCase(base, caseSpec);
    assert.equal(r.status, 'passed', `${caseSpec.id} failed: ${JSON.stringify(r.failures)}`);
    assert.notEqual(r.route.route, 'l1-direct', `${caseSpec.id} must not be l1-direct`);
    assert.ok(caseSpec.expectedReasonCodes.includes(r.route.reasonCode), `${caseSpec.id} route reasonCode explicit`);
    assert.ok(r.reasonCode.length > 0, `${caseSpec.id} result carries reasonCode`);
    for (const checkId of ['route-non-l1-reason', 'pen-non-l1-explicit', 'measure-non-l1-explicit', 'bundle-non-l1-explicit', 'plan-non-l1-explicit', 'non-l1-strict-plan-reject']) {
      const check = r.checks.find((c) => c.id === checkId);
      assert.ok(check && check.pass, `${caseSpec.id} check ${checkId} passed`);
    }
  }

  const comb = nonL1.find((c) => c.id === 'combining-acute');
  const silent = verifyCase(createFaultAdapter(base, 'silent-non-l1-pen'), comb);
  assert.equal(silent.status, 'failed', 'silent L1 pen state on non-L1 input must be caught');
  assert.ok(silent.failures.some((f) => f.check === 'pen-non-l1-explicit'));
  assert.ok(silent.failures.some((f) => f.check === 'measure-non-l1-explicit'));
  assert.ok(silent.failures.some((f) => f.check === 'bundle-non-l1-explicit'));

  const noReason = verifyCase(createFaultAdapter(base, 'missing-non-l1-reason'), comb);
  assert.equal(noReason.status, 'failed', 'missing non-L1 reasonCode must be caught');
  assert.ok(noReason.failures.some((f) => f.check === 'route-non-l1-reason'));

  const loneHigh = verifyCase(base, nonL1.find((c) => c.id === 'lone-high-surrogate'));
  assert.equal(loneHigh.route.reasonCode, 'non-bmp-or-emoji-codepoint');
  assert.equal(loneHigh.metrics.count, 1);
  assert.ok(!Number.isNaN(loneHigh.metrics.width));
});

test('GSUB liga established semantics: route gate and strict plan return explicit gsub-ligature-sequence; L1 does not substitute ligatures', () => {
  const ligaCase = buildFixtureCases().find((c) => c.id === 'liga-ffi');
  const r = verifyCase(fixtureAdapters().liga, ligaCase);
  assert.equal(r.status, 'passed', `liga case failed: ${JSON.stringify(r.failures)}`);
  assert.equal(r.route.route, 'browser-canvas-fallback');
  assert.equal(r.route.reasonCode, 'gsub-ligature-sequence');
  assert.equal(r.metrics.count, 3, 'three code points are preserved (no ligature substitution into one glyph)');
  assert.equal(r.advances.length, 3, 'TextBundle advances remain per-code-point');
  for (const checkId of ['route-non-l1-reason', 'plan-non-l1-explicit', 'non-l1-strict-plan-reject', 'liga-established-semantics', 'positions-same-source', 'meter-width-consistency', 'advances-same-source']) {
    const check = r.checks.find((c) => c.id === checkId);
    assert.ok(check && check.pass, `liga check ${checkId} passed`);
  }
});

test('missing glyph on single face uses glyph0 fallback within the same font hash or explicit ADVANCE_MISSING; no automatic multi-face fallback', () => {
  const caseSpec = buildFixtureCases().find((c) => c.id === 'missing-glyph-single-face');
  const r = verifyCase(fixtureAdapters()['latin-cjk'], caseSpec);
  assert.equal(r.status, 'passed', `missing glyph case failed: ${JSON.stringify(r.failures)}`);
  assert.equal(r.route.route, 'l1-direct');
  const check = r.checks.find((c) => c.id === 'no-cross-face-fallback');
  assert.ok(check && check.pass, 'no-cross-face-fallback check passed');
});

test('runSelfCheck detects every injected fault and reports failure when the detector is blind', () => {
  const base = fixtureAdapters()['latin-cjk'];
  const sc = runSelfCheck(base);
  assert.equal(sc.enabled, true);
  assert.ok(sc.negatives.length >= 5);
  for (const neg of sc.negatives) {
    assert.equal(neg.detected, true, `${neg.id} (${neg.fault}) was not detected`);
    assert.equal(neg.pass, true, `${neg.id} pass`);
    assert.ok(neg.actualFailures.some((c) => c === neg.expectedCheck), `${neg.id} expected check ${neg.expectedCheck}, got ${JSON.stringify(neg.actualFailures)}`);
  }
  assert.equal(sc.passed, true);
  assert.equal(sc.detected, sc.total);

  const blind = runSelfCheck(base, {
    verifyCaseImpl: () => ({ status: 'passed', failures: [], checks: [], metrics: {}, coverage: [], kind: 'l1' }),
  });
  assert.equal(blind.passed, false, 'self-check must fail when negatives are not detected');
  assert.equal(blind.detected, 0);
  assert.ok(blind.negatives.every((n) => n.detected === false && n.pass === false));
});
