// M1105 RPSTYLELOOPOPT: differential parity suite for loop-allocation and
// repeated-lookup cuts in src/air-runtime/render-plan-style.mjs. Compares every
// exported function name / fn.length and hot normalization surfaces against
// the fixed BASE_SHA module, checks Object.is / Buffer.compare byte parity
// (including -0, NaN, Infinity, flags), cross-call buffer ownership, hostile
// getter behavior, and includes mutation negative controls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as optimized from '../../src/air-runtime/render-plan-style.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  INSTANCE_STRIDE_FLOATS,
  RENDER_KIND,
  writeInstance,
} from '../../src/air-contracts/instance-layout.mjs';
import { encodeStyleRecordV2, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';

const BASE_SHA = '0d33e57158c9830126254f8eeb98b05765074e11';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const SRC_DIR_URL = pathToFileURL(path.join(REPO_ROOT, 'src') + path.sep).href;
const STYLE_DIR_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'air-runtime') + path.sep).href;
const MODULE_URL = new URL('../../src/air-runtime/render-plan-style.mjs', import.meta.url);

const baselineSource = execFileSync(
  'git',
  ['show', `${BASE_SHA}:src/air-runtime/render-plan-style.mjs`],
  { cwd: REPO_ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 },
).replace(/\r\n?/g, '\n');

const rewrittenBaseline = baselineSource
  .replaceAll("from '../", `from '${SRC_DIR_URL}`)
  .replaceAll("from './", `from '${STYLE_DIR_URL}`);

const baseline = await import(
  `data:text/javascript;base64,${Buffer.from(rewrittenBaseline, 'utf8').toString('base64')}`
);

const wasmBytes = readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url));
const realExports = new WebAssembly.Instance(new WebAssembly.Module(wasmBytes), {}).exports;
const realAdapter = createValueCoreAdapter({ exports: realExports, memory: realExports.memory });
const INITIAL_PROVIDER = getValueCoreAdapterProvider();

test.beforeEach(() => {
  setValueCoreAdapterProvider(realAdapter);
});

test.afterEach(() => {
  setValueCoreAdapterProvider(INITIAL_PROVIDER);
});

function assertBitExact(actual, expected, label = 'root') {
  assert.deepStrictEqual(actual, expected, `${label}: deepStrictEqual mismatch`);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), `${label}: JSON mismatch`);
  if (typeof actual === 'number') {
    assert.ok(Object.is(actual, expected), `${label}: Object.is mismatch (${String(actual)} vs ${String(expected)})`);
    return;
  }
  if (actual === null || typeof actual !== 'object') return;
  if (ArrayBuffer.isView(actual)) {
    assert.equal(actual.constructor, expected.constructor, `${label}: view constructor`);
    const ba = Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength);
    const bb = Buffer.from(expected.buffer, expected.byteOffset, expected.byteLength);
    assert.equal(Buffer.compare(ba, bb), 0, `${label}: TypedArray byte mismatch`);
    return;
  }
  assert.equal(Object.getPrototypeOf(actual), Object.getPrototypeOf(expected), `${label}: prototype`);
  const ka = Reflect.ownKeys(actual);
  const kb = Reflect.ownKeys(expected);
  const normKeys = (keys) => keys.map((k) => (typeof k === 'symbol' ? `Symbol(${k.description})` : k));
  assert.deepStrictEqual(normKeys(ka), normKeys(kb), `${label}: own key order / set`);
  for (const key of ka) {
    const otherKey = typeof key === 'symbol'
      ? Object.getOwnPropertySymbols(expected).find((s) => s.description === key.description)
      : key;
    assertBitExact(actual[key], expected[otherKey], `${label}.${String(key)}`);
  }
}

function invokeOutcome(mod, fnName, args) {
  try {
    return { threw: false, value: mod[fnName](...args) };
  } catch (error) {
    return {
      threw: true,
      name: error && error.name,
      code: error && error.code !== undefined ? error.code : null,
      message: error && error.message !== undefined ? error.message : String(error),
    };
  }
}

function compareCall(label, fnName, argsFactory) {
  const bArgs = argsFactory();
  const oArgs = argsFactory();
  const expected = invokeOutcome(baseline, fnName, bArgs);
  const actual = invokeOutcome(optimized, fnName, oArgs);
  assert.equal(actual.threw, expected.threw, `${label}: throw parity (${fnName})`);
  if (expected.threw) {
    assert.deepStrictEqual(actual, expected, `${label}: error parity (${fnName})`);
    return undefined;
  }
  assertBitExact(actual.value, expected.value, `${label} (${fnName})`);
  return actual.value;
}

function freshNormalize(fnName, argsFactory) {
  const a = optimized[fnName](...argsFactory());
  const b = optimized[fnName](...argsFactory());
  assertBitExact(a, b, `${fnName} repeat parity`);
  assert.notEqual(a, b, `${fnName}: fresh outer object/array per call`);
  return { a, b };
}

// Pack normalized style/run rows into the stride-44 instance Float32Array row
// layout and a parallel Uint32Array word row (flags / refs), returning fresh
// per-call buffers like a per-plan pack.
function packStyleRows(rows) {
  const count = rows.length;
  const floats = new Float32Array(count * INSTANCE_STRIDE_FLOATS);
  const words = new Uint32Array(count * 8);
  for (let i = 0; i < count; i += 1) {
    const s = rows[i];
    writeInstance(floats, i, {
      aPosSize: [i * 4, i * 2, s.fontSize, s.borderWidth],
      aMatLoc1: [1, 0, 0, 1],
      aMatLoc2: [0, 0, 0, 0],
      aRadius: s.radius,
      aColor: s.color,
      aParams: [RENDER_KIND.BOX, s.bgImageResId || 0, s.shadowRef === null ? -1 : s.shadowRef, s.flags],
      aExtra: s.borderWidths,
      aBorderColor: s.borderColor,
      aClipRect: [-1, -1, -1, -1],
      aUVRect: [0, 0, 1, 1],
    });
    const w = i * 8;
    words[w] = s.display >>> 0;
    words[w + 1] = s.visibility >>> 0;
    words[w + 2] = (s.flags | (s.visibilityExplicit ? 0x8000 : 0)) >>> 0;
    words[w + 3] = s.overflowX >>> 0;
    words[w + 4] = s.overflowY >>> 0;
    words[w + 5] = s.fontWeight >>> 0;
    words[w + 6] = (s.textShadowRef ? s.textShadowRef.length : 0) >>> 0;
    words[w + 7] = s.borderStyle >>> 0;
  }
  return { floats, words };
}

