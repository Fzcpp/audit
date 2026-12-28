import test from 'node:test';
import assert from 'node:assert/strict';

import { fontHasCodePoint } from '../../src/air-font-stack/index.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { buildTestTtf } from './helpers.mjs';

// M1049: wire the symbol/icon fallback chain for non-Latin icon glyphs (music notes U+266A/U+266B,
// gear, hearts, geometric shapes, dingbats and the emoji planes) to a loaded Segoe UI Symbol face,
// extending the M979 heart rescue. Primary Latin/CJK coverage must never be stolen by the symbol
// face, and CJK priority stays ahead of the rescue stage.

const MUSIC_NOTE = 0x266a; // ♪
const BEAMED_NOTES = 0x266b; // ♫
const GEAR = 0x2699; // ⚙
const BLACK_HEART = 0x2665; // ♥
const WHITE_HEART = 0x2661; // ♡
const BLACK_SQUARE = 0x25a0; // ■
const EMOJI_GRIN = 0x1f600; // 😀
const EMOJI_PLANE_MIN = 0x1f000; // lower edge of the emoji rescue range
const EMOJI_PLANE_MAX = 0x1faff; // upper edge of the emoji rescue range
const EMOJI_BELOW_MIN = 0x1efff; // synthetic cmap entry just below the gate
const EMOJI_ABOVE_MAX = 0x1fb00; // synthetic cmap entry just above the gate
const LATIN_A = 65; // A (covered by PrimarySans)
const LATIN_B = 66; // B (absent from PrimarySans, present in greedy symbol face)
const CJK_DIAN = 0x70b9; // 点 (covered by CjkFace)
const CJK_ZHONG = 0x4e2d; // 中 (absent from chain faces, present in greedy symbol face)

// Minimal sfnt builder whose cmap is a single format-12 subtable (platform 3, encoding 10),
// so astral code points (>0xFFFF) are genuinely encodable — unlike the format-4 buildTestTtf
// fixture, whose u16 segments round-trip astral points as negative glyph ids. Each code point
// gets its own group mapping to glyph index+1. Other tables mirror buildTestTtf's shapes.
function buildTestTtfFormat12({ codePoints = [0x1f600], unitsPerEm = 1000 } = {}) {
  const pushU16 = (arr, v) => { arr.push((v >>> 8) & 0xff, v & 0xff); };
  const pushI16 = (arr, v) => pushU16(arr, v < 0 ? v + 0x10000 : v);
  const pushU32 = (arr, v) => {
    arr.push((v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff);
  };
  const bytesOf = (fn) => { const out = []; fn(out); return Uint8Array.from(out); };

  const glyphs = [...codePoints].sort((a, b) => a - b);
  const glyphCount = glyphs.length;
  const subtableLength = 16 + glyphCount * 12;

  const cmap = bytesOf((b) => {
    pushU16(b, 0); pushU16(b, 1);
    pushU16(b, 3); pushU16(b, 10); pushU32(b, 12);
    pushU16(b, 12); pushU16(b, 0); pushU32(b, subtableLength); pushU32(b, 0); pushU32(b, glyphCount);
    glyphs.forEach((cp, i) => { pushU32(b, cp); pushU32(b, cp); pushU32(b, i + 1); });
  });

  const head = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU32(b, 0x00010000); pushU32(b, 0); pushU32(b, 0x5f0f3cf5);
    pushU16(b, 0x0003); pushU16(b, unitsPerEm);
    pushU32(b, 0); pushU32(b, 0); pushU32(b, 0); pushU32(b, 0);
    pushI16(b, 0); pushI16(b, -200); pushI16(b, 1000); pushI16(b, 800);
    pushU16(b, 0); pushU16(b, 8); pushI16(b, 2); pushI16(b, 0); pushI16(b, 0);
  });

  const hhea = bytesOf((b) => {
    pushU32(b, 0x00010000);
    pushI16(b, 800); pushI16(b, -200); pushI16(b, 0);
    pushU16(b, 1000); pushI16(b, 0); pushI16(b, 0); pushI16(b, 1000);
    pushI16(b, 1); pushI16(b, 0); pushI16(b, 0);
    for (let i = 0; i < 4; i += 1) pushI16(b, 0);
    pushI16(b, 0); pushU16(b, glyphCount + 1);
  });

  const maxp = bytesOf((b) => {
    pushU32(b, 0x00010000); pushU16(b, glyphCount + 1);
    for (let i = 0; i < 13; i += 1) pushU16(b, 0);
  });

  const hmtx = bytesOf((b) => {
    pushU16(b, 500); pushI16(b, 0);
    for (let i = 0; i < glyphCount; i += 1) { pushU16(b, 600); pushI16(b, 0); }
  });

  const loca = bytesOf((b) => {
    for (let i = 0; i <= glyphCount + 1; i += 1) pushU16(b, 0);
  });

  const kern = bytesOf((b) => { pushU16(b, 0); pushU16(b, 0); });

  const tables = [
    ['cmap', cmap],
    ['glyf', new Uint8Array(0)],
    ['head', head],
    ['hhea', hhea],
    ['hmtx', hmtx],
    ['loca', loca],
    ['maxp', maxp],
    ['kern', kern],
  ].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const numTables = tables.length;
  const headerSize = 12 + numTables * 16;
  let total = headerSize;
  const offsets = [];
  for (const [, data] of tables) {
    const aligned = (data.byteLength + 3) & ~3;
    offsets.push(total);
    total += aligned;
  }
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000, false);
  dv.setUint16(4, numTables, false);
  dv.setUint16(6, 64, false);
  dv.setUint16(8, 0, false);
  dv.setUint16(10, 0, false);
  tables.forEach(([tag, data], i) => {
    const rec = 12 + i * 16;
    for (let k = 0; k < 4; k += 1) out[rec + k] = tag.charCodeAt(k);
    dv.setUint32(rec + 8, offsets[i], false);
    dv.setUint32(rec + 12, data.byteLength, false);
    out.set(data, offsets[i]);
  });
  return out;
}

