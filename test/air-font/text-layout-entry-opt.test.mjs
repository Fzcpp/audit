import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-font/text-layout.mjs';
import { readCommittedFontBytes } from '../air-layout/text-layout-v1-corpus.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = '59f966d4744a5747b04e895d41c37f916d8f128d';
const BASELINE_REF = `${BASELINE_COMMIT}:src/air-font/text-layout.mjs`;
const CORE_WASM_PATH = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1022-textlayout-'));
  const file = path.join(dir, 'text-layout-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineLoad = loadBaseline();
let baselinePromise = null;
function getBaseline() {
  if (!baselinePromise) baselinePromise = import(pathToFileURL(baselineLoad.file).href);
  return baselinePromise;
}

test.after(() => {
  fs.rmSync(baselineLoad.dir, { recursive: true, force: true });
});

function assertExactKeys(actual, expected, label) {
  assert.deepStrictEqual(Object.keys(actual), Object.keys(expected), `${label}: own enumerable keys/order`);
  assert.deepStrictEqual(Object.getOwnPropertyNames(actual), Object.getOwnPropertyNames(expected), `${label}: own property names/order`);
}

function assertExactLayoutEqual(actual, expected, label) {
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual`);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label}: JSON byte-identical`);
  assertExactKeys(actual, expected, label);
  const numericKeys = ['width', 'height', 'lineHeightPx', 'ascentPx', 'descentPx', 'glyphCount'];
  for (const k of numericKeys) {
    assert.strictEqual(actual[k], expected[k], `${label}: result.${k} ===`);
    assert.ok(Object.is(actual[k], expected[k]), `${label}: Object.is(result.${k})`);
  }
  assert.strictEqual(actual.lines.length, expected.lines.length, `${label}: line count`);
  for (let i = 0; i < actual.lines.length; i += 1) {
    const al = actual.lines[i];
    const el = expected.lines[i];
    assertExactKeys(al, el, `${label}.lines[${i}]`);
    for (const k of ['width', 'height', 'baselineY', 'x', 'y', 'lineTop', 'lineIndex']) {
      assert.strictEqual(al[k], el[k], `${label}.lines[${i}].${k} ===`);
      assert.ok(Object.is(al[k], el[k]), `${label}: Object.is(lines[${i}].${k})`);
    }
    assert.equal(al.glyphs.length, el.glyphs.length, `${label}.lines[${i}] glyph count`);
    for (let g = 0; g < al.glyphs.length; g += 1) {
      const ag = al.glyphs[g];
      const eg = el.glyphs[g];
      assertExactKeys(ag, eg, `${label}.glyphs[${g}]`);
      for (const k of ['codePoint', 'advancePx', 'x', 'lineIndex']) {
        assert.strictEqual(ag[k], eg[k], `${label}.glyphs[${g}].${k} ===`);
        assert.ok(Object.is(ag[k], eg[k]), `${label}: Object.is(glyph.${k})`);
      }
      assert.equal(
        Object.getOwnPropertyDescriptor(ag, 'hidden')?.value ?? false,
        Object.getOwnPropertyDescriptor(eg, 'hidden')?.value ?? false,
        `${label}: glyph[${g}] hidden value`,
      );
      assert.equal(
        Object.getOwnPropertyDescriptor(ag, 'hidden')?.enumerable ?? false,
        Object.getOwnPropertyDescriptor(eg, 'hidden')?.enumerable ?? false,
        `${label}: glyph[${g}] hidden enumerability`,
      );
    }
  }
  if (actual.runs || expected.runs) {
    assert.ok(actual.runs && expected.runs, `${label}: runs presence parity`);
    assertExactKeys(actual.runs, expected.runs, `${label}.runs`);
    for (let r = 0; r < actual.runs.length; r += 1) {
      assertExactKeys(actual.runs[r], expected.runs[r], `${label}.runs[${r}]`);
    }
  }
}

