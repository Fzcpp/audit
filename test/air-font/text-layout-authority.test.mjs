import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import {
  layoutText,
  chUnitAdvancePx,
  tabularNumericAdvancePx,
  TextLayoutError,
  TEXT_LAYOUT_ERROR,
} from '../../src/air-font/text-layout.mjs';
import {
  createFontShaper,
  FONT_SHAPER_ERROR,
  FontShaperError,
} from '../../src/air-font/font-shaper.mjs';
import { buildMinimalTtf } from './fixture.mjs';

const WASM_BYTES = new Uint8Array(
  fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)),
);
const MINIMAL_TTF = buildMinimalTtf();

function freshExports() {
  return new WebAssembly.Instance(new WebAssembly.Module(WASM_BYTES), {}).exports;
}

function parsedProvider(fontSizePx = 20) {
  const shaper = createFontShaper({ exports: freshExports() });
  shaper.openFace(MINIMAL_TTF, { family: 'T', sizePx: fontSizePx });
  return { shaper, provider: shaper.toMetricsProvider({ family: 'T', sizePx: fontSizePx }) };
}

// Structural authority-like wrapper over a real shaper provider: layoutText's
// fontAuthority / fontShaperAuthority options accept this shape and route
// through toMetricsProvider().
function authorityLike(provider) {
  return {
    getCapabilities() {
      return Object.freeze({ namespace: 'font', injected: true });
    },
    toMetricsProvider() {
      return provider;
    },
    getAdvance(face, cp) {
      return provider.getAdvance(face, cp);
    },
    getMetrics(face) {
      return provider.getMetrics(face);
    },
  };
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

function shaperError(fn, code, check) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof FontShaperError, `expected FontShaperError(${code}), got ${error && error.name}: ${error && error.message}`);
    assert.equal(error.name, 'FontShaperError');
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
// Real font-shaper provider as the single metrics source
// ---------------------------------------------------------------------------

test('M143: layoutText accepts a real font-shaper provider and routes advance/kern/metrics through it', () => {
  const { shaper, provider } = parsedProvider(20);
  const face = { family: 'T', sizePx: 20 };
  const metrics = provider.getMetrics(face);
  const aAdvance = provider.getAdvance(face, 65);
  const vAdvance = provider.getAdvance(face, 86);
  const kern = provider.getKern(face, 65, 86);
  // Minimal fixture at 20px: ascent 16, descent 4, lineHeight 20,
  // A = 600u -> 12px, V = 620u -> 12.4px, kern A,V = -50u -> -1px.
  assert.equal(metrics.ascent, 16);
  assert.equal(metrics.descent, 4);
  assert.equal(metrics.lineHeightPx, 20);
  assert.equal(aAdvance, 12);
  closeTo(vAdvance, 12.4, 1e-4, 'provider advance V');
  closeTo(kern, -1, 1e-4, 'provider kern A,V');

  const laid = layoutText({
    text: 'AV',
    font: face,
    metricsProvider: provider,
  });
  assert.equal(laid.lineHeightPx, metrics.lineHeightPx);
  assert.equal(laid.ascentPx, metrics.ascentPx);
  assert.equal(laid.descentPx, metrics.descentPx);
  const glyphs = laid.lines[0].glyphs;
  assert.equal(glyphs.length, 2);
  closeTo(glyphs[0].advancePx, aAdvance, 1e-4, 'A advance');
  closeTo(glyphs[1].advancePx, vAdvance + kern, 1e-4, 'V advance + provider kern');
  closeTo(glyphs[1].advancePx, 11.4, 1e-4, 'literal V advance after kern');
  closeTo(laid.lines[0].width, aAdvance + vAdvance + kern, 1e-4, 'line width');
  closeTo(laid.lines[0].width, 23.4, 1e-4, 'literal line width');
  closeTo(
    laid.lines[0].baselineY,
    (metrics.lineHeightPx - (metrics.ascentPx + metrics.descentPx)) / 2 + metrics.ascentPx,
    1e-4,
    'baselineY',
  );
  assert.equal('syntheticMetrics' in laid, false, 'real provider metrics never mark synthetic');

  // The provider adapter's own metricsProvider output produces the same layout.
  const viaAdapter = layoutText({
    text: 'AV',
    font: face,
    metricsProvider: provider,
  });
  assert.deepEqual(laid, viaAdapter);
  shaper.dispose();
});

test('M143: fontAuthority / fontShaperAuthority options wire the same provider', () => {
  const { shaper, provider } = parsedProvider(20);
  const font = { family: 'T', sizePx: 20 };
  const authority = authorityLike(provider);
  const base = layoutText({ text: 'AV', font, metricsProvider: provider });
  assert.deepEqual(layoutText({ text: 'AV', font, fontAuthority: authority }), base);
  assert.deepEqual(layoutText({ text: 'AV', font, fontShaperAuthority: authority }), base);
  // Same authority object in both slots is a single source, not a conflict.
  assert.deepEqual(
    layoutText({ text: 'AV', font, metricsProvider: authority, fontAuthority: authority }),
    base,
  );
  shaper.dispose();
});

