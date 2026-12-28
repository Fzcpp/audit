import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

import { layoutText, tabularNumericAdvancePx } from '../../src/air-font/text-layout.mjs';
import { createFontShaper } from '../../src/air-font/font-shaper.mjs';
import { createFontStack } from '../../src/air-font-stack/index.mjs';

// M1001: wire `font-variant-numeric: tabular-nums` / font-feature-settings `"tnum"`
// into layoutText's actual glyph advances.
//
// Before this change `tabularNumericAdvancePx` was only exported for the style
// layer (M855) and `grep tabularNumericAdvancePx src/` found zero call sites in
// shaping: a provider returning raw hmtx advances (Rust FontShaper) therefore
// never equalized digit widths, so timers/scores kept proportional steps even
// when the caller requested tabular-nums. layoutText now resolves the effective
// request (featureSettings tnum last-declared > fontVariantNumeric >
// font-variant shorthand; illegal/conflicting declarations never trigger) and,
// only when requested, replaces ASCII digit baseAdvance with the common
// (maximum, per resolved face) digit advance over the full `0`..`9` sweep
// (review r1 P2-2: digits absent from this text are probed per face through
// the reader's memoizing getAdvance/getFontId, so even a lone `1` takes the
// face's full tabular width instead of staying proportional).
// Kern and letterSpacing/wordSpacing are still added exactly once by
// the existing formula, and replacement (not addition) means a provider that
// already applies tnum keeps its advances unchanged — no double application.
// Glyph selection is untouched: contours still come from the provider face.
// Note: font-feature-settings values follow CSS integer grammar (`>= 1` on,
// `0`/negative off, fractional forms are not legal feature values and carry
// no opinion); the array form is not a string declaration and also carries
// no opinion, deferring to fontVariantNumeric (review r1 P2-3).

// Proportional-digit face (like the M855 fixture): digits are 4..8px wide.
const DIGIT_PROP = {
  0x30: 8, 0x31: 4, 0x32: 6, 0x33: 6, 0x34: 7,
  0x35: 6, 0x36: 7, 0x37: 7, 0x38: 8, 0x39: 7,
};

function proportionalProvider() {
  return {
    getAdvance(_face, cp) {
      if (cp === 0x20) return 4;
      return DIGIT_PROP[cp] !== undefined ? DIGIT_PROP[cp] : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
}

function layout(text, font = {}, options = {}, provider = proportionalProvider()) {
  return layoutText({
    text,
    font: { family: 'Prop', sizePx: 16, ...font },
    metricsProvider: provider,
    ...options,
  });
}

function advances(result) {
  return result.lines.flatMap((line) => line.glyphs.map((g) => g.advancePx));
}

function assertLineInvariants(result, label) {
  for (const line of result.lines) {
    let pen = line.x;
    for (const glyph of line.glyphs) {
      assert.equal(glyph.x, pen, `${label}: glyph x follows pen`);
      assert.equal(glyph.char, String.fromCodePoint(glyph.codePoint), `${label}: char matches cp`);
      pen += glyph.advancePx;
    }
    assert.ok(Math.abs(line.width - pen + line.x) < 1e-9, `${label}: line width = sum(advancePx)`);
  }
}

test('M1001: tabular-nums equalizes digit advances in layoutText', () => {
  const r = layout('19:11', { fontVariantNumeric: ['tabular-nums'] });
  // Common advance is the maximum over the full 0..9 sweep of the face (8px:
  // digits 0 and 8), not just over the digits present (1=4px, 9=7px).
  // The colon keeps its provider advance (10px).
  assert.deepEqual(advances(r), [8, 8, 10, 8, 8]);
  assertLineInvariants(r, 'tabular digits');
  // Same through the OpenType alias and the string form.
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['tnum'] })), [8, 8]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: 'tabular-nums slashed-zero' })), [8, 8]);
  // Full sweep of present digits equalizes to the widest digit of the face (8).
  assert.deepEqual(
    advances(layout('0123456789', { fontVariantNumeric: ['tabular-nums'] })),
    [8, 8, 8, 8, 8, 8, 8, 8, 8, 8],
  );
  // Non-digit glyphs are untouched by the wiring.
  assert.deepEqual(advances(layout('a1b9', { fontVariantNumeric: ['tabular-nums'] })), [10, 8, 10, 8]);
});

