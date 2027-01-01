// M880 TEXTLAYOUTKEYOPT: differential + collision + contract tests for the
// optimized layoutText wrap memo key (binary64 numeric header + length-prefixed
// primitive concat + tagged passthrough encoding, replacing generic recursive
// memoSerializeValue).
//
// Pure Node reference runs: no browser window is opened and no Chrome lock or
// performance timing window is involved (windowValid=false reference context).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  layoutText,
  clearTextLayoutMemoCaches,
  getTextLayoutMemoCacheStats,
} from '../../src/air-font/text-layout.mjs';
import { createAssemblyFontEngine } from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Deterministic face-sensitive metrics provider with fallback resolution so
// reader.getFontId is exercised and face family/weight/style/variant fields all
// reach real measurement code (the wrapping core itself is never mocked).
function makeRichProvider() {
  const advanceCalls = { count: 0 };
  const provider = {
    getMetrics(face) {
      const s = face.sizePx || 16;
      const weightFactor = face.weight >= 600 ? 0.02 : 0;
      const italicFactor = face.style === 'italic' || face.style === 'oblique' ? 0.015 : 0;
      const lineGap = face.fontFeatureSettings === '"tnum" 1' ? 1 : 0;
      return {
        ascent: s * (0.8 + weightFactor),
        descent: s * 0.2,
        lineGap,
        normalLineHeight: s * (1.2 + italicFactor),
      };
    },
    getAdvance(face, cp) {
      advanceCalls.count += 1;
      const s = face.sizePx || 16;
      if (cp === 32) return s * 0.3;
      if (cp === 9) return s * 1.2;
      if (cp === 0x200b) return 0;
      if (cp >= 0x2e80 && cp <= 0x9fff) return s;
      if (cp >= 0x3000 && cp <= 0x303f) return s * 0.9;
      if (cp >= 0x1f300) return s * 1.1;
      if (cp >= 0x30 && cp <= 0x39) {
        const tnum = face.fontVariantNumeric === 'tabular-nums'
          || (Array.isArray(face.fontVariantNumeric) && face.fontVariantNumeric.includes('tabular-nums'))
          || face.fontFeatureSettings === '"tnum" 1';
        return s * (tnum ? 0.58 : 0.48 + (cp - 0x30) * 0.02);
      }
      return s * (0.5 + ((cp % 7) * 0.015)) * (face.weight >= 600 ? 1.06 : 1);
    },
    getKern(face, a, b) {
      if (a === 0x41 && b === 0x56) return -face.sizePx * 0.08;
      if (a === 0x54 && b === 0x6f) return -face.sizePx * 0.05;
      return 0;
    },
    resolveForCodePoint(face, cp) {
      const isCjk = (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f);
      const fallback = Array.isArray(face.fallbackFamilies)
        ? face.fallbackFamilies[0]
        : (typeof face.fallbackFamilies === 'string' ? face.fallbackFamilies : 'FallbackCJK');
      const fam = isCjk ? fallback : (face.family || face.fontFamily || 'BaseSans');
      const safeTag = (v, depth = 0) => {
        if (depth > 3) return '~';
        try {
          if (v === null || v === undefined) return String(v);
          if (typeof v === 'object') {
            if (Array.isArray(v)) return '[' + v.map((x) => safeTag(x, depth + 1)).join(',') + ']';
            return '{' + Object.keys(v).sort().map((k) => k + ':' + safeTag(v[k], depth + 1)).join(';') + '}';
          }
          return String(v);
        } catch (_e) {
          return '?';
        }
      };
      const tag = `${safeTag(face.fontVariant)}~${safeTag(face.fontVariantCaps)}~${safeTag(face.fontFeatureSettings)}~${safeTag(face.fontVariantNumeric)}~${safeTag(face.familyList)}`;
      return { fontId: `${String(fam)}|${face.weight}|${face.style}|${tag}` };
    },
  };
  return { provider, advanceCalls };
}

// Fresh reference computation: clear wrap memo immediately before layoutText
// and assert provider advance measurement ran, proving the reference did not
// come from a cached wrap-core entry.
function freshLayoutText(opts) {
  clearTextLayoutMemoCaches();
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 0, 'wrap memo empty before fresh reference');
  const result = layoutText(opts);
  // setLayoutWrapMemo only runs on the memo-miss branch (computeLayoutWrapCore).
  assert.ok(getTextLayoutMemoCacheStats().wrapPlanEntries >= 1, 'fresh reference ran uncached computeLayoutWrapCore');
  return result;
}