// Primary covers Latin A (and U+4E00) only — NOT CJK_DIAN, CJK_ZHONG, LATIN_B or the music/symbol
// code points — so the CJK chain face genuinely owns CJK_DIAN (a primary that also covered CJK_DIAN
// would win by chain order, as in the M979 fixture shape). BMP fixtures use format-4 cmap; emoji
// and boundary fixtures use format-12 cmap so astral code points map to real glyph ids.
const PRIMARY_BYTES = buildTestTtf({
  codePoints: [LATIN_A, 0x4e00],
  advances: [600, 1000],
});
const CJK_FACE_BYTES = buildTestTtf({ codePoints: [CJK_DIAN, 0x4e00], advances: [1000, 1000] });
const SYMBOL_BYTES = buildTestTtf({
  codePoints: [MUSIC_NOTE, BEAMED_NOTES, GEAR, BLACK_HEART, WHITE_HEART, BLACK_SQUARE],
  advances: [800, 800, 800, 800, 800, 800],
});
// Symbol-named decoy cmap: covers Latin/U+4E00 but NOT the music/symbol/emoji code points.
const NON_COVERING_SYMBOL_BYTES = buildTestTtf({
  codePoints: [LATIN_A, 0x4e00],
  advances: [700, 700],
});
// Emoji family face covering both BMP music/symbol code points and astral emoji (format-12 cmap).
const EMOJI_BYTES = buildTestTtfFormat12({
  codePoints: [MUSIC_NOTE, GEAR, BLACK_SQUARE, EMOJI_GRIN],
  advances: [900, 900, 900, 900],
});
// Format-12 emoji face that also covers synthetic code points immediately outside the rescue gate
// bounds, so gate-bound tests fail if the gate widens rather than being masked by cmap absence.
const EMOJI_PLANE_BYTES = buildTestTtfFormat12({
  codePoints: [EMOJI_BELOW_MIN, EMOJI_PLANE_MIN, EMOJI_GRIN, EMOJI_PLANE_MAX, EMOJI_ABOVE_MAX],
  advances: [700, 700, 700, 700, 700],
});

