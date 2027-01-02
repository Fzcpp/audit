// M1050 TEXTITEMPLANOPT: output + provider/measure call-sequence parity guard
// for computeItemPlan loop allocation and boundary lookup-table optimizations in
// src/air-font/text-layout.mjs. Compares layoutText and breakOpportunities against
// the exact git baseline module loaded from a fixed 40-char commit SHA into an
// out/ mirror directory (original relative imports preserved verbatim).

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-font/text-layout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = 'd5cdd9610067f89296de41a19c8292cc3259489e';
const MIRROR_FILES = [
  'src/air-font/text-layout.mjs',
  'src/air-font/grapheme-break.mjs',
  'src/air-contracts/style-contract.mjs',
];

function loadBaselineFromMirror() {
  const outDir = path.join(REPO_ROOT, 'out');
  fs.mkdirSync(outDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(outDir, 'm1050-baseline-'));
  try {
    for (const rel of MIRROR_FILES) {
      const content = execFileSync('git', ['show', `${BASELINE_SHA}:${rel}`], {
        cwd: REPO_ROOT,
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const dest = path.join(dir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, content);
    }
    return { dir, url: pathToFileURL(path.join(dir, 'src/air-font/text-layout.mjs')).href };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

const mirror = loadBaselineFromMirror();
const baselinePromise = import(mirror.url);

test.after(() => {
  fs.rmSync(mirror.dir, { recursive: true, force: true });
});

function assertExactKeys(actual, expected, label) {
  assert.deepStrictEqual(Object.getOwnPropertyNames(actual), Object.getOwnPropertyNames(expected), `${label}: own property names/order`);
}

function assertLayoutExact(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual`);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label}: JSON byte-identical`);
  assertExactKeys(actual, expected, label);
  for (const key of ['width', 'height', 'lineHeightPx', 'ascentPx', 'descentPx', 'glyphCount']) {
    assert.ok(Object.is(actual[key], expected[key]), `${label}: result.${key} Object.is`);
  }
  assert.equal(actual.lines.length, expected.lines.length, `${label}: line count`);
  for (let i = 0; i < actual.lines.length; i += 1) {
    const al = actual.lines[i];
    const el = expected.lines[i];
    assertExactKeys(al, el, `${label}.lines[${i}]`);
    for (const key of ['width', 'height', 'baselineY', 'x', 'y', 'lineTop', 'lineIndex']) {
      assert.ok(Object.is(al[key], el[key]), `${label}.lines[${i}].${key} Object.is`);
    }
    assert.equal(al.glyphs.length, el.glyphs.length, `${label}.lines[${i}] glyph count`);
    for (let g = 0; g < al.glyphs.length; g += 1) {
      const ag = al.glyphs[g];
      const eg = el.glyphs[g];
      assertExactKeys(ag, eg, `${label}.lines[${i}].glyphs[${g}]`);
      for (const key of ['codePoint', 'advancePx', 'x', 'lineIndex']) {
        assert.ok(Object.is(ag[key], eg[key]), `${label}.glyphs[${g}].${key} Object.is`);
      }
    }
  }
  if (actual.runs || expected.runs) {
    assert.ok(actual.runs && expected.runs, `${label}: runs presence`);
    assert.equal(actual.runs.length, expected.runs.length, `${label}: runs length`);
    for (let r = 0; r < actual.runs.length; r += 1) {
      assertExactKeys(actual.runs[r], expected.runs[r], `${label}.runs[${r}]`);
    }
  }
}

function makeRecordingProvider(log, variant = 0, mode = 0) {
  const isCjk = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
  const fontOf = (cp) => {
    if (cp === 0xfe0f || cp === 0x200d || cp === 0x0301) return fontOf(0x41);
    if (isCjk(cp)) return `FaceCJK-${variant % 2}`;
    if (cp >= 0x1f000 || (cp >= 0x2600 && cp <= 0x27bf)) return 'FaceEmoji';
    if (cp >= 0x0600 && cp <= 0x06ff) return 'FaceArabic';
    return `FaceLatin-${variant % 3}`;
  };
  const measureAdvance = (cp, face) => {
    const s = (face && face.sizePx) || 16;
    if (cp === 0x20 || cp === 0x00a0) return s * 0.3;
    if (cp === 0x09) return s * 1.2;
    if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 || cp === 0xfeff || cp === 0x0301) return 0;
    if (cp === 0x00ad) return s * 0.2;
    if (isCjk(cp)) return s * 1.0;
    if (cp >= 0x1f000) return s * 1.15;
    if (cp >= 0x30 && cp <= 0x39) return s * (face.fontVariantNumeric === 'tabular-nums' ? 0.58 : 0.48 + (cp - 0x30) * 0.017);
    return s * (0.5 + ((cp % 11) * 0.011) + variant * 0.0007);
  };
  const provider = {
    getMetrics(face) {
      log.push(['getMetrics', face.family, face.sizePx, face.weight, face.style]);
      const s = face.sizePx || 16;
      return { ascent: s * 0.8, descent: s * 0.2, lineGap: s * 0.05 };
    },
    getAdvance(face, cp) {
      log.push(['getAdvance', face.family, face.sizePx, cp]);
      return measureAdvance(cp, face);
    },
    getKern(face, a, b) {
      log.push(['getKern', face.sizePx, a, b]);
      if (a === 0x41 && b === 0x56) return -1.25;
      if (a === 0x54 && b === 0x6f) return -0.5;
      return 0;
    },
  };
  if (mode !== 1) {
    provider.getFontId = (face, cp) => {
      log.push(['getFontId', face.family, cp]);
      return fontOf(cp);
    };
  }
  if (mode === 2) {
    provider.resolveForCodePoint = (face, cp) => {
      log.push(['resolveForCodePoint', face.family, cp]);
      const fontId = fontOf(cp);
      return { codePoint: cp, face: fontId, fontId, covered: true };
    };
  } else if (mode === 3) {
    provider.getAdvanceForCodePoint = (face, cp) => {
      log.push(['getAdvanceForCodePoint', face.family, cp]);
      return { advance: measureAdvance(cp, face), fontId: fontOf(cp) };
    };
  }
  return provider;
}

const TEXTS = [
  '',
  ' ',
  'a',
  'Hello world, 中文混排测试：自动换行与标点禁则（括号）【方括号】《书名号》！',
  '多 font run 回退 mixed Latin + 中文 + العربية + emoji 😀👍🏽👨‍👩‍👧‍👦🇨🇳🇺🇸 与 flags',
  'emoji sequence ❤️ ✨ 🏳️‍🌈 👩🏽‍💻 ZWJ \u200d tail and ZWNJ \u200c end',
  'Combining e\u0301 A\u200b\u0301 cafe\u0301 re\u0301sume\u0301 中文\u200b\u0301混排',
  'Soft\u00adhyphen with NBSP\u00a0word joiner\u2060keep BOM\ufeffnext bidi\u200e\u200f\u202a\u202c controls',
  'Tabs\tand   spaces\nsecond line\r\nthird\rfourth\v fifth\u0086\u0085end\u2028para\u2029end',
  'Pre-wrap  连续空格   和制表符\t混合 with  。 leading punctuation,；：！？ after spaces',
  'Break classes: em—dash – en - hy / slash // url://a-b/c 12:30 100%done don’t 3.14 -123 2024-01-15',
  'Nonstarters 小ぁぃっゃゅょャュョ 々〜・ー 「（［｛］）」 々ゝゞ ์ๆ ៗ ៗend 1806\u1806after',
  'BA/BB/CJ: ธนบัตรๆ ฯลฯ များ၊နှင့် ᠎ ᠃ ᠄ ᠅ ᠆ ᠊ ខ្មែរ។៕ ៗ ׳״',
  'Indic conjuncts क्ष क्त्र श्री अ‍ि িংক্ষ হিন্দी ภาษาไทย mixed LatinAVTo',
  'Hangul 가각간 갃 각 각ᆨ ㄱㅏㄱ jamo sequences',
  '1234567890 tabular-nums 000111222 3,456.78 -42% 99/100',
  'lone surrogates \ud800abc\udc00 tail \ud83d\ude00 proper pair',
  '非常长的中英文混排超长字符串，用来覆盖 item plan 缓存与 layout wrap memo 行为。'.repeat(160),
  'AVATAR ToWa Rd kerning pairs AV VA To Ta LT A.V. 中文 AV 中文 To',
];

const WORD_BREAKISH = [
  { wordBreak: 'normal' },
  { wordBreak: 'break-word' },
  { wordBreak: 'break-all' },
  { overflowWrap: 'anywhere' },
  { lineBreak: 'strict' },
  { lineBreak: 'loose' },
  {},
];

function buildCases() {
  const whiteSpaces = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
  const widths = [undefined, 0, 24, 48, 96, 160, Infinity];
  const spacings = [undefined, -0.5, 0, 0.75, 1.6];
  const transforms = ['none', 'uppercase', 'lowercase', 'capitalize'];
  const cases = [];
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < TEXTS.length; i += 1) {
      for (let w = 0; w < whiteSpaces.length; w += 1) {
        const k = i * 5 + w + round * 37;
      const font = {
        family: k % 2 === 0 ? 'PrimaryFace' : 'FallbackFace',
        sizePx: [12, 14, 16, 18, 21][k % 5],
        weight: k % 3 === 0 ? 700 : 400,
        style: k % 4 === 0 ? 'italic' : 'normal',
        fontVariantNumeric: k % 7 === 0 ? 'tabular-nums' : undefined,
        fontKerning: k % 6 === 0 ? 'none' : undefined,
      };
      cases.push({
        text: TEXTS[i],
        font,
        whiteSpace: whiteSpaces[w],
        maxWidth: widths[k % widths.length],
        letterSpacing: spacings[k % spacings.length],
        wordSpacing: k % 3 === 1 ? 1.5 : undefined,
        textAlign: ['left', 'center', 'right', 'justify'][k % 4],
        textTransform: transforms[k % transforms.length],
        tabSize: k % 4 === 2 ? 4 : undefined,
        includeKerning: k % 5 === 2 ? false : undefined,
          ...WORD_BREAKISH[k % WORD_BREAKISH.length],
        });
      }
    }
  }
  return cases;
}