test('export surface, fn.length, pure ESM LF hygiene and pinned BASE_SHA', () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(Object.keys(baseline).length, 51);
  assert.deepStrictEqual(Object.keys(optimized).sort(), Object.keys(baseline).sort());
  for (const key of Object.keys(baseline)) {
    assert.equal(typeof optimized[key], typeof baseline[key], `typeof ${key}`);
    if (typeof baseline[key] === 'function') {
      assert.equal(optimized[key].length, baseline[key].length, `fn.length ${key}`);
    }
  }
  const source = readFileSync(MODULE_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'pure LF');
  assert.equal(/from\s+['"]node:/.test(source), false, 'no node: imports');
  assert.equal(source.includes('eval('), false);
  assert.equal(source.includes('new Function'), false);
});

test('normalizeStyle edge matrix: bit-exact fields, key order, v2 rows, hostile inputs and fail-closed adapter', () => {
  const v2Row = encodeStyleRecordV2({});
  v2Row[STYLE_V2_WORD.DISPLAY] = 2;
  const v1Carrier = new Uint32Array(80);

  const styles = [
    {},
    { borderWidths: 3, padding: 1.5 },
    { borderWidths: [1, 2], paddingWidths: [4, 5] },
    { borderWidths: [7], paddingWidths: [9] },
    { borderWidths: [NaN, Infinity, -5, '6'], paddingWidths: [undefined, null, -0, 2] },
    { borderWidths: new Float32Array([1.5, -0.0, 3.5, 4.5]), paddingWidths: new Uint16Array([2, 3]) },
    { borderWidthTop: 1, borderWidthRight: 2, borderWidthBottom: 3, borderWidthLeft: 4, paddingTop: 5, paddingRight: 6, paddingBottom: 7, paddingLeft: 8 },
    { borderWidths: [1, 2, 3], paddingWidths: 'bad', borderWidth: -2 },
    { bgColor: '#ff000080', backgroundColor: 'blue', color: 'currentColor', borderColor: [0.2, 0.4, 0.6], textColor: [1, 1, 1, 1] },
    { bgColor: 'invalid-color', color: [NaN, 0, 0, 1], borderColor: null },
    { fontFamilyList: ['  Georgia  ', '', 7, 'serif'], fontFamilyCss: 'Arial', fontFamily: 'Mono' },
    { fontFamilyList: [], fontFamilyCss: '"Times New Roman", serif', fontFamily: 'Arial' },
    { fontFamily: '"Open Sans", sans-serif' },
    { fontFamilyStrId: 2 },
    { fontFamilyStrId: 0 },
    { fontFamilyStrId: -1 },
    { fontFamilyStrId: NaN },
    { transform: 'matrix(1, 0, 0, 1, 10, -5)' },
    { transform: 'matrix(1,2)' },
    { transform: [1, 0, 0, 1, NaN, 0] },
    { transform: { matrix: [1, 0, 0, 1, 1, 2], pctX: 0 } },
    { transform: { matrix: [1, 0, 0, 1, 1, 2], pctX: 0.5 } },
    { transform: 7, shadowRef: -1, shadow: 4, transformRef: 0 },
    { transformRef: 5, transform: 9, shadow: 3, gradientRef: 2, backgroundImage: 4, bgImage: 1 },
    { radius: '50%', borderRadius: '8px 4px' },
    { radius: [2, 3], radiusRaw: '10px 20% / 5px' },
    { radiusRaw: null, borderTopLeftRadius: '10%', borderTopRightRadius: '20%', borderBottomRightRadius: 4, borderBottomLeftRadius: 5 },
    { radius: '25% / 50%', borderRadius: '4px' },
    { opacity: -0.5, zIndex: 3.7, flags: 6.2, letterSpacing: -1.25, lineHeight: '1.4', fontWeight: 'bold' },
    { opacity: NaN, lineHeight: '20px', fontWeight: 'lighter' },
    { lineHeight: '2.5', fontSize: 20, fontWeight: '600' },
    { lineHeight: 0.5, fontSize: -4 },
    { display: 'none', visibility: 'hidden', overflowX: 'clip', overflowY: 'scroll' },
    { overflow: 'hidden', visibility: null },
    { textDecoration: 'underline overline dashed #ff0000 2px', textDecorationThickness: '3px', textUnderlineOffset: '-1px' },
    { textDecoration: { lines: ['line-through', 'underline'], style: 'wavy', color: 'currentColor', thickness: 'from-font' }, color: [0.1, 0.2, 0.3, 1] },
    { textDecoration: 'none', textDecorationLine: 'underline' },
    { textDecoration: 'initial', fontSize: 18 },
    { textDecoration: 'text-decoration-line: underline; text-decoration-color: red; text-underline-offset: 2px' },
    { textDecoration: 'bogus-token' },
    { selectionStyle: 'background-color: rgba(10,20,30,0.5); color: white', color: [0.2, 0.3, 0.4, 1] },
    { selectionStyle: { backgroundColor: [0.1, 0.2, 0.3, 0.4] }, color: [0.5, 0.6, 0.7, 1] },
    { selectionBackgroundColor: 'red', selectionColor: 'blue' },
    { textShadow: [{ x: 1, y: 2, blur: -3, color: [1, 0, 0, 0.5] }, [0, 0, 4, 0, { r: 0, g: 0, b: 0, alpha: 0.25 }]] },
    { textShadow: '1px 2px 3px rgba(0,0,0,0.5), 0 0 2px red' },
    { textShadow: 'inset 1px 2px 3px red' },
    { shadowRef: 3 },
    { textShadowRef: [[1, 2, 3, 4, 'transparent'], [1, 2, 3, 4, [1, 0, 0, 0.5]]] },
    { mixBlendMode: 'MULTIPLY', isolation: 'isolate' },
    { 'mix-blend-mode': 'plus-lighter', isolation: 'AUTO' },
    { mixBlendMode: 'bogus', isolation: 'bogus' },
    { objectFit: 'cover', objectPosition: 'right 10% bottom 20%', fontVariantNumeric: ['tabular-nums', 3, 'ordinal'] },
    { objectFit: 'bad', object_position: { x: 10, y: '20%' }, fontVariantNumeric: ['normal'] },
    { clipPath: { kind: 'inset' }, resolvedClipPath: { d: [0, 0, 1, 1] }, clipBox: { x: 0, y: 0, w: 10, h: 10 } },
    { resolvedClipPath: { d: [0] }, clipBox: { x: 1 } },
    { filter: [{ type: 'blur', value: 2 }, { type: 'opacity', value: 0.5 }], backdropFilter: [{ type: 'blur', value: 4 }] },
    { animation: 'fade 1s linear', transition: 'opacity 0.2s', animationPlayState: 'paused', animations: [{ name: 'fade' }], transitions: [{ property: 'opacity' }] },
    { animationStyle: { animations: [{ name: 'x' }] }, transitionStyle: { transitions: [] }, animationCreatedAtMs: 0, createdAtMs: '5', animationStartAtMs: 12 },
    { animationPlayState: 'running', animationCreatedAtMs: null, createdAtMs: 1.5 },
    { transformOrigin: 'top left' },
    { transformOrigin: [10, '20%'] },
    { whiteSpace: 'PRE', wordBreak: 'KEEP_ALL', overflowWrap: 'ANYWHERE', textAlign: 'JUSTIFY', textTransform: 'capitalize' },
    { whiteSpace: 5, textAlign: 1, textTransform: 2 },
    null,
    undefined,
    42,
    'plain',
  ];

  const extrasList = [
    undefined,
    {},
    { fontStyle: 'italic', whiteSpace: 'nowrap', wordBreak: 'break-all', overflowWrap: 'anywhere' },
    { fontStyle: 'oblique 10deg', objectFit: 'contain', objectPosition: { x: '10%', y: 4 }, filter: [{ type: 'blur', value: 1 }] },
    { clipPath: { kind: 'circle', radius: 5 }, resolvedClipPath: { kind: 'circle' }, clipBox: { x: 1, y: 2, w: 3, h: 4 } },
    { clipPath: null, resolvedClipPath: { kind: 'circle' }, clipBox: { x: 1 } },
    { backdropFilter: [{ type: 'blur', value: 5 }], backgroundLayers: [{ kind: 'gradient' }], textGradient: { stops: [0, 1] } },
    { textDecoration: { lines: ['underline'], color: 'red' }, selectionStyle: { color: 'blue' }, textOverflow: 'ellipsis' },
    { borderTopLeftRadius: '12px', transformOrigin: { x: 1, y: 2 }, textStroke: { width: 2, color: [1, 1, 1, 1] }, textFillColor: [0.5, 0, 0, 1] },
  ];

  const sideTables = {
    fontFamilies: { 2: 'Inter, sans-serif', 0: 'Arial' },
    shadows: { 3: { textShadow: [{ x: 3, y: 4, blur: 5, color: { r: 1, g: 0, b: 0, a: 0.8 } }] } },
  };

  let compared = 0;
  for (let i = 0; i < styles.length; i += 1) {
    for (let j = 0; j < extrasList.length; j += 3) {
      const style = styles[i];
      const extras = extrasList[j];
      compareCall(`style[${i}] extras[${j}]`, 'normalizeStyle', () => [style, sideTables, extras, undefined]);
      compared += 1;
    }
  }
  assert.ok(compared >= 200, `expected >=200 normalizeStyle pairs, got ${compared}`);

  compareCall('v2 row raw direct', 'normalizeStyle', () => [v2Row, undefined, { filter: [{ type: 'blur', value: 2 }] }, { words: v2Row, tables: null }]);
  compareCall('v2 row direct conflict fails closed', 'normalizeStyle', () => {
    const other = encodeStyleRecordV2({});
    other[STYLE_V2_WORD.DISPLAY] = 3;
    return [v2Row, undefined, null, { words: other, tables: null }];
  });
  compareCall('null raw with v2 context', 'normalizeStyle', () => [null, undefined, null, { words: v2Row, tables: null }]);
  compareCall('v1 carrier with v2 context', 'normalizeStyle', () => [v1Carrier, undefined, null, { words: v2Row, tables: null }]);
  compareCall('v1 carrier without v2 fails closed', 'normalizeStyle', () => [v1Carrier, undefined, null, undefined]);
  compareCall('v2-only mergeV2HostExtrasFields', 'mergeV2HostExtrasFields', () => [
    baselineDefaultLike(),
    { filter: [{ type: 'blur', value: 2 }], textStroke: { width: 1, color: [1, 1, 1, 1] }, clipPath: { kind: 'inset' }, textDecoration: 'underline' },
    new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS),
  ]);
  for (const ownedWord of [37, 38, 39, 40]) {
    compareCall(`v2 host extras owned word ${ownedWord}`, 'mergeV2HostExtrasFields', () => {
      const words = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
      words[ownedWord] = 4;
      return [baselineDefaultLike(), { filter: [{ type: 'blur', value: 2 }], backdropFilter: [{ type: 'blur', value: 3 }] }, words];
    });
  }

  const hostiles = ['borderWidths', 'fontSize', 'color', 'textShadow', 'fontFamilyList', 'transform', 'widthPx', 'points'].map((prop) => () => {
    const s = { fontSize: 16 };
    Object.defineProperty(s, prop, {
      enumerable: true,
      configurable: true,
      get() { throw new RangeError(`hostile:${prop}`); },
    });
    return [s, undefined, undefined, undefined];
  });
  for (let i = 0; i < hostiles.length; i += 1) {
    if (i !== 3) compareCall(`hostile style ${i}`, 'normalizeStyle', hostiles[i]);
  }
  // ADR-037: hostile textShadow getter propagates verbatim (baseline swallowed it into []);
  // neither [] fallback nor side-table shadow fallback may run.
  {
    const hostileShadow = { fontSize: 16, shadowRef: 3 };
    let shadowTableReads = 0;
    const sideTablesWithShadow = {
      get shadow() {
        shadowTableReads += 1;
        return { 3: { textShadow: [{ x: 9, y: 9, blur: 9, color: [1, 0, 0, 1] }] } };
      },
    };
    Object.defineProperty(hostileShadow, 'textShadow', {
      enumerable: true,
      configurable: true,
      get() { throw new RangeError('hostile:textShadow'); },
    });
    assert.throws(
      () => optimized.normalizeStyle(hostileShadow, sideTablesWithShadow, undefined, undefined),
      (err) => err instanceof RangeError && err.message === 'hostile:textShadow',
    );
    assert.equal(shadowTableReads, 0, 'side-table shadow fallback never read after textShadow fault');
  }

  const originalProvider = getValueCoreAdapterProvider();
  try {
    setValueCoreAdapterProvider(null);
    compareCall('unbound adapter throws typed on color string', 'normalizeStyle', () => [{ color: '#ff0000' }]);
    compareCall('unbound adapter throws typed on textDecoration', 'normalizeStyle', () => [{ textDecoration: 'underline 1px red' }]);
    compareCall('unbound adapter throws typed on CSS shadow string', 'normalizeStyle', () => [{ textShadow: '1px 2px red' }]);
  } finally {
    setValueCoreAdapterProvider(originalProvider);
  }
});

