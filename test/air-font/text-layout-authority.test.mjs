import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  layoutText,
  chUnitAdvancePx,
  tabularNumericAdvancePx,
  TextLayoutError,
  TEXT_LAYOUT_ERROR,
  LEGACY_SYNTHETIC_METRICS_ORACLE,
} from '../../src/air-font/text-layout.mjs';
import {
  createFontShaperAuthority,
  isFontShaperAuthority,
  FontShaperAuthorityError,
  FONT_AUTHORITY_ERROR,
} from '../../src/air-font/font-shaper-authority.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url)),
);
const MINIMAL_TTF = buildMinimalTtf();

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function parsedAuthority(fontSizePx = 20) {
  const authority = createFontShaperAuthority(freshExports());
  authority.parseFace(MINIMAL_TTF, { fontSizePx });
  return authority;
}

function closeTo(actual, expected, epsilon = 1e-4, label = '') {
  assert.ok(Number.isFinite(actual), `${label} expected finite number, got ${String(actual)}`);
  assert.ok(Math.abs(actual - expected) <= epsilon, `${label} expected ${actual} within ${epsilon} of ${expected}`);
}

function layoutError(fn, code, check) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof TextLayoutError, `expected TextLayoutError(${code}), got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.name, 'TextLayoutError');
    assert.equal(error.code, code, `error code ${error.code} != ${code}: ${error.message}`);
    assert.equal(error.errorCode, code);
    if (check) assert.notEqual(check(error), false, `extra check failed for ${code}: ${error.message}`);
    return true;
  });
}

function authorityError(fn, code, check) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof FontShaperAuthorityError, `expected FontShaperAuthorityError(${code}), got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.name, 'FontShaperAuthorityError');
    assert.equal(error.code, code, `error code ${error.code} != ${code}: ${error.message}`);
    assert.equal(error.errorCode, code);
    if (check) assert.notEqual(check(error), false, `extra check failed for ${code}: ${error.message}`);
    return true;
  });
}