function makeRecordingProvider(log, variant = 0) {
  const isCjk = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f) || (cp >= 0xff00 && cp <= 0xffef);
  const fontOf = (cp) => {
    if (isCjk(cp)) return 'FaceCJK';
    if (cp >= 0x1f000) return 'FaceEmoji';
    return 'FaceLatin';
  };
  const measureAdvance = (cp, face) => {
    const s = face.sizePx || 16;
    if (cp === 0x20) return s * 0.3;
    if (cp === 0x09) return s * 1.2;
    if (cp === 0x00a0) return s * 0.3;
    if (cp === 0x200b || cp === 0x200d || cp === 0x2060 || cp === 0xfeff || cp === 0x0301) return 0;
    if (cp === 0x00ad) return s * 0.2;
    if (isCjk(cp)) return s * 1.0;
    if (cp >= 0x1f000) return s * 1.15;
    if (cp >= 0x30 && cp <= 0x39) return s * (face.fontVariantNumeric === 'tabular-nums' ? 0.58 : 0.48 + (cp - 0x30) * 0.013);
    return s * (0.5 + ((cp % 7) * 0.013) + variant * 0.001);
  };
  const provider = {
    getMetrics(face) {
      log.push(['getMetrics', face.family, face.sizePx, face.weight, face.style, face.fontFeatureSettings ?? null, face.fontVariantNumeric ?? null]);
      const s = face.sizePx || 16;
      return { ascent: s * 0.8, descent: s * 0.2, lineGap: s * 0.05 };
    },
    getAdvance(face, cp) {
      log.push(['getAdvance', face.family, face.sizePx, cp]);
      return measureAdvance(cp, face);
    },
    measure(text, face) {
      log.push(['measure', text, face && face.sizePx]);
      const str = String(text);
      let total = 0;
      for (const ch of str) total += measureAdvance(ch.codePointAt(0), face || { sizePx: 16 });
      return total;
    },
    getKern(face, a, b) {
      log.push(['getKern', face.sizePx, a, b]);
      if (a === 0x41 && b === 0x56) return -1.5;
      if (a === 0x54 && b === 0x6f) return -0.75;
      if (isCjk(a) && isCjk(b)) return -0.25;
      return 0;
    },
    getFontId(face, cp) {
      log.push(['getFontId', face.family, cp]);
      return fontOf(cp);
    },
  };
  return provider;
}