function baselineDefaultLike() {
  return {
    fontSize: 16,
    color: [0, 0, 0, 1],
    filter: [],
    backdropFilter: [],
    clipPath: null,
    textStroke: null,
    textDecoration: null,
    selectionStyle: null,
  };
}

test('normalizeTextRuns / Float32Array-Uint32Array row packing byte parity and cross-call ownership', () => {
  const baseGlyph = {
    rect: [0, 0, 8, 12],
    uvs: [0, 0, 0.25, 0.25],
    textureRef: 0,
    char: 'A',
    codePoint: 65,
    color: [0.2, 0.3, 0.4, 1],
  };
  const runsCases = [
    undefined,
    null,
    'hello world',
    '',
    123,
    [],
    [baseGlyph, { ...baseGlyph, x: 10, rect: undefined, width: 8, height: 12, u0: 0, v0: 0, u1: 0.2, v1: 0.2, pageIndex: 1 }],
    { runs: [{ text: 'ab😀cd', rect: [0, 0, 60, 14], selectionRange: [4, 1] }, { text: 'second', rect: { x: 1, y: 2, w: 40, h: 12 }, glyphCount: 7 }] },
    { text: 'abc', rect: { x: 1, y: 2, width: 30, height: 14 }, selectionRanges: [[0, 2], [2, 5], [-1, 2], 'bad'] },
    { text: '   ', rect: [0, 0, 20, 12], selection: 'true' },
    { text: 'abc', rect: [0, 0, 30, 12], selection: { start: 1, end: 3 }, selected: false },
    {
      lines: [
        { y: 0, height: 14, selectionRange: [0, 2], glyphs: [{ x: 0, advancePx: 8, char: 'A', u0: 0, v0: 0, u1: 0.1, v1: 0.1, textureRef: 0 }, { x: 8, advancePx: 8, char: '\n', codePoint: 10, u0: 0, v0: 0, u1: 0.1, v1: 0.1, textureRef: 0 }] },
        { lineTop: 14, height: 0, selectedRange: { start: 0, end: 1 }, glyphs: [{ x: 0, advancePx: 8, h: 12, char: 'B', uvs: [0, 0, 0.2, 0.2], pageIndex: 2, selected: 'true' }, { x: 8, advancePx: 8, h: 12, char: ' ', uvs: null }] },
      ],
      text: 'AB',
      color: [1, 0, 0, 0.5],
      textStroke: { width: 1.5, color: [0, 0, 0, 1] },
      selectionRange: [1, 2],
    },
    {
      runs: [{
        text: 'run-with-lines',
        rect: [2, 3, 50, 30],
        lines: [{ y: 0, height: 12, glyphs: [{ x: 1, advancePx: 9, codePoint: 90, uvs: new Float32Array([0, 0, 0.1, 0.1]), page: 1 }] }],
      }],
    },
    {
      lines: [{ y: 0, height: 12, glyphs: [{ x: 0, advancePx: 10, char: 'X', codePoint: 88 }] }],
    },
    {
      lines: [{ y: 0, height: 12, glyphs: [{ x: 0, advancePx: 10, codePoint: 32 }, { x: 10, advancePx: 10, codePoint: 160 }] }],
    },
    { text: 'bad', rect: [0, 0, 0, 12], glyphs: [baseGlyph] },
    { text: '', rect: [0, 0, 10, 12], glyphs: [] },
  ];
  const fallbacks = [undefined, { x: 0, y: 0, w: 120, h: 24 }, { x: -3, y: -4, w: -10, h: 0 }, new Float32Array([5, 6, 40, 20])];

  for (let i = 0; i < runsCases.length; i += 1) {
    for (let f = 0; f < fallbacks.length; f += 1) {
      const out = compareCall(`runs[${i}] fb[${f}]`, 'normalizeTextRuns', () => [{ textContent: 'node-text' }, runsCases[i], fallbacks[f]]);
      assert.ok(out === undefined || Array.isArray(out), `runs[${i}] fb[${f}] returned an array or both threw identically`);
    }
  }

  // normalizeStyle outputs feeding the stride-44 instance packer
  const styleBatchA = [
    { fontSize: 16, color: [0.2, 0.4, 0.6, 1], bgColor: [1, 0, 0, 0.5], borderWidths: [1, 2, 3, 4], radius: [3, 4, 5, 6], flags: 5 },
    { fontSize: NaN, color: [-0, 0, 1, 1], borderWidths: -2, opacity: 1.5 },
    {},
  ];
  const styleBatchB = [
    { fontSize: 18, color: [0.1, 0.2, 0.3, 1], radius: 2, flags: 7 },
    { fontSize: 14, borderWidths: [0.5, 0.25, 0.125, 0], shadowRef: 0 },
  ];

  const first = packStyleRows(optimized.normalizeStyle ? styleBatchA.map((s) => optimized.normalizeStyle(s)) : []);
  const expectedPack = packStyleRows(styleBatchA.map((s) => baseline.normalizeStyle(s)));
  assert.equal(Buffer.compare(Buffer.from(first.floats.buffer), Buffer.from(expectedPack.floats.buffer)), 0, 'Float32Array bytes equal baseline');
  assert.equal(Buffer.compare(Buffer.from(first.words.buffer), Buffer.from(expectedPack.words.buffer)), 0, 'Uint32Array bytes equal baseline');

  const second = packStyleRows(styleBatchB.map((s) => optimized.normalizeStyle(s)));
  assert.notEqual(first.floats, second.floats, 'fresh Float32Array per call');
  assert.notEqual(first.words, second.words, 'fresh Uint32Array per call');

  const firstFloatsSnapshot = Buffer.from(new Uint8Array(first.floats.buffer));
  const firstWordsSnapshot = Buffer.from(new Uint8Array(first.words.buffer));
  first.floats[0] = 999;
  first.words[0] = 0xffffffff;
  assert.notEqual(Buffer.compare(Buffer.from(first.floats.buffer), firstFloatsSnapshot), 0, 'mutation of first call landed locally');
  assert.notEqual(Buffer.compare(Buffer.from(first.words.buffer), firstWordsSnapshot), 0, 'u32 mutation of first call landed locally');
  assert.equal(Buffer.compare(Buffer.from(second.floats.buffer), Buffer.from(packStyleRows(styleBatchB.map((s) => baseline.normalizeStyle(s))).floats.buffer)), 0, 'second call unaffected by mutating first');

  // Cross-call independence on normalizeStyle and normalizeTextRuns mutable nested arrays/objects
  const sharedStyleInput = {
    fontSize: 14,
    borderWidths: [1, 2, 3, 4],
    filter: [{ type: 'blur', value: 2 }],
    textShadow: [{ x: 1, y: 2, blur: 3, color: [0.5, 0.5, 0.5, 0.5] }],
  };
  const { a, b } = freshNormalize('normalizeStyle', () => [sharedStyleInput]);
  assert.notEqual(a.borderWidths, b.borderWidths);
  assert.notEqual(a.bgColor, b.bgColor);
  assert.notEqual(a.filter, b.filter);
  assert.notEqual(a.textShadowRef, b.textShadowRef);
  a.borderWidths[0] = 99;
  a.bgColor[0] = 1;
  a.filter.push({ type: 'mutated' });
  a.textShadowRef[0].x = 77;
  a.textShadowRef[0].color[0] = 0;
  assert.deepStrictEqual(b.borderWidths, [1, 2, 3, 4]);
  assert.deepStrictEqual(b.filter, [{ type: 'blur', value: 2 }]);
  assert.deepStrictEqual(optimized.normalizeStyle(sharedStyleInput).textShadowRef, b.textShadowRef);

  const runInput = { text: 'abc', rect: [0, 0, 30, 14], glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 1, 1], textureRef: 0 }] };
  const rA = optimized.normalizeTextRuns({}, runInput, undefined);
  const rB = optimized.normalizeTextRuns({}, runInput, undefined);
  assert.notEqual(rA, rB);
  assert.notEqual(rA[0].glyphs, rB[0].glyphs);
  assert.notEqual(rA[0].glyphs[0].rect, rB[0].glyphs[0].rect);
  rA[0].glyphs[0].rect.x = 123;
  rA[0].glyphs[0].uvs[0] = 0.99;
  assert.deepStrictEqual(rB, baseline.normalizeTextRuns({}, runInput, undefined));
});

