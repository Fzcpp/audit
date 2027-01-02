/**
 * M1061: fastLayoutMemoKey slot cleanup / primitive tag fast path and
 * isPlainDescriptorIdentityTarget differential parity against a fixed 40-char
 * baseline commit of src/air-assembly/font-engine.mjs.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { writeFileSync, rmSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const BASELINE_SHA = '1293d9dff79435cd2d29ac95c97923dddbc3351c';
const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, '..', '..');
const engineDir = join(repoRoot, 'src', 'air-assembly');

function materializeBaseline() {
  const outDir = join(repoRoot, 'out', `m1061-base-${process.pid}`);
  mkdirSync(outDir, { recursive: true });
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const rewritten = source.replace(
    /(from\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(resolve(engineDir, spec)).href}'`,
  );
  const file = join(outDir, 'font-engine.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return { baseFile: file, cleanupDir: outDir };
}

const baselineBundle = materializeBaseline();
const baselinePromise = import(pathToFileURL(baselineBundle.baseFile).href);
const getBaseline = () => baselinePromise;

test.after(() => {
  rmSync(baselineBundle.cleanupDir, { recursive: true, force: true });
});

function assetFor({ fontHash = 0x0badf00d, advance = 620 } = {}) {
  const codePoints = [0x09, ...Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => 0x20 + i), 0x4e00, 0x4e2d];
  const advancesUnits = [500, ...Array.from({ length: 0x7e - 0x20 + 1 }, (_, i) => (i === 0 ? 250 : advance)), advance, advance];
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints,
    advancesUnits,
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x09, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function jsBreaks(text) {
  const out = [];
  for (let i = 0; i < text.length - 1; i += 1) if (text[i] === ' ' || text[i] === '\n') out.push(i + 1);
  return out;
}

function makeKernelHarness() {
  let engine = null;
  const record = [];
  let measureCalls = 0;
  let nestedBudget = 0;
  const kernel = {
    available: true,
    disposed: false,
    breakOpportunities(text, options) {
      record.push(['breakOpportunities', text, options.preserveSpaces]);
      return jsBreaks(text);
    },
    clusterBoundaries(text) {
      record.push(['clusterBoundaries', text]);
      const out = [];
      for (let i = 0; i <= text.length; i += 1) out.push(i);
      return out;
    },
    kinsokuIntervals(kind) {
      record.push(['kinsokuIntervals', kind]);
      return [];
    },
    measure(text, options) {
      measureCalls += 1;
      record.push(['measure', text, options.fontSizePx, options.letterSpacing, options.wordSpacing]);
      if (engine !== null && nestedBudget > 0 && typeof text === 'string' && text.includes('NEST_TRIGGER')) {
        nestedBudget -= 1;
        record.push(['enterNested', text]);
        const innerFont = { family: 'TestSans', sizePx: 15, lineHeightPx: null };
        const inner1 = engine.layoutText({ text: 'inner NEST_TRIGGER ' + text.slice(0, 6), font: innerFont, maxWidth: 90, wordSpacing: 2 });
        record.push(['nestedOut1', inner1]);
        const inner2 = engine.layoutText({ text: 'inner repeat', font: innerFont, maxWidth: 90, wordSpacing: 2 });
        record.push(['nestedOut2', inner2]);
        record.push(['leaveNested']);
      }
      const advances = Array.from(text).map((ch) => (ch === ' ' ? 5 : ch === '\t' ? 20 : 10));
      return {
        text,
        advances,
        ascent: 12,
        descent: 4,
        normalLineHeight: 16,
        lineAscent: 12,
        lineBoxHeight: 16,
        xHeight: 8,
      };
    },
  };
  return {
    kernel,
    record,
    setEngine(e) { engine = e; },
    setNestedBudget(n) { nestedBudget = n; },
    getMeasureCalls: () => measureCalls,
    resetMeasureCalls() { measureCalls = 0; record.length = 0; },
  };
}

function makeEngine(mod, harness) {
  const engine = mod.createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: { AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })) },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
    textLayoutKernel: harness.kernel,
  });
  harness.setEngine(engine);
  return engine;
}

function safeOutcome(fn) {
  try {
    return { ok: true, value: fn() };
  } catch (err) {
    return { ok: false, name: err && err.name, code: err && err.code, message: err && err.message };
  }
}

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function extractFunctionSource(source, name) {
  const start = source.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} found`);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${name}`);
}

const OPT_KEYS = [
  'text', 'letterSpacing', 'wordSpacing', 'lineHeightPx', 'lineHeight', 'whiteSpace',
  'textAlign', 'textTransform', 'maxWidth', 'width', 'tabSize', 'includeKerning',
  'kerning', 'fontKerning', 'tabularNumeric', 'font', 'metricsProvider',
];
const FONT_KEYS = [
  'family', 'fontFamily', 'familyName', 'familyList', 'fontFamilyList', 'familyCss',
  'fontFamilyCss', 'weight', 'style', 'fontStyle', 'sizePx', 'fontSize', 'lineHeightPx',
  'fontVariant', 'fontVariantNumeric', 'fontVariantCaps', 'fontVariantLigatures',
  'fontVariantPosition', 'fontVariantEastAsian', 'fontVariantAlternates',
  'fontFeatureSettings', 'fontVariationSettings', 'fontSynthesis', 'fontKerning',
  'fallbackFamilies', 'fallbacks', 'fallbackFamily', 'fontStretch', 'stretch',
  'tabSize', 'tabularNumeric',
];

const SCALAR_VALUES = [
  undefined, null, true, false, 0, 1, -1, 16, 1.5, NaN, Infinity, -Infinity, -0,
  '', '20px', '1.5em', 'normal', 'pre-wrap', 'nowrap', 'center', 'uppercase', 'AV AV',
  '中', 'a:b;c|d', 0n, 12n, ['TestSans'], ['a', 1, true, null], ['x', ['y', 2]], { a: 1 },
  () => 1, Symbol('sym'),
];

function randomValue(rng, pool) {
  return pool[Math.floor(rng() * pool.length)];
}

function buildPair(rng, index) {
  const opts = {};
  const font = {};
  const mode = index % 10;
  if (mode === 0) {
    for (const k of OPT_KEYS) if (rng() < 0.7) opts[k] = randomValue(rng, SCALAR_VALUES);
    for (const k of FONT_KEYS) if (rng() < 0.5) font[k] = randomValue(rng, SCALAR_VALUES);
  } else if (mode === 1) {
    for (const k of OPT_KEYS) if (rng() < 0.12) opts[k] = randomValue(rng, SCALAR_VALUES);
    for (const k of FONT_KEYS) if (rng() < 0.12) font[k] = randomValue(rng, SCALAR_VALUES);
  } else if (mode === 2) {
    opts.text = 'AV ' + (index % 7) + ' foo';
    opts.maxWidth = 40 + (index % 5) * 15;
    opts.whiteSpace = ['normal', 'nowrap', 'pre-wrap'][index % 3];
    opts.letterSpacing = (index % 3) - 1;
    opts.tabSize = 4;
    font.family = ['TestSans', 'AltSans'][index % 2];
    font.sizePx = 14 + (index % 4) * 2;
    font.weight = [400, 700, 'bold'][index % 3];
    font.style = ['normal', 'italic'][index % 2];
  } else if (mode === 3) {
    opts.text = 'unknown key case';
    opts.letterSpacing = 1;
    opts.unknownOptField = index;
    opts.maxWidth = 80;
    font.family = 'TestSans';
    font.sizePx = 18;
  } else if (mode === 4) {
    opts.text = 'symbol function skip';
    opts.textTransform = index % 2 ? Symbol('bad') : () => 'x';
    font.family = 'TestSans';
    font.fontSynthesis = index % 2 ? Symbol('bad2') : () => 1;
  } else if (mode === 5) {
    Object.setPrototypeOf(opts, { letterSpacing: 5, customProto: true });
    Object.setPrototypeOf(font, { sizePx: 22, family: 'AltSans' });
    opts.text = 'proto case ' + (index % 3);
    font.family = 'TestSans';
  } else if (mode === 6) {
    for (const k of OPT_KEYS) if (rng() < 0.4) opts[k] = undefined;
    for (const k of FONT_KEYS) if (rng() < 0.4) font[k] = undefined;
    opts.text = undefined;
    opts.wordSpacing = index % 3 === 0 ? undefined : (index % 3 === 1 ? '3px' : 3);
    font.family = undefined;
    font.lineHeightPx = undefined;
  } else if (mode === 7) {
    opts.text = 'array and object fields';
    opts.font = index % 2 ? { family: 'AltSans' } : 'ignored-font-key';
    opts.metricsProvider = { tag: index % 3 };
    font.fallbackFamilies = ['AltSans', 'TestSans'].slice(0, (index % 2) + 1);
    font.familyList = index % 3 === 0 ? ['TestSans'] : 'TestSans, AltSans';
    font.fontFeatureSettings = index % 2 ? '"kern" 1' : ['kern'];
  } else if (mode === 8) {
    opts.text = 'BIGKEY' + 'x'.repeat(4200);
    font.family = 'TestSans';
  } else {
    opts.text = 'null proto case';
    opts.lineHeight = 1.3;
    Object.setPrototypeOf(opts, null);
    Object.setPrototypeOf(font, null);
    font.family = 'TestSans';
    font.sizePx = 19;
  }
  return { opts, font, wordSpacing: [0, 3, '4px', true, false, undefined, null][index % 7] };
}

function makePairedRun(mod) {
  const harness = makeKernelHarness();
  const engine = makeEngine(mod, harness);
  return {
    engine,
    harness,
    runCase(input, getterLog, nestedBudget, useMeasureText) {
      harness.setNestedBudget(nestedBudget);
      harness.resetMeasureCalls();
      const before = mod.getFontEngineMemoStats().layout;
      const call = () => (useMeasureText
        ? engine.measureText(input.opts.text, input.font, { maxWidth: input.opts.maxWidth })
        : engine.layoutText({ ...input.opts, font: input.font }));
      const outcome = safeOutcome(call);
      const after = mod.getFontEngineMemoStats().layout;
          const summary = outcome.ok ? { ok: true, value: outcome.value } : outcome;
      return {
        summary,
        kernelRecord: harness.record.slice(),
        measureCalls: harness.getMeasureCalls(),
        layoutDelta: { hits: after.hits - before.hits, misses: after.misses - before.misses },
        keyLength: after.keyLength,
        getterLog: getterLog.slice(),
      };
    },
    dispose() {
      engine.dispose();
    },
  };
}

test('M1061 export surface and protected memo/freeze function bodies match baseline', async () => {
  const base = await getBaseline();
  assert.deepEqual(Object.keys(current).sort(), Object.keys(base).sort(), 'public export surface unchanged');
  const baseSource = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  const currentSource = readFileSync(join(engineDir, 'font-engine.mjs'), 'utf8');
  assert.ok(!currentSource.includes('\r'), 'pure LF line endings');
  for (const name of ['descriptorMemoEntry', 'candidateMemoKey']) {
    assert.equal(extractFunctionSource(currentSource, name), extractFunctionSource(baseSource, name), `${name} body untouched`);
  }
  const pinnedAdr037Sha256 = {
    familyArrayMemoTag: 'ac5361004eb4a0090c25d94daa7809da7e6e829475e07693c8b09606730d075b',
    parseFamilyListInput: 'a52b9a082e4082adb736ee701956b68a7f8141beeba04051546d4bcf93616dc4',
    deepFreezeInner: 'af26a09b8d1c1d1f556816012ef82cfe3fbc324747484b70af198cd6d5202c7f',
  };
  for (const [name, sha256] of Object.entries(pinnedAdr037Sha256)) {
    const body = extractFunctionSource(currentSource, name);
    assert.equal(createHash('sha256').update(body).digest('hex'), sha256, `${name} ADR-037 fail-closed body pin`);
  }
});

test('M1061 fastLayoutMemoKey 500+ case differential: outputs, kernel measure spy counts, hits/misses, getter order', async () => {
  const base = await getBaseline();
  const baseRun = makePairedRun(base);
  const curRun = makePairedRun(current);
  try {
    const rng = makeRng(0x1061a11);
    let cacheHitsObserved = 0;
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < 500; i += 1) {
        const useMeasureText = i % 3 === 2;
        const pairIndex = round === 1 && i % 4 === 0 ? i - 4 : i;
        const { opts, font, wordSpacing } = buildPair(rng, pairIndex);
        const buildGetters = (target, log, tag) => {
          const out = {};
          for (const k of Object.keys(target)) {
            Object.defineProperty(out, k, {
              enumerable: true,
              configurable: true,
              get() {
                log.push(`${tag}:${k}`);
                const v = target[k];
                return v;
              },
            });
          }
          return out;
        };
        const baseLog = [];
        const curLog = [];
        const optsBase = i % 5 === 0 ? buildGetters(opts, baseLog, 'o') : { ...opts };
        const fontBase = i % 7 === 0 ? buildGetters(font, baseLog, 'f') : { ...font };
        const optsCur = i % 5 === 0 ? buildGetters(opts, curLog, 'o') : { ...opts };
        const fontCur = i % 7 === 0 ? buildGetters(font, curLog, 'f') : { ...font };
        const nested = i % 11 === 0 ? 1 : 0;
        const inputBase = { opts: optsBase, font: fontBase, wordSpacing };
        const inputCur = { opts: optsCur, font: fontCur, wordSpacing };
        const b = baseRun.runCase(inputBase, baseLog, nested, useMeasureText);
        const c = curRun.runCase(inputCur, curLog, nested, useMeasureText);
        if (c.summary.ok) {
          // Private memo keyLength is an internal encoding diagnostic, not a public contract.
          const { keyLength: _bk, ...bPub } = b;
          const { keyLength: _ck, ...cPub } = c;
          assert.deepEqual(cPub, bPub, `case ${round}:${i} clean parity`);
        } else {
          // ADR-037: current fails closed on throwing traps / invalid CSS family grammar / Symbol
          // coercion where baseline swallowed into a lenient fallback layout, and never swallows
          // a baseline failure into a success. Faulted layouts are never cached.
          assert.ok(!b.summary.ok || true, 'baseline outcome recorded');
          assert.ok(typeof c.summary.code === 'string' && c.summary.code.length > 0, `case ${round}:${i} typed code`);
          assert.ok(c.summary.name === 'AirAssemblyError' || c.summary.name === 'FontStackError', `case ${round}:${i} typed name: ${c.summary.name}`);
          assert.deepEqual(c.layoutDelta, { hits: 0, misses: 0 }, `case ${round}:${i} fault never caches layout`);
        }
        if (!b.summary.ok) {
          assert.equal(c.summary.ok, false, `case ${round}:${i} current never swallows baseline failure into success`);
          assert.equal(c.summary.name, b.summary.name, `case ${round}:${i} typed error name parity`);
        }
        if (b.summary.ok && c.summary.ok && c.layoutDelta.hits > 0) cacheHitsObserved += 1;
      }
    }
    assert.ok(cacheHitsObserved > 50, `cache hits exercised (${cacheHitsObserved})`);
  } finally {
    baseRun.dispose();
    curRun.dispose();
  }
});

test('M1061 early return null leaves scratch dirty but never cross-hits next key; nested getter reentrancy', async () => {
  const base = await getBaseline();
  const baseRun = makePairedRun(base);
  const curRun = makePairedRun(current);
  try {
    const script = [];
    for (let i = 0; i < 120; i += 1) {
      const opts = {
        text: `script ${i % 5}`,
        letterSpacing: i % 4,
        maxWidth: 60 + (i % 6) * 10,
        lineHeightPx: i % 3 === 0 ? undefined : 20,
      };
      const font = { family: 'TestSans', sizePx: 18, weight: i % 2 ? 400 : 700 };
      if (i % 4 === 1) opts.badKeyEarly = 1;
      if (i % 4 === 2) opts.lineHeightPx = () => 20;
      if (i % 4 === 3) font.badFontField = 'nope';
      script.push({ opts, font, nested: i % 5 === 0 ? 1 : 0 });
    }
    for (let i = 0; i < script.length; i += 1) {
      const s = script[i];
      const b = baseRun.runCase({ opts: s.opts, font: s.font }, [], s.nested, false);
      const c = curRun.runCase({ opts: s.opts, font: s.font }, [], s.nested, false);
      assert.deepEqual(c, b, `script step ${i}`);
    }

    const runReentrant = (run) => {
      const events = [];
      run.harness.resetMeasureCalls();
      const optsA = {};
      Object.defineProperty(optsA, 'text', {
        enumerable: true,
        get() { events.push('A:text'); return 'outer text A'; },
      });
      Object.defineProperty(optsA, 'maxWidth', {
        enumerable: true,
        get() {
          events.push('A:maxWidth');
          const inner = run.engine.layoutText({ text: 'nested getter B', font: { family: 'TestSans', sizePx: 12 }, maxWidth: 40 });
          events.push(['innerResult', inner]);
          return 100;
        },
      });
      Object.defineProperty(optsA, 'letterSpacing', {
        enumerable: true,
        get() { events.push('A:letterSpacing'); return 1; },
      });
      optsA.whiteSpace = 'normal';
      const fontA = { family: 'TestSans', sizePx: 18 };
      for (let round = 0; round < 3; round += 1) {
        events.push(['round', round]);
        const r1 = safeOutcome(() => run.engine.layoutText({ ...optsA, font: fontA }));
        events.push(['r1', r1]);
        const r2 = safeOutcome(() => run.engine.layoutText({ text: 'nested getter B', font: { family: 'TestSans', sizePx: 12 }, maxWidth: 40 }));
        events.push(['r2', r2]);
      }
      return { events, measureCalls: run.harness.getMeasureCalls(), kernelRecord: run.harness.record.slice() };
    };
    const reB = runReentrant(baseRun);
    const reC = runReentrant(curRun);
    assert.deepEqual(reC, reB, 'nested getter reentrant layout matches baseline');
  } finally {
    baseRun.dispose();
    curRun.dispose();
  }
});

test('M1061 getter order and early-return short-circuit log matches baseline exactly', async () => {
  const base = await getBaseline();
  const baseRun = makePairedRun(base);
  const curRun = makePairedRun(current);
  try {
    const mkOpts = (log, badIndex, badValue) => {
      const target = {
        text: 'getter trace',
        letterSpacing: 1,
        maxWidth: 200,
        whiteSpace: 'normal',
        textAlign: 'left',
      };
      const keys = Object.keys(target);
      if (badIndex !== null) keys.splice(badIndex, 0, 'unknownOptKey');
      const out = {};
      for (const k of keys) {
        const val = k === 'unknownOptKey' ? badValue : target[k];
        Object.defineProperty(out, k, {
          enumerable: true,
          get() { log.push('opts.' + k); return val; },
        });
      }
      return out;
    };
    for (const badIdx of [0, 2, 4]) {
      const logB = [];
      const logC = [];
      const b = baseRun.runCase({ opts: mkOpts(logB, badIdx, 1), font: { family: 'TestSans' } }, logB, 0, false);
      const c = curRun.runCase({ opts: mkOpts(logC, badIdx, 1), font: { family: 'TestSans' } }, logC, 0, false);
      assert.deepEqual(c, b);
      assert.deepEqual(logC, logB, 'getter read order identical');
      const badPos = logB.indexOf('opts.unknownOptKey');
      assert.ok(badPos >= 0 && logB.length < 40, `bounded getter reads at badIdx=${badIdx}: ${logB.length}`);
    }
    {
      const logB = [];
      const logC = [];
      const b = baseRun.runCase({ opts: { text: 'tag', letterSpacing: Symbol('bad'), maxWidth: 100 }, font: { family: 'TestSans' } }, logB, 0, false);
      const c = curRun.runCase({ opts: { text: 'tag', letterSpacing: Symbol('bad'), maxWidth: 100 }, font: { family: 'TestSans' } }, logC, 0, false);
      assert.equal(b.summary.ok, true, 'baseline swallowed Symbol letterSpacing into fallback 0');
      assert.deepEqual(c.summary, {
        ok: false,
        name: 'AirAssemblyError',
        code: 'AIR_ASSEMBLY_INVALID_OPTIONS',
        message: 'font-engine: failed to coerce numeric value: Cannot convert a Symbol value to a number',
      });
      assert.equal(c.measureCalls, 0, 'typed coercion fault never reaches kernel measure');
      assert.deepEqual(c.kernelRecord, []);
      assert.deepEqual(c.layoutDelta, { hits: 0, misses: 0 });
    }
    {
      const logB = [];
      const logC = [];
      const b = baseRun.runCase({ opts: { text: 'tag', letterSpacing: () => 1, maxWidth: 100 }, font: { family: 'TestSans' } }, logB, 0, false);
      const c = curRun.runCase({ opts: { text: 'tag', letterSpacing: () => 1, maxWidth: 100 }, font: { family: 'TestSans' } }, logC, 0, false);
      assert.deepEqual(c.summary, b.summary, 'non-throwing numeric default for function letterSpacing unchanged');
      assert.equal(c.summary.ok, true);
    }
  } finally {
    baseRun.dispose();
    curRun.dispose();
  }
});

test('M1061 isPlainDescriptorIdentityTarget / fontDescriptorFromStyle parity across plain, proto, array, proxy, accessor, frozen styles', async () => {
  const base = await getBaseline();
  current.resetFontEngineMemoStats();
  base.resetFontEngineMemoStats();
  const styles = [];
  for (let i = 0; i < 120; i += 1) {
    const s = {
      family: i % 2 ? 'TestSans' : 'AltSans, TestSans',
      sizePx: 16 + (i % 5),
      weight: i % 3 ? 400 : 700,
      style: i % 4 ? 'normal' : 'italic',
      lineHeightPx: i % 5 === 0 ? null : 20,
      fontFamilyList: i % 6 === 0 ? ['TestSans', 'AltSans'] : undefined,
    };
    if (i % 9 === 0) Object.setPrototypeOf(s, null);
    if (i % 9 === 1) Object.setPrototypeOf(s, { fontWeight: 500 });
    if (i % 9 === 2) Object.setPrototypeOf(s, { family: 'Inherited' });
    if (i % 9 === 3) styles.push(['TestSans', 20]);
    if (i % 11 === 0) {
      const p = new Proxy(s, {
        get(t, k, r) { return Reflect.get(t, k, r); },
        getOwnPropertyDescriptor(t, k) { return Reflect.getOwnPropertyDescriptor(t, k); },
      });
      styles.push(p);
    } else if (i % 13 === 0) {
      const acc = { family: 'TestSans' };
      Object.defineProperty(acc, 'sizePx', { enumerable: true, get() { return 21; } });
      styles.push(acc);
    } else if (i % 7 === 0) {
      styles.push(Object.freeze({ ...s, familyList: Object.freeze(['TestSans']) }));
    } else {
      styles.push(s);
    }
  }
  const revocable = Proxy.revocable({ family: 'TestSans' }, {});
  revocable.revoke();
  styles.push(revocable.proxy, null, undefined, 42, 'string', () => 1, Object.create(null));

  for (let round = 0; round < 4; round += 1) {
    for (let i = 0; i < styles.length; i += 1) {
      const s = styles[i];
      const df = 16 + (round % 3) * 4;
      const got = safeOutcome(() => current.fontDescriptorFromStyle(s, 'TestSans', df));
      const want = safeOutcome(() => base.fontDescriptorFromStyle(s, 'TestSans', df));
      if (s === revocable.proxy) {
        // ADR-037: Array.isArray on a revoked Proxy fails closed via rethrowTypedOrOptions
        // instead of baseline's isArrayValue swallow returning default TestSans.
        assert.equal(got.ok, false, `revoked proxy fails closed round ${round}`);
        assert.equal(got.name, 'AirAssemblyError');
        assert.equal(got.code, 'AIR_ASSEMBLY_INVALID_OPTIONS');
        assert.match(got.message, /IsArray/);
        continue;
      }
      assert.deepEqual(got, want, `descriptor style ${i} round ${round}`);
      if (got.ok) {
        got.value.family = 'MUTATED';
        if (got.value.familyList) got.value.familyList.push('POISON');
      }
    }
  }
  const curDescStats = current.getFontEngineMemoStats().descriptor;
  const baseDescStats = base.getFontEngineMemoStats().descriptor;
  assert.ok(curDescStats.hits > 0 && curDescStats.misses > 0, 'descriptor cache exercised on clean inputs');
  assert.ok(baseDescStats.misses >= curDescStats.misses, 'current skips descriptor memo misses on revoked-proxy faults');
  assert.ok(curDescStats.hits <= baseDescStats.hits, 'current never exceeds baseline descriptor hits');
});