function buildLayoutCases() {
  const cases = [
    { text: '', font: { family: 'Sans', sizePx: 16 } },
    { text: '   \t\n  ', font: { family: 'Sans', sizePx: 16 }, whiteSpace: 'normal' },
    { text: '   \t\n  ', font: { family: 'Sans', sizePx: 16 }, whiteSpace: 'pre-wrap' },
    { text: '中文与 English mixed 混排文本：自动换行测试，包含标点符号。（括号）【方括号】', font: { family: 'CJK', sizePx: 15 }, maxWidth: 90, whiteSpace: 'normal', textAlign: 'justify' },
    { text: '中英文混排 mixed CJK & Latin 0123456789 AV To 重复字符', font: { family: 'Mix', fontSize: '18px', fontWeight: 'bold' }, maxWidth: 120, letterSpacing: 0.75, wordSpacing: 1.5, lineHeightPx: 26 },
    { text: 'emoji 😀😃👍🏽👨‍👩‍👧‍👦🇨🇳🇺🇸🚀✨ 与变体选择符 ❤️ 以及ZWJ序列', font: { family: 'Emoji', sizePx: 20 }, maxWidth: 110, whiteSpace: 'pre-wrap' },
    { text: 'Tabs\tand\tspaces   in\tpre\nsecond\tline\r\nthird\rlf', font: { family: 'Mono', sizePx: 14 }, whiteSpace: 'pre', tabSize: 4, maxWidth: 100 },
    { text: 'Tabs\tand\tspaces   in\tpre-wrap\nsecond\tline', font: { family: 'Mono', sizePx: 14 }, whiteSpace: 'pre-wrap', tabSize: 4, maxWidth: 80 },
    { text: 'Tabs\tand\tspaces   in\tpre-line\nsecond\tline', font: { family: 'Mono', sizePx: 14 }, whiteSpace: 'pre-line', maxWidth: 70 },
    { text: 'Soft-\u00adhyphen and a\u00adb with\u00a0nbsp and ZWSP\u200bafter and WJ\u2060keep', font: { family: 'Sans', sizePx: 16 }, maxWidth: 55, whiteSpace: 'normal' },
    { text: 'Cafe\u0301 re\u0301sume\u0301 A\u200b\u0301B 中文\u200b组合', font: { family: 'Sans', sizePx: 17 }, letterSpacing: 1.25, maxWidth: 85 },
    { text: '超长不换行字符串用于绕过 layout wrap memo 上限，包含 emoji 😀 与 CJK 字符，长度超过四千单位。'.repeat(110), font: { family: 'Long', sizePx: 13 }, maxWidth: 160, letterSpacing: 0.3 },
    { text: 'A'.repeat(5000), font: { family: 'Long', sizePx: 12 }, whiteSpace: 'nowrap', maxWidth: 100 },
    { text: '第一段 first paragraph\n\n第三段 third paragraph\r\n第四段 fourth with 😀😀😀 emoji\r第五段 last', font: { family: 'Multi', sizePx: 16 }, maxWidth: 120, whiteSpace: 'pre-line', textAlign: 'justify', width: 200 },
    { text: 'Hello 世界 😀\nSecond paragraph with multiple items and runs 第二段内容\nThird 第三段 tab\tend', font: { family: 'Multi', sizePx: 14 }, maxWidth: 85, whiteSpace: 'pre-wrap', textAlign: 'right' },
    { text: '12345678901234567890 tabular numeric check 000111222333', font: { family: 'Num', sizePx: 16, fontVariantNumeric: 'tabular-nums' }, maxWidth: 70 },
    { text: '1234567890 proportional vs tabular', font: { family: 'Num', sizePx: 16, fontVariantNumeric: 'proportional-nums', fontFeatureSettings: '"tnum" 1' }, maxWidth: 90 },
    { text: 'style check', font: { family: 'Style', sizePx: 15, fontStyle: '  Italic  ' } },
    { text: 'style check', font: { family: 'Style', sizePx: 15, fontStyle: 'Oblique 12deg' } },
    { text: 'lone surrogate \ud800 end \udc00 mix', font: { family: 'Sans', sizePx: 16 }, maxWidth: 80 },
    { text: '😀😃😄😁😆😅😂🤣😊😇', font: { family: 'AllEmoji', sizePx: 18 }, maxWidth: 60 },
  ];
  const whiteSpaces = ['normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line'];
  const aligns = ['left', 'center', 'right', 'justify'];
  const transforms = ['none', 'uppercase', 'lowercase', 'capitalize'];
  const sizes = [10, 12, 14, 16, 20, 24, '18px'];
  const widths = [undefined, 0, 32, 55, 80, 130, Infinity];
  const spacings = [undefined, -0.5, 0, 0.4, 1.5, '0.5em'];
  const lineHeightsPx = [undefined, 12, 19.5, 28];
  const families = ['Inter', 'Noto Sans CJK SC', 'fontFamily 测试', 'a', ''];
  let idx = 0;
  const baseList = cases.slice();
  const baseCount = baseList.length;
  for (let round = 0; round < 2; round += 1) {
    for (let i = 0; i < baseCount; i += 1) {
      for (let w = 0; w < whiteSpaces.length; w += 1) {
        const base = baseList[i];
        const k = idx++;
        cases.push({
          ...base,
          font: {
            ...base.font,
            sizePx: sizes[k % sizes.length],
            family: families[k % families.length],
            fontKerning: k % 5 === 0 ? 'none' : base.font.fontKerning,
          },
          whiteSpace: whiteSpaces[w],
          textAlign: aligns[k % aligns.length],
          textTransform: transforms[k % transforms.length],
          maxWidth: widths[(k + round) % widths.length],
          width: k % 7 === 0 ? 150 : base.width,
          letterSpacing: spacings[k % spacings.length],
          wordSpacing: k % 3 === 0 ? 1.5 : undefined,
          lineHeightPx: lineHeightsPx[k % lineHeightsPx.length],
          lineHeight: k % 4 === 1 ? 1.4 : undefined,
          tabSize: k % 6 === 2 ? 3 : base.tabSize,
          includeKerning: k % 8 === 3 ? false : undefined,
        });
      }
    }
  }
  return cases;
}