function makeFontAssetBytes(advanceUnits, hash) {
  const codePoints = [];
  const advances = [];
  for (const cp of [0x09, 0x0a, 0x0d]) {
    codePoints.push(cp);
    advances.push(advanceUnits * 0.5);
  }
  for (let cp = 0x20; cp <= 0x7e; cp += 1) {
    codePoints.push(cp);
    advances.push(cp === 0x20 ? advanceUnits * 0.5 : advanceUnits);
  }
  return encodeFontAsset({
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: hash,
    codePoints,
    advancesUnits: advances,
    kernPairsUnits: [{ leftCp: 0x41, rightCp: 0x56, value: -60 }],
    coverageIntervals: [{ start: 0x09, end: 0x0d }, { start: 0x20, end: 0x7e }],
  });
}

const FAMILIES = ['Inter', 'SourceHan', 'Noto Sans', 'ab', 'a', 'Inter, sans-serif', '字体家族甲', ''];
const SIZES = [10, 12, 14, 16, 18, 20, 24, '16px', 0.5];
const WEIGHTS = [300, 400, 500, 700, 800, 'bold', 'normal', '700'];
const STYLES = ['normal', 'italic', 'oblique'];
const LINE_HEIGHTS = [undefined, 18, 1.2, 1.5, 24, '20px', '150%'];
const LETTER_SPACINGS = [undefined, 0, 0.5, 1, -0.5, '1px', '0.05em'];
const MAX_WIDTHS = [undefined, 0, 24, 40, 64, 96, 140, 240, Infinity, '80px'];
const WHITE_SPACES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
const WORD_BREAKS = ['normal', 'break-all', 'keep-all', 'break-word'];
const TEXT_ALIGNS = ['left', 'center', 'right', 'justify'];
const DIRECTIONS = [undefined, 'ltr', 'rtl', 'en', 'zh'];
const LOCALES = [undefined, 'zh-CN', 'en-US', 'ja-JP'];
const TEXT_TRANSFORMS = ['none', 'uppercase', 'lowercase', 'capitalize'];
const TEXT_SAMPLES = [
  'Hello world, this is a wrapping test 123456 AV To.',
  '你好世界，这是一个中文自动换行与禁则标点测试。（开始）【结束】',
  '中英文混排 mixed CJK and Latin text with  空格  折叠\n以及换行符\r\n第二行',
  'Emoji 混合 😀😀👍🏽👨‍👩‍👧‍👦🇨🇳🇺🇸 family clusters and ZWJ 🚀✨🔥',
  'Tabs\tand\tstops  in  pre  mode\nsecond\tline\ttab',
  'a\u00adb supercalifragilisticexpialidocious 12345678901234567890',
  '「中文引号」『二重』［括号］｛｝ —— …… 、。，！？；：',
  'A\u0301B e\u0301 cafe\u0301 ZWSP\u200bafter after NBSP\u00a0kept WJ\u2060kept',
  '😀ab😀cd😀ef😀gh😀ij 连续 emoji 与英文数字 98765',
  '',
  '   leading and trailing spaces   \n\n double breaks ',
  'Direction نص عربي mixed with Latin and 中文 for bidi-shaped options',
];

function pick(rand, arr) {
  return arr[Math.floor(rand() * arr.length) % arr.length];
}