test('M1001: single digit takes the full 0..9 tabular width, not its proportional width (P2-2)', () => {
  // Review r1 probe: layout '1' with tabular-nums must be the face tabular
  // width 8, not the proportional 4 — otherwise a timer whose widest digit
  // is absent still jumps when that digit appears.
  assert.deepEqual(advances(layout('1', { fontVariantNumeric: ['tabular-nums'] })), [8]);
  assert.deepEqual(advances(layout('7', { fontVariantNumeric: ['tabular-nums'] })), [8]);
  assert.deepEqual(advances(layout('a1b', { fontVariantNumeric: ['tabular-nums'] })), [10, 8, 10]);
  // Without the request the lone digit keeps its proportional advance.
  assert.deepEqual(advances(layout('1')), [4]);
});

test('M1001: without a tabular request, advances stay exactly as the provider gives', () => {
  assert.deepEqual(advances(layout('19:11')), [4, 7, 10, 4, 4]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['normal'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['proportional-nums'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['lining-nums', 'slashed-zero'] })), [4, 7]);
  // Illegal/conflicting declarations never trigger (conservative rule).
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['tabular-nums', 'proportional-nums'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: ['bogus-nums'] })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariantNumeric: 'tabular-nums, slashed-zero' })), [4, 7]);
});

test('M1001: font-feature-settings "tnum" last declaration governs, then fontVariantNumeric', () => {
  // tnum on via feature settings alone.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 1' })), [8, 8]);
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"liga" 0, "tnum" on' })), [8, 8]);
  // tnum off overrides a tabular fontVariantNumeric (last feature declaration wins).
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"tnum" 0' })),
    [4, 7],
  );
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"tnum" off' })),
    [4, 7],
  );
  // Repeated tnum entries: the last one decides.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 0, "tnum" 1' })), [8, 8]);
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 1, "tnum" 0' })), [4, 7]);
  // feature settings without a tnum entry defer to fontVariantNumeric.
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"liga" 0' })),
    [8, 8],
  );
  // A bare "normal" feature value (host default shape) carries no opinion.
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: 'normal' })),
    [8, 8],
  );
  // pnum does not cancel a tabular fontVariantNumeric: pnum and
  // font-variant-numeric are independent properties that combine; this layer
  // only honors tnum entries (contradictory shaping is the provider's call).
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"pnum" 1' })),
    [8, 8],
  );
});

test('M1001: feature-settings numeric grammar is integer-only (P2-3 hardening)', () => {
  // Negative integers are off (CSS Fonts values are non-negative; <= 0 disables).
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"tnum" -1' })),
    [4, 7],
  );
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" -1' })), [4, 7]);
  // Fractional forms are not legal integer feature values: no opinion, so a
  // tabular longhand still applies and a bare fractional tnum does not trigger.
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: '"tnum" 1.5' })),
    [8, 8],
  );
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 1.5' })), [4, 7]);
  // Large integers enable.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" 2' })), [8, 8]);
  // Unquoted tag is invalid CSS: no opinion (does not trigger, does not cancel).
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: 'tnum 1' })), [4, 7]);
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: 'tnum 1' })),
    [8, 8],
  );
  // Single-quoted tag and case variants are accepted.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: "'tnum' 1" })), [8, 8]);
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"TNUM" 1' })), [8, 8]);
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: '"tnum" ON' })), [8, 8]);
  // Array form is not a string declaration: no opinion, defers to the longhand.
  assert.deepEqual(advances(layout('19', { fontFeatureSettings: ['"tnum" 1'] })), [4, 7]);
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'], fontFeatureSettings: ['"tnum" 0'] })),
    [8, 8],
  );
});

test('M1001: font-variant shorthand tabular-nums triggers when longhands are absent', () => {
  assert.deepEqual(advances(layout('19', { fontVariant: 'tabular-nums small-caps' })), [8, 8]);
  // fontVariantNumeric (even proportional) takes precedence over the shorthand.
  assert.deepEqual(
    advances(layout('19', { fontVariant: 'tabular-nums', fontVariantNumeric: ['proportional-nums'] })),
    [4, 7],
  );
  // Within the shorthand the last of tabular/proportional wins.
  assert.deepEqual(advances(layout('19', { fontVariant: 'tabular-nums proportional-nums' })), [4, 7]);
  assert.deepEqual(advances(layout('19', { fontVariant: 'proportional-nums tabular-nums' })), [8, 8]);
});

