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
const BASELINE_REF = 'dc3ad8cec5969d6733d192ba4cdb0a5af5bbc9e4:src/air-font/text-layout.mjs';

function loadBaseline() {
  let source;
  try {
    source = execFileSync('git', ['show', BASELINE_REF], {
      cwd: REPO_ROOT,
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).toString('utf8');
  } catch {
    return null;
  }
  const contractUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-contracts/style-contract.mjs')).href;
  const graphemeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/grapheme-break.mjs')).href;
  const rewritten = source
    .replace(/from\s+'\.\.\/air-contracts\/style-contract\.mjs'/g, `from '${contractUrl}'`)
    .replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm968-textlayout-'));
  const file = path.join(dir, 'text-layout-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineLoad = loadBaseline();

async function loadBaselineModule(t) {
  if (!baselineLoad) {
    t.skip('baseline git ref not available in this checkout; baseline parity skipped');
    return null;
  }
  return import(pathToFileURL(baselineLoad.file).href);
}

test.after(() => {
  if (baselineLoad) fs.rmSync(baselineLoad.dir, { recursive: true, force: true });
});

function snapshot(value) {
  return JSON.parse(JSON.stringify(value, (_key, v) => {
    if (typeof v === 'number' && !Number.isFinite(v)) return `__num_${String(v)}__`;
    if (v === -0) return '__neg_zero__';
    return v;
  }));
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

function makeFakeProvider(kind, log, hooks = {}) {
  const isCjk = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
  const fontOf = (cp) => (cp === 0x00e9 || cp === 0x03b1 ? 'LAT2' : (isCjk(cp) || cp >= 0x1f000 ? 'CJK' : 'LAT'));
  const rawAdv = (cp) => {
    if (hooks.nanCp === cp) return Number.NaN;
    if (cp === 0x20) return 4.25;
    if (cp === 0x09) return 17.5;
    if (cp === 0x2d) return 5.5;
    if (cp === 0x00ad) return 3.25;
    if (isCjk(cp)) return 16;
    if (cp >= 0x1f300) return 18.4;
    if (cp === 0x00a0) return 4.25;
    if (cp >= 0x30 && cp <= 0x39) return 7 + (cp - 0x30) * 0.125;
    return 8.3 + (cp % 5) * 0.37;
  };
  const rawKern = (a, b) => {
    if (a === 0x41 && b === 0x56) return -1.5;
    if (a === 0x54 && b === 0x6f) return -0.75;
    if (isCjk(a) && isCjk(b)) return -0.4;
    return 0;
  };
  const metrics = hooks.fontUnits
    ? { ascent: 820, descent: -210, lineGap: 30, unitsPerEm: 1000 }
    : { ascent: 12.8, descent: 3.4, lineGap: 0.6 };

  const provider = {
    getMetrics(face) {
      log.push(['metrics', face && face.sizePx]);
      return metrics;
    },
  };
  if (kind === 'solo') {
    provider.getAdvance = function (cp) {
      log.push(['advance', cp]);
      return rawAdv(cp);
    };
    if (!hooks.noKern) {
      provider.getKern = function (a, b) {
        log.push(['kern', a, b]);
        return rawKern(a, b);
      };
    }
  } else if (kind === 'fontId') {
    provider.getAdvance = function (face, cp) {
      log.push(['advance', face && face.sizePx, cp]);
      return rawAdv(cp);
    };
    provider.getFontId = function (face, cp) {
      log.push(['fontId', cp]);
      return fontOf(cp);
    };
    provider.getKern = function (face, a, b) {
      log.push(['kern', a, b]);
      return rawKern(a, b);
    };
  } else if (kind === 'resolve') {
    provider.getAdvance = function (face, cp) {
      log.push(['advance', face && face.sizePx, cp]);
      return rawAdv(cp);
    };
    provider.resolveForCodePoint = function (face, cp) {
      log.push(['resolve', cp]);
      return { codePoint: cp, face: fontOf(cp), fontId: fontOf(cp), covered: true };
    };
    provider.getKern = function (face, a, b) {
      log.push(['kern', a, b]);
      return rawKern(a, b);
    };
  } else if (kind === 'advFor') {
    provider.getAdvance = function (face, cp) {
      log.push(['advance', face && face.sizePx, cp]);
      return rawAdv(cp);
    };
    provider.getAdvanceForCodePoint = function (face, cp) {
      log.push(['advanceFor', cp]);
      return hooks.bareAdvanceObject ? { advance: rawAdv(cp) } : { advance: rawAdv(cp), fontId: fontOf(cp) };
    };
    provider.getKern = function (face, a, b) {
      log.push(['kern', a, b]);
      return rawKern(a, b);
    };
  } else if (kind === 'kernProp') {
    provider.getAdvance = function (face, cp) {
      log.push(['advance', face && face.sizePx, cp]);
      return { advance: rawAdv(cp) };
    };
    provider.kern = function (a, b) {
      log.push(['kernProp', a, b]);
      return rawKern(a, b);
    };
  } else if (kind === 'restArgs') {
    provider.getAdvance = function (...args) {
      const cp = args.length === 1 ? args[0] : args[1];
      log.push(['advance', cp]);
      return rawAdv(cp);
    };
  } else {
    provider.getAdvance = function (face, cp) {
      log.push(['advance', face && face.sizePx, cp]);
      return rawAdv(cp);
    };
    if (!hooks.noKern) {
      provider.getKern = function (face, a, b) {
        log.push(['kern', a, b]);
        return rawKern(a, b);
      };
    }
  }
  return provider;
}

const WHITESPACE_MODES = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
const ALIGN_MODES = ['left', 'center', 'right', 'justify', 'start', 'end'];

const CORPUS_TEXTS = [
  '',
  ' ',
  '   ',
  '   \t\t  ',
  '\t\r\n\v\f\u0085  a\r\nb\rc\nd\t e  ',
  '\r\r\n\n  \n\n',
  'plain ASCII words without any whitespace rewrite needed at all',
  '中文 English 混排： （开括号） 」引号『双引』 — 破折号—连— 2026/01/02 https://example.com/a-b',
  'AVATAR ToWa Rd office AV A\nV 123 45.67 89.01',
  'soft\u00adhy\u00adphen\u00adation and shy-end\u00ad word',
  'NBSP\u00a0here\u00a0and ideographic\u3000space and WJ\u2060join and ZWSP\u200bafter',
  'e\u0301a\u0301b\u0301 👩\u200d💻 \u{1F1FA}\u{1F1F8}\u{1F1E8}\u{1F1E6} ✈\uFE0F \uD83D\uDC4D\uD83C\uDFFD',
  '世 ！ ) 、 。 ， ？ ！ （ （ 開 」',
  'tab\there\t世界\t!\t\nsecond\tline\t\tend\t',
  'x'.repeat(600) + '  ' + 'y\t'.repeat(400),
  ' \r\n '.repeat(200),
  '\uD800 lone surrogate \uDC00 and \uD800',
  '（a）（b）「c」（）【d】 （「『',
];

function makeOptions(caseOpts, provider) {
  const opts = {
    text: caseOpts.text,
    font: {
      family: caseOpts.family || 'M968-Fake',
      sizePx: caseOpts.fontSize === undefined ? 16 : caseOpts.fontSize,
      weight: caseOpts.weight || 400,
      style: 'normal',
    },
    metricsProvider: provider,
  };
  for (const key of [
    'whiteSpace', 'textAlign', 'maxWidth', 'width', 'lineHeight', 'lineHeightPx',
    'letterSpacing', 'wordSpacing', 'tabSize', 'textTransform', 'fontVariantNumeric',
    'includeKerning', 'kerning', 'locale', 'direction',
  ]) {
    if (caseOpts[key] !== undefined) opts[key] = caseOpts[key];
  }
  return opts;
}

test('M968: export surface matches pinned pre-optimization baseline', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  assert.deepStrictEqual(Object.keys(optimized).sort(), Object.keys(base).sort());
});

test('M968: all five CSS white-space modes, whitespace torture corpus and provider kinds deep-equal baseline', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  const providerKinds = ['basic', 'solo', 'fontId', 'resolve', 'advFor', 'kernProp', 'restArgs'];
  let checked = 0;
  for (let mi = 0; mi < WHITESPACE_MODES.length; mi += 1) {
    const whiteSpace = WHITESPACE_MODES[mi];
    for (let ti = 0; ti < CORPUS_TEXTS.length; ti += 1) {
      const text = CORPUS_TEXTS[ti];
      const widths = [undefined, 36, 96, 180];
      for (let wi = 0; wi < widths.length; wi += 1) {
        const maxWidth = widths[wi];
        const pk = providerKinds[(ti + wi + mi) % providerKinds.length];
        const align = ALIGN_MODES[(ti + wi) % ALIGN_MODES.length];
        const opts = {
          text,
          whiteSpace,
          maxWidth,
          textAlign: align,
          letterSpacing: (ti % 3) * 0.4 - 0.2,
          wordSpacing: (wi % 2) * 1.5,
          lineHeightPx: 19.5,
          fontSize: 16,
        };
        if (whiteSpace === 'pre' || whiteSpace === 'pre-wrap') {
          opts.tabSize = wi === 0 ? undefined : (wi === 1 ? 0 : wi === 2 ? 12 : 20);
        }

        optimized.clearTextLayoutMemoCaches();
        base.clearTextLayoutMemoCaches();
        const optLog = [];
        const baseLog = [];
        const optProv = makeFakeProvider(pk, optLog, { fontUnits: pk === 'basic' && wi === 3 });
        const baseProv = makeFakeProvider(pk, baseLog, { fontUnits: pk === 'basic' && wi === 3 });

        const expected = base.layoutText(makeOptions(opts, baseProv));
        const actual = optimized.layoutText(makeOptions(opts, optProv));
        assert.deepStrictEqual(snapshot(actual), snapshot(expected), `layout case ws=${whiteSpace} text=${JSON.stringify(text.slice(0, 40))} maxWidth=${maxWidth} pk=${pk}`);
        assert.deepStrictEqual(optLog, baseLog, `provider call sequence case ws=${whiteSpace} ti=${ti} wi=${wi} pk=${pk}`);

        const againActual = optimized.layoutText(makeOptions(opts, optProv));
        const againExpected = base.layoutText(makeOptions(opts, baseProv));
        assert.deepStrictEqual(snapshot(againActual), snapshot(againExpected), 'memo-hit repeat stays identical');
        assert.deepStrictEqual(optLog, baseLog, 'provider calls on memo-hit repeat stay identical');

        const boExpected = base.breakOpportunities(text, { whiteSpace });
        const boActual = optimized.breakOpportunities(text, { whiteSpace });
        assert.deepStrictEqual(snapshot(boActual), snapshot(boExpected), 'breakOpportunities parity');
        assert.deepStrictEqual(
          optimized.getTextLayoutMemoCacheStats(),
          base.getTextLayoutMemoCacheStats(),
          'memo stats match baseline after identical workload',
        );
        checked += 1;
      }
    }
  }
  assert.ok(checked >= 360);
});

test('M968: seeded randomized fuzz across modes, metrics providers, tabSize, tnum and kinsoku', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  const rand = makePrng(0x9682027);
  const alphabet = [
    'a', 'V', 'T', 'o', ' ', '  ', '   ', '\t', '\n', '\r', '\r\n', '\u000b', '\u000c', '\u0085',
    '\u00a0', '\u3000', '\u200b', '\u2060', '\ufeff', '中', '文', '字', '（', '）', '「', '」', '《', '》',
    '，', '。', '！', '？', '、', '！', '-', '\u00ad', '/', '—', '1', '2', '3', '0', 'A', 'V', '\u0301',
    '\u{1F469}', '\u200d', '\u{1F4BB}', '\u{1F1FA}', '\u{1F1F8}', 'e', 'x', '\u2028', '\u2029',
  ];
  const pks = ['basic', 'solo', 'fontId', 'resolve', 'advFor', 'kernProp', 'restArgs'];
  for (let iter = 0; iter < 420; iter += 1) {
    const len = 1 + Math.floor(rand() * 70);
    let text = '';
    for (let k = 0; k < len; k += 1) {
      text += alphabet[Math.floor(rand() * alphabet.length)];
    }
    const whiteSpace = WHITESPACE_MODES[Math.floor(rand() * WHITESPACE_MODES.length)];
    const pk = pks[Math.floor(rand() * pks.length)];
    const opts = {
      text,
      whiteSpace,
      maxWidth: [undefined, 18, 33.3, 60, 120][Math.floor(rand() * 5)],
      width: rand() < 0.2 ? 140 : undefined,
      textAlign: ALIGN_MODES[Math.floor(rand() * ALIGN_MODES.length)],
      letterSpacing: [0, 0.5, -0.25, 2][Math.floor(rand() * 4)],
      wordSpacing: [0, 1, 3][Math.floor(rand() * 3)],
      tabSize: rand() < 0.7 ? [0, 4, 8, 16, 32][Math.floor(rand() * 5)] : undefined,
      fontVariantNumeric: rand() < 0.25 ? 'tabular-nums' : undefined,
      textTransform: ['none', 'uppercase', 'lowercase', 'capitalize'][Math.floor(rand() * 4)],
      includeKerning: rand() < 0.85,
      lineHeightPx: 18,
    };
    const fontUnits = rand() < 0.2;
    const bareAdvanceObject = rand() < 0.5;

    optimized.clearTextLayoutMemoCaches();
    base.clearTextLayoutMemoCaches();
    const optLog = [];
    const baseLog = [];
    const hooks = { fontUnits, bareAdvanceObject };
    const optProv = makeFakeProvider(pk, optLog, hooks);
    const baseProv = makeFakeProvider(pk, baseLog, hooks);

    let expected;
    let actual;
    let expectedErr = null;
    let actualErr = null;
    try {
      expected = base.layoutText(makeOptions(opts, baseProv));
    } catch (e) {
      expectedErr = e;
    }
    try {
      actual = optimized.layoutText(makeOptions(opts, optProv));
    } catch (e) {
      actualErr = e;
    }
    assert.equal(Boolean(actualErr), Boolean(expectedErr), `fuzz throw parity iter=${iter} opts=${JSON.stringify(opts)}`);
    if (expectedErr) {
      assert.equal(actualErr.name, expectedErr.name);
      assert.equal(actualErr.message, expectedErr.message);
      assert.equal(actualErr.code, expectedErr.code);
      assert.deepStrictEqual(snapshot(actualErr.details || {}), snapshot(expectedErr.details || {}));
    } else {
      assert.deepStrictEqual(snapshot(actual), snapshot(expected), `fuzz iter=${iter} opts=${JSON.stringify(opts)}`);
    }
    assert.deepStrictEqual(optLog, baseLog, `fuzz provider log iter=${iter}`);
  }
});

test('M968: error contracts (non-finite advance, missing metrics, missing provider) match baseline', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  const cases = [
    { text: 'bad\u0001char', whiteSpace: 'pre' },
    { text: 'clean ascii', whiteSpace: 'normal' },
  ];
  for (const opts of cases) {
    const optLog = [];
    const baseLog = [];
    const optProv = makeFakeProvider('basic', optLog, { nanCp: 0x62 });
    const baseProv = makeFakeProvider('basic', baseLog, { nanCp: 0x62 });
    let expectedErr = null;
    let actualErr = null;
    try {
      base.layoutText(makeOptions(opts, baseProv));
    } catch (e) {
      expectedErr = e;
    }
    try {
      optimized.layoutText(makeOptions(opts, optProv));
    } catch (e) {
      actualErr = e;
    }
    assert.equal(Boolean(actualErr), Boolean(expectedErr));
    if (expectedErr) {
      assert.equal(actualErr.name, expectedErr.name);
      assert.equal(actualErr.message, expectedErr.message);
      assert.equal(actualErr.code, expectedErr.code);
      assert.deepStrictEqual(snapshot(actualErr.details || {}), snapshot(expectedErr.details || {}));
    }
    assert.deepStrictEqual(optLog, baseLog);
  }

  for (const provider of [
    { getMetrics() { return { ascent: 12, descent: 4 }; } },
    { getAdvance() { return 10; } },
    { getAdvance() { return 10; }, getMetrics() { return { ascent: NaN, descent: 4 }; } },
    { getAdvance() { return 10; }, getMetrics() { return { ascent: 12 }; } },
    null,
  ]) {
    const run = (mod) => {
      try {
        mod.layoutText({ text: 'abc', metricsProvider: provider });
        return { ok: true };
      } catch (e) {
        return { ok: false, name: e.name, message: e.message, code: e.code };
      }
    };
    assert.deepStrictEqual(run(optimized), run(base));
  }
});

test('M968: segmentFallbackRuns direct parity across grapheme boundaries and fontId transitions', async (t) => {
  const base = await loadBaselineModule(t);
  if (!base) return;
  for (const text of CORPUS_TEXTS) {
    for (const shift of [0, 1, 0x300]) {
      const resolver = (cp) => {
        if (cp === 0x20 || cp === 0x09) return null;
        return cp % 7 === 0 ? 'F1' : ((cp + shift) % 3 === 0 ? null : `F${(cp + shift) % 3}`);
      };
      assert.deepStrictEqual(
        snapshot(optimized.segmentFallbackRuns(text, resolver)),
        snapshot(base.segmentFallbackRuns(text, resolver)),
        `segmentFallbackRuns text=${JSON.stringify(text.slice(0, 30))} shift=${shift}`,
      );
    }
  }
});