function randomOptions(rand, index) {
  const font = {
    family: pick(rand, FAMILIES),
    sizePx: pick(rand, SIZES),
    weight: pick(rand, WEIGHTS),
    style: pick(rand, STYLES),
  };
  if (rand() < 0.35) font.fontWeight = pick(rand, WEIGHTS);
  if (rand() < 0.35) font.fontFamily = pick(rand, FAMILIES);
  if (rand() < 0.3) {
    const fvn = pick(rand, ['tabular-nums', 'proportional-nums', 'normal', ['tabular-nums'], undefined]);
    if (fvn !== undefined) font.fontVariantNumeric = fvn;
  }
  if (rand() < 0.25) {
    const ffs = pick(rand, ['"tnum" 1', '"tnum" 0', '"liga" 1', undefined]);
    if (ffs !== undefined) font.fontFeatureSettings = ffs;
  }
  if (rand() < 0.3) {
    const fb = pick(rand, ['FallbackCJK', ['FallbackA', 'FallbackB'], undefined]);
    if (fb !== undefined) font.fallbackFamilies = fb;
  }
  if (rand() < 0.25) {
    const fl = pick(rand, [['Inter', 'FallbackA'], ['ab', 'c'], ['a', 'bc'], undefined]);
    if (fl !== undefined) font.familyList = fl;
  }

  const opts = {
    text: TEXT_SAMPLES[index % TEXT_SAMPLES.length] + (index % 3 === 0 ? ` #${index}` : ''),
    font,
    maxWidth: pick(rand, MAX_WIDTHS),
    whiteSpace: pick(rand, WHITE_SPACES),
    wordBreak: pick(rand, WORD_BREAKS), // caller-level option passed through by runtime/font-engine
    textAlign: pick(rand, TEXT_ALIGNS),
    direction: pick(rand, DIRECTIONS),
    locale: pick(rand, LOCALES),
    textTransform: pick(rand, TEXT_TRANSFORMS),
  };
  const lh = pick(rand, LINE_HEIGHTS);
  if (lh !== undefined) opts.lineHeight = lh;
  const ls = pick(rand, LETTER_SPACINGS);
  if (ls !== undefined) opts.letterSpacing = ls;
  const ws = pick(rand, [undefined, 0, 1.5, 3, -1]);
  if (ws !== undefined) opts.wordSpacing = ws;
  if (rand() < 0.2) opts.fontKerning = 'none';
  if (rand() < 0.2) opts.includeKerning = false;
  if (rand() < 0.3) opts.tabSize = pick(rand, [0, 2, 4, 16, '16px']);
  if (rand() < 0.25) opts.width = pick(rand, [60, 100, 150]);
  return opts;
}

function makeMergedOpts(base, extra, provider) {
  const font = { ...(base.font || {}), ...((extra && extra.font) || {}) };
  const merged = { ...base, ...(extra || {}), font, metricsProvider: provider };
  for (const k of Object.keys(font)) {
    if (font[k] === undefined) delete font[k];
  }
  for (const k of Object.keys(merged)) {
    if (k !== 'font' && merged[k] === undefined) delete merged[k];
  }
  return merged;
}

test('M880 differential: memo hits equal forced-fresh layoutText across 96 randomized combinations x 3 rounds', () => {
  const { provider, advanceCalls } = makeRichProvider();
  const rand = mulberry32(0x880880);
  const basePool = [];
  for (let i = 0; i < 96; i += 1) {
    basePool.push({ ...randomOptions(rand, i), metricsProvider: provider });
  }

  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < basePool.length; i += 1) {
      const opts = basePool[i];
      const reference = freshLayoutText(opts);

      // Cold memo miss after clear:
      clearTextLayoutMemoCaches();
      const coldMiss = layoutText(opts);
      // Warm memo hits (identical object, fresh spread options, fresh nested font):
      const warmHitSame = layoutText(opts);
      const warmHitSpread = layoutText({ ...opts, font: { ...opts.font } });
      // Populated cache: interleave 3 other variants between hits.
      for (let j = 1; j <= 3; j += 1) {
        layoutText(basePool[(i + j * 11) % basePool.length]);
      }
      const populatedHit = layoutText({ ...opts, font: { ...opts.font } });

      assert.deepEqual(coldMiss, reference, `cold memo miss equals fresh compute (round ${round}, case ${i})`);
      assert.deepEqual(warmHitSame, reference, `warm memo hit (same object) equals fresh compute (round ${round}, case ${i})`);
      assert.deepEqual(warmHitSpread, reference, `warm memo hit (spread object) equals fresh compute (round ${round}, case ${i})`);
      assert.deepEqual(populatedHit, reference, `populated-cache memo hit equals fresh compute (round ${round}, case ${i})`);
    }
  }
});