test('M1001: letterSpacing and kern are added exactly once on top of the common advance', () => {
  const spaced = layout('19', { fontVariantNumeric: ['tabular-nums'] }, { letterSpacing: 2 });
  assert.deepEqual(advances(spaced), [10, 10], 'common 8 + letterSpacing 2, once');

  const kernProvider = {
    getAdvance(_face, cp) {
      if (cp === 0x20) return 4;
      return DIGIT_PROP[cp] !== undefined ? DIGIT_PROP[cp] : 10;
    },
    getKern(_face, a, b) {
      return a >= 0x30 && a <= 0x39 && b >= 0x30 && b <= 0x39 ? -2 : 0;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const kerned = layout('19', { fontVariantNumeric: ['tabular-nums'] }, {}, kernProvider);
  // First digit: common 8 (no leading kern); second: common 8 + kern -2.
  assert.deepEqual(advances(kerned), [8, 6]);
  assert.equal(kerned.lines[0].width, 14);
  assertLineInvariants(kerned, 'tabular kern');
  // Without tabular the provider advances are untouched (kern still applies).
  assert.deepEqual(advances(layout('19', {}, {}, kernProvider)), [4, 5]);
});

test('M1001: a provider that already applies tnum is not double-adjusted', () => {
  // Provider honors the face's tabular declaration itself: every digit 9px.
  // Replacement semantics must keep 9 (not 9 + max, not max-of-present widening).
  const alreadyTabular = {
    getAdvance(face, cp) {
      if (cp >= 0x30 && cp <= 0x39) {
        const declared = face && face.fontVariantNumeric;
        const tabular = Array.isArray(declared) && declared.includes('tabular-nums');
        return tabular ? 9 : DIGIT_PROP[cp];
      }
      return cp === 0x20 ? 4 : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  assert.deepEqual(
    advances(layout('19', { fontVariantNumeric: ['tabular-nums'] }, {}, alreadyTabular)),
    [9, 9],
  );
  // And without the request the provider's proportional advances pass through.
  assert.deepEqual(advances(layout('19', {}, {}, alreadyTabular)), [4, 7]);
});

test('M1001: mixed fallback faces equalize per face, never across faces', () => {
  // Digits resolve to three faces: '1' -> LAT2 (own sweep max 5px), other
  // digits -> LAT (own sweep max 9px), CJK -> CJK. The common width must be
  // computed inside each face over the full 0..9 sweep of that face: LAT2 '1'
  // takes 5 (its own widest digit), never the LAT maximum 9, and LAT digits
  // must not shrink to the LAT2 width. (Review r1 noted a weaker fixture
  // where a constant-key mutation coincided; distinct per-face maxima here
  // make cross-face grouping fail loudly.)
  // LAT2 resolves digits 0/1/2 (sweep max 5, from absent '2'); LAT resolves
  // 3..9 (sweep max 9, from absent '8'). Present text only shows '1' and '9'.
  const faceDigits = {
    LAT2: { 0x30: 4, 0x31: 4, 0x32: 5 },
    LAT: { 0x33: 7, 0x34: 8, 0x35: 7, 0x36: 8, 0x37: 8, 0x38: 9, 0x39: 6 },
  };
  function faceOf(cp) {
    if (cp >= 0x4e00 && cp <= 0x9fff) return 'CJK|400|normal|0';
    return cp >= 0x30 && cp <= 0x32 ? 'LAT2|400|normal|0' : 'LAT|400|normal|0';
  }
  const provider = {
    getAdvance(_face, cp) {
      if (cp >= 0x4e00 && cp <= 0x9fff) return 16;
      if (cp >= 0x30 && cp <= 0x39) {
        const table = faceOf(cp) === 'LAT2|400|normal|0' ? faceDigits.LAT2 : faceDigits.LAT;
        return table[cp];
      }
      return cp === 0x20 ? 4 : 10;
    },
    getKern() { return 0; },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
    getFontId(_face, cp) { return faceOf(cp); },
  };
  // '1'(LAT2, prop 4 -> sweep-common 5), '9'(LAT, prop 6 -> sweep-common 9),
  // 最(CJK 16), then again 5 / 9.
  const tabular = layout('19最19', { fontVariantNumeric: ['tabular-nums'] }, {}, provider);
  assert.deepEqual(advances(tabular), [5, 9, 16, 5, 9]);
  assertLineInvariants(tabular, 'fallback tabular');
  // Without the request every digit keeps its own face's proportional width.
  assert.deepEqual(advances(layout('19最19', {}, {}, provider)), [4, 6, 16, 4, 6]);
});

test('M1001: tabular advances feed line breaking (wrap width uses equalized steps)', () => {
  const r = layout('19 19', { fontVariantNumeric: ['tabular-nums'] }, { maxWidth: 28 });
  // Each token is 8 + 8 = 16px tabular (proportional would be 11px: both
  // tokens would fit one 28px line at 11 + 4 + 11 = 26 <= 28, while tabular
  // needs 16 + 4 + 16 = 36 > 28 and wraps — the break proves the equalized
  // width drives line breaking, not just the emitted advances).
  assert.deepEqual(r.lines.map((l) => l.text), ['19', '19']);
  assert.deepEqual(r.lines.map((l) => l.width), [16, 16]);
  assertLineInvariants(r, 'tabular wrap');
});

test('M1001: tabularNumericAdvancePx helper still reports the provider max (M855 contract)', () => {
  assert.equal(tabularNumericAdvancePx(proportionalProvider(), { sizePx: 16 }), 8);
  // The wiring now uses the same full-sweep common advance as the helper:
  // a subset of digits takes exactly the helper's max.
  const subset = advances(layout('19', { fontVariantNumeric: ['tabular-nums'] }));
  assert.deepEqual(subset, [8, 8]);
  assert.equal(subset[0], tabularNumericAdvancePx(proportionalProvider(), { sizePx: 16 }));
});

test('M1001: tabular probe never re-measures a code point (reader memo intact, P2-2)', () => {
  // The 0..9 sweep goes through makeMetricReader's per-code-point memo:
  // provider getAdvance runs once per unique code point touched, even when
  // the request adds absent digits. Non-tabular text probes nothing extra.
  function countingProvider() {
    const state = { advanceCalls: 0, seen: [] };
    const provider = {
      getAdvance(_face, cp) {
        state.advanceCalls += 1;
        state.seen.push(cp);
        if (cp === 0x20) return 4;
        return DIGIT_PROP[cp] !== undefined ? DIGIT_PROP[cp] : 10;
      },
      getKern() { return 0; },
      getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
    };
    return { provider, state };
  }
  const plain = countingProvider();
  assert.deepEqual(advances(layout('1111', {}, {}, plain.provider)), [4, 4, 4, 4]);
  assert.equal(plain.state.advanceCalls, 1, 'plain: one unique code point, one call');

  const tab = countingProvider();
  assert.deepEqual(advances(layout('1111', { fontVariantNumeric: ['tabular-nums'] }, {}, tab.provider)), [8, 8, 8, 8]);
  // '1' itself plus the nine absent digits, each exactly once.
  assert.equal(tab.state.advanceCalls, 10, 'tabular: full 0..9 sweep, each digit once');
  assert.equal(new Set(tab.state.seen).size, 10, 'no code point measured twice');
});

// --- real system font (guarded, no Chrome) -----------------------------------
// Segoe UI digits are already tabular in hmtx (all 8.625px at 16px), so the
// wiring must be a no-op there: equal widths with and without the request, and
// both equal the provider's own advances. The test pins that the real
// FontShaper provider path (getFontId grouping included) stays consistent.

const SEG_PATH = 'C:/Windows/Fonts/segoeui.ttf';
const hasRealFont = existsSync(SEG_PATH);

function wasmBytes() {
  return new Uint8Array(readFileSync(new URL(
    '../../crates/audit-font-shaper/dist/audit_font_shaper.wasm', import.meta.url,
  )));
}

test('M1001 real Segoe UI (skipped without the font): tabular wiring is consistent with hmtx', { skip: !hasRealFont }, () => {
  const bytes = new Uint8Array(readFileSync(SEG_PATH));
  const stack = createFontStack({
    faces: [{ family: 'Segoe UI', bytes, weight: 400, style: 'normal', faceIndex: 0 }],
  });
  const shaper = createFontShaper({ wasmBytes: wasmBytes() });
  try {
    shaper.openFace(bytes, { family: 'Segoe UI', fontSizePx: 16, weight: 400, faceIndex: 0 });
    const provider = shaper.toFallbackMetricsProvider({
      coverage: {
        hasCodePoint(face, cp) {
          return stack.hasCodePoint({ family: 'Segoe UI', bytes, weight: 400, style: 'normal', faceIndex: 0 }, cp);
        },
      },
    });
    const font = { family: 'Segoe UI', familyList: ['Segoe UI'], sizePx: 16 };
    const plain = layoutText({ text: '0123456789', font, metricsProvider: provider });
    const tabular = layoutText({
      text: '0123456789',
      font: { ...font, fontVariantNumeric: ['tabular-nums'] },
      metricsProvider: provider,
    });
    const plainAdv = advances(plain);
    const tabularAdv = advances(tabular);
    // Whatever the face's hmtx widths are, tabular equalizes within the face.
    assert.ok(tabularAdv.every((v) => v === tabularAdv[0]), 'tabular digits share one advance');
    assert.equal(tabularAdv[0], Math.max(...plainAdv), 'common advance is the widest hmtx digit');
    // Per-glyph fontId grouping survives the wiring.
    for (const glyph of tabular.lines[0].glyphs) {
      assert.equal(glyph.fontId, 'Segoe UI|400|normal|0');
    }
    assertLineInvariants(tabular, 'real tabular');
    assertLineInvariants(plain, 'real plain');
  } finally {
    shaper.dispose();
  }
});