function stubShaper() {
  return {
    openFace() {
      return {};
    },
    getAdvance(face) {
      const byFamily = {
        PrimarySans: 11,
        CjkFace: 22,
        'Segoe UI Symbol': 33,
        'Segoe UI Emoji': 44,
        'segoe ui symbol': 55,
        'sEgOe Ui SyMbOl': 56,
        'segoe ui emoji': 54,
        IconCoverFace: 66,
      };
      const family = face && face.family;
      return byFamily[family] ?? 5;
    },
    getKern() {
      return 0;
    },
    getMetrics() {
      return { unitsPerEm: 1000, ascent: 16, descent: 4, lineGap: 0 };
    },
  };
}

function createMusicEngine(extraFaces = []) {
  return createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: CJK_FACE_BYTES },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES },
      ...extraFaces,
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
}

test('M1049 fixtures genuinely cover the music/symbol code points (non-vacuous)', () => {
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, MUSIC_NOTE), false, 'primary lacks U+266A');
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, BEAMED_NOTES), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, GEAR), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, BLACK_HEART), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, LATIN_A), true);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, CJK_DIAN), false, 'primary lacks the CJK char too (CjkFace owns it)');
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, CJK_ZHONG), false, 'primary lacks CJK_ZHONG');
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, LATIN_B), false, 'primary lacks LATIN_B');
  assert.equal(fontHasCodePoint(CJK_FACE_BYTES, CJK_DIAN), true, 'CjkFace covers CJK_DIAN');
  assert.equal(fontHasCodePoint(CJK_FACE_BYTES, CJK_ZHONG), false, 'CjkFace lacks CJK_ZHONG');
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, MUSIC_NOTE), true, 'symbol face covers U+266A');
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, BEAMED_NOTES), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, GEAR), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, BLACK_HEART), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, BLACK_SQUARE), true);
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, LATIN_A), false, 'symbol face must not cover Latin A');
  assert.equal(fontHasCodePoint(SYMBOL_BYTES, CJK_DIAN), false, 'symbol face must not cover CJK');
  assert.equal(fontHasCodePoint(NON_COVERING_SYMBOL_BYTES, MUSIC_NOTE), false, 'decoy lacks U+266A');
  assert.equal(fontHasCodePoint(NON_COVERING_SYMBOL_BYTES, GEAR), false, 'decoy lacks U+2699');
  assert.equal(fontHasCodePoint(NON_COVERING_SYMBOL_BYTES, EMOJI_GRIN), false, 'decoy lacks emoji');
  assert.equal(fontHasCodePoint(EMOJI_BYTES, MUSIC_NOTE), true, 'emoji fixture covers U+266A');
  assert.equal(fontHasCodePoint(EMOJI_BYTES, EMOJI_GRIN), true, 'format-12 emoji fixture covers U+1F600');
  for (const cp of [EMOJI_BELOW_MIN, EMOJI_PLANE_MIN, EMOJI_GRIN, EMOJI_PLANE_MAX, EMOJI_ABOVE_MAX]) {
    assert.equal(fontHasCodePoint(EMOJI_PLANE_BYTES, cp), true, `emoji plane fixture covers U+${cp.toString(16).toUpperCase()}`);
    assert.equal(fontHasCodePoint(PRIMARY_BYTES, cp), false, `primary lacks U+${cp.toString(16).toUpperCase()}`);
  }
});