test('M880 differential via real font-engine runTextLayout path matches fresh direct layoutText', () => {
  const familyA = 'TestSansA';
  const familyB = 'AltSansB';
  const engine = createAssemblyFontEngine({
    fontAsset: { family: familyA, asset: makeFontAssetBytes(620, 0x11112222) },
    fontAssets: { [familyB]: makeFontAssetBytes(510, 0x33334444) },
    fontFamily: familyA,
    defaultFontSizePx: 16,
  });
  try {
    const rand = mulberry32(0x5588aa);
    const families = [familyA, familyB];
    const asciiTexts = [
      'Hello world 123456 AV To wrapping sample',
      'alpha beta gamma delta epsilon zeta eta theta',
      'AB CD EF GH IJ KL MN OP QR ST UV WX YZ',
      'tabs\tand spaces  in text\nsecond line',
      'pack my box with five dozen liquor jugs 098765',
    ];
    // Fields accepted by font-engine's layoutMemoKey (so outer font-engine memo is also exercised):
    const FE_OPTS = new Set([
      'text', 'letterSpacing', 'wordSpacing', 'lineHeightPx', 'lineHeight', 'whiteSpace',
      'textAlign', 'textTransform', 'maxWidth', 'width', 'tabSize', 'includeKerning', 'fontKerning',
    ]);
    for (let i = 0; i < 60; i += 1) {
      const raw = randomOptions(rand, i);
      const opts = {};
      for (const k of Object.keys(raw)) {
        if (FE_OPTS.has(k)) opts[k] = raw[k];
      }
      opts.text = asciiTexts[i % asciiTexts.length] + (i % 2 === 0 ? ` ${i}` : '');
      opts.font = {
        family: pick(rand, families),
        sizePx: 14 + (i % 5),
        weight: pick(rand, [300, 400, 700]),
        style: pick(rand, STYLES),
      };
      clearTextLayoutMemoCaches();
      const viaEngineCold = engine.layoutText(opts);
      const viaEngineOuterMemoHit = engine.layoutText({ ...opts, font: { ...opts.font } });

      clearTextLayoutMemoCaches();
      const freshDirect = layoutText({ ...opts, metricsProvider: engine.metricsProvider });
      assert.deepEqual(viaEngineCold, freshDirect, `font-engine cold runTextLayout equals fresh direct (case ${i})`);
      assert.deepEqual(viaEngineOuterMemoHit, freshDirect, `font-engine repeat equals fresh direct (case ${i})`);
    }
  } finally {
    engine.dispose();
  }
});