test('text-shadow layers, selection flags/segments, box-extras skip matrix, radii and font helpers', () => {
  const shadowInputs = [
    null,
    undefined,
    [],
    [1, 2, 3, 4, [1, 0, 0, 0.5]],
    [[1, 2, 3, 0, [1, 0, 0, 0.5]]],
    [[1, 2, 3, 0, { r: 0.5, g: 0.2, b: 0.1, alpha: 0.25 }]],
    [[1, 2, 3, 0, { r: 0.5, g: 0.2, b: 0.1 }]],
    [[1, 2, 3, 0, { r: 1, g: 0, b: 0, A: 0 }]],
    [[1, 2, 3, 0, { r: 0.25, g: 0.5, b: 0.75, a: 0 }]],
    [{ offsetX: 1, offsetY: 2, blur: -4, blurRadius: 9, color: 'red' }],
    [{ offsetX: 1, offsetY: 2, blur: 3, color: [1, 1, 1, 0] }],
    [{ textShadow: [{ x: 1, y: 2, blur: 3 }] }],
    new Float32Array([1, 2, 3, 4]),
    [NaN, 2, 3, 4, [1, 0, 0, 1]],
    '0 0 36px rgba(255, 203, 99, .18), 0 4px 0 rgba(0, 0, 0, .4)',
    'none',
  ];
  for (let i = 0; i < shadowInputs.length; i += 1) {
    const out = compareCall(`shadow[${i}]`, 'normalizeTextShadowLayers', () => [shadowInputs[i]]);
    if (out && out.length > 0) {
      compareCall(`shadow-repeat[${i}]`, 'normalizeTextShadowLayers', () => [shadowInputs[i]]);
    }
  }

  const selRuns = [
    { glyphs: [{}, {}, {}, {}] },
    { glyphs: [{ selected: true }, { selected: false }, {}, { selected: true }], selectionRange: [0, 3] },
    { glyphs: [{}, {}, {}, {}, {}], selectionRanges: [[0, 2], [1, 4]] },
    { glyphs: [{}, {}, {}], selection: 'true' },
    { glyphs: [{}, {}, {}], selectionRange: [3, 1] },
    { glyphs: [{}, { state: 'selected' }, { isSelected: 'false' }] },
    { glyphs: [] },
    null,
  ];
  for (let i = 0; i < selRuns.length; i += 1) {
    compareCall(`flags[${i}]`, 'selectionFlagsForRun', () => [selRuns[i], { selectionRange: [1, 2] }]);
  }
  const glyphSeq = [
    { rect: { x: 0, y: 0, w: 8, h: 12 } },
    { rect: { x: 8, y: 0, w: 8, h: 12 } },
    { rect: { x: 16, y: 0.005, w: 8, h: 12 } },
    { rect: { x: 40, y: 20, w: 8, h: 12 } },
    { rect: { x: 0, y: 20, w: 8, h: 12 } },
  ];
  for (const flags of [null, undefined, [true, true, true, true, true], [false, true, false, true, false], [1, 0, 1, 0, 1]]) {
    compareCall('segments', 'selectionSegmentsForRun', () => [{ glyphs: glyphSeq }, flags]);
  }

  const richExtras = {
    objectFit: 'cover',
    objectPosition: { x: '10px', y: '20%' },
    clipPath: { kind: 'inset', top: 2 },
    filter: [{ type: 'blur', value: 3 }],
    backdropFilter: [{ type: 'blur', value: 4 }],
    fontVariantNumeric: ['tabular-nums', 'ordinal', 3],
    animation: 'spin 1s',
    transition: 'opacity 1s',
    backgroundLayers: [{ type: 'linear-gradient' }],
    backgroundClip: 'text',
    textFillColor: [1, 0.5, 0, 1],
    textStroke: { width: '2', color: { r: 1, g: 1, b: 1, a: 1 } },
    textOverflow: 'ellipsis',
    textDecoration: 'underline 1px red',
    selectionStyle: { color: 'yellow' },
    fontStyle: 'italic',
    whiteSpace: 'pre-wrap',
    wordBreak: 'break-word',
    overflowWrap: 'anywhere',
    transformOrigin: 'center top',
    mixBlendMode: 'screen',
    isolation: 'isolate',
    resolvedClipPath: { d: [0] },
    clipBox: { x: 0, y: 0, w: 5, h: 5 },
  };
  const flagNames = [
    'clipPath', 'filter', 'backdropFilter', 'animation', 'transition', 'backgroundLayers',
    'objectFit', 'objectPosition', 'fontVariantNumeric', 'textFillColor', 'textStroke',
  ];
  for (let mask = 0; mask < 128; mask += 1) {
    const skip = {};
    for (let bit = 0; bit < flagNames.length; bit += 1) {
      if (mask & (1 << bit)) skip[flagNames[bit]] = true;
    }
    compareCall(`boxExtras skip mask ${mask}`, 'normalizeBoxExtras', () => [richExtras, { skipV2OwnedFields: skip }]);
  }
  compareCall('boxExtras array rejected', 'normalizeBoxExtras', () => [[1, 2]]);
  compareCall('boxExtras null rejected', 'normalizeBoxExtras', () => [null]);

  for (const raw of [
    'center', 'top', 'bottom', 'left', 'right', 'top left', 'left top', 'right top', 'center left',
    'left top 10px', '10px 20% 30px', '  top   left  ', 'top,left', 'top,\tleft', '', '   ',
    [10, '20%', 30], [10], new Float32Array([1, 2]), { x: 1, y: 2, z: '5px' }, { z: 3 }, { x: null, y: '10px' },
    { x: 'left' }, { x: true }, 42, null, undefined,
  ]) {
    compareCall('origin token', 'normalizeTransformOriginRecord', () => [raw]);
  }

  for (const w of [1, 0, -0, -2, NaN, Infinity, '1.5', 'bad', null]) {
    for (const c of [[1, 0, 0, 1], [1, 0, 0, 0], [1, 0, 0, -0], { r: 1, g: 0, b: 0, a: 0.5 }, 'red', null]) {
      compareCall('stroke', 'normalizeTextStrokeRecord', () => [{ width: w, color: c }]);
      compareCall('stroke widthPx', 'normalizeTextStrokeRecord', () => [{ widthPx: w, strokeColor: c }]);
    }
  }

  for (const [st, rect] of [
    [{ radiusRaw: '50% / 25%' }, { w: 200, h: 100 }],
    [{ radiusRaw: '80% 40% 30% 20% / 10% 20% 30% 40%' }, { w: 100, h: 80 }],
    [{ radius: 30 }, { w: 40, h: 40 }],
    [{ radius: [100, 10, 20, 30] }, { w: 50, h: 50 }],
    [{ radiusRaw: '0' }, { w: 10, h: 10 }],
    [null, { w: 10, h: 10 }],
    [{ radius: -4 }, { w: -10, h: NaN }],
  ]) {
    compareCall('resolveBoxRadii', 'resolveBoxRadii', () => [st, rect]);
  }
  compareCall('naturalSizeOf resource preferred', 'naturalSizeOf', () => [{ naturalWidth: 100, naturalHeight: 50 }, { naturalWidth: 20, naturalHeight: 10 }]);
  compareCall('naturalSizeOf fallback node', 'naturalSizeOf', () => [{ width: 0 }, { naturalWidth: 30, naturalHeight: 20 }]);
  compareCall('naturalSizeOf incomplete null', 'naturalSizeOf', () => [{ width: 30 }, {}]);
});

