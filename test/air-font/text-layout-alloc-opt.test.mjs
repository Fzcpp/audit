// M1122 TEXTLAYOUTALLOPT: text-layout.mjs per-run temporary allocation cuts
// (typed measurement columns instead of per-item objects, once-per-run slice
// instead of per-cluster slice+concat in fallback runs, allocation-free scalar
// cluster boundaries). Differential parity against fixed 40-char BASE_SHA oracle.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-font/text-layout.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_SHA = 'f98f9faaea7796c71427c732f2038ecb8eb28534';
const BASELINE_SOURCE_SHA256 = 'ea25282494129b8b9f807db19753c3773a723e8185c091dbb50608d2e143eecc';
const BASELINE_REF = `${BASELINE_SHA}:src/air-font/text-layout.mjs`;

function materializeModule(source, tag, extraRewrite) {
  const contractUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-contracts/style-contract.mjs')).href;
  const graphemeUrl = pathToFileURL(path.join(REPO_ROOT, 'src/air-font/grapheme-break.mjs')).href;
  let rewritten = source
    .replace(/from\s+'\.\.\/air-contracts\/style-contract\.mjs'/g, `from '${contractUrl}'`)
    .replace(/from\s+'\.\/grapheme-break\.mjs'/g, `from '${graphemeUrl}'`);
  if (extraRewrite) rewritten = extraRewrite(rewritten);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `m1122-${tag}-`));
  const file = path.join(dir, 'text-layout.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineRaw = execFileSync('git', ['show', BASELINE_REF], {
  cwd: REPO_ROOT,
  maxBuffer: 64 * 1024 * 1024,
  stdio: ['ignore', 'pipe', 'pipe'],
}).toString('utf8');

const currentRaw = fs.readFileSync(path.join(REPO_ROOT, 'src/air-font/text-layout.mjs'), 'utf8');

const baselineLoad = materializeModule(baselineRaw, 'base');
const baselinePromise = import(pathToFileURL(baselineLoad.file).href);

// Instrumented copies count per-item object stores in buildItems and string slices
// in fallback-run segmentation without changing any semantics.
function injectAllocationCounters(source) {
  let out = source.replace(
    'const items = new Array(n);',
    'const items = new Proxy(new Array(n), { set(t, k, v) { if (typeof k === "string" && k !== "" && !Number.isNaN(Number(k))) globalThis.__M1122_ITEM_OBJS__ += 1; t[k] = v; return true; } });',
  );
  out = out.replaceAll('text.slice(clusterStart, end)', '__m1122CountSlice(text, clusterStart, end)');
  out = out.replaceAll('text.slice(runs[r].start, runs[r].end)', '__m1122CountSlice(text, runs[r].start, runs[r].end)');
  const helper = 'function __m1122CountSlice(s, a, b) { globalThis.__M1122_SLICES__ += 1; return s.slice(a, b); }\n';
  out = helper + out;
  return out;
}

const instBaseLoad = materializeModule(baselineRaw, 'inst-base', injectAllocationCounters);
const instOptLoad = materializeModule(currentRaw, 'inst-opt', injectAllocationCounters);
const instBasePromise = import(pathToFileURL(instBaseLoad.file).href);
const instOptPromise = import(pathToFileURL(instOptLoad.file).href);