test('M1050 computeItemPlan layoutText parity: 200+ cases output keys/precision + provider call sequence', async () => {
  const baseline = await baselinePromise;
  const cases = buildCases();
  assert.ok(cases.length >= 200, `expected >=200 cases, got ${cases.length}`);
  for (let i = 0; i < cases.length; i += 1) {
    const clearCaches = i % 2 === 0;
    if (clearCaches) {
      baseline.clearTextLayoutMemoCaches();
      optimized.clearTextLayoutMemoCaches();
    }
    const variant = i % 4;
    const providerMode = i % 4;
    const baseLog = [];
    const optLog = [];
    const baseOpts = { ...cases[i], font: { ...cases[i].font }, metricsProvider: makeRecordingProvider(baseLog, variant, providerMode) };
    const optOpts = { ...cases[i], font: { ...cases[i].font }, metricsProvider: makeRecordingProvider(optLog, variant, providerMode) };
    const expected = baseline.layoutText(baseOpts);
    const actual = optimized.layoutText(optOpts);
    assertLayoutExact(actual, expected, `layoutText case[${i}] clearCaches=${clearCaches}`);
    assert.deepStrictEqual(optLog, baseLog, `layoutText case[${i}] provider/measure callback sequence`);

    const breakBase = baseline.breakOpportunities(baseOpts.text, { whiteSpace: optOpts.whiteSpace, textTransform: optOpts.textTransform });
    const breakOpt = optimized.breakOpportunities(optOpts.text, { whiteSpace: optOpts.whiteSpace, textTransform: optOpts.textTransform });
    assert.deepStrictEqual(breakOpt, breakBase, `breakOpportunities case[${i}]`);
    assertExactKeys(breakOpt, breakBase, `breakOpportunities case[${i}]`);
  }
});