test('M1022 layoutText 200+ cases: exact output/key-order/numeric parity + measure/provider call sequence parity', async () => {
  const baseline = await getBaseline();
  const cases = buildLayoutCases();
  assert.ok(cases.length >= 200, `expected >=200 layout cases, got ${cases.length}`);
  for (let i = 0; i < cases.length; i += 1) {
    const variant = i % 3;
    for (const clearCaches of [true, false]) {
      if (clearCaches) {
        baseline.clearTextLayoutMemoCaches();
        optimized.clearTextLayoutMemoCaches();
      }
      const baseLog = [];
      const optLog = [];
      const baseProvider = makeRecordingProvider(baseLog, variant);
      const optProvider = makeRecordingProvider(optLog, variant);
      const baseOpts = { ...cases[i], font: { ...cases[i].font }, metricsProvider: baseProvider };
      const optOpts = { ...cases[i], font: { ...cases[i].font }, metricsProvider: optProvider };
      const expected = baseline.layoutText(baseOpts);
      const actual = optimized.layoutText(optOpts);
      assertExactLayoutEqual(actual, expected, `case[${i}] clearCaches=${clearCaches}`);
      assert.deepStrictEqual(optLog, baseLog, `case[${i}] clearCaches=${clearCaches} provider/measure call sequence`);
      assert.deepStrictEqual(optOpts.font, baseOpts.font, `case[${i}] input font unmutated`);

      const breakBase = baseline.breakOpportunities(baseOpts.text, { whiteSpace: optOpts.whiteSpace, textTransform: optOpts.textTransform });
      const breakOpt = optimized.breakOpportunities(optOpts.text, { whiteSpace: optOpts.whiteSpace, textTransform: optOpts.textTransform });
      assert.deepStrictEqual(breakOpt, breakBase, `case[${i}] breakOpportunities parity`);
    }
  }
});

test('M1022 fresh mutable containers + non-poisoning cache hits + clearTextLayoutMemoCaches invalidation', async () => {
  const baseline = await getBaseline();
  const input = {
    text: 'Cache label 中文标签 123\n第二行 second line with AV kerning',
    font: { family: 'CacheFace', sizePx: 16 },
    maxWidth: 100,
    textAlign: 'left',
  };
  for (const mod of [baseline, optimized]) mod.clearTextLayoutMemoCaches();
  const baseProvider = { version: 1, ...makeRecordingProvider([], 0) };
  const optProvider = { version: 1, ...makeRecordingProvider([], 0) };
  const b1 = baseline.layoutText({ ...input, metricsProvider: baseProvider });
  const o1 = optimized.layoutText({ ...input, metricsProvider: optProvider });
  const o2 = optimized.layoutText({ ...input, metricsProvider: optProvider });
  assertExactLayoutEqual(o1, b1, 'first cold layout');
  assertExactLayoutEqual(o2, b1, 'second warm layout');
  assert.notStrictEqual(o1, o2, 'result object is fresh per call');
  assert.notStrictEqual(o1.lines, o2.lines, 'lines array not shared');
  assert.notStrictEqual(o1.lines[0], o2.lines[0], 'line object not shared');
  assert.notStrictEqual(o1.lines[0].glyphs, o2.lines[0].glyphs, 'glyphs array not shared');
  assert.notStrictEqual(o1.lines[0].glyphs[0], o2.lines[0].glyphs[0], 'glyph object not shared');
  assert.notStrictEqual(o1.rect, o2.rect, 'rect object not shared');
  assert.ok(o1.runs && o2.runs, 'fallback runs present');
  assert.notStrictEqual(o1.runs, o2.runs, 'runs array not shared');
  assert.notStrictEqual(o1.runs[0], o2.runs[0], 'run object not shared');
  assert.notStrictEqual(o1.runs[0].codePoints, o2.runs[0].codePoints, 'run.codePoints not shared');

  o1.lines[0].glyphs[0].advancePx = -9999;
  o1.rect.width = -123;
  o1.runs[0].codePoints.push(0);
  const o3 = optimized.layoutText({ ...input, metricsProvider: optProvider });
  assertExactLayoutEqual(o3, b1, 'cache not poisoned by caller mutation');

  baseProvider.version = 2;
  optProvider.version = 2;
  baseline.clearTextLayoutMemoCaches();
  optimized.clearTextLayoutMemoCaches();
  baseProvider.getAdvance = (_f, cp) => cp + 3;
  optProvider.getAdvance = (_f, cp) => cp + 3;
  const bAfterClear = baseline.layoutText({ ...input, metricsProvider: baseProvider });
  const oAfterClear = optimized.layoutText({ ...input, metricsProvider: optProvider });
  assertExactLayoutEqual(oAfterClear, bAfterClear, 'layout after clear + provider change recomputed');
  assert.notStrictEqual(oAfterClear.lines[0].width, b1.lines[0].width, 'clear really invalidated wrap memo');
});