// Default fake provider: 10px Latin, 4px space, zero kern, ascent 12 / descent 4.
function makeProvider(overrides = {}) {
  const out = {
    getAdvance(face, cp) {
      if (overrides.advance) return overrides.advance(face, cp);
      return cp === 0x20 ? 4 : 10;
    },
    getMetrics(face) {
      if (overrides.getMetrics) return overrides.getMetrics(face);
      return { ascent: 12, descent: 4, lineGap: 0 };
    },
  };
  if ('getKern' in overrides) {
    if (overrides.getKern !== null) out.getKern = overrides.getKern;
  } else {
    out.getKern = () => 0;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Font-shaper authority as the single metrics provider
// ---------------------------------------------------------------------------

test('M143: layoutText accepts a FontShaperAuthority and routes advance/kern/metrics through it', () => {
  const authority = parsedAuthority(20);
  assert.equal(isFontShaperAuthority(authority), true);
  const metrics = authority.getMetrics();
  const aAdvance = authority.getAdvance(65);
  const vAdvance = authority.getAdvance(86);
  const kern = authority.getKern(65, 86);

  const laid = layoutText({
    text: 'AV',
    font: { family: 'T', sizePx: 20 },
    metricsProvider: authority,
  });
  assert.equal(laid.lineHeightPx, metrics.lineHeightPx);
  assert.equal(laid.ascentPx, metrics.ascentPx);
  assert.equal(laid.descentPx, metrics.descentPx);
  const glyphs = laid.lines[0].glyphs;
  assert.equal(glyphs.length, 2);
  closeTo(glyphs[0].advancePx, aAdvance, 1e-4, 'A advance');
  closeTo(glyphs[1].advancePx, vAdvance + kern, 1e-4, 'V advance + authority kern');
  closeTo(laid.lines[0].width, aAdvance + vAdvance + kern, 1e-4, 'line width');
  closeTo(
    laid.lines[0].baselineY,
    (metrics.lineHeightPx - (metrics.ascentPx + metrics.descentPx)) / 2 + metrics.ascentPx,
    1e-4,
    'baselineY',
  );
  assert.equal('syntheticMetrics' in laid, false, 'real authority metrics never mark synthetic');

  // Passing the authority's own adapter provider produces the same layout.
  const viaAdapter = layoutText({
    text: 'AV',
    font: { family: 'T', sizePx: 20 },
    metricsProvider: authority.toMetricsProvider(),
  });
  assert.deepEqual(laid, viaAdapter);
  authority.dispose();
});

test('M143: fontAuthority / fontShaperAuthority options wire the same authority provider', () => {
  const authority = parsedAuthority(20);
  const font = { family: 'T', sizePx: 20 };
  const base = layoutText({ text: 'AV', font, metricsProvider: authority });
  assert.deepEqual(layoutText({ text: 'AV', font, fontAuthority: authority }), base);
  assert.deepEqual(layoutText({ text: 'AV', font, fontShaperAuthority: authority }), base);
  // Same authority object in both slots is a single source, not a conflict.
  assert.deepEqual(
    layoutText({ text: 'AV', font, metricsProvider: authority, fontAuthority: authority }),
    base,
  );
  authority.dispose();
});

test('M143: authority errors propagate fail-closed (NO_FACE, DISPOSED, SIZE_MISMATCH, ENGINE_STATE_CONFLICT)', () => {
  const unparsed = createFontShaperAuthority(freshExports());
  authorityError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: unparsed }),
    FONT_AUTHORITY_ERROR.NO_FACE,
  );
  authorityError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, fontAuthority: unparsed }),
    FONT_AUTHORITY_ERROR.NO_FACE,
  );

  const authority = parsedAuthority(20);
  authorityError(
    () => layoutText({ text: 'A', font: { family: 'T', sizePx: 40 }, metricsProvider: authority }),
    FONT_AUTHORITY_ERROR.SIZE_MISMATCH,
  );
  authorityError(
    () => layoutText({ text: 'A', font: { family: 'T', sizePx: 40 }, fontAuthority: authority }),
    FONT_AUTHORITY_ERROR.SIZE_MISMATCH,
  );

  // A second authority parsing a face on the same injected memory invalidates
  // the first one; layoutText must surface ENGINE_STATE_CONFLICT rather than
  // mixing the first authority's size with the second face's metrics.
  const sharedMemory = freshExports();
  const first = createFontShaperAuthority(sharedMemory);
  first.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  const second = createFontShaperAuthority(sharedMemory);
  second.parseFace(MINIMAL_TTF, { fontSizePx: 20 });
  authorityError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: first }),
    FONT_AUTHORITY_ERROR.ENGINE_STATE_CONFLICT,
  );

  authority.dispose();
  authorityError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: authority }),
    FONT_AUTHORITY_ERROR.DISPOSED,
  );
  authorityError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, fontAuthority: authority }),
    FONT_AUTHORITY_ERROR.DISPOSED,
  );
});

test('M143: metrics source ambiguity and invalid authority options fail closed', () => {
  const first = parsedAuthority(20);
  const second = parsedAuthority(20);
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: first, fontAuthority: second }),
    TEXT_LAYOUT_ERROR.METRICS_SOURCE_CONFLICT,
    (error) => {
      assert.deepEqual(error.sources, ['metricsProvider', 'fontAuthority']);
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, fontAuthority: first, fontShaperAuthority: second }),
    TEXT_LAYOUT_ERROR.METRICS_SOURCE_CONFLICT,
    (error) => {
      assert.deepEqual(error.sources, ['fontAuthority', 'fontShaperAuthority']);
    },
  );
  layoutError(
    () => layoutText({
      text: 'A',
      font: { sizePx: 20 },
      fontAuthority: { getAdvance() { return 1; }, getMetrics() { return { ascent: 1, descent: 1 }; } },
    }),
    TEXT_LAYOUT_ERROR.INVALID_FONT_AUTHORITY,
    (error) => {
      assert.equal(error.source, 'fontAuthority');
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, fontShaperAuthority: 'nope' }),
    TEXT_LAYOUT_ERROR.INVALID_FONT_AUTHORITY,
    (error) => {
      assert.equal(error.source, 'fontShaperAuthority');
    },
  );
  first.dispose();
  second.dispose();
});

// ---------------------------------------------------------------------------
// Fail-closed missing metrics (no synthetic em fallback by default)
// ---------------------------------------------------------------------------