test('M880 collision negatives: naive-join-equal pairs never collide', () => {
  const { provider, advanceCalls } = makeRichProvider();
  const base = { font: { family: 'F', sizePx: 16 }, maxWidth: 100, text: 'ab c def' };
  // [leftExtra, rightExtra, freshOutputsDiffer] — locale/direction are carried
  // in the wrap memo key (matching original behavior) even though layoutText's
  // wrapping core itself does not branch on them, so those pairs differ in memo
  // key (wrapPlanEntries === 2) while their fresh geometry is identical.
  const pairs = [
    [{ font: { family: 'ab', style: 'c' } }, { font: { family: 'a', style: 'bc' } }, true],
    [{ font: { family: 'a', style: 'bc' } }, { font: { family: 'ab', style: 'c' } }, true],
    [{ text: 'ab', whiteSpace: 'pre' }, { text: 'abpre', whiteSpace: 'normal' }, true],
    [{ font: { familyList: ['ab', 'c'] } }, { font: { familyList: ['a', 'bc'] } }, true],
    [{ font: { fontVariant: 'x' } }, { font: { fontVariantCaps: 'x' } }, true],
    [{ font: { fontFeatureSettings: { ab: 'c' } } }, { font: { fontFeatureSettings: { a: 'bc' } } }, true],
    [{ locale: undefined }, { locale: null }, false],
    [{ locale: null }, { locale: '' }, false],
    [{ locale: 'u', direction: undefined }, { locale: undefined, direction: 'u' }, false],
    [{ direction: 'ltr', locale: 'en' }, { direction: 'en', locale: 'ltr' }, false],
  ];

  for (let i = 0; i < pairs.length; i += 1) {
    const [leftExtra, rightExtra, geometryDiffers] = pairs[i];
    const leftOpts = makeMergedOpts(base, leftExtra, provider);
    const rightOpts = makeMergedOpts(base, rightExtra, provider);

    const refLeft = freshLayoutText(leftOpts);
    const refRight = freshLayoutText(rightOpts);
    if (geometryDiffers) {
      assert.notDeepEqual(refLeft, refRight, `pair ${i} fresh references differ`);
    }

    clearTextLayoutMemoCaches();
    const order1 = [layoutText(leftOpts), layoutText(rightOpts)];
    assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 2, `pair ${i} produced 2 distinct memo keys`);
    order1.push(layoutText(leftOpts), layoutText(rightOpts));
    assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 2);
    assert.deepEqual(order1[0], refLeft, `pair ${i} L (L,R,L,R)#1`);
    assert.deepEqual(order1[1], refRight, `pair ${i} R (L,R,L,R)#2`);
    assert.deepEqual(order1[2], refLeft, `pair ${i} L (L,R,L,R)#3`);
    assert.deepEqual(order1[3], refRight, `pair ${i} R (L,R,L,R)#4`);

    clearTextLayoutMemoCaches();
    const order2 = [layoutText(rightOpts), layoutText(leftOpts), layoutText(rightOpts), layoutText(leftOpts)];
    assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 2, `pair ${i} R-first produced 2 distinct memo keys`);
    assert.deepEqual(order2[0], refRight, `pair ${i} R-first (R,L,R,L)#1`);
    assert.deepEqual(order2[1], refLeft, `pair ${i} L (R,L,R,L)#2`);
    assert.deepEqual(order2[2], refRight, `pair ${i} R (R,L,R,L)#3`);
    assert.deepEqual(order2[3], refLeft, `pair ${i} L (R,L,R,L)#4`);
  }

  // Numeric / -0 distinctions still key-separate (-0 must keep letterSpacing: -0 on cache hits):
  const minusZeroOpts = makeMergedOpts(base, { letterSpacing: -0 }, provider);
  const plusZeroOpts = makeMergedOpts(base, { letterSpacing: 0 }, provider);
  const refMinusZero = freshLayoutText(minusZeroOpts);
  const refPlusZero = freshLayoutText(plusZeroOpts);
  clearTextLayoutMemoCaches();
  assert.deepEqual(layoutText(minusZeroOpts), refMinusZero);
  assert.deepEqual(layoutText(plusZeroOpts), refPlusZero);
  assert.deepEqual(layoutText(minusZeroOpts), refMinusZero);

  // Exhaustive same-concatenation partition matrix where naive `family + style`
  // is IDENTICAL for every member of the group, while the provider's advance
  // depends on face.family (so fresh layouts genuinely differ and any key
  // collision immediately cross-contaminates the memo result).
  const advByFamilyLengthProvider = {
    getAdvance(face, cp) {
      const famLen = String(face.family || '').length;
      return cp === 32 ? 4 : 8 + (famLen % 5) * 3;
    },
    getMetrics() { return { ascent: 12, descent: 4, lineGap: 0 }; },
  };
  const familyPartitions = [];
  const pool = 'abcdefghij';
  for (let cut = 0; cut <= 10; cut += 1) {
    familyPartitions.push({
      text: 'abcdefghij klmnop',
      font: { family: pool.slice(0, cut), style: pool.slice(cut), sizePx: 16 },
      maxWidth: 70,
    });
  }
  for (let i = 0; i < familyPartitions.length - 1; i += 1) {
    const a = familyPartitions[i];
    const b = familyPartitions[i + 1];
    assert.equal(a.font.family + a.font.style, b.font.family + b.font.style, 'naive concat identical');
  }
  const partRefs = familyPartitions.map((opts) => freshLayoutText({ ...opts, metricsProvider: advByFamilyLengthProvider }));
  const distinctShapes = new Set(partRefs.map((r) => r.width + ':' + r.lines.length)).size;
  assert.ok(distinctShapes >= 2, `partition fresh layouts include distinct shapes (${distinctShapes})`);
  for (let pass = 0; pass < 4; pass += 1) {
    for (let i = 0; i < familyPartitions.length; i += 1) {
      const idx = (i * 7 + pass) % familyPartitions.length;
      const got = layoutText({ ...familyPartitions[idx], metricsProvider: advByFamilyLengthProvider });
      assert.deepEqual(got, partRefs[idx], `family/style partition collision pass ${pass} idx ${idx}`);
    }
  }

  // Separator-injection partition matrix: naive `${text}${sep}${family}` is
  // literally identical for all cuts inside pool, even though `text` changes
  // line breaks directly and `family` changes provider advances.
  // Build target string T containing several copies of `sep` separated by
  // distinct chars; every position p where T contains `sep` yields (A, B) with
  // A + sep + B === T literally identical, while A (text) and B (family) vary.
  for (const sep of ['|', '\u0001', ':', ',', ';', '=']) {
    const target = ['a', 'bc', 'def', 'ghij', 'klmno', 'pqrstu'].join(sep);
    const cases = [];
    let from = 0;
    for (;;) {
      const pos = target.indexOf(sep, from);
      if (pos < 0) break;
      const text = target.slice(0, pos) + ' abc def ghi jkl';
      const family = target.slice(pos + sep.length);
      // Verify literal naive-join equality holds on the raw (text, family) pair:
      cases.push({
        rawText: target.slice(0, pos),
        rawFamily: family,
        text,
        font: { family, sizePx: 16 },
        maxWidth: 30,
      });
      from = pos + sep.length;
    }
    assert.ok(cases.length >= 5, `enough separator split positions for ${JSON.stringify(sep)}`);
    for (let i = 0; i < cases.length; i += 1) {
      assert.equal(cases[0].rawText + sep + cases[0].rawFamily, cases[i].rawText + sep + cases[i].rawFamily, `naive ${JSON.stringify(sep)}-join identical`);
    }
    const refs = cases.map((c) => freshLayoutText({ ...c, metricsProvider: advByFamilyLengthProvider }));
    clearTextLayoutMemoCaches();
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < cases.length; i += 1) {
        const idx = (i * 5 + round * 3) % cases.length;
        const got = layoutText({ ...cases[idx], font: { ...cases[idx].font }, metricsProvider: advByFamilyLengthProvider });
        assert.deepEqual(got, refs[idx], `sep=${JSON.stringify(sep)} round=${round} idx=${idx} never cross-contaminates`);
      }
    }
  }
});

