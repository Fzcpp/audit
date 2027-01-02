/**
 * M999 FONTENGINE2: differential checks for fontLookupForFace / parseFamilyListInput /
 * applyTextLayoutKernel wrapper optimizations against the pinned baseline commit.
 *
 * The baseline module source is extracted with `git show <fixed-sha>:src/air-assembly/font-engine.mjs`
 * into an OS temp directory (relative imports absolutized) and never written into the repo.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as current from '../../src/air-assembly/font-engine.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import { createTextLayoutKernel } from '../../src/air-font/text-layout.mjs';

const BASELINE_SHA = '131d7509a203f128c4ae5271bca90f2f9b2c4e43';
const here = dirname(fileURLToPath(import.meta.url));
const engineDir = join(here, '..', '..', 'src', 'air-assembly');
const CORE_WASM_PATH = join(here, '..', '..', 'crates', 'audit-core', 'dist', 'audit_core.wasm');

function loadBaseline() {
  const source = execFileSync('git', ['show', `${BASELINE_SHA}:src/air-assembly/font-engine.mjs`], {
    cwd: engineDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const rewritten = source.replace(
    /(from\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_m, prefix, _quote, spec) => `${prefix}'${pathToFileURL(join(engineDir, spec)).href}'`,
  );
  const dir = mkdtempSync(join(tmpdir(), 'font-engine-m999-baseline-'));
  const file = join(dir, 'font-engine-baseline.mjs');
  writeFileSync(file, rewritten, 'utf8');
  return {
    file,
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
}

const baselineBundle = loadBaseline();
let baselinePromise = null;
function getBaseline() {
  if (!baselinePromise) baselinePromise = import(pathToFileURL(baselineBundle.file).href);
  return baselinePromise;
}

test.after(() => {
  baselineBundle.cleanup();
});

function assetFor({ fontHash = 0x0badf00d, advance = 620 } = {}) {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash,
    codePoints: [0x09, 0x20, 0x41, 0x42, 0x56, 0x61, 0x62, 0x4e00, 0x4e2d],
    advancesUnits: [500, 250, advance, advance, advance, advance, advance, advance, advance],
    kernPairsUnits: [[0x41, 0x56, -80], [0x41, 0x42, -40]],
    coverageIntervals: [{ start: 0x09, end: 0x7e }, { start: 0x4e00, end: 0x4e2d }],
  };
}

function makeEngine(mod, extra = {}) {
  return mod.createAssemblyFontEngine({
    fontAsset: { family: 'TestSans', asset: encodeFontAsset(assetFor()) },
    fontAssets: {
      AltSans: encodeFontAsset(assetFor({ fontHash: 0x11112222, advance: 500 })),
      BoldSans: encodeFontAsset(assetFor({ fontHash: 0x33334444, advance: 700 })),
    },
    fontFamily: 'TestSans',
    defaultFontSizePx: 20,
    ...extra,
  });
}

function outcome(fn) {
  try {
    const value = fn();
    return { ok: true, value };
  } catch (err) {
    return {
      ok: false,
      error: {
        name: err && err.name,
        code: err && err.code,
        message: err && err.message,
        codePoint: err && err.codePoint,
        requestedFamilies: err && err.requestedFamilies ? [...err.requestedFamilies] : err && err.requestedFamilies,
        checkedAssetFamilies: err && err.checkedAssetFamilies ? [...err.checkedAssetFamilies] : err && err.checkedAssetFamilies,
      },
    };
  }
}

function assertJsonSame(got, want, label) {
  assert.deepStrictEqual(got, want, `${label}: deepStrictEqual`);
  assert.equal(JSON.stringify(got), JSON.stringify(want), `${label}: JSON key/value order`);
}

test('M999 export surface and parseFamilyListInput parity including memo hits and fresh copies', async () => {
  const base = await getBaseline();
  assert.deepStrictEqual(Object.keys(current).sort(), Object.keys(base).sort());

  const longName = 'A'.repeat(1100);
  const inputs = [
    'TestSans', 'AltSans, TestSans', '"Foo, Bar", serif', "'Quoted', serif",
    '  TestSans  ,   AltSans  ', 'Consolas, Segoe UI Symbol, sans-serif',
    '', '   ', '\t\n', 'serif', 'monospace', 'UnknownFamily, sans-serif',
    '"Unclosed', "'Unclosed", 'A\\B, "C\\"D"', longName, `${'B'.repeat(1010)}, serif`,
    ['TestSans', 'AltSans'], ['Foo, Bar', 'serif'], ['"Quoted"', "'Other'"],
    ['TestSans', 'TestSans'], [], ['', '  '], ['A', '', 'B'], new Array(3),
    [null, undefined, 42, 'TestSans'], [longName, 'TestSans'],
    null, undefined, 42, true, {}, { length: 1, 0: 'TestSans' },
  ];
  const proxyArray = new Proxy(['AltSans', 'TestSans'], {});
  inputs.push(proxyArray);

  current.resetFontEngineMemoStats();
  base.resetFontEngineMemoStats();
  for (let round = 0; round < 3; round += 1) {
    for (let i = 0; i < inputs.length; i += 1) {
      const input = inputs[i];
      const got = outcome(() => current.parseFamilyListInput(input));
      const want = outcome(() => base.parseFamilyListInput(input));
      assertJsonSame(got, want, `parseFamilyListInput[${round}][${i}]`);
      if (got.ok && got.value !== null) {
        const gotAgain = current.parseFamilyListInput(input);
        const wantAgain = base.parseFamilyListInput(input);
        assert.notStrictEqual(gotAgain.names, got.value.names, 'names array is a fresh copy on hit');
        assert.notStrictEqual(wantAgain.names, want.value.names);
        got.value.names.push('MUTATED');
        want.value.names.push('MUTATED');
        const gotClean = current.parseFamilyListInput(input);
        const wantClean = base.parseFamilyListInput(input);
        assertJsonSame(gotClean, wantClean, 'mutating returned names never poisons memo');
      }
    }
  }
  assert.deepStrictEqual(
    current.getFontEngineMemoStats().familyList,
    base.getFontEngineMemoStats().familyList,
    'familyList memo hit/miss counters match baseline',
  );
});

test('M999 fontLookupForFace candidate resolution matches baseline across providers and mutations', async () => {
  const base = await getBaseline();
  const hookRefs = new Map([[7, 'AltSans, TestSans'], [8, 'BoldSans']]);
  const makeHook = () => {
    const log = [];
    const fn = (ref) => {
      log.push(ref);
      return hookRefs.get(ref) ?? null;
    };
    return { fn, log };
  };

  const configs = [
    {},
    { fontFamily: 'AltSans', defaultFontSizePx: 24 },
    { resolveFontFamilyList: makeHook().fn },
  ];

  for (let c = 0; c < configs.length; c += 1) {
    const curHook = makeHook();
    const baseHook = makeHook();
    const extra = c === 2 ? { resolveFontFamilyList: curHook.fn } : configs[c];
    const extraBase = c === 2 ? { resolveFontFamilyList: baseHook.fn } : configs[c];
    const cur = makeEngine(current, extra);
    const ref = makeEngine(base, extraBase);
    try {
      current.resetFontEngineMemoStats();
      base.resetFontEngineMemoStats();
      const sharedFaces = [
        { family: 'TestSans', sizePx: 20, weight: 400, style: 'normal' },
        { family: 'AltSans', sizePx: 24, weight: 700, style: 'italic' },
        { fontFamilyList: 'AltSans, TestSans', sizePx: 18 },
        { familyList: ['BoldSans', 'AltSans'], sizePx: 16 },
        { fontFamilyStrId: 7, sizePx: 20 },
        { fontFamilyStrId: 0xffffffff, family: 'AltSans', sizePx: 20 },
      ];
      const cps = [0x20, 0x41, 0x42, 0x56, 0x4e2d, 0x9999];
      const runProvider = (engine) => {
        const out = [];
        const p = engine.metricsProvider;
        const localFaces = sharedFaces.map((f) => ({ ...f }));
        for (let round = 0; round < 3; round += 1) {
          for (const face of [...localFaces.map((f) => ({ ...f })), ...localFaces]) {
            for (const cp of cps) {
              out.push(outcome(() => p.getAdvance(face, cp)));
              out.push(outcome(() => p.getAdvanceForCodePoint(face, cp)));
              out.push(outcome(() => p.getFontId(face, cp)));
              out.push(outcome(() => p.resolveForCodePoint(face, cp)));
              out.push(outcome(() => p.getKern(face, 0x41, cp)));
            }
            out.push(outcome(() => p.getMetrics(face)));
          }
          localFaces[0].weight = round === 1 ? 700 : 400;
          localFaces[1].fontFamilyList = round === 2 ? 'TestSans' : undefined;
        }
        return out;
      };
      const got = runProvider(cur);
      const want = runProvider(ref);
      assertJsonSame(got, want, `provider parity config=${c}`);
      assert.deepStrictEqual(curHook.log, baseHook.log, `resolveFontFamilyList calls config=${c}`);
      const gotStats = current.getFontEngineMemoStats();
      const wantStats = base.getFontEngineMemoStats();
      assert.deepStrictEqual(gotStats.orderedCandidates, wantStats.orderedCandidates, `orderedCandidates stats config=${c}`);
      assert.deepStrictEqual(gotStats.descriptor, wantStats.descriptor, `descriptor stats config=${c}`);
    } finally {
      cur.dispose();
      ref.dispose();
    }
  }
});

function wrapExportsWithSpy(exportsTable, log) {
  const wrapped = {};
  for (const key of Object.keys(exportsTable)) {
    const value = exportsTable[key];
    if (typeof value === 'function') {
      wrapped[key] = function (...args) {
        log.push({ export: key, args: [...args] });
        return value(...args);
      };
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
}

async function instantiateWasm() {
  const bytes = readFileSync(CORE_WASM_PATH);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return instance;
}

const LAYOUT_CASES = [
  { text: 'AV To AB', font: { family: 'TestSans', sizePx: 20 }, whiteSpace: 'nowrap', lineHeightPx: 24 },
  { text: 'A B A B C D E', font: { family: 'TestSans', sizePx: 20 }, whiteSpace: 'normal', maxWidth: 45, textAlign: 'center' },
  { text: 'Right aligned words here', font: { family: 'AltSans', sizePx: 18 }, whiteSpace: 'normal', width: '90px', textAlign: 'right' },
  { text: 'Justify this line of words please', font: { family: 'TestSans', sizePx: 16 }, whiteSpace: 'normal', maxWidth: 70, textAlign: 'justify' },
  { text: 'Tab\there\tend', font: { family: 'TestSans', sizePx: 20 }, whiteSpace: 'pre-wrap', textAlign: 'left' },
  { text: 'Tab\there\tend', font: { family: 'TestSans', sizePx: 20 }, whiteSpace: 'pre', width: 120, textAlign: 'center' },
  { text: 'Upper lower Mixed', font: { family: 'TestSans', sizePx: 20 }, textTransform: 'uppercase', letterSpacing: 1.5, wordSpacing: 3 },
  { text: 'lower upper mixed', font: { family: 'TestSans', sizePx: 20 }, textTransform: 'lowercase', fontKerning: 'none' },
  { text: 'AV 123 AV', font: { family: 'TestSans', sizePx: 20, fontVariantNumeric: 'tabular-nums' }, lineHeight: 1.5 },
  { text: '中 文 AB 中', font: { familyList: 'TestSans, AltSans', sizePx: 22 }, maxWidth: 60, whiteSpace: 'pre-line', lineHeightPx: 28 },
  { text: 'Numeric whiteSpace', font: { family: 'TestSans', sizePx: 20 }, whiteSpace: 3, textAlign: 1 },
  { text: 'Numeric align end', font: { family: 'TestSans', sizePx: 20 }, whiteSpace: 'PREWRAP', textAlign: 'end' },
  { text: 'em and percent width', font: { family: 'TestSans', sizePx: 20 }, width: '5em', maxWidth: '150%', textAlign: 'center' },
  { text: '', font: { family: 'TestSans', sizePx: 20 } },
  { text: 'kerning off via opts', font: { family: 'TestSans', sizePx: 20 }, kerning: false, includeKerning: false },
  { text: 'unknown option skips memo', font: { family: 'TestSans', sizePx: 20 }, customUncachedFlag: 1 },
];

function makeKernelFacadeSpy(facade, record) {
  return {
    get available() { return facade.available; },
    get disposed() { return facade.disposed; },
    get abiVersion() { return facade.abiVersion; },
    get handle() { return facade.handle; },
    get fontAssetId() { return facade.fontAssetId; },
    exports: facade.exports,
    memory: facade.memory,
    clusterBoundaries: (...args) => facade.clusterBoundaries(...args),
    kinsokuIntervals: (...args) => facade.kinsokuIntervals(...args),
    breakOpportunities(text, options) {
      record.push({
        fn: 'breakOpportunities',
        text,
        argCount: arguments.length,
        keys: options && typeof options === 'object' ? Object.keys(options) : null,
        options: options && typeof options === 'object' ? { ...options } : options,
      });
      return facade.breakOpportunities(text, options);
    },
    measure(text, options) {
      record.push({
        fn: 'measure',
        text,
        argCount: arguments.length,
        keys: options && typeof options === 'object' ? Object.keys(options) : null,
        options: options && typeof options === 'object' ? { ...options } : options,
      });
      const out = facade.measure(text, options);
      record.push({ fn: 'measure:result', advances: out.advances.slice() });
      return out;
    },
    dispose() { return facade.dispose(); },
  };
}

test('M999 applyTextLayoutKernel keeps wasm export call/argument sequences and results identical', async (t) => {
  const base = await getBaseline();
  let curInst;
  let baseInst;
  try {
    curInst = await instantiateWasm();
    baseInst = await instantiateWasm();
  } catch (err) {
    t.skip(`audit_core.wasm unavailable: ${err && err.message}`);
    return;
  }

  const curWasmLog = [];
  const baseWasmLog = [];
  const cur = makeEngine(current, { textLayoutExports: wrapExportsWithSpy(curInst.exports, curWasmLog) });
  const ref = makeEngine(base, { textLayoutExports: wrapExportsWithSpy(baseInst.exports, baseWasmLog) });
  try {
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < LAYOUT_CASES.length; i += 1) {
        const input = LAYOUT_CASES[i];
        const got = outcome(() => cur.layoutText({ ...input, font: { ...input.font } }));
        const want = outcome(() => ref.layoutText({ ...input, font: { ...input.font } }));
        assertJsonSame(got, want, `wasm layoutText[${round}][${i}]`);
        if (got.ok) {
          assert.equal(Object.isFrozen(got.value), input.customUncachedFlag !== undefined ? false : true,
            `freeze contract layoutText[${i}]`);
          const measureGot = outcome(() => cur.measureText(input.text, input.font, { maxWidth: input.maxWidth }));
          const measureWant = outcome(() => ref.measureText(input.text, input.font, { maxWidth: input.maxWidth }));
          assertJsonSame(measureGot, measureWant, `wasm measureText[${round}][${i}]`);
        }
      }
    }
  } finally {
    cur.dispose();
    ref.dispose();
  }

  assertJsonSame(curWasmLog, baseWasmLog, 'wasm export call count + argument sequence');
  const exportsCalled = new Set(curWasmLog.map((entry) => entry.export));
  assert.ok(exportsCalled.has('air_layout_text_measure'), 'wasm air_layout_text_measure was called');
  assert.ok(exportsCalled.has('air_layout_text_break_opportunities'), 'wasm air_layout_text_break_opportunities was called');
});

test('M999 applyTextLayoutKernel facade.measure/breakOpportunities options and call sequence match', async () => {
  const base = await getBaseline();
  const curInst = await instantiateWasm();
  const baseInst = await instantiateWasm();
  const fontBytes = encodeFontAsset(assetFor());
  const curFacadeRaw = createTextLayoutKernel(curInst.exports, { fontAssetBytes: fontBytes });
  const baseFacadeRaw = createTextLayoutKernel(baseInst.exports, { fontAssetBytes: fontBytes });

  const curCalls = [];
  const baseCalls = [];
  const cur = makeEngine(current, { textLayoutKernel: makeKernelFacadeSpy(curFacadeRaw, curCalls) });
  const ref = makeEngine(base, { textLayoutKernel: makeKernelFacadeSpy(baseFacadeRaw, baseCalls) });
  try {
    for (let round = 0; round < 2; round += 1) {
      for (let i = 0; i < LAYOUT_CASES.length; i += 1) {
        const input = LAYOUT_CASES[i];
        const got = outcome(() => cur.layoutText({ ...input, font: { ...input.font } }));
        const want = outcome(() => ref.layoutText({ ...input, font: { ...input.font } }));
        assertJsonSame(got, want, `facade layoutText[${round}][${i}]`);
      }
    }
  } finally {
    cur.dispose();
    ref.dispose();
  }

  assert.ok(curCalls.some((c) => c.fn === 'measure'), 'facade.measure called');
  assert.ok(curCalls.some((c) => c.fn === 'breakOpportunities'), 'facade.breakOpportunities called');
  assertJsonSame(curCalls, baseCalls, 'facade measure/breakOpportunities call log + option fields');
});