function wrapExportsWithMeasureSpy(realExports) {
  const calls = [];
  const ensureCalls = [];
  const table = { ...realExports };
  table.air_layout_text_measure = (...args) => {
    const buffer = realExports.memory.buffer;
    const optionsPtr = args[4];
    const textPtr = args[2];
    const textLen = args[3];
    calls.push({
      argCount: args.length,
      args: args.slice(),
      optionsBytes: Array.from(new Uint8Array(buffer, optionsPtr, 32)),
      textBytes: textLen > 0 ? Array.from(new Uint8Array(buffer, textPtr, textLen)) : [],
    });
    return realExports.air_layout_text_measure(...args);
  };
  table.air_layout_input_ensure_capacity = (requested) => {
    ensureCalls.push(requested);
    return realExports.air_layout_input_ensure_capacity(requested);
  };
  return { table, calls, ensureCalls };
}

function buildKernelMeasureCases() {
  const list = [];
  const texts = [
    'AV To 12345',
    '你好中文 mixed test 日本',
    'abc|def|16|normal',
    '16|normal|abc',
    'a',
    'aa',
    '',
    '0',
    'line1\nline2\tend  space',
  ];
  const whiteSpaces = [undefined, null, 'normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces', 1, 4];
  for (let i = 0; i < 80; i += 1) {
    const text = texts[i % texts.length] + (i % 4 === 0 ? ` #${i}` : '');
    list.push([text, {
      fontSizePx: [12, 14, 16, 17.333, 20, 28][i % 6],
      letterSpacing: [0, 0.5, -0.25, 1.125][i % 4],
      wordSpacing: [0, 1.5, -0.5][i % 3],
      lineHeightPx: i % 3 === 0 ? NaN : (i % 3 === 1 ? 22 : 19.25),
      whiteSpace: whiteSpaces[i % whiteSpaces.length],
      textTransform: i % 7 === 0 ? 'none' : (i % 7 === 1 ? 0 : ' None '),
      tabSize: i % 5 === 0 ? 4 : (i % 11 === 0 ? 4294967297 : 8),
      applyKerning: i % 2 === 0,
      clusterLetterSpacing: i % 3 !== 0,
      tabularNumeric: i % 4 === 1,
    }]);
  }
  list.push(
    ['defaults', { fontSize: 18 }],
    ['large tab A', { fontSizePx: 16, tabSize: 1 }],
    ['large tab B', { fontSizePx: 16, tabSize: 4294967297 }],
    ['long uncached ' + 'x'.repeat(4200), { fontSizePx: 16 }],
    ['repeat me '.repeat(100), { fontSizePx: 16 }],
  );
  return list;
}