test('M1049 U+266A selects the Segoe UI Symbol face while Latin and CJK keep their faces', () => {
  const engine = createMusicEngine();
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };

    for (const cp of [MUSIC_NOTE, BEAMED_NOTES, GEAR, BLACK_HEART, WHITE_HEART, BLACK_SQUARE]) {
      const picked = engine.metricsProvider.getAdvanceForCodePoint(style, cp);
      assert.equal(picked.face, 'Segoe UI Symbol', `U+${cp.toString(16).toUpperCase()} routes to the symbol face`);
      assert.equal(picked.covered, true);
      assert.equal(picked.advance, 33);
      assert.equal(engine.metricsProvider.getAdvance(style, cp), 33);
      assert.equal(
        engine.metricsProvider.getFontId(style, cp),
        'Segoe UI Symbol|400|normal|0',
      );
      assert.equal(
        engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, cp).family,
        'Segoe UI Symbol',
        `rasterization routes U+${cp.toString(16).toUpperCase()} to the symbol family`,
      );
    }

    // Latin stays on the primary face, CJK on its chain face: the symbol face never steals them.
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, LATIN_A).face, 'PrimarySans');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, LATIN_A).family,
      'PrimarySans',
    );
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22);
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, CJK_DIAN).face, 'CjkFace');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, CJK_DIAN).family,
      'CjkFace',
      'CJK priority is unchanged: symbol rescue runs after the chain CJK pick',
    );
  } finally {
    engine.dispose();
  }
});

test('M1049 symbol face already inside the configured chain is the chain pick (no rescue needed)', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] }) },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace', 'Segoe UI Symbol'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face, 'Segoe UI Symbol');
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).covered, true);
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22);
  } finally {
    engine.dispose();
  }
});

test('M1049 loaded symbol face family matches ASCII case-insensitively against other symbol-named faces', () => {
  // Isolate normalization from the generic symbol-name regex: both candidates match
  // SYMBOL_FACE_NAME_RE ('symbol') and have equal style and weight, and the competing symbol-named
  // face is declared FIRST. Only ASCII case-insensitive normalization into preferredSymbolRank
  // lets the later-declared 'SeGoE Ui SyMbOl' outrank the earlier 'SymbolA'.
  const mixedCase = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'SymbolA', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
      { family: 'SeGoE Ui SyMbOl', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = mixedCase.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'SeGoE Ui SyMbOl', 'mixed-case Segoe UI Symbol beats earlier-declared SymbolA');
    assert.equal(picked.covered, true);
    assert.equal(
      mixedCase.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, MUSIC_NOTE).family,
      'SeGoE Ui SyMbOl',
    );
    assert.equal(mixedCase.metricsProvider.getAdvance(style, LATIN_A), 11, 'Latin A stays primary');
  } finally {
    mixedCase.dispose();
  }

  // Lowercase manifest registration still wires up end-to-end when no other coverer competes.
  const lowerOnly = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'segoe ui symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = lowerOnly.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'segoe ui symbol');
    assert.equal(picked.covered, true);
    assert.equal(picked.advance, 55);
    assert.equal(picked.fontId, 'segoe ui symbol|400|normal|0');
    assert.equal(
      lowerOnly.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, MUSIC_NOTE).family,
      'segoe ui symbol',
    );
  } finally {
    lowerOnly.dispose();
  }
});

test('M1049 Segoe UI Symbol beats later-declared emoji/icon coverers; emoji wins when Symbol absent', () => {
  // Standalone engine where 'Segoe UI Symbol' is declared AFTER 'Segoe UI Emoji' and
  // 'IconCoverFace' (all three cover U+266A and all three match the symbol-name regex).
  // Declaration order and the symbol-name tier both favor the earlier faces; ONLY the
  // preferred-family rank lets 'Segoe UI Symbol' win.
  const symbolLast = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES, weight: 400, style: 'normal' },
      { family: 'IconCoverFace', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(
      symbolLast.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face,
      'Segoe UI Symbol',
      'well-known symbol family outranks earlier-declared emoji/icon coverers via rank',
    );
    assert.equal(symbolLast.metricsProvider.getAdvance(style, MUSIC_NOTE), 33);
  } finally {
    symbolLast.dispose();
  }

  const withBoth = createMusicEngine([
    { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES },
    { family: 'IconCoverFace', bytes: EMOJI_BYTES },
  ]);
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(
      withBoth.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face,
      'Segoe UI Symbol',
    );
    assert.equal(withBoth.metricsProvider.getAdvance(style, MUSIC_NOTE), 33);
  } finally {
    withBoth.dispose();
  }

  const emojiOnly = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: buildTestTtf({ codePoints: [CJK_DIAN], advances: [1000] }) },
      { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    assert.equal(emojiOnly.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE).face, 'Segoe UI Emoji');
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, GEAR), 44);
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(emojiOnly.metricsProvider.getAdvance(style, CJK_DIAN), 22);
  } finally {
    emojiOnly.dispose();
  }
});