test('seeded differential fuzz across hot loops matches baseline bit-for-bit and preserves adapter call totals', () => {
  let state = 0x6d2b79f5;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const numbers = [0, -0, 1, -1, 0.5, 16, 24, 1e-9, NaN, Infinity, -Infinity, null, undefined, '3'];
  const strings = [undefined, null, '', 'none', 'underline 1px red', 'solid', 'cover', '50%', 'left top', 'Arial, sans-serif', 'bold', 'ellipsis', 'isolate', 'normal'];
  const colors = ['red', [0.1, 0.2, 0.3, 1], [0.2, 0.4, 0.6], { r: 0.5, g: 0.25, b: 0.125, a: 0.5 }, null, undefined, [NaN, 0, 0]];
  const pools = {
    fontSize: numbers, opacity: numbers, zIndex: numbers, flags: numbers, letterSpacing: numbers, lineHeight: numbers,
    borderWidths: [0, 2, -1, [1, 2, 3, 4], [1, 2], new Float32Array([1, 2, 3, 4]), NaN],
    paddingWidths: [0, 1, [4, 5, 6, 7], [1, 2], 'bad'],
    color: colors, bgColor: colors, borderColor: colors, textColor: colors,
    borderStyle: ['solid', 'dashed', 'none', 'bogus', 1],
    display: ['block', 'none', 'flex', 'grid', 0], visibility: ['visible', 'hidden', null], overflowX: ['visible', 'hidden', 'clip'],
    transform: [[1, 0, 0, 1, 0, 0], 'matrix(1,0,0,1,2,3)', null, 3],
    radius: [0, 4, -0, [1, 2], '50%', '1px 2px'], borderRadius: ['4px', '25%', 8],
    fontFamily: strings, fontFamilyCss: strings, fontFamilyList: [['Arial', ' serif '], [], ['a', 2, 'b']],
    whiteSpace: strings, wordBreak: strings, overflowWrap: strings, textAlign: strings, textTransform: strings,
    textDecoration: strings, selectionStyle: ['color: red', { backgroundColor: 'blue' }, null, undefined],
    textShadow: ['1px 2px 3px red', null, [{ x: 1, y: 2, blur: 3 }]],
    objectFit: ['cover', 'contain', 'fill', null], objectPosition: strings,
    mixBlendMode: ['normal', 'multiply', null], isolation: ['auto', 'isolate', null],
    transformOrigin: ['left top', 'center', [1, 2], { x: 1, y: 2 }],
  };
  const poolKeys = Object.keys(pools);
  let count = 0;
  for (let i = 0; i < 600; i += 1) {
    const s = {};
    const n = 3 + Math.floor(rand() * 8);
    for (let k = 0; k < n; k += 1) {
      const key = pick(poolKeys);
      s[key] = pick(pools[key]);
    }
    compareCall(`fuzzStyle[${i}]`, 'normalizeStyle', () => [s, undefined, undefined, undefined]);

    const glyphs = [];
    const gCount = Math.floor(rand() * 6);
    for (let g = 0; g < gCount; g += 1) {
      glyphs.push({
        rect: pick([[g * 8, 0, 8, 12], { x: g * 8, y: 0, w: 8, h: 12 }, undefined]),
        x: pick([g * 8, '4', undefined]),
        width: pick([8, 0, '8', undefined]),
        w: pick([8, undefined]),
        height: 12,
        h: pick([12, undefined]),
        uvs: pick([[0, 0, 1, 1], undefined, null]),
        u0: pick([0, 0.1, undefined]),
        v0: 0, u1: 0.5, v1: 0.5,
        textureRef: pick([0, 1, undefined]),
        page: 0,
        char: pick(['a', ' ', '\n', undefined]),
        codePoint: pick([97, undefined, NaN]),
        color: pick(colors),
        selected: pick([true, false, undefined, 'true']),
      });
    }
    const rawRuns = pick([
      { glyphs, text: 'abc' },
      glyphs,
      { lines: [{ y: 0, height: 14, glyphs }], text: 'L' },
    ]);
    compareCall(`fuzzRuns[${i}]`, 'normalizeTextRuns', () => [{ textContent: 'fallback' }, rawRuns, { x: 0, y: 0, w: 100, h: 30 }]);
    compareCall(`fuzzFlags[${i}]`, 'selectionFlagsForRun', () => [{ glyphs, selectionRange: [0, 2] }, { selected: i % 2 === 0 }]);
    count += 3;
  }
  assert.ok(count >= 1800, `ran ${count} fuzz checks`);

  // Value-core kernel call sequence and totals parity on identical fresh inputs
  const runWithSpy = (mod, calls) => {
    const seq = [];
    const spyExports = { memory: realExports.memory };
    for (const key of Object.keys(realExports)) {
      const impl = realExports[key];
      if (key !== "memory" && typeof impl === "function") {
        spyExports[key] = (...args) => {
          if (key.startsWith("air_style_value_")) seq.push(key);
          return impl.apply(realExports, args);
        };
      } else if (key !== "memory") {
        spyExports[key] = impl;
      }
    }
    const prev = getValueCoreAdapterProvider();
    setValueCoreAdapterProvider(createValueCoreAdapter({ exports: spyExports, memory: realExports.memory }));
    try {
      for (const [fnName, args] of calls) mod[fnName](...args);
    } finally {
      setValueCoreAdapterProvider(prev);
    }
    return seq;
  };
  const makeCalls = () => [
    ["normalizeStyle", [{ color: "#ff8800", textDecoration: "underline 1px red", textShadow: "1px 2px 3px rgba(0,0,0,0.5)", fontWeight: 500 }]],
    ["normalizeStyle", [{ borderRadius: "25% / 50%", radiusRaw: "calc(10px + 2em)", fontFamily: "Arial" }]],
    ["normalizeTextShadowLayers", ["1px 2px 3px red, inset 1px 2px 3px blue"]],
  ];
  const baseSeq = runWithSpy(baseline, makeCalls());
  const optSeq = runWithSpy(optimized, makeCalls());
  assert.ok(baseSeq.length > 10, "spy observed kernel calls");
  assert.deepStrictEqual(optSeq, baseSeq, "value-core kernel call sequence and totals unchanged");
});