test('M1022 kernelMeasure parity vs pinned baseline + wasm spy call-count/args/options parity + fresh containers', async () => {
  if (!fs.existsSync(CORE_WASM_PATH)) return;
  const baseline = await getBaseline();
  const wasmBytes = fs.readFileSync(CORE_WASM_PATH);
  const baseExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
  const fontBytes = readCommittedFontBytes();

  const baseSpy = wrapExportsWithMeasureSpy(baseExports);
  const optSpy = wrapExportsWithMeasureSpy(baseExports);
  const baseKernel = baseline.createTextLayoutKernel(baseSpy.table, { fontAssetBytes: fontBytes });
  const optKernel = optimized.createTextLayoutKernel(optSpy.table, {
    sessionHandle: baseKernel.handle,
    fontAssetId: baseKernel.fontAssetId,
  });
  baseSpy.calls.length = 0;
  optSpy.calls.length = 0;
  baseSpy.ensureCalls.length = 0;
  optSpy.ensureCalls.length = 0;
  try {
    const cases = buildKernelMeasureCases();
    for (let i = 0; i < cases.length; i += 1) {
      const [text, opts] = cases[i];
      for (const clearCaches of [true, false, false]) {
        if (clearCaches) {
          baseline.clearTextLayoutMemoCaches();
          optimized.clearTextLayoutMemoCaches();
        }
        const expected = baseKernel.measure(text, opts);
        const actual = optKernel.measure(text, opts);
        assert.deepStrictEqual(actual, expected, `kernelMeasure case[${i}] clear=${clearCaches}`);
        assertExactKeys(actual, expected, `kernelMeasure case[${i}]`);
        for (let a = 0; a < expected.advances.length; a += 1) {
          assert.strictEqual(actual.advances[a], expected.advances[a], `advances[${a}] ===`);
        }
      }
      const bFirst = baseKernel.measure(text, opts);
      const oFirst = optKernel.measure(text, opts);
      if (oFirst.advances.length > 0) {
        const snap = oFirst.advances.slice();
        bFirst.advances[0] = -12345;
        oFirst.advances[0] = -12345;
        oFirst.ascent = -999;
        const bSecond = baseKernel.measure(text, opts);
        const oSecond = optKernel.measure(text, opts);
        assert.notStrictEqual(oSecond.advances, oFirst.advances, 'cache hit returns fresh advances array');
        assert.deepStrictEqual(oSecond.advances, snap, 'cached advances not poisoned');
        assert.deepStrictEqual(bSecond.advances, snap, 'baseline cached advances parity');
      }
    }

    const invalidCalls = [
      ['a', {}],
      ['a', { fontSizePx: 0 }],
      ['a', { fontSizePx: NaN }],
      ['a', { fontSizePx: 16, letterSpacing: Infinity }],
      ['a', { fontSizePx: 16, wordSpacing: 'x' }],
      ['a', { fontSizePx: 16, lineHeightPx: Infinity }],
      ['a', { fontSizePx: 16, whiteSpace: 'bad-ws' }],
      ['a', { fontSizePx: 16, textTransform: 'uppercase' }],
      ['a', { fontSizePx: 16, tabSize: 0 }],
      ['a', { fontSizePx: 16, tabSize: 2.5 }],
    ];
    for (const [text, opts] of invalidCalls) {
      let baseErr = null;
      let optErr = null;
      try { baseKernel.measure(text, opts); } catch (e) { baseErr = e; }
      try { optKernel.measure(text, opts); } catch (e) { optErr = e; }
      assert.ok(baseErr && optErr, 'both throw');
      assert.equal(optErr.code, baseErr.code);
      assert.equal(optErr.message, baseErr.message);
      assert.deepStrictEqual(optErr.details, baseErr.details);
    }

    assert.ok(baseSpy.calls.length > 0, 'wasm measure called');
    assert.equal(optSpy.calls.length, baseSpy.calls.length, 'wasm air_layout_text_measure call count identical');
    assert.deepStrictEqual(optSpy.calls, baseSpy.calls, 'every wasm measure positional arg + options bytes + text bytes identical');
    assert.deepStrictEqual(optSpy.ensureCalls, baseSpy.ensureCalls, 'ensure_capacity sequence identical');

    baseline.clearTextLayoutMemoCaches();
    optimized.clearTextLayoutMemoCaches();
    const measureCallLogBase = [];
    const measureCallLogOpt = [];
    const wrapMeasureKernel = (kernel, record) => ({
      clusterBoundaries: (t) => kernel.clusterBoundaries(t),
      breakOpportunities: (t, o) => kernel.breakOpportunities(t, o),
      kinsokuIntervals: (k) => kernel.kinsokuIntervals(k),
      measure: (text, opts) => {
        record.push([text, { ...opts }]);
        return kernel.measure(text, opts);
      },
    });
    const wrappedBase = wrapMeasureKernel(baseKernel, measureCallLogBase);
    const wrappedOpt = wrapMeasureKernel(optKernel, measureCallLogOpt);
    const runCases = [
      { text: 'AV To 123 hello', font: { family: 'F', sizePx: 16 }, letterSpacing: 0.5 },
      { text: 'Hello 123 AV To', font: { family: 'F', sizePx: 16 }, letterSpacing: 0.5, textTransform: 'uppercase' },
      { text: 'AV To 123 hello', font: { family: 'F', sizePx: 16 }, letterSpacing: 0.5, textTransform: 'uppercase' },
      { text: '你好中文字 123 tab\there', font: { family: 'F', sizePx: 20 }, whiteSpace: 'pre-wrap' },
      { text: '', font: { family: 'F', sizePx: 14 } },
    ];
    for (const rc of runCases) {
      const b = baseline.measureTextRun({ ...rc, textLayoutKernel: wrappedBase });
      const o = optimized.measureTextRun({ ...rc, textLayoutKernel: wrappedOpt });
      assert.deepStrictEqual(o, b, 'measureTextRun via wrapped kernel.measure parity');
    }
    assert.ok(measureCallLogBase.length >= runCases.length, 'wrapped measure callback invoked');
    assert.deepStrictEqual(measureCallLogOpt, measureCallLogBase, 'wrapped measure callback argument sequence identical');
  } finally {
    baseKernel.dispose();
    optKernel.dispose();
  }
});