test('M1050 canBreakAtBoundary exhaustive pairwise boundary corpus matches baseline breakOpportunities', async () => {
  const baseline = await baselinePromise;
  const alphabet = [
    'a', 'Z', '0', ' ', '\t', '\n', '\u00a0', '\u200b', '\u00ad', '\u2060', '\ufeff', '\u2011',
    '-', '/', '|', ',', '.', ':', '!', '?', '%', ')', ']', '}', '(', '[', '{', '<', '—', '–',
    '\u1806', '\u200c', '\u200d', '\u0301', '\ufe0f', '中', '文', '、', '。', '，', '（', '）',
    'ぁ', 'っ', 'ー', '々', '、', '\u17d6', '\u203c', '\u3005', '\u3035', '\u2024', '\u2e3a',
    '\u058a', '\u104a', '😀', '❤', '\ud83c', '\udc7d', '🇨', '\u06cc', 'क', '्', '\u0e01', '\u0e48',
  ];
  for (const preserveSpaces of [false, true]) {
    const whiteSpace = preserveSpaces ? 'pre-wrap' : 'normal';
    baseline.clearTextLayoutMemoCaches();
    optimized.clearTextLayoutMemoCaches();
    for (let a = 0; a < alphabet.length; a += 1) {
      for (let b = 0; b < alphabet.length; b += 1) {
        const text = `x${alphabet[a]}${alphabet[b]}y ${alphabet[b]}z${alphabet[a]}`;
        const exp = baseline.breakOpportunities(text, { whiteSpace });
        const act = optimized.breakOpportunities(text, { whiteSpace });
        assert.deepStrictEqual(act, exp, `breakOpportunities ws=${whiteSpace} a=${a} b=${b}`);
      }
    }
  }
});