test('M880 every layout-affecting key field change invalidates memo (no stale hits)', () => {
  const { provider, advanceCalls } = makeRichProvider();
  const base = {
    text: 'AV To 123456 中文测试 hello world',
    font: { family: 'Base', sizePx: 16, weight: 400, style: 'normal' },
    maxWidth: 90,
    lineHeightPx: 20,
    metricsProvider: provider,
  };
  const variants = [
    { text: 'AV To 123456 中文测试 hello worlD' },
    { font: { ...base.font, family: 'Other' } },
    { font: { ...base.font, sizePx: 18 } },
    { font: { family: 'Base', fontSize: 18, weight: 400, style: 'normal' } },
    { font: { ...base.font, weight: 700 } },
    { font: { ...base.font, style: 'italic' } },
    { font: { ...base.font, fontFeatureSettings: '"tnum" 1' } },
    { font: { ...base.font, fontVariantNumeric: 'tabular-nums' } },
    { font: { ...base.font, fallbackFamilies: ['FB1', 'FB2'] } },
    { letterSpacing: 1.25 },
    { wordSpacing: 2.5 },
    { lineHeightPx: 26 },
    { maxWidth: 65 },
    { whiteSpace: 'pre-wrap' },
    { whiteSpace: 'nowrap' },
    { textAlign: 'right' },
    { textAlign: 'justify' },
    { textTransform: 'uppercase' },
    { fontKerning: 'none' },
    { includeKerning: false },
    { direction: 'rtl' },
    { locale: 'en-US' },
  ];
  for (let i = 0; i < variants.length; i += 1) {
    const opts = { ...base, ...variants[i] };
    const fresh = freshLayoutText(opts);
    layoutText(base);
    const hit = layoutText(opts);
    assert.deepEqual(hit, fresh, `variant ${i} warm hit equals its own fresh layout`);
  }

  // Provider metrics mutation (same provider identity, metrics numbers changed):
  clearTextLayoutMemoCaches();
  let ascentShift = 0;
  const mutableProvider = {
    ...provider,
    getMetrics(face) {
      const m = provider.getMetrics(face);
      return { ...m, ascent: m.ascent + ascentShift };
    },
  };
  const m0 = layoutText({ ...base, metricsProvider: mutableProvider });
  ascentShift = 3;
  const m1 = layoutText({ ...base, metricsProvider: mutableProvider });
  assert.notEqual(m1.ascentPx, m0.ascentPx, 'metrics fingerprint change invalidates memo');
  assert.notEqual(m1.lines[0].baselineY, m0.lines[0].baselineY);
});