test('M143: font-shaper provider errors propagate fail-closed (FACE_NOT_FOUND, DISPOSED)', () => {
  // A shaper with no opened face fails closed instead of inventing metrics.
  const bare = createFontShaper({ exports: freshExports() });
  const bareProvider = bare.toMetricsProvider({ family: 'T', sizePx: 20 });
  shaperError(
    () => layoutText({ text: 'A', font: { family: 'T', sizePx: 20 }, metricsProvider: bareProvider }),
    FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );
  shaperError(
    () => layoutText({ text: 'A', font: { family: 'T', sizePx: 20 }, fontAuthority: authorityLike(bareProvider) }),
    FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );

  const { shaper, provider } = parsedProvider(20);
  // An unknown family is never silently resolved to the open face.
  shaperError(
    () => layoutText({ text: 'A', font: { family: 'Missing', sizePx: 20 }, metricsProvider: provider }),
    FONT_SHAPER_ERROR.FACE_NOT_FOUND,
  );

  // A face-size change rescales through the real shaper instead of mixing sizes:
  // 40px -> ascent 32, descent 8, lineHeight 40, A 24px, V 24.8px, kern -2px.
  const at40 = layoutText({ text: 'AV', font: { family: 'T', sizePx: 40 }, metricsProvider: provider });
  assert.equal(at40.ascentPx, 32);
  assert.equal(at40.descentPx, 8);
  assert.equal(at40.lineHeightPx, 40);
  closeTo(at40.lines[0].glyphs[0].advancePx, 24, 1e-4, 'A advance@40');
  closeTo(at40.lines[0].glyphs[1].advancePx, 22.8, 1e-4, 'V advance + kern@40');
  closeTo(at40.lines[0].width, 46.8, 1e-4, 'line width@40');

  shaper.dispose();
  shaperError(
    () => layoutText({ text: 'A', font: { family: 'T', sizePx: 20 }, metricsProvider: provider }),
    FONT_SHAPER_ERROR.DISPOSED,
  );
  shaperError(
    () => layoutText({ text: 'A', font: { family: 'T', sizePx: 20 }, fontAuthority: authorityLike(provider) }),
    FONT_SHAPER_ERROR.DISPOSED,
  );
});

test('M143: metrics source ambiguity and invalid authority options fail closed', () => {
  const { shaper, provider } = parsedProvider(20);
  const first = authorityLike(provider);
  const second = authorityLike(provider);
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsProvider: provider, fontAuthority: second }),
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
  shaper.dispose();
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
      assert.match(error.message, /refusing the synthetic em fallback/);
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
// M273: metricsOracle synthetic em fallback is deleted (fail closed)
// ---------------------------------------------------------------------------

test('M273: metricsOracle is deleted; missing ascent/descent fails closed even when the option is passed', () => {
  const noMetrics = makeProvider({ getMetrics: () => ({}) });
  for (const oracle of [true, { ascentEm: 0.75, descentEm: 0.25 }, false]) {
    layoutError(
      () => layoutText({ text: 'AB', font: { sizePx: 20 }, metricsProvider: noMetrics, metricsOracle: oracle }),
      TEXT_LAYOUT_ERROR.METRICS_UNAVAILABLE,
      (error) => {
        assert.deepEqual(error.missing, ['ascent', 'descent']);
        assert.match(error.message, /refusing the synthetic em fallback/);
      },
    );
  }
  // Passing metricsOracle never replaces a required provider either.
  layoutError(
    () => layoutText({ text: 'A', font: { sizePx: 20 }, metricsOracle: true }),
    TEXT_LAYOUT_ERROR.METRICS_PROVIDER_REQUIRED,
  );
  // Real provider metrics keep working and carry no synthetic marker fields.
  const real = layoutText({
    text: 'AB',
    font: { sizePx: 20 },
    metricsProvider: makeProvider(),
    metricsOracle: true,
  });
  assert.equal(real.ascentPx, 12);
  assert.equal(real.descentPx, 4);
  assert.equal(real.lineHeightPx, 16);
  assert.equal('syntheticMetrics' in real, false);
  assert.equal('syntheticMetricsOracle' in real, false);
  assert.equal('metricsOracle' in TEXT_LAYOUT_ERROR, false);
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

test('M143: chUnitAdvancePx / tabularNumericAdvancePx accept real font-shaper providers and stay never-throwing', () => {
  const { shaper, provider } = parsedProvider(20);
  const face = { family: 'T', sizePx: 20 };
  // Minimal fixture at 20px: digit 0 advance = 600u -> 12px? hmtx maps only
  // A/V, so unmapped digits meter as .notdef 500u -> 10px.
  assert.equal(provider.getAdvance(face, 0x30), 10);
  assert.equal(chUnitAdvancePx(provider, face), 10);
  assert.equal(chUnitAdvancePx(provider, face), provider.getAdvance(face, 0x30));
  // Face-size override rescales through the shaper: 40px -> 20px ch unit.
  assert.equal(chUnitAdvancePx(provider, { family: 'T', sizePx: 40 }), 20);
  let expectedMax = 0;
  for (let d = 0; d <= 9; d += 1) {
    expectedMax = Math.max(expectedMax, provider.getAdvance(face, 0x30 + d));
  }
  assert.equal(expectedMax, 10);
  assert.equal(tabularNumericAdvancePx(provider, face), expectedMax);
  assert.equal(tabularNumericAdvancePx(provider, { family: 'T', sizePx: 40 }), 20);

  shaper.dispose();
  assert.equal(chUnitAdvancePx(provider, face), 0);
  assert.equal(tabularNumericAdvancePx(provider, face), 0);
});