test('M1049 normal-style symbol face beats an italic one for a normal request (style rank)', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'italic' },
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES, weight: 400, style: 'normal' },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = engine.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'Segoe UI Symbol');
    assert.equal(picked.fontId, 'Segoe UI Symbol|400|normal|0', 'normal face wins over the italic twin');
    assert.equal(
      engine.resolveRasterFont({ family: 'PrimarySans', weight: 400, style: 'normal', sizePx: 20 }, MUSIC_NOTE).style,
      'normal',
    );
  } finally {
    engine.dispose();
  }
});

test('M1049 symbol-named faces that lack cmap coverage never rescue a symbol code point', () => {
  // Case 1: only a non-covering symbol face is registered — it must not report covered=true.
  const decoyOnly = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: CJK_FACE_BYTES },
      { family: 'Segoe UI Symbol', bytes: NON_COVERING_SYMBOL_BYTES },
      { family: 'Dingbats Icon Cover', bytes: NON_COVERING_SYMBOL_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    for (const cp of [MUSIC_NOTE, GEAR]) {
      const picked = decoyOnly.metricsProvider.getAdvanceForCodePoint(style, cp);
      assert.equal(picked.face, 'PrimarySans', 'non-covering symbol faces never replace chain head');
      assert.equal(picked.covered, false, 'covered stays false when no face cmap covers the glyph');
      assert.equal(picked.fontId, 'PrimarySans|400|normal|0');
    }
    assert.equal(decoyOnly.metricsProvider.getAdvance(style, MUSIC_NOTE), 11);
    assert.equal(decoyOnly.resolveRasterFont(style, MUSIC_NOTE).family, 'PrimarySans');
    assert.equal(decoyOnly.metricsProvider.getAdvanceForCodePoint(style, EMOJI_GRIN).covered, false);
  } finally {
    decoyOnly.dispose();
  }

  // Case 2: non-covering preferred family registered BEFORE the real coverer — the cmap gate
  // must skip it so the covering Segoe UI Emoji face (declared later) still rescues U+266A.
  const decoyThenCoverer = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'Segoe UI Symbol', bytes: NON_COVERING_SYMBOL_BYTES },
      { family: 'SymbolDecoyTwo', bytes: NON_COVERING_SYMBOL_BYTES },
      { family: 'Segoe UI Emoji', bytes: EMOJI_BYTES },
    ],
    fontFamilies: ['PrimarySans'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    const picked = decoyThenCoverer.metricsProvider.getAdvanceForCodePoint(style, MUSIC_NOTE);
    assert.equal(picked.face, 'Segoe UI Emoji', 'non-covering Symbol decoys are skipped for real coverer');
    assert.equal(picked.covered, true);
    assert.equal(picked.advance, 44);
  } finally {
    decoyThenCoverer.dispose();
  }
});

test('M1049 astral emoji plane (U+1F000..U+1FAFF) rescues to Segoe UI Emoji with exact range bounds', () => {
  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: CJK_FACE_BYTES },
      // Register Segoe UI Symbol (non-covering) and Segoe UI Emoji (format-12 coverer).
      { family: 'Segoe UI Symbol', bytes: SYMBOL_BYTES },
      { family: 'Segoe UI Emoji', bytes: EMOJI_PLANE_BYTES },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    for (const cp of [EMOJI_PLANE_MIN, EMOJI_GRIN, EMOJI_PLANE_MAX]) {
      const picked = engine.metricsProvider.getAdvanceForCodePoint(style, cp);
      assert.equal(picked.face, 'Segoe UI Emoji', `U+${cp.toString(16).toUpperCase()} routes to Segoe UI Emoji`);
      assert.equal(picked.covered, true);
      assert.equal(picked.advance, 44);
      assert.equal(engine.resolveRasterFont(style, cp).family, 'Segoe UI Emoji');
    }
    // Outside the gate bounds the rescue must NOT fire, even though EMOJI_PLANE_BYTES covers both
    // points in its cmap (guards against widening the gate range silently).
    for (const cp of [EMOJI_BELOW_MIN, EMOJI_ABOVE_MAX]) {
      const picked = engine.metricsProvider.getAdvanceForCodePoint(style, cp);
      assert.equal(picked.face, 'PrimarySans', `U+${cp.toString(16).toUpperCase()} outside gate stays on chain head`);
      assert.equal(picked.covered, false);
    }
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22);
  } finally {
    engine.dispose();
  }
});