test('M880 return-copy contract: memo hits never alias cached or prior result objects, and cache stays bounded', () => {
  clearTextLayoutMemoCaches();
  const { provider, advanceCalls } = makeRichProvider();
  const opts = {
    text: 'Record 最高分 123 hello world',
    font: { family: 'F', sizePx: 16, familyList: ['F', 'CJK'] },
    maxWidth: 70,
    lineHeightPx: 20,
    metricsProvider: provider,
  };
  const pristine = layoutText(opts);
  const hit1 = layoutText(opts);
  const hit2 = layoutText(opts);
  assert.ok(pristine.runs && pristine.runs.length > 0, 'fallback runs exist so cloneFallbackRuns contract is exercised');
  assert.notEqual(hit1, pristine);
  assert.notEqual(hit2, hit1);
  assert.notEqual(hit1.lines, hit2.lines);
  assert.notEqual(hit1.lines[0], hit2.lines[0]);
  assert.notEqual(hit1.lines[0].glyphs, hit2.lines[0].glyphs);
  assert.notEqual(hit1.lines[0].glyphs[0], hit2.lines[0].glyphs[0]);
  assert.notEqual(hit1.runs, hit2.runs);
  assert.notEqual(hit1.runs[0], hit2.runs[0]);
  assert.notEqual(hit1.runs[0].codePoints, hit2.runs[0].codePoints);
  assert.notEqual(hit1.rect, hit2.rect);

  hit1.lines[0].text = 'CORRUPT';
  hit1.lines[0].glyphs[0].advancePx = -999;
  hit1.lines[0].glyphs.push({ codePoint: 1 });
  hit1.lines.push({ text: 'extra' });
  hit1.runs[0].codePoints.push(999);
  hit1.runs[0].fontId = 'BAD';
  hit1.rect.width = -123;
  pristine.lines[0].width = -55;

  clearTextLayoutMemoCaches();
  const clean = layoutText(opts);
  const callsBefore = advanceCalls.count;
  const post = layoutText(opts);
  assert.equal(advanceCalls.count, callsBefore, 'post is a genuine memo hit (no provider advance calls)');
  assert.deepEqual(post, clean);

  clearTextLayoutMemoCaches();
  for (let i = 0; i <= 512; i += 1) {
    layoutText({ text: `entry-${i}`, font: { family: 'F', sizePx: 16 }, metricsProvider: provider });
  }
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 512, 'wrap memo capped at 512 entries');
  const stats = getTextLayoutMemoCacheStats();
  assert.ok(stats.wrapPlanChars <= 262144, `wrap memo char budget respected (${stats.wrapPlanChars})`);

  clearTextLayoutMemoCaches();
  layoutText({ text: 'x'.repeat(4097), font: { family: 'F', sizePx: 16 }, metricsProvider: provider });
  assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 0);
});

test('M880 unencodable / cyclic / Symbol passthrough values safely bypass wrap memo without throwing', () => {
  const { provider } = makeRichProvider();
  const cyc = { tag: 'c' };
  cyc.self = cyc;

  const cases = [
    { font: { family: Symbol('sym-family'), sizePx: 16 } },
    { font: { family: 'F', fontFeatureSettings: () => 'tnum', sizePx: 16 } },
    { font: { family: 'F', fontFeatureSettings: { deep: { a: { b: { c: { d: { e: 1 } } } } } }, sizePx: 16 } },
    { locale: { toString() { return 'x'; } }, direction: Symbol('dir') },
    { font: { family: 'F', fontVariantNumeric: cyc, sizePx: 16 } },
  ];
  for (let i = 0; i < cases.length; i += 1) {
    clearTextLayoutMemoCaches();
    const extra = cases[i];
    const opts = {
      text: 'abc def',
      metricsProvider: provider,
      ...extra,
      font: { sizePx: 16, ...(extra.font || {}) },
    };
    const first = layoutText(opts);
    const second = layoutText(opts);
    assert.deepEqual(second, first, `bypass case ${i} still produces exact fresh layout every time`);
    assert.equal(getTextLayoutMemoCacheStats().wrapPlanEntries, 0, `case ${i} unencodable value skips wrap memo`);
  }
});