test('M143: missing metricsProvider or incomplete provider fails with typed METRICS_PROVIDER_REQUIRED', () => {
  layoutError(
    () => layoutText({ text: 'abc', font: { sizePx: 16 } }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
    (error) => {
      assert.match(error.message, /metricsProvider/);
    },
  );
  // Empty text still needs a metrics provider (ascent/descent/line height are reported).
  layoutError(
    () => layoutText({ text: '', font: { sizePx: 16 } }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
  );
  layoutError(
    () => layoutText({ text: 'abc', font: { sizePx: 16 }, metricsProvider: {} }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
    (error) => {
      assert.equal(error.hasGetAdvance, false);
      assert.equal(error.hasGetMetrics, false);
    },
  );
  layoutError(
    () => layoutText({ text: 'a', font: { sizePx: 16 }, metricsProvider: { getAdvance() { return 10; } } }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
    (error) => {
      assert.equal(error.hasGetAdvance, true);
      assert.equal(error.hasGetMetrics, false);
    },
  );
  layoutError(
    () => layoutText({
      text: 'a',
      font: { sizePx: 16 },
      metricsProvider: { getMetrics() { return { ascent: 12, descent: 4 }; } },
    }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
    (error) => {
      assert.equal(error.hasGetAdvance, false);
      assert.equal(error.hasGetMetrics, true);
    },
  );
  // Provider exceptions (other than authority errors) propagate untouched.
  const boom = new Error('metrics boom');
  assert.throws(
    () => layoutText({
      text: 'A',
      font: { sizePx: 16 },
      metricsProvider: {
        getAdvance() { return 10; },
        getMetrics() { throw boom; },
      },
    }),
    (error) => error === boom,
  );
});

test('M143: missing ascent/descent metrics fail closed with typed METRICS_UNAVAILABLE instead of em guesses', () => {
  const noMetrics = (metrics) => ({
    getAdvance() { return 10; },
    getMetrics() { return metrics; },
  });

  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics({}) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.deepEqual(error.missing, ['ascent', 'descent']);
      assert.equal(error.ascentPresent, false);
      assert.equal(error.descentPresent, false);
      assert.match(error.message, /metricsOracle/);
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics({ ascent: 12 }) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.deepEqual(error.missing, ['descent']);
      assert.equal(error.ascentPresent, true);
      assert.equal(error.descentPresent, false);
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics({ descent: 4 }) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.deepEqual(error.missing, ['ascent']);
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics({ ascent: Number.NaN, descent: 4 }) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.deepEqual(error.missing, ['ascent']);
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics({ ascent: 12, descent: Number.POSITIVE_INFINITY }) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.deepEqual(error.missing, ['descent']);
    },
  );
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics(null) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.deepEqual(error.missing, ['ascent', 'descent']);
    },
  );
  // lineHeightPx does not bypass the ascent/descent requirement (baselineY needs them).
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, lineHeightPx: 24, metricsProvider: noMetrics({}) }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
  );
});