test('M1049 rescue gate excludes Latin, CJK and kana code points even when symbol face covers them', () => {
  // Isolate isSymbolRescueCodePoint from chain-first priority: no chain face covers these code
  // points, while the registered symbol face's cmap DOES cover them. Without the gate exclusion
  // the rescue would route them away from the chain head (chain-head metrics contract for text).
  const greedySymbol = buildTestTtf({
    codePoints: [CJK_DIAN, CJK_ZHONG, LATIN_B, 0x3042, MUSIC_NOTE],
    advances: [800, 800, 800, 800, 800],
  });
  for (const cp of [CJK_DIAN, CJK_ZHONG, LATIN_B, 0x3042, MUSIC_NOTE]) {
    assert.equal(fontHasCodePoint(greedySymbol, cp), true, `greedy symbol face covers U+${cp.toString(16)}`);
  }
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, CJK_ZHONG), false);
  assert.equal(fontHasCodePoint(PRIMARY_BYTES, LATIN_B), false);
  assert.equal(fontHasCodePoint(CJK_FACE_BYTES, CJK_ZHONG), false);
  assert.equal(fontHasCodePoint(CJK_FACE_BYTES, LATIN_B), false);

  const engine = createAssemblyFontEngine({
    shaper: stubShaper(),
    fontFaces: [
      { family: 'PrimarySans', bytes: PRIMARY_BYTES },
      { family: 'CjkFace', bytes: CJK_FACE_BYTES },
      { family: 'Segoe UI Symbol', bytes: greedySymbol },
    ],
    fontFamilies: ['PrimarySans', 'CjkFace'],
  });
  try {
    const style = { family: 'PrimarySans', sizePx: 20 };
    // Chain-covered CJK stays on CjkFace.
    assert.equal(engine.metricsProvider.getAdvance(style, CJK_DIAN), 22);
    assert.equal(engine.metricsProvider.getAdvanceForCodePoint(style, CJK_DIAN).face, 'CjkFace');
    assert.equal(engine.resolveRasterFont(style, CJK_DIAN).family, 'CjkFace');
    // Uncovered CJK ideographs and kana are NOT in the symbol rescue gate: chain head + covered=false.
    for (const cp of [CJK_ZHONG, 0x3042]) {
      const picked = engine.metricsProvider.getAdvanceForCodePoint(style, cp);
      assert.equal(picked.face, 'PrimarySans', `uncovered U+${cp.toString(16)} is outside symbol gate`);
      assert.equal(picked.covered, false);
      assert.equal(engine.resolveRasterFont(style, cp).family, 'PrimarySans');
    }
    // Uncovered Latin letter is outside the gate too (never stolen by a symbol face).
    const latinB = engine.metricsProvider.getAdvanceForCodePoint(style, LATIN_B);
    assert.equal(latinB.face, 'PrimarySans', 'uncovered Latin B never routes to symbol face');
    assert.equal(latinB.covered, false);
    assert.equal(engine.resolveRasterFont(style, LATIN_B).family, 'PrimarySans');
    // Chain-covered Latin A stays primary; symbol code point still rescues.
    assert.equal(engine.metricsProvider.getAdvance(style, LATIN_A), 11);
    assert.equal(engine.metricsProvider.getAdvance(style, MUSIC_NOTE), 33, 'music note still rescues');
  } finally {
    engine.dispose();
  }
});
