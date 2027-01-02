import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-font/text-layout.mjs';
import {
  AUDIT_DIR,
  readCommittedFontBytes,
  readCommittedCorpus,
  makeFixtureProvider,
} from '../air-layout/text-layout-v1-corpus.mjs';
import { decodeFontAsset } from '../../src/air-font/font-asset.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const BASELINE_COMMIT = '345512bd6f9b996a956c7a80fc5f98ca8829360f';
const BASELINE_REF = `${BASELINE_COMMIT}:src/air-font/text-layout.mjs`;
const CORE_WASM_PATH = path.join(REPO_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm');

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm991-textlayout-'));
  const file = path.join(dir, 'text-layout-base.mjs');
  fs.writeFileSync(file, rewritten, 'utf8');
  return { dir, file };
}

const baselineLoad = loadBaseline();
let baselinePromise = null;
function getBaseline(t) {
  if (!baselineLoad) {
    t.skip('baseline commit not available in this checkout');
    return null;
  }
  if (!baselinePromise) baselinePromise = import(pathToFileURL(baselineLoad.file).href);
  return baselinePromise;
}

test.after(() => {
  if (baselineLoad) fs.rmSync(baselineLoad.dir, { recursive: true, force: true });
});

function assertExactLayoutEqual(actual, expected, label) {
  assert.deepEqual(actual, expected, `${label}: deepEqual`);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label}: JSON + key order`);
  assert.equal(Object.keys(actual).join(','), Object.keys(expected).join(','), `${label}: top-level keys`);
  for (let i = 0; i < actual.lines.length; i += 1) {
    assert.equal(
      Object.keys(actual.lines[i]).join(','),
      Object.keys(expected.lines[i]).join(','),
      `${label}: line[${i}] keys`,
    );
    const ag = actual.lines[i].glyphs;
    const eg = expected.lines[i].glyphs;
    for (let g = 0; g < ag.length; g += 1) {
      assert.equal(Object.keys(ag[g]).join(','), Object.keys(eg[g]).join(','), `${label}: glyph keys`);
      assert.equal(
        Object.getOwnPropertyDescriptor(ag[g], 'hidden')?.enumerable ?? false,
        Object.getOwnPropertyDescriptor(eg[g], 'hidden')?.enumerable ?? false,
        `${label}: glyph.hidden enumerable`,
      );
    }
  }
}

function makeLayoutProvider(log) {
  const isCjk = (cp) => (cp >= 0x2e80 && cp <= 0x9fff) || (cp >= 0x3000 && cp <= 0x303f);
  const rawAdv = (cp) => {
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
  const fontOf = (cp) => (cp === 0x00e9 || cp === 0x03b1 ? 'LAT2' : (isCjk(cp) || cp >= 0x1f000 ? 'CJK' : 'LAT'));
  const provider = {
    getMetrics(face) {
      log.push(['metrics', Object.keys(face).join(','), face.sizePx, face.fontSize, face.fontSizePx]);
      return { ascent: 12.8, descent: 3.4, lineGap: 0.6 };
    },
    getAdvance(face, cp) {
      log.push(['advance', face.sizePx, face.fontFamily, face.fontWeight, cp, face.fontVariantNumeric ?? null]);
      return rawAdv(cp);
    },
    getKern(face, a, b) {
      log.push(['kern', face.sizePx, a, b]);
      if (a === 0x41 && b === 0x56) return -1.5;
      if (a === 0x54 && b === 0x6f) return -0.75;
      if (isCjk(a) && isCjk(b)) return -0.4;
      return 0;
    },
    getFontId(face, cp) {
      log.push(['fontId', face.sizePx, cp]);
      return fontOf(cp);
    },
  };
  return provider;
}

function buildLayoutCases() {
  const texts = [
    'AV To 中文字体排版 hello world',
    '  leading and trailing   spaces\nsecond\tline  ',
    'Soft-hyphen-\u00adsupercalifragilistic words and 1234567890 digits',
    'emoji 😀😃 family 👨‍👩‍👧 ZWJ and café naïve résumé',
    'BR散BREAK\n\n\r\nEND',
    '',
    'A'.repeat(5000),
  ];
  const whiteSpaces = [undefined, 'normal', 'nowrap', 'pre', 'pre-wrap', 'pre-line', 'break-spaces'];
  const aligns = [undefined, 'left', 'center', 'right', 'justify'];
  const cases = [];
  for (let i = 0; i < texts.length; i += 1) {
    for (let w = 0; w < whiteSpaces.length; w += 1) {
      const align = aligns[(i + w) % aligns.length];
      cases.push({
        text: texts[i],
        font: {
          family: 'TestSans',
          sizePx: 14 + (i % 4) * 3,
          weight: i % 2 === 0 ? 400 : 'bold',
          fontVariantNumeric: (i + w) % 3 === 0 ? 'tabular-nums' : undefined,
          fallbackFamilies: ['FallbackA', 'FallbackB'],
        },
        whiteSpace: whiteSpaces[w],
        textAlign: align,
        textTransform: [undefined, 'uppercase', 'lowercase', 'capitalize'][(i + w) % 4],
        maxWidth: [undefined, 60, 120, 240][(i + w) % 4],
        width: (i + w) % 5 === 0 ? 200 : undefined,
        lineHeight: (i + w) % 2 === 0 ? 1.5 : undefined,
        lineHeightPx: (i + w) % 2 === 1 ? 22 : undefined,
        letterSpacing: (i + w) % 3 === 0 ? 1.25 : 0,
        wordSpacing: (i + w) % 4 === 0 ? 2.5 : undefined,
        tabSize: (i + w) % 3 === 1 ? 4 * 4.25 : undefined,
        fontKerning: (i + w) % 4 === 2 ? 'none' : undefined,
      });
    }
  }
  cases.push(
    { text: 'abc', font: { fontSize: '20px', fontFamily: 'F', fontWeight: '700', fontStyle: 'italic' } },
    { text: 'abc', font: { sizePx: '1.5em' }, lineHeight: '120%' },
    { text: 'abc', font: { sizePx: 18, fontFeatureSettings: '"tnum" 1' } },
    { text: 'abc', font: { sizePx: 18, fontVariantNumeric: 'proportional-nums', fontFeatureSettings: '"tnum" on' } },
    { text: 'abc', font: { sizePx: 18 }, fontKerning: false, includeKerning: false },
  );
  return cases;
}

test('M991 layoutText parity vs pinned baseline (values, hidden flags, exact key order, provider call log)', async (t) => {
  const baseline = await getBaseline(t);
  if (!baseline) return;
  const cases = buildLayoutCases();
  for (let i = 0; i < cases.length; i += 1) {
    for (const clearCaches of [false, true]) {
      if (clearCaches) {
        baseline.clearTextLayoutMemoCaches();
        optimized.clearTextLayoutMemoCaches();
      }
      const baseLog = [];
      const optLog = [];
      const baseOpts = { ...cases[i], font: { ...cases[i].font }, metricsProvider: makeLayoutProvider(baseLog) };
      const optOpts = { ...cases[i], font: { ...cases[i].font }, metricsProvider: makeLayoutProvider(optLog) };
      const expected = baseline.layoutText(baseOpts);
      const actual = optimized.layoutText(optOpts);
      assertExactLayoutEqual(actual, expected, `case[${i}] clearCaches=${clearCaches}`);
      assert.deepEqual(optLog, baseLog, `case[${i}] provider call sequence`);
      assert.deepEqual(optOpts.font, cases[i].font, `case[${i}] input font must not be mutated`);
    }
  }
});

test('M991 layoutText preserves font getter evaluation order and does not require own sizePx property', async (t) => {
  const baseline = await getBaseline(t);
  if (!baseline) return;
  const runWithGetters = (mod) => {
    const order = [];
    const font = Object.create({ inheritedOnly: 1 }, {
      sizePx: { get() { order.push('sizePx'); return undefined; }, enumerable: true },
      fontSize: { get() { order.push('fontSize'); return '18px'; }, enumerable: true },
      family: { get() { order.push('family'); return 'ProtoFont'; }, enumerable: true },
      weight: { get() { order.push('weight'); return 600; }, enumerable: true },
    });
    const provider = {
      getMetrics(face) { order.push(`metrics:${face.family}:${face.sizePx}`); return { ascent: 14, descent: 4 }; },
      getAdvance(face, cp) { order.push(`adv:${face.sizePx}:${cp}`); return cp === 32 ? 4 : 9; },
    };
    const out = mod.layoutText({ text: 'Hi you', font, metricsProvider: provider, whiteSpace: 'pre-wrap' });
    return { out: JSON.parse(JSON.stringify(out)), order };
  };
  const expected = runWithGetters(baseline);
  const actual = runWithGetters(optimized);
  assert.deepEqual(actual.out, expected.out);
  assert.equal(JSON.stringify(actual.out), JSON.stringify(expected.out));
  assert.deepEqual(actual.order, expected.order);

  const runWithNonEnumerable = (mod) => {
    const font = { sizePx: 16 };
    Object.defineProperty(font, 'family', { value: 'HiddenFamily', enumerable: false });
    Object.defineProperty(font, 'fontVariantNumeric', { value: 'tabular-nums', enumerable: false });
    const seen = [];
    const out = mod.layoutText({
      text: 'A 1',
      font,
      metricsProvider: {
        getMetrics(face) { seen.push(['m', face.family, face.fontVariantNumeric]); return { ascent: 12, descent: 4 }; },
        getAdvance(face, cp) { seen.push(['a', face.family, face.fontVariantNumeric, cp]); return 8; },
      },
    });
    return { json: JSON.stringify(out), seen };
  };
  assert.deepEqual(runWithNonEnumerable(optimized), runWithNonEnumerable(baseline));
});

function instantiateCoreExports() {
  const bytes = fs.readFileSync(CORE_WASM_PATH);
  const module = new WebAssembly.Module(bytes);
  return new WebAssembly.Instance(module, {}).exports;
}

function wrapExportsWithMeasureSpy(realExports) {
  const calls = [];
  const ensureCalls = [];
  const measureSpy = (...args) => {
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
  const table = { ...realExports };
  table.air_layout_text_measure = measureSpy;
  table.air_layout_input_ensure_capacity = (requested) => {
    const ptr = realExports.air_layout_input_ensure_capacity(requested);
    ensureCalls.push(requested);
    return ptr;
  };
  return { table, calls, ensureCalls };
}

function buildKernelMeasureCases() {
  const cases = [];
  const texts = [
    'AV To 12345',
    'AVATo',
    '中文 mixed \t tab\nnewline a b',
    'a\u0301B a\u200bb a\u00a0b a  b',
    'a\u00adb ab 1234 0 31',
    '',
    'x',
    'repeat me '.repeat(30),
    'long '.repeat(1000),
  ];
  for (let i = 0; i < texts.length; i += 1) {
    cases.push([texts[i], { fontSizePx: 16, letterSpacing: i % 2 ? 0.5 : 0, wordSpacing: i % 3 ? 0 : 2 }]);
    cases.push([texts[i], {
      fontSizePx: 20,
      letterSpacing: -0.5,
      wordSpacing: 1.5,
      lineHeightPx: 24,
      whiteSpace: ['normal', 'pre', 'pre-wrap', 'nowrap', 'pre-line', 'break-spaces'][i % 6],
      applyKerning: i % 2 === 0,
      clusterLetterSpacing: i % 3 !== 0,
      tabularNumeric: i % 2 === 1,
      tabSize: 4 + (i % 3),
    }]);
  }
  cases.push(
    ['defaults', { fontSize: 18 }],
    ['ws codes', { fontSizePx: 16, whiteSpace: 0 }],
    ['ws code 3', { fontSizePx: 16, whiteSpace: 3 }],
    ['ws code 4', { fontSizePx: 16, whiteSpace: 4 }],
    ['ws code 6', { fontSizePx: 16, whiteSpace: 6 }],
    ['ws alias', { fontSizePx: 16, whiteSpace: ' prewrap ' }],
    ['ws alias 2', { fontSizePx: 16, whiteSpace: 'PRE_LINE' }],
    ['ws alias 3', { fontSizePx: 16, whiteSpace: 'break_spaces' }],
    ['null ws', { fontSizePx: 16, whiteSpace: null }],
    ['lh str', { fontSizePx: 16, lineHeightPx: '19.5' }],
    ['lh null', { fontSizePx: 16, lineHeightPx: null }],
    ['lh nan', { fontSizePx: 16, lineHeightPx: NaN }],
    ['tf none', { fontSizePx: 16, textTransform: ' None ' }],
    ['tf zero', { fontSizePx: 16, textTransform: 0 }],
    ['kern str false', { fontSizePx: 16, applyKerning: 'false', clusterLetterSpacing: 0, tabularNumeric: 1 }],
    ['non-integer option spacing', { fontSizePx: 17.333, letterSpacing: '1.25', wordSpacing: '0.75', lineHeightPx: 21.125 }],
  );
  return cases;
}

test('M991 kernelMeasure parity vs pinned baseline + exact wasm export args/staging spy + real core wasm', async (t) => {
  const baseline = await getBaseline(t);
  if (!baseline) return;
  if (!fs.existsSync(CORE_WASM_PATH)) {
    t.skip('committed audit_core.wasm missing');
    return;
  }
  const realExports = instantiateCoreExports();
  const fontBytes = readCommittedFontBytes();

  const baseSpy = wrapExportsWithMeasureSpy(realExports);
  const optSpy = wrapExportsWithMeasureSpy(realExports);
  const baseKernel = baseline.createTextLayoutKernel(baseSpy.table, { fontAssetBytes: fontBytes });
  // Same wasm session + same registered font asset id so every positional arg
  // (including the handle) must be numerically identical between the two facades.
  const optKernel = optimized.createTextLayoutKernel(optSpy.table, {
    sessionHandle: baseKernel.handle,
    fontAssetId: baseKernel.fontAssetId,
  });
  // Drop facade-construction staging (asset registration / session_new); the
  // spy below compares only the measure calls issued by the test loop.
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
        let expected;
        let baseErr = null;
        try { expected = baseKernel.measure(text, opts); } catch (error) { baseErr = error; }
        let actual;
        let optErr = null;
        try { actual = optKernel.measure(text, opts); } catch (error) { optErr = error; }
        if (baseErr || optErr) {
          assert.ok(baseErr && optErr, `case[${i}] both throw or both succeed`);
          assert.equal(optErr.code, baseErr.code, `case[${i}] error code`);
          assert.equal(optErr.message, baseErr.message, `case[${i}] error message`);
          assert.deepEqual(optErr.details, baseErr.details, `case[${i}] error details`);
          continue;
        }
        assert.deepEqual(actual, expected, `case[${i}] deepEqual`);
        assert.equal(JSON.stringify(actual), JSON.stringify(expected), `case[${i}] JSON`);
        assert.equal(Object.keys(actual).join(','), Object.keys(expected).join(','), `case[${i}] result keys`);
      }
    }

    assert.equal(optSpy.calls.length, baseSpy.calls.length, 'wasm air_layout_text_measure call count identical');
    assert.ok(optSpy.calls.length > 0, 'measure spy observed wasm calls');
    assert.deepEqual(optSpy.ensureCalls, baseSpy.ensureCalls, 'ensure_capacity requests identical');
    for (let i = 0; i < optSpy.calls.length; i += 1) {
      const b = baseSpy.calls[i];
      const a = optSpy.calls[i];
      assert.equal(a.argCount, 9, `call[${i}] passes 9 positional args`);
      assert.equal(a.argCount, b.argCount, `call[${i}] argCount matches baseline`);
      assert.deepEqual(a.args, b.args, `call[${i}] all 9 numeric args identical (handle/asset/ptrs/lens/cap/flags)`);
      assert.deepEqual(a.optionsBytes, b.optionsBytes, `call[${i}] 32-byte options block identical`);
      assert.deepEqual(a.textBytes, b.textBytes, `call[${i}] UTF-8 text bytes identical`);
    }

    const invalidCalls = [
      ['a', {}],
      ['a', null],
      ['a', 42],
      ['a', { fontSizePx: 0 }],
      ['a', { fontSizePx: -3 }],
      ['a', { fontSizePx: NaN }],
      ['a', { fontSizePx: Infinity }],
      ['a', { fontSizePx: '16' }],
      ['a', { fontSizePx: 16, letterSpacing: NaN }],
      ['a', { fontSizePx: 16, wordSpacing: 'abc' }],
      ['a', { fontSizePx: 16, lineHeightPx: Infinity }],
      ['a', { fontSizePx: 16, lineHeightPx: -Infinity }],
      ['a', { fontSizePx: 16, whiteSpace: 'unknown-ws' }],
      ['a', { fontSizePx: 16, whiteSpace: 7 }],
      ['a', { fontSizePx: 16, textTransform: 'uppercase' }],
      ['a', { fontSizePx: 16, tabSize: 0 }],
      ['a', { fontSizePx: 16, tabSize: 1.5 }],
      ['a', { fontSizePx: 16, tabSize: '8' }],
    ];
    const captureError = (fn) => {
      try {
        fn();
        return { threw: false };
      } catch (error) {
        return {
          threw: true,
          name: error.name,
          code: error.code,
          message: error.message,
          details: error.details,
        };
      }
    };
    const kernelErrorCases = [
      ['emoji 😀🎉 unsupported by fixture', { fontSizePx: 16 }],
      ['\ud800 lone high surrogate', { fontSizePx: 16 }],
      ['\udc00 lone low surrogate', { fontSizePx: 16 }],
    ];
    for (let i = 0; i < kernelErrorCases.length; i += 1) {
      const [text, opts] = kernelErrorCases[i];
      baseline.clearTextLayoutMemoCaches();
      optimized.clearTextLayoutMemoCaches();
      const b = captureError(() => baseKernel.measure(text, opts));
      const a = captureError(() => optKernel.measure(text, opts));
      assert.equal(a.threw, b.threw, `kernelError[${i}] throw parity`);
      assert.deepEqual(a, b, `kernelError[${i}] error shape parity`);
    }
    for (let i = 0; i < invalidCalls.length; i += 1) {
      const [text, opts] = invalidCalls[i];
      baseline.clearTextLayoutMemoCaches();
      optimized.clearTextLayoutMemoCaches();
      const expected = captureError(() => baseKernel.measure(text, opts));
      const actual = captureError(() => optKernel.measure(text, opts));
      assert.equal(actual.threw, true, `invalid[${i}] must throw`);
      assert.deepEqual(actual.details, expected.details, `invalid[${i}] details`);
      assert.equal(actual.code, expected.code, `invalid[${i}] code`);
      assert.equal(actual.message, expected.message, `invalid[${i}] message`);
    }

    optimized.clearTextLayoutMemoCaches();
    const first = optKernel.measure('mutable advances', { fontSizePx: 16 });
    const snapshotFirst = JSON.stringify(first);
    first.advances[0] = -999;
    first.ascent = -123;
    const second = optKernel.measure('mutable advances', { fontSizePx: 16 });
    assert.equal(JSON.stringify(second), snapshotFirst, 'cached measure result not poisoned by caller mutation');
  } finally {
    baseKernel.dispose();
    optKernel.dispose();
  }
});

test('M991 measureTextRun kernel & fallback parity + spy on kernel.measure argument object', async (t) => {
  const baseline = await getBaseline(t);
  if (!baseline) return;
  const realExports = instantiateCoreExports();
  const fontBytes = readCommittedFontBytes();
  const baseKernel = baseline.createTextLayoutKernel(realExports, { fontAssetBytes: fontBytes });
  const optKernel = optimized.createTextLayoutKernel(realExports, { fontAssetBytes: fontBytes });
  const asset = decodeFontAsset(fontBytes);
  const provider = makeFixtureProvider(asset);

  try {
    const wrapMeasureSpy = (kernel, record) => ({
      ...kernel,
      get disposed() { return kernel.disposed; },
      get available() { return kernel.available; },
      measure(text, options) {
        record.push({ text, options: { ...options }, keys: Object.keys(options) });
        return kernel.measure(text, options);
      },
    });

    const runOptsList = [
      { text: 'AV To 123', font: { sizePx: 16 }, letterSpacing: 0.5 },
      { text: 'Hello  World\tfoo', font: { sizePx: 18 }, whiteSpace: 'pre-wrap', tabSize: 4 },
      { text: 'Hello', font: { sizePx: 20, fontVariantNumeric: 'tabular-nums' }, tabularNumeric: false },
      { text: 'Hello', font: { sizePx: 20 }, tabularNumeric: true },
      { text: 'abc def', font: { sizePx: 14, fontKerning: 'none' }, lineHeight: 1.4, maxWidth: 40 },
    ];
    for (let i = 0; i < runOptsList.length; i += 1) {
      baseline.clearTextLayoutMemoCaches();
      optimized.clearTextLayoutMemoCaches();
      const baseRecord = [];
      const optRecord = [];
      const baseOpts = {
        ...runOptsList[i],
        font: { ...runOptsList[i].font },
        textLayoutKernel: wrapMeasureSpy(baseKernel, baseRecord),
      };
      const optOpts = {
        ...runOptsList[i],
        font: { ...runOptsList[i].font },
        textLayoutKernel: wrapMeasureSpy(optKernel, optRecord),
      };
      const expected = baseline.measureTextRun(baseOpts);
      const actual = optimized.measureTextRun(optOpts);
      assert.deepEqual(actual, expected, `kernel measureTextRun[${i}]`);
      assert.equal(JSON.stringify(actual), JSON.stringify(expected));
      assert.deepEqual(optRecord, baseRecord, `kernel.measure spy args[${i}]`);

      const fbExpected = baseline.measureTextRun({ ...runOptsList[i], font: { ...runOptsList[i].font }, metricsProvider: makeFixtureProvider(asset) });
      const fbActual = optimized.measureTextRun({ ...runOptsList[i], font: { ...runOptsList[i].font }, metricsProvider: makeFixtureProvider(asset) });
      assert.deepEqual(fbActual, fbExpected, `fallback measureTextRun[${i}]`);
      assert.equal(JSON.stringify(fbActual), JSON.stringify(fbExpected));
    }

    const corpus = readCommittedCorpus();
    for (const entry of corpus.measureCases) {
      baseline.clearTextLayoutMemoCaches();
      optimized.clearTextLayoutMemoCaches();
      const measureOpts = {
        fontSizePx: corpus.fontSizePx,
        lineHeightPx: corpus.lineHeightPx,
        letterSpacing: entry.input.letterSpacing,
        wordSpacing: entry.input.wordSpacing,
        whiteSpace: entry.input.whiteSpace,
        tabularNumeric: entry.input.tabularNumeric,
      };
      const baseOut = baseKernel.measure(entry.input.text, measureOpts);
      const optOut = optKernel.measure(entry.input.text, measureOpts);
      assert.equal(JSON.stringify(optOut), JSON.stringify(baseOut), `corpus ${entry.name}`);
    }
    void provider;
  } finally {
    baseKernel.dispose();
    optKernel.dispose();
  }
});

void AUDIT_DIR;