test('M143: non-finite advance/kern from the provider fail closed instead of silently becoming 0', () => {
  const badAdvance = {
    getAdvance() { return undefined; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 16 }, metricsProvider: badAdvance }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.equal(error.field, 'advance');
      assert.equal(error.codePoint, 65);
    },
  );
  const nanAdvance = {
    getAdvance() { return Number.NaN; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  layoutError(
    () => layoutText({ text: 'B', font: { sizePx: 16 }, metricsProvider: nanAdvance }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.equal(error.field, 'advance');
      assert.equal(error.codePoint, 66);
    },
  );

  let kernCalls = 0;
  const badKern = {
    getAdvance() { return 10; },
    // Declared 3-arg face form: no arity probe call, only the measured query.
    getKern(face, a, b) { kernCalls += 1; return Number.NaN; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  layoutError(
    () => layoutText({ text: 'AB', font: { sizePx: 16 }, metricsProvider: badKern }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.equal(error.field, 'kern');
      assert.equal(error.left, 65);
      assert.equal(error.right, 66);
    },
  );
  assert.equal(kernCalls, 1);

  // Kerning explicitly disabled: the bad kern is never consulted and layout succeeds.
  kernCalls = 0;
  const noKern = layoutText({ text: 'AB', font: { sizePx: 16 }, fontKerning: 'none', metricsProvider: badKern });
  assert.equal(kernCalls, 0);
  assert.equal(noKern.lines[0].width, 20);

  const badLegacyKern = {
    getAdvance() { return 10; },
    kern() { return undefined; },
    getMetrics() { return { ascent: 12, descent: 4 }; },
  };
  layoutError(
    () => layoutText({ text: 'AB', font: { sizePx: 16 }, metricsProvider: badLegacyKern }),
    TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
    (error) => {
      assert.equal(error.field, 'kern');
    },
  );
});

// ---------------------------------------------------------------------------
// Explicit test oracle (legacy em ratios only when opted in)
// ---------------------------------------------------------------------------

test('M143: explicit metricsOracle restores the legacy em ratios only when opted in', () => {
  const noMetrics = makeProvider({ getMetrics: () => ({}) });

  const legacy = layoutText({
    text: 'AB',
    font: { sizePx: 20 },
    metricsProvider: noMetrics,
    metricsOracle: true,
  });
  assert.equal(legacy.syntheticMetrics, true);
  assert.deepEqual(legacy.syntheticMetricsOracle, { ...LEGACY_SYNTHETIC_METRICS_ORACLE });
  assert.deepEqual(legacy.syntheticMetricsOracle, { ascentEm: 0.8, descentEm: 0.2 });
  assert.equal(legacy.ascentPx, 16);
  assert.equal(legacy.descentPx, 4);
  assert.equal(legacy.lineHeightPx, 20);
  closeTo(legacy.lines[0].baselineY, (20 - 20) / 2 + 16, 1e-9, 'legacy oracle baselineY');

  const custom = layoutText({
    text: 'AB',
    font: { sizePx: 20 },
    metricsProvider: noMetrics,
    metricsOracle: { ascentEm: 0.75, descentEm: 0.25 },
  });
  assert.equal(custom.syntheticMetrics, true);
  assert.deepEqual(custom.syntheticMetricsOracle, { ascentEm: 0.75, descentEm: 0.25 });
  assert.equal(custom.ascentPx, 15);
  assert.equal(custom.descentPx, 5);
  assert.equal(custom.lineHeightPx, 20);

  // Partial provider metrics are never mixed with oracle ratios: the oracle provides both.
  const ascentOnly = makeProvider({ getMetrics: () => ({ ascent: 99 }) });
  const mixed = layoutText({
    text: 'A',
    font: { sizePx: 20 },
    metricsProvider: ascentOnly,
    metricsOracle: true,
  });
  assert.equal(mixed.ascentPx, 16);
  assert.equal(mixed.descentPx, 4);
  assert.equal(mixed.syntheticMetrics, true);

  // Real provider metrics always win: the oracle is unused and unmarked.
  const real = makeProvider();
  const realLayout = layoutText({
    text: 'AB',
    font: { sizePx: 20 },
    metricsProvider: real,
    metricsOracle: true,
  });
  assert.equal(realLayout.ascentPx, 12);
  assert.equal(realLayout.descentPx, 4);
  assert.equal(realLayout.lineHeightPx, 16);
  assert.equal('syntheticMetrics' in realLayout, false);
  assert.equal('syntheticMetricsOracle' in realLayout, false);

  const oracleOff = layoutText({
    text: 'A',
    font: { sizePx: 20 },
    metricsProvider: real,
    metricsOracle: false,
  });
  assert.equal('syntheticMetrics' in oracleOff, false);
});

test('M143: invalid metricsOracle fails closed with METRICS_ORACLE_INVALID; oracle never replaces a provider', () => {
  const noMetrics = makeProvider({ getMetrics: () => ({}) });
  const invalidOracles = [
    'yes',
    1,
    {},
    { ascentEm: 0.8 },
    { ascentEm: -0.1, descentEm: 0.2 },
    { ascentEm: Number.NaN, descentEm: 0.2 },
    { ascentEm: Number.POSITIVE_INFINITY, descentEm: 0.2 },
  ];
  for (const oracle of invalidOracles) {
    layoutError(
      () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: noMetrics, metricsOracle: oracle }),
      TEXT_LAYOUT_ERROR.METRICS_ORACLE_INVALID,
      (error) => {
        assert.equal(error.oracleType, typeof oracle);
      },
    );
  }
  // The oracle only supplies synthetic ascent/descent; a provider is still required.
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsOracle: true }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
  );
});

// ---------------------------------------------------------------------------
// Existing provider behavior preserved
// ---------------------------------------------------------------------------