test.after(() => {
  for (const d of [baselineLoad.dir, instBaseLoad.dir, instOptLoad.dir]) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function assertExactShape(actual, expected, label = 'layout') {
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual`);
  assert.deepStrictEqual(Object.keys(actual), Object.keys(expected), `${label}: root keys`);
  assert.deepStrictEqual(Object.getOwnPropertyNames(actual), Object.getOwnPropertyNames(expected), `${label}: root own names`);
  if (!expected || typeof expected !== 'object') return;
  if (Array.isArray(expected.lines)) {
    assert.deepStrictEqual(Object.getOwnPropertyNames(actual.lines), Object.getOwnPropertyNames(expected.lines), `${label}: lines props`);
    for (let i = 0; i < expected.lines.length; i += 1) {
      const al = actual.lines[i];
      const el = expected.lines[i];
      assert.deepStrictEqual(Object.keys(al), Object.keys(el), `${label}: line ${i} keys`);
      for (let g = 0; g < el.glyphs.length; g += 1) {
        const ag = al.glyphs[g];
        const eg = el.glyphs[g];
        assert.deepStrictEqual(Object.keys(ag), Object.keys(eg), `${label}: glyph ${i}:${g} keys`);
        assert.equal(
          Object.getOwnPropertyDescriptor(ag, 'hidden')?.enumerable ?? false,
          Object.getOwnPropertyDescriptor(eg, 'hidden')?.enumerable ?? false,
          `${label}: glyph ${i}:${g} hidden enumerable`,
        );
        assert.ok(Object.is(ag.advancePx, eg.advancePx), `${label}: glyph ${i}:${g} advancePx bits`);
        assert.ok(Object.is(ag.x, eg.x), `${label}: glyph ${i}:${g} x bits`);
      }
    }
  }
  if (Array.isArray(expected.runs)) {
    assert.deepStrictEqual(Object.getOwnPropertyNames(actual.runs), Object.getOwnPropertyNames(expected.runs), `${label}: runs props`);
    for (let r = 0; r < expected.runs.length; r += 1) {
      assert.deepStrictEqual(Object.keys(actual.runs[r]), Object.keys(expected.runs[r]), `${label}: run ${r} keys`);
    }
  }
}

const isCjk = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);

function makeSyntheticProvider(kind = 'face', log = [], scale = 1) {
  const fontOf = (cp) => (isCjk(cp) || cp >= 0x1f000 ? 'CJK' : (cp === 0xe9 || cp === 0x3b1 ? 'LAT2' : 'LAT'));
  const adv = (cp) => {
    const base = cp === 0x20 ? 4.375
      : cp === 0x09 ? 19.25
        : cp === 0x2d ? 5.5
          : cp === 0xad ? 3.125
            : isCjk(cp) ? 16.125
              : cp >= 0x1f000 ? 18.4
                : cp >= 0x30 && cp <= 0x39 ? 7.1 + (cp - 0x30) * 0.1875
                  : 8.125 + (cp % 7) * 0.3125;
    return base * scale;
  };
  const kern = (a, b) => {
    if (a === 0x41 && b === 0x56) return -1.75;
    if (a === 0x54 && b === 0x6f) return -0.625;
    if (isCjk(a) && isCjk(b)) return -0.45;
    return 0;
  };
  const p = {
    getMetrics(face) {
      log.push(['m', face && face.sizePx, face && face.weight]);
      return { ascent: 12.8 * scale, descent: 3.4 * scale, lineGap: 0.6 * scale };
    },
    getAdvance(face, cp) {
      log.push(['a', cp, face && face.sizePx]);
      return adv(cp);
    },
    getKern(face, a, b) {
      log.push(['k', a, b]);
      return kern(a, b);
    },
  };
  if (kind === 'solo') {
    p.getAdvance = function (cp) { log.push(['as', cp]); return adv(cp); };
    p.getKern = function (a, b) { log.push(['ks', a, b]); return kern(a, b); };
  } else if (kind === 'fontId') {
    p.getFontId = function (face, cp) { log.push(['f', cp]); return fontOf(cp); };
  } else if (kind === 'resolve') {
    p.resolveForCodePoint = function (face, cp) { log.push(['r', cp]); return { fontId: fontOf(cp) }; };
  } else if (kind === 'advanceFor') {
    p.getAdvanceForCodePoint = function (face, cp) { log.push(['af', cp]); return { advance: adv(cp), fontId: fontOf(cp) }; };
  } else if (kind === 'kernProp') {
    delete p.getKern;
    p.kern = (a, b) => { log.push(['kp', a, b]); return kern(a, b); };
    p.getFontId = (face, cp) => fontOf(cp);
  }
  return p;
}

const TEXTS = [
  '',
  ' ',
  '   \n  ',
  '\n',
  '\r\n',
  'hello world',
  'The quick brown fox jumps over the lazy dog 1234567890 AVATAR ToWa',
  '中文排版与禁则处理测试：（开括号）「引号」【方头】，。！？、；：半角､･小假名ぁっゃ',
  '中英混排 Hello 世界 — 破折号—连字 -123 2024-01-15 http://example.com/path a/b/c 100%done',
  'emoji 👨‍👩‍👧‍👦 🚀🇨🇳🇺🇸 e\u0301 A\u200B\u0301 \uFE0F ✈️ \u{1D11E} \u{20000} lone \ud800 end \udc00',
  'soft\u00ADhyphen\u00ADwrap\u00ADacross\u00ADlines\u00ADend 连字符\u00AD测试',
  'tabs\tand\tstops\t123\tX\t\nnext\tline\tend',
  'NBSP\u00A0keep WJ\u2060join \u2011nonbreak ZWSP\u200Bafter WJ\uFEFFhere \u1806Mongolian',
  '0123456789 9876543210 １２３ ４５ tabular 42',
  '（ 字 （ 字 「 』 世 ！ ) （（（开括号簇紧急断点测试',
  '漢字かなカナ・ー々ゝゞヽヾぁぃぅぇぉっゃゅょゎｱｲｳｴｵｶﾞｯｬｰ',
];

function buildCases() {
  const wsModes = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
  const aligns = ['left', 'center', 'right', 'justify'];
  const widths = [0, 1, 16, 28.5, 48, 75, 130, 260, Infinity];
  const cases = [];
  for (let i = 0; i < TEXTS.length; i += 1) {
    for (let j = 0; j < 6; j += 1) {
      cases.push({
        text: TEXTS[i],
        whiteSpace: wsModes[(i + j) % wsModes.length],
        textAlign: aligns[(i * 3 + j) % aligns.length],
        maxWidth: widths[(i + j * 2) % widths.length],
        letterSpacing: [0, 0.37, -0.35, 1.25][(i + j) % 4],
        wordSpacing: [0, 1.5, -0.75][(i * 2 + j) % 3],
        lineHeightPx: 17 + ((i + j) % 5) * 0.3,
        lineHeight: (i + j) % 3 === 0 ? 1.35 : undefined,
        tabSize: [0, 4, 16, 8][j % 4],
        fontSizePx: [12, 16, 21.5, 32][j % 4],
        weight: [400, 700, 'bold', 'normal'][j % 4],
        fontVariantNumeric: j % 3 === 0 ? 'tabular-nums' : undefined,
        fontFeatureSettings: j === 4 ? '"tnum" 1' : undefined,
        textTransform: ['none', 'uppercase', 'lowercase', 'capitalize'][j % 4],
        fontKerning: j === 5 ? 'none' : undefined,
        width: j === 2 ? 200 : undefined,
      });
    }
  }
  // Long strings exceeding LAYOUT_WRAP_MEMO_MAX_TEXT_LENGTH (4096) force fresh
  // computeLayoutWrapCore runs on every call (never short-circuited by wrap memo).
  cases.push({
    text: '长文本 Long mixed text with words 12345 and emoji 🚀🎉 plus（括号）和标点。\n第二段 pre wrap\t制表符 '.repeat(90),
    whiteSpace: 'normal',
    maxWidth: 173.3,
    fontSizePx: 15.5,
    letterSpacing: 0.23,
    wordSpacing: 0.7,
    textAlign: 'justify',
    fontVariantNumeric: 'tabular-nums',
  });
  cases.push({
    text: 'PREWRAP\t长串与 spaces   保留 '.repeat(260),
    whiteSpace: 'pre-wrap',
    maxWidth: 210.75,
    tabSize: 12,
    textAlign: 'justify',
  });
  return cases;
}

function toOptions(c, provider) {
  const font = { family: 'SynthM1122', sizePx: c.fontSizePx ?? 16, weight: c.weight ?? 400 };
  if (c.fontVariantNumeric !== undefined) font.fontVariantNumeric = c.fontVariantNumeric;
  if (c.fontFeatureSettings !== undefined) font.fontFeatureSettings = c.fontFeatureSettings;
  if (c.fontKerning !== undefined) font.fontKerning = c.fontKerning;
  const opts = {
    text: c.text,
    font,
    metricsProvider: provider,
    whiteSpace: c.whiteSpace ?? 'normal',
    maxWidth: c.maxWidth ?? Infinity,
    letterSpacing: c.letterSpacing ?? 0,
    wordSpacing: c.wordSpacing ?? 0,
    textAlign: c.textAlign ?? 'left',
    textTransform: c.textTransform ?? 'none',
    tabSize: c.tabSize ?? 8,
  };
  if (c.lineHeightPx !== undefined) opts.lineHeightPx = c.lineHeightPx;
  if (c.lineHeight !== undefined) opts.lineHeight = c.lineHeight;
  if (c.width !== undefined) opts.width = c.width;
  return opts;
}

test('M1122 integrity: fixed 40-hex BASE_SHA, baseline sha256, pure ESM LF, export names & arity unchanged', async () => {
  const base = await baselinePromise;
  assert.match(BASELINE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(createHash('sha256').update(baselineRaw, 'utf8').digest('hex'), BASELINE_SOURCE_SHA256);
  assert.equal(currentRaw.includes('\r'), false, 'LF line endings only');
  assert.equal(/from\s+['"]node:/.test(currentRaw) || /import\s*\(\s*['"]node:/.test(currentRaw), false, 'no node: imports');
  assert.deepStrictEqual(Object.keys(optimized).sort(), Object.keys(base).sort(), 'export names unchanged');
  for (const k of Object.keys(base)) {
    if (typeof base[k] === 'function') {
      assert.equal(optimized[k].length, base[k].length, `${k}.length unchanged`);
    }
  }
  assert.equal(typeof optimized.layoutText, 'function');
});

test('M1122 layoutText parity across synthetic providers, sizes, weights, wraps and long texts', async () => {
  const base = await baselinePromise;
  const cases = buildCases();
  const kinds = ['face', 'solo', 'fontId', 'resolve', 'advanceFor', 'kernProp'];
  for (const kind of kinds) {
    optimized.clearTextLayoutMemoCaches();
    base.clearTextLayoutMemoCaches();
    const optLog = [];
    const baseLog = [];
    const optProvider = makeSyntheticProvider(kind, optLog);
    const baseProvider = makeSyntheticProvider(kind, baseLog);
    for (let i = 0; i < cases.length; i += 1) {
      const expected = base.layoutText(toOptions(cases[i], baseProvider));
      const actual = optimized.layoutText(toOptions(cases[i], optProvider));
      assertExactShape(actual, expected, `kind=${kind} case=${i}`);
      // Memo-hit repeat must stay exact (call both so provider logs stay aligned).
      const baseRepeat = base.layoutText(toOptions(cases[i], baseProvider));
      const repeat = optimized.layoutText(toOptions(cases[i], optProvider));
      assertExactShape(repeat, baseRepeat, `kind=${kind} repeat case=${i}`);
    }
    assert.deepStrictEqual(optLog, baseLog, `provider call sequence parity kind=${kind}`);
    assert.deepStrictEqual(optimized.getTextLayoutMemoCacheStats(), base.getTextLayoutMemoCacheStats(), `memo stats parity kind=${kind}`);
  }
});

test('M1122 segmentFallbackRuns, breakOpportunities, clusterBoundaries, measureTextRun and error parity', async () => {
  const base = await baselinePromise;
  const segInputs = ['', 'a\u0301最𐀀', '✈\uFE0F! 👩‍💻a 🇨🇳🇺🇸 x', 'a'.repeat(3000) + '中'.repeat(3000), '\ud800x\udc00'];
  for (const text of segInputs) {
    for (const mod of [base, optimized]) mod.clearTextLayoutMemoCaches();
    const rBase = base.segmentFallbackRuns(text, (cp) => (cp % 3 === 0 ? 'A' : cp % 3 === 1 ? 'B' : null));
    const rOpt = optimized.segmentFallbackRuns(text, (cp) => (cp % 3 === 0 ? 'A' : cp % 3 === 1 ? 'B' : null));
    assert.deepStrictEqual(rOpt, rBase, `segmentFallbackRuns ${text.slice(0, 12)}`);
    assert.deepStrictEqual(rOpt.map((r) => r.text).join(''), text);
  }
  for (const [args] of [
    [[42, () => 'X']],
    [['abc', null]],
  ]) {
    let eb = null;
    let eo = null;
    try { base.segmentFallbackRuns(...args); } catch (e) { eb = e; }
    try { optimized.segmentFallbackRuns(...args); } catch (e) { eo = e; }
    assert.equal(eb && eb.constructor, eo && eo.constructor);
    assert.equal(eb && eb.message, eo && eo.message);
  }
  for (const text of ['', '😀😀', 'A\u0301B', '👨‍👩‍👧x', '\ud800a', '中文日本', 'a\u200bb', 'x'.repeat(5000) + '中']) {
    for (const whiteSpace of ['normal', 'pre-wrap']) {
      assert.deepStrictEqual(optimized.breakOpportunities(text, { whiteSpace }), base.breakOpportunities(text, { whiteSpace }));
    }
    assert.deepStrictEqual(optimized.clusterBoundaries(text), base.clusterBoundaries(text), `clusterBoundaries ${text.slice(0, 10)}`);
  }

  for (const kind of ['face', 'fontId', 'advanceFor']) {
    const cases = [
      { text: 'AV ToWa 0123 中文 e\u0301 🚀', fontSizePx: 16, whiteSpace: 'normal', letterSpacing: 0.4, wordSpacing: 1.2 },
      { text: 'pre\t0123\t字', fontSizePx: 18, whiteSpace: 'pre', tabSize: 4 },
      { text: '0123456789 42', fontSizePx: 14, tabularNumeric: true, whiteSpace: 'pre-wrap' },
    ];
    for (const c of cases) {
      optimized.clearTextLayoutMemoCaches();
      base.clearTextLayoutMemoCaches();
      const o = { ...c, font: { family: 'F', sizePx: c.fontSizePx }, metricsProvider: makeSyntheticProvider(kind) };
      const b = { ...c, font: { family: 'F', sizePx: c.fontSizePx }, metricsProvider: makeSyntheticProvider(kind) };
      assert.deepStrictEqual(optimized.measureTextRun(o), base.measureTextRun(b), `measureTextRun ${kind} ${c.text}`);
    }
  }

  const errorProviders = [
    undefined,
    { getAdvance() { return 10; } },
    { getAdvance() { return NaN; }, getMetrics() { return { ascent: 12, descent: 4 }; } },
    { getAdvance() { return 10; }, getMetrics() { return { ascent: NaN, descent: 4 }; } },
    { getAdvance() { return 10; }, getMetrics() { return { ascent: 12, descent: 4 }; }, getFontId() { return undefined; } },
  ];
  for (const ep of errorProviders) {
    let eb = null;
    let eo = null;
    try { base.layoutText({ text: 'AbC中', metricsProvider: ep }); } catch (e) { eb = e; }
    try { optimized.layoutText({ text: 'AbC中', metricsProvider: ep }); } catch (e) { eo = e; }
    assert.equal(eb === null, eo === null);
    if (eb) {
      assert.equal(eo.name, eb.name);
      assert.equal(eo.code, eb.code);
      assert.equal(eo.message, eb.message);
    }
  }
});

test('M1122 returned line/run/glyph arrays and objects are independent across calls (memo hit and miss)', async () => {
  const base = await baselinePromise;
  const provider = makeSyntheticProvider('fontId');
  const opts = () => ({
    text: 'Alpha 中文 Beta 🚀🚀 Gamma delta epsilon 0123456789',
    font: { family: 'Indep', sizePx: 16 },
    maxWidth: 74,
    metricsProvider: provider,
  });
  optimized.clearTextLayoutMemoCaches();
  base.clearTextLayoutMemoCaches();
  const first = optimized.layoutText(opts());
  const second = optimized.layoutText(opts());
  const freshExpected = base.layoutText(opts());
  assertExactShape(first, freshExpected, 'independence baseline first');
  assertExactShape(second, freshExpected, 'independence baseline second (memo hit)');

  assert.notStrictEqual(first, second);
  assert.notStrictEqual(first.lines, second.lines);
  assert.notStrictEqual(first.rect, second.rect);
  assert.notStrictEqual(first.runs, second.runs);
  for (let i = 0; i < first.lines.length; i += 1) {
    assert.notStrictEqual(first.lines[i], second.lines[i]);
    assert.notStrictEqual(first.lines[i].glyphs, second.lines[i].glyphs);
    for (let g = 0; g < first.lines[i].glyphs.length; g += 1) {
      assert.notStrictEqual(first.lines[i].glyphs[g], second.lines[i].glyphs[g]);
    }
  }
  for (let r = 0; r < first.runs.length; r += 1) {
    assert.notStrictEqual(first.runs[r], second.runs[r]);
    assert.notStrictEqual(first.runs[r].codePoints, second.runs[r].codePoints);
  }
  first.lines[0].glyphs[0].advancePx = 99999;
  first.lines[0].glyphs[0].x = -1234;
  first.lines[0].text = 'POISONED';
  first.rect.width = -1;
  if (first.runs.length > 0) {
    first.runs[0].text = 'BROKEN';
    first.runs[0].fontId = 'WRONG';
    first.runs[0].codePoints.push(0);
  }
  assertExactShape(second, freshExpected, 'mutation of first must not affect second');
  assertExactShape(optimized.layoutText(opts()), freshExpected, 'mutation of first must not poison cache');
});

test('M1122 allocation teeth: instrumented counters prove fewer item objects and substring slices', async () => {
  const instBase = await instBasePromise;
  const instOpt = await instOptPromise;
  globalThis.__M1122_ITEM_OBJS__ = 0;
  globalThis.__M1122_SLICES__ = 0;
  try {
    const text = 'Run of mixed 中文 Latin words with spaces and emoji 🚀 end.'.repeat(12);
    instBase.clearTextLayoutMemoCaches();
    globalThis.__M1122_ITEM_OBJS__ = 0;
    globalThis.__M1122_SLICES__ = 0;
    const bOut = instBase.layoutText({
      text,
      font: { family: 'F', sizePx: 16 },
      whiteSpace: 'pre-wrap',
      maxWidth: 180,
      metricsProvider: makeSyntheticProvider('fontId'),
    });
    const bItems = globalThis.__M1122_ITEM_OBJS__;
    const bSlices = globalThis.__M1122_SLICES__;

    instOpt.clearTextLayoutMemoCaches();
    globalThis.__M1122_ITEM_OBJS__ = 0;
    globalThis.__M1122_SLICES__ = 0;
    const oOut = instOpt.layoutText({
      text,
      font: { family: 'F', sizePx: 16 },
      whiteSpace: 'pre-wrap',
      maxWidth: 180,
      metricsProvider: makeSyntheticProvider('fontId'),
    });
    const oItems = globalThis.__M1122_ITEM_OBJS__;
    const oSlices = globalThis.__M1122_SLICES__;

    assertExactShape(oOut, bOut, 'instrumented parity');
    assert.ok(bItems > 500, `baseline allocated ${bItems} per-item objects`);
    assert.equal(oItems, 0, `optimized allocated ${oItems} per-item objects, expected 0`);
    assert.ok(bSlices > 400, `baseline performed ${bSlices} per-cluster slices`);
    assert.ok(oSlices < bSlices / 4, `optimized slices ${oSlices} should be far below baseline ${bSlices}`);
    assert.ok(oSlices <= oOut.runs.length + 1, `optimized slices ${oSlices} bounded by run count ${oOut.runs.length}`);

    // Also check single-line nowrap path and no-fontId path allocate zero item objects.
    for (const [whiteSpace, provKind] of [['normal', 'face'], ['nowrap', 'face'], ['pre-wrap', 'face']]) {
      instOpt.clearTextLayoutMemoCaches();
      globalThis.__M1122_ITEM_OBJS__ = 0;
      instOpt.layoutText({
        text: 'Another fresh paragraph with enough characters to wrap into several lines nicely 1234567890',
        font: { family: 'F2', sizePx: 18 },
        whiteSpace,
        maxWidth: 90,
        metricsProvider: makeSyntheticProvider(provKind),
      });
      assert.equal(globalThis.__M1122_ITEM_OBJS__, 0, `zero item objects for ${whiteSpace}/${provKind}`);
    }
  } finally {
    delete globalThis.__M1122_ITEM_OBJS__;
    delete globalThis.__M1122_SLICES__;
  }
});

test('M1122 negative controls: mutations are caught by deepStrictEqual and allocation counters', async () => {
  const base = await baselinePromise;
  const opts = () => ({
    text: 'Negative control mixed 中文 text 123 AV',
    font: { family: 'Neg', sizePx: 16 },
    maxWidth: 60,
    letterSpacing: 0.37,
    metricsProvider: makeSyntheticProvider('fontId'),
  });
  optimized.clearTextLayoutMemoCaches();
  base.clearTextLayoutMemoCaches();
  const expected = base.layoutText(opts());
  const actual = optimized.layoutText(opts());
  assertExactShape(actual, expected, 'unmutated passes');

  const wrongAdvance = structuredClone(actual);
  wrongAdvance.lines[0].glyphs[0].advancePx += 0.01;
  assert.throws(() => assertExactShape(wrongAdvance, expected), /deepStrictEqual/, 'advance change caught');

  const wrongBreak = optimized.layoutText({ ...opts(), maxWidth: 40 });
  assert.throws(() => assertExactShape(wrongBreak, expected), /deepStrictEqual/, 'wrap break change caught');

  const sharedRuns = structuredClone(actual);
  if (actual.runs && actual.runs.length > 0) {
    const wrongRun = structuredClone(actual);
    wrongRun.runs[0].codePoints.push(0xdead);
    assert.throws(() => assertExactShape(wrongRun, expected), /deepStrictEqual/, 'run codePoints change caught');
    void sharedRuns;
  }

  // Non-enumerable shape mutation must also fail key/descriptor checks.
  const extraHidden = structuredClone(actual);
  Object.defineProperty(extraHidden, 'sneaky', { value: 1, enumerable: false });
  assert.throws(() => assertExactShape(extraHidden, expected), /keys|own names/, 'extra own property caught');
});

test('M1122 optional external system font shaper integration (skipped when fonts absent)', async (t) => {
  const segPath = 'C:/Windows/Fonts/segoeui.ttf';
  const cjkPath = 'C:/Windows/Fonts/msyh.ttc';
  if (!fs.existsSync(segPath) || !fs.existsSync(cjkPath)) {
    t.skip('system fonts not present');
    return;
  }
  const { createFontShaper } = await import('../../src/air-font/font-shaper.mjs');
  const wasmBytes = new Uint8Array(fs.readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url)));
  const shaper = createFontShaper({ wasmBytes });
  try {
    shaper.openFace(new Uint8Array(fs.readFileSync(segPath)), { fontSizePx: 16, family: 'Segoe UI' });
    const provider = shaper.toMetricsProvider();
    const opts = { text: 'Segoe UI AVATAR 123', font: { family: 'Segoe UI', sizePx: 16 }, maxWidth: 70, metricsProvider: provider };
    optimized.clearTextLayoutMemoCaches();
    const base = await baselinePromise;
    base.clearTextLayoutMemoCaches();
    const expected = base.layoutText(opts);
    const actual = optimized.layoutText(opts);
    assertExactShape(actual, expected, 'real Segoe UI provider');
    void cjkPath;
  } finally {
    shaper.dispose();
  }
});
