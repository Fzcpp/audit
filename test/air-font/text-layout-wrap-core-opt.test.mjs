import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-font/text-layout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = 'c084270cf2e5e713f090741da1efbcc2ad1f00c3';
const BASELINE_REF = `${BASELINE_SHA}:src/air-font/text-layout.mjs`;

function loadBaseline() {
  const source = execFileSync('git', ['show', BASELINE_REF], {
    cwd: REPO_ROOT,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8');
  const contractUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-contracts/style-contract.mjs')).href;
  const graphemeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/grapheme-break.mjs')).href;
  const rewritten = source
    .replace(/from\s+'\.\.\/air-contracts\/style-contract\.mjs'/g, `from '${contractUrl}'`)
    .replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1006-textlayout-'));
  const file = path.join(dir, 'text-layout-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineLoad = loadBaseline();
const baselineModulePromise = import(pathToFileURL(baselineLoad.file).href);

test.after(() => {
  fs.rmSync(baselineLoad.dir, { recursive: true, force: true });
});

function snapshot(value) {
  return JSON.parse(JSON.stringify(value, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) return `__num_${String(v)}__`;
    if (Object.is(v, -0)) return '__neg_zero__';
    return v;
  }));
}

function assertSameKeysAndValues(actual, expected, label) {
  assert.deepStrictEqual(snapshot(actual), snapshot(expected), label);
  assert.deepStrictEqual(Object.keys(actual), Object.keys(expected), `${label} root keys`);
  assert.deepStrictEqual(Object.getOwnPropertyNames(actual.lines || []), Object.getOwnPropertyNames(expected.lines || []), `${label} lines props`);
  const actualLines = actual.lines || [];
  const expectedLines = expected.lines || [];
  for (let i = 0; i < expectedLines.length; i += 1) {
    assert.deepStrictEqual(Object.keys(actualLines[i]), Object.keys(expectedLines[i]), `${label} line ${i} keys`);
    const ag = actualLines[i].glyphs || [];
    const eg = expectedLines[i].glyphs || [];
    assert.deepStrictEqual(Object.getOwnPropertyNames(ag), Object.getOwnPropertyNames(eg), `${label} line ${i} glyph props`);
    for (let g = 0; g < eg.length; g += 1) {
      assert.deepStrictEqual(Object.keys(ag[g]), Object.keys(eg[g]), `${label} line ${i} glyph ${g} keys`);
      if (ag[g].advancePx !== undefined && eg[g].advancePx !== undefined) {
        assert.ok(Object.is(ag[g].advancePx, eg[g].advancePx) || (Number.isNaN(ag[g].advancePx) && Number.isNaN(eg[g].advancePx)), `${label} advancePx bits`);
      }
      if (ag[g].relX !== undefined && eg[g].relX !== undefined) {
        assert.ok(Object.is(ag[g].relX, eg[g].relX) || (Number.isNaN(ag[g].relX) && Number.isNaN(eg[g].relX)), `${label} relX bits`);
      }
    }
  }
}

function makeProvider(kind, log) {
  const isCjk = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
  const fontOf = (cp) => {
    if (isCjk(cp) || cp >= 0x1f000) return 'CJK';
    if (cp === 0x00e9 || cp === 0x03b1) return 'LAT2';
    return 'LAT';
  };
  const rawAdv = (cp) => {
    if (cp === 0x20) return 4.375;
    if (cp === 0x09) return 19.25;
    if (cp === 0x2d) return 5.5;
    if (cp === 0x00ad) return 3.125;
    if (cp === 0x00a0) return 4.375;
    if (isCjk(cp)) return 16;
    if (cp >= 0x1f300) return 18.4;
    if (cp >= 0x30 && cp <= 0x39) return 7 + (cp - 0x30) * 0.1875;
    return 8.125 + (cp % 7) * 0.3125;
  };
  const rawKern = (a, b) => {
    if (a === 0x41 && b === 0x56) return -1.75;
    if (a === 0x54 && b === 0x6f) return -0.625;
    if (isCjk(a) && isCjk(b)) return -0.45;
    if (b === 0x29 || b === 0xff09) return -0.3;
    return 0;
  };
  const provider = {
    getMetrics(face) {
      log.push(['metrics', face && face.sizePx]);
      return { ascent: 12.8, descent: 3.4, lineGap: 0.6 };
    },
    getAdvance(face, cp) {
      log.push(['advance', face && face.sizePx, cp]);
      return rawAdv(cp);
    },
    getKern(face, a, b) {
      log.push(['kern', a, b]);
      return rawKern(a, b);
    },
  };
  if (kind === 'solo') {
    provider.getAdvance = function (cp) {
      log.push(['advance', cp]);
      return rawAdv(cp);
    };
    provider.getKern = function (a, b) {
      log.push(['kern', a, b]);
      return rawKern(a, b);
    };
  } else if (kind === 'fontId') {
    provider.getFontId = function (face, cp) {
      log.push(['fontId', cp]);
      return fontOf(cp);
    };
  } else if (kind === 'resolve') {
    provider.resolveForCodePoint = function (face, cp) {
      log.push(['resolve', cp]);
      return { fontId: fontOf(cp) };
    };
  } else if (kind === 'noKernFontId') {
    delete provider.getKern;
    provider.getFontId = function (face, cp) {
      log.push(['fontId', cp]);
      return fontOf(cp);
    };
  } else if (kind === 'advanceFor') {
    provider.getAdvanceForCodePoint = function (face, cp) {
      log.push(['advanceFor', cp]);
      return { advance: rawAdv(cp), fontId: fontOf(cp) };
    };
  }
  return provider;
}

function makePrng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FIXED_TEXTS = [
  '',
  ' ',
  '   \n  ',
  '你好 world 123\n第二行 AVATAR test',
  '中文换行测试，标点禁则（开括号、句号。）与行尾处理！？',
  'The quick brown fox jumps over the lazy dog. 敏捷的棕色狐狸跳过了懒狗。',
  'soft\u00ADhyphenation\u00ADwrap\u00ADinside\u00ADwords 超宽连字符测试\u00AD结尾',
  'e\u0301 combining \u200Bzero width A\u200B\u0301 👨‍👩‍👧‍👦 🚀 🇨🇳 surrogate 𝄞 pair',
  'tabs\tand\tstops\t123456\tX\t\nnext\tline',
  'NBSP\u00A0keep\u00A0together and WJ\u2060join\u2060me \u2011nonbreak',
  '世 ！ ) （ 「 』 标点 拉 回',
  '（（（开括号行首回退测试内容））））后文续行',
  '0123456789 9876543210 １２３ mixed digits 42',
  '\u00ad\u00ad\u00ad leading shy \u00ad',
];

const WHITESPACE_MODES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
const PROVIDER_KINDS = ['face', 'solo', 'fontId', 'resolve', 'noKernFontId', 'advanceFor'];

function buildMatrix() {
  const cases = [];
  for (const text of FIXED_TEXTS) {
    for (const whiteSpace of WHITESPACE_MODES) {
      for (const maxWidth of [24, 64, 110, Infinity]) {
        const idx = cases.length;
        cases.push({
          text,
          whiteSpace,
          maxWidth,
          letterSpacing: [0, 0.37, -0.35, 1.2][idx % 4],
          wordSpacing: [0, 1.5, -0.75][idx % 3],
          lineHeightPx: 20 + (idx % 3),
          textAlign: ['left', 'justify', 'center', 'right'][idx % 4],
          tabSize: [4, 16, 0, 32][idx % 4],
          fontVariantNumeric: idx % 2 === 0 ? 'tabular-nums' : undefined,
          fontKerning: idx % 5 === 0 ? 'none' : undefined,
          fontSize: 16,
        });
      }
    }
  }
  const rand = makePrng(0x10060001);
  const atoms = [
    'a', 'V', 'T', 'o', ' ', ' ', '中', '文', '字', '（', '）', '，', '。', '！', '「', '」',
    '1', '2', '9', '\t', '\n', '\u00ad', '\u00a0', '\u200b', '\u0301', '🚀', 'é', '-', ')',
  ];
  for (let i = 0; i < 360; i += 1) {
    const len = 1 + Math.floor(rand() * 48);
    let text = '';
    for (let j = 0; j < len; j += 1) text += atoms[Math.floor(rand() * atoms.length)];
    cases.push({
      text,
      whiteSpace: WHITESPACE_MODES[Math.floor(rand() * WHITESPACE_MODES.length)],
      maxWidth: [12, 28, 45, 70, 95, 160, Infinity][Math.floor(rand() * 7)],
      letterSpacing: [-1.2, -0.6, -0.1, 0, 0.25, 0.8][Math.floor(rand() * 6)],
      wordSpacing: [-0.5, 0, 0.5, 2.25][Math.floor(rand() * 4)],
      lineHeightPx: 18,
      textAlign: ['left', 'justify'][Math.floor(rand() * 2)],
      tabSize: [8, 16, 24][Math.floor(rand() * 3)],
      fontVariantNumeric: rand() < 0.5 ? 'tabular-nums' : undefined,
      fontKerning: rand() < 0.25 ? 'none' : undefined,
      fontSize: 16,
    });
  }
  return cases;
}

function toLayoutOptions(c, provider) {
  const opts = {
    text: c.text,
    font: { family: 'M1006', sizePx: c.fontSize, fontKerning: c.fontKerning },
    metricsProvider: provider,
    whiteSpace: c.whiteSpace,
    maxWidth: c.maxWidth,
    letterSpacing: c.letterSpacing,
    wordSpacing: c.wordSpacing,
    lineHeightPx: c.lineHeightPx,
    textAlign: c.textAlign,
    tabSize: c.tabSize,
  };
  if (c.fontVariantNumeric !== undefined) opts.fontVariantNumeric = c.fontVariantNumeric;
  return opts;
}

test('M1006: export surface matches fixed baseline sha', async () => {
  const base = await baselineModulePromise;
  assert.deepStrictEqual(Object.keys(optimized).sort(), Object.keys(base).sort());
});

test('M1006: buildItems and computeLayoutWrapCore layout parity across matrix and providers', async () => {
  const base = await baselineModulePromise;
  const matrix = buildMatrix();
  for (const kind of PROVIDER_KINDS) {
    for (let pass = 0; pass < 2; pass += 1) {
      optimized.clearTextLayoutMemoCaches();
      base.clearTextLayoutMemoCaches();
      const optLog = [];
      const baseLog = [];
      const optProvider = makeProvider(kind, optLog);
      const baseProvider = makeProvider(kind, baseLog);
      for (let i = 0; i < matrix.length; i += 1) {
        const opts = toLayoutOptions(matrix[i], optProvider);
        const baseOpts = toLayoutOptions(matrix[i], baseProvider);
        if (pass === 1) {
          opts.memoizeWrap = false;
          baseOpts.memoizeWrap = false;
        }
        const expected = base.layoutText(baseOpts);
        const actual = optimized.layoutText(opts);
        assertSameKeysAndValues(actual, expected, `kind=${kind} pass=${pass} case=${i} ${JSON.stringify(matrix[i])}`);
      }
      assert.deepStrictEqual(optLog, baseLog, `provider call sequence parity for ${kind} pass=${pass}`);
      assert.deepStrictEqual(
        optimized.getTextLayoutMemoCacheStats(),
        base.getTextLayoutMemoCacheStats(),
        `memo stats parity for ${kind} pass=${pass}`,
      );
    }
  }
});

test('M1006: error paths and non-finite advance handling match baseline', async () => {
  const base = await baselineModulePromise;
  const badAdvProvider = {
    getMetrics() { return { ascent: 12, descent: 3, lineGap: 0 }; },
    getAdvance(_face, cp) { return cp === 0x58 ? Number.NaN : 10; },
  };
  const badFontIdProvider = {
    getMetrics() { return { ascent: 12, descent: 3, lineGap: 0 }; },
    getAdvance() { return 10; },
    getFontId(_face, cp) { return cp === 0x59 ? undefined : 'F'; },
  };
  for (const provider of [badAdvProvider, badFontIdProvider]) {
    optimized.clearTextLayoutMemoCaches();
    base.clearTextLayoutMemoCaches();
    let expectedError = null;
    let actualError = null;
    try { base.layoutText({ text: 'ABXCYZ 中文', maxWidth: 40, fontVariantNumeric: 'tabular-nums', metricsProvider: provider }); } catch (e) { expectedError = e; }
    try { optimized.layoutText({ text: 'ABXCYZ 中文', maxWidth: 40, fontVariantNumeric: 'tabular-nums', metricsProvider: provider }); } catch (e) { actualError = e; }
    assert.equal(actualError === null, expectedError === null);
    if (expectedError) {
      assert.equal(actualError.name, expectedError.name);
      assert.equal(actualError.message, expectedError.message);
      assert.equal(actualError.code, expectedError.code);
    }
  }
});