test('M143: existing provider shapes, metric aliases and lineHeight priority stay unchanged', () => {
  const faceProvider = {
    getAdvance(face, cp) { return cp === 0x20 ? 4 : 10; },
    getKern(face, a, b) { return a === 65 && b === 86 ? -2 : 0; },
    getMetrics(face) { return { ascentPx: 18, descentPx: 6, lineGapPx: 2, lineHeightPx: 26 }; },
  };
  const faceLayout = layoutText({
    text: 'AV',
    font: { family: 'F', sizePx: 20 },
    metricsProvider: faceProvider,
  });
  assert.equal(faceLayout.ascentPx, 18);
  assert.equal(faceLayout.descentPx, 6);
  assert.equal(faceLayout.lineHeightPx, 26);
  closeTo(faceLayout.lines[0].width, 18, 1e-9, 'A 10 + (V 10 - 2 kern)');
  closeTo(faceLayout.lines[0].baselineY, (26 - 24) / 2 + 18, 1e-9, 'face provider baselineY');

  // lineHeight priority: lineHeightPx > normalLineHeight > lineHeight > ascent + descent + lineGap.
  const derived = layoutText({
    text: 'A',
    font: { sizePx: 16 },
    metricsProvider: { getAdvance: () => 10, getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 3 }) },
  });
  assert.equal(derived.lineHeightPx, 19);
  assert.equal(derived.ascentPx, 12);
  const named = layoutText({
    text: 'A',
    font: { sizePx: 16 },
    metricsProvider: { getAdvance: () => 10, getMetrics: () => ({ ascent: 12, descent: 4, normalLineHeight: 22 }) },
  });
  assert.equal(named.lineHeightPx, 22);
  const line = layoutText({
    text: 'A',
    font: { sizePx: 16 },
    metricsProvider: { getAdvance: () => 10, getMetrics: () => ({ ascent: 12, descent: 4, lineHeight: 21 }) },
  });
  assert.equal(line.lineHeightPx, 21);
  const px = layoutText({
    text: 'A',
    font: { sizePx: 16 },
    metricsProvider: { getAdvance: () => 10, getMetrics: () => ({ ascent: 12, descent: 4, lineHeightPx: 25, normalLineHeight: 22 }) },
  });
  assert.equal(px.lineHeightPx, 25);

  // Signed negative descent magnitude normalized; solo (codePoint-only) provider honored.
  const solo = {
    getAdvance(cp) { return cp === 0x41 ? 9 : 7; },
    getMetrics() { return { ascent: 12.8, descent: -3.2 }; },
  };
  const soloLayout = layoutText({ text: 'AB', font: { sizePx: 16 }, metricsProvider: solo });
  assert.equal(soloLayout.ascentPx, 12.8);
  assert.equal(soloLayout.descentPx, 3.2);
  assert.equal(soloLayout.lines[0].width, 16);

  // Optional getKern missing => zero kerning, matching legacy provider behavior.
  const noKern = makeProvider({ getKern: null });
  assert.equal(layoutText({ text: 'AV', font: { sizePx: 16 }, metricsProvider: noKern }).lines[0].width, 20);

  // Object-form advance ({ advance }) still unwrapped.
  const objectAdvance = {
    getAdvance: (face, cp) => ({ advance: cp === 0x41 ? 8 : 6 }),
    getMetrics: () => ({ ascent: 12, descent: 4 }),
  };
  assert.equal(layoutText({ text: 'AB', font: { sizePx: 16 }, metricsProvider: objectAdvance }).lines[0].width, 14);
});

test('M143: chUnitAdvancePx / tabularNumericAdvancePx accept authority providers and stay never-throwing', () => {
  const authority = parsedAuthority(20);
  assert.equal(chUnitAdvancePx(authority, { family: 'T', sizePx: 20 }), authority.getAdvance(0x30));
  // Mismatched face size: helper degrades to 0 instead of throwing.
  assert.equal(chUnitAdvancePx(authority, { family: 'T', sizePx: 40 }), 0);
  let expectedMax = 0;
  for (let d = 0; d <= 9; d += 1) {
    expectedMax = Math.max(expectedMax, authority.getAdvance(0x30 + d));
  }
  assert.equal(tabularNumericAdvancePx(authority, { family: 'T', sizePx: 20 }), expectedMax);
  authority.dispose();
  assert.equal(chUnitAdvancePx(authority, { family: 'T', sizePx: 20 }), 0);
  assert.equal(tabularNumericAdvancePx(authority, { family: 'T', sizePx: 20 }), 0);
});