test('review r1 edge parity: visualText non-string fallback chain and sparse glyphs hole preservation', () => {
  const mkLinesRaw = (visualText, text, includeText) => {
    const raw = {
      lines: [{ y: 0, height: 14, glyphs: [{ x: 0, advancePx: 8, codePoint: 65, uvs: [0, 0, 1, 1], textureRef: 0 }] }],
      visualText,
    };
    if (includeText) raw.text = text;
    return raw;
  };
  const fallbackNodes = [{ textContent: 'NODE_TC' }, {}];
  for (const node of fallbackNodes) {
    for (const [visualText, expectedWithText] of [
      [null, 'hello world'],
      [0, 'hello world'],
      [false, 'hello world'],
      ['', ''],
      [undefined, 'hello world'],
      ['visual', 'visual'],
    ]) {
      const withText = compareCall('lines visualText with raw.text', 'normalizeTextRuns', () => [
        node,
        mkLinesRaw(visualText, 'hello world', true),
        { x: 0, y: 0, w: 100, h: 30 },
      ]);
      assert.equal(withText[0].text, expectedWithText);
      assert.deepStrictEqual(Object.keys(withText[0]), Object.keys(baseline.normalizeTextRuns(node, mkLinesRaw(visualText, 'hello world', true), { x: 0, y: 0, w: 100, h: 30 })[0]));

      const withoutText = compareCall('lines visualText without raw.text', 'normalizeTextRuns', () => [
        node,
        mkLinesRaw(visualText, undefined, false),
        { x: 0, y: 0, w: 100, h: 30 },
      ]);
      const expectedFallback = typeof visualText === 'string' ? visualText : (typeof node.textContent === 'string' ? node.textContent : '');
      assert.equal(withoutText[0].text, expectedFallback);

      for (const rawTextVal of [0, false, null, ['arr']]) {
        compareCall('lines raw.text non-string fallback', 'normalizeTextRuns', () => [
          node,
          mkLinesRaw(visualText, rawTextVal, true),
          undefined,
        ]);
      }
    }
  }

  const g0 = { rect: { x: 0, y: 0, w: 8, h: 12 } };
  const g2 = { rect: { x: 16, y: 0, w: 8, h: 12 } };
  const sparseRuns = [];
  for (const makeGlyphs of [
    () => new Array(3),
    () => [g0, , g2],
    () => [, { selected: true }, ,],
    () => { const a = [,]; a[2] = { isSelected: 'true' }; return a; },
  ]) {
    sparseRuns.push(
      { glyphs: makeGlyphs() },
      { glyphs: makeGlyphs(), selectionRange: [0, 2] },
      { glyphs: makeGlyphs(), selectionRange: [0, 3] },
      { glyphs: makeGlyphs(), selectionRange: [1, 2] },
      { glyphs: makeGlyphs(), selectionRanges: [[0, 1], [2, 3]] },
      { glyphs: makeGlyphs(), selected: true },
      { glyphs: makeGlyphs(), selection: 'true' },
    );
  }
  for (let i = 0; i < sparseRuns.length; i += 1) {
    for (const node of [undefined, null, {}, { selectionRange: [0, 3] }, { selectionRange: [0, 1] }, { selected: true }, { selection: true }]) {
      const actual = optimized.selectionFlagsForRun(sparseRuns[i], node);
      const expected = baseline.selectionFlagsForRun(sparseRuns[i], node);
      assert.deepStrictEqual(actual, expected, `sparse flags[${i}] deepStrictEqual`);
      assert.deepStrictEqual(Object.keys(actual), Object.keys(expected), `sparse flags[${i}] Object.keys`);
      assert.equal(actual.length, expected.length);

      for (const flagsArg of [actual, expected, [true, true, true], [false, true, false], null, undefined]) {
        compareCall(`sparse segments[${i}]`, 'selectionSegmentsForRun', () => [sparseRuns[i], flagsArg]);
      }
    }
  }
});