test('M1050 fresh mutable containers across calls, warm cache parity and error branch parity', async () => {
  const baseline = await baselinePromise;
  for (const mod of [baseline, optimized]) mod.clearTextLayoutMemoCaches();
  const baseInput = {
    text: '独立容器检查 label 中文 123 😀\nsecond line with AV pair',
    font: { family: 'CacheCheck', sizePx: 16 },
    whiteSpace: 'pre-wrap',
    maxWidth: 90,
  };
  const b1 = baseline.layoutText({ ...baseInput, metricsProvider: makeRecordingProvider([], 0, 0) });
  const o1 = optimized.layoutText({ ...baseInput, metricsProvider: makeRecordingProvider([], 0, 0) });
  const o2 = optimized.layoutText({ ...baseInput, metricsProvider: makeRecordingProvider([], 0, 0) });
  assertLayoutExact(o1, b1, 'cold layout');
  assertLayoutExact(o2, b1, 'warm layout');
  assert.notStrictEqual(o1, o2);
  assert.notStrictEqual(o1.lines, o2.lines);
  if (o1.lines.length > 0 && o2.lines.length > 0) {
    assert.notStrictEqual(o1.lines[0], o2.lines[0]);
    if (o1.lines[0].glyphs.length > 0) {
      assert.notStrictEqual(o1.lines[0].glyphs, o2.lines[0].glyphs);
      assert.notStrictEqual(o1.lines[0].glyphs[0], o2.lines[0].glyphs[0]);
    }
  }
  o1.lines.length = 0;
  assertLayoutExact(o2, b1, 'mutating first result does not affect second');

  for (const mod of [baseline, optimized]) mod.clearTextLayoutMemoCaches();
  const badProviders = [
    undefined,
    {
      getMetrics: () => ({ ascent: 12, descent: 4, lineGap: 1 }),
      getAdvance: (face, cp) => {
        if (cp > 0x2e80) throw new RangeError('synthetic missing glyph');
        return 8;
      },
    },
  ];
  for (const badProvider of badProviders) {
    let baseErr = null;
    let optErr = null;
    try {
      baseline.layoutText({ ...baseInput, metricsProvider: badProvider });
    } catch (err) {
      baseErr = err;
    }
    try {
      optimized.layoutText({ ...baseInput, metricsProvider: badProvider });
    } catch (err) {
      optErr = err;
    }
    assert.ok(baseErr !== null, 'baseline must throw for error fixture');
    assert.ok(optErr !== null, 'optimized must throw for error fixture');
    assert.equal(optErr.name, baseErr.name);
    assert.equal(optErr.message, baseErr.message);
    assert.equal(optErr.code, baseErr.code);
  }
});