test('mutation negative controls: comparator rejects field, bit-level and byte-level drift', () => {
  const input = { fontSize: 16, borderWidths: [1, 2, 3, 4], color: [0.25, 0.5, 0.75, 1], paddingWidths: [2, 2, 2, 2] };
  const expected = baseline.normalizeStyle(input);
  const good = optimized.normalizeStyle(input);
  assertBitExact(good, expected);
  assert.equal(
    Buffer.compare(
      Buffer.from(packStyleRows([good]).floats.buffer),
      Buffer.from(packStyleRows([baseline.normalizeStyle(input)]).floats.buffer),
    ),
    0,
  );

  const fieldMutant = optimized.normalizeStyle(input);
  fieldMutant.borderWidths[2] += 1;
  assert.throws(() => assertBitExact(fieldMutant, expected), /deepStrictEqual mismatch/);
  assert.notEqual(
    Buffer.compare(
      Buffer.from(packStyleRows([fieldMutant]).floats.buffer),
      Buffer.from(packStyleRows([baseline.normalizeStyle(input)]).floats.buffer),
    ),
    0,
    'Buffer.compare catches float field mutation',
  );

  // -0 vs +0 passes naive === and JSON.stringify but is caught by Object.is and byte comparison
  const negZeroMutant = { v: -0 };
  assert.throws(() => assertBitExact(negZeroMutant, { v: 0 }), /deepStrictEqual mismatch/);
  assert.throws(() => {
    const f = new Float32Array([-0]);
    const g = new Float32Array([0]);
    assert.equal(Buffer.compare(Buffer.from(f.buffer), Buffer.from(g.buffer)), 0);
  });

  // Key-order mutation is caught (canonical key order is part of the contract)
  const orderMutant = optimized.normalizeStyle(input);
  const keys = Object.keys(orderMutant);
  const reordered = {};
  for (let i = 1; i < keys.length; i += 1) reordered[keys[i]] = orderMutant[keys[i]];
  reordered[keys[0]] = orderMutant[keys[0]];
  assert.throws(() => assertBitExact(reordered, expected));

  // Flag bit and NaN payload mutations in Uint32Array / Float32Array bytes are caught
  const wA = new Uint32Array([0x10, 0x20]);
  const wB = new Uint32Array([0x10, 0x21]);
  assert.notEqual(Buffer.compare(Buffer.from(wA.buffer), Buffer.from(wB.buffer)), 0);

  const runsExpected = baseline.normalizeTextRuns({}, { text: 'ab', rect: [0, 0, 20, 12], glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 1, 1], textureRef: 0 }] });
  const runsMutant = optimized.normalizeTextRuns({}, { text: 'ab', rect: [0, 0, 20, 12], glyphs: [{ rect: [0, 0, 8, 12], uvs: [0, 0, 1, 1], textureRef: 0 }] });
  runsMutant[0].glyphCount = 999;
  assert.throws(() => assertBitExact(runsMutant, runsExpected));

  const flagsMutant = optimized.selectionFlagsForRun({ glyphs: [{}, {}] }, null);
  flagsMutant[0] = true;
  assert.throws(() => assertBitExact(flagsMutant, baseline.selectionFlagsForRun({ glyphs: [{}, {}] }, null)));
});
