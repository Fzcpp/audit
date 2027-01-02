// STYLEV2CLONEOPT: differential parity against fixed-sha baseline e0a84a7ba1c9dd5f9a7cb9f50975d9430aa33857
// for cloneNormalizedV2Style (extracted from module source) and the exported
// normalizeStyleRecordV2Only across frozen-source, mutable non-frozen source and
// empty/null boundary inputs, plus returned-array mutability and instance isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_RECORD_V2_SCHEMA_REV_V3,
  STYLE_V2_KIND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_SHADOW_TARGET,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  attachStyleV2Meta,
  copyStyleV2Meta,
  normalizeStyleRecordV2Only as currentNormalize,
  styleV2MetaOf,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

const BASELINE_SHA = 'e0a84a7ba1c9dd5f9a7cb9f50975d9430aa33857';
const MODULE_REL = 'src/air-runtime/style-record-v2-normalize.mjs';
const worktreeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const currentModulePath = path.join(worktreeRoot, MODULE_REL);
const currentSource = fs.readFileSync(currentModulePath, 'utf8');
const baselineSource = execFileSync('git', ['show', `${BASELINE_SHA}:${MODULE_REL}`], {
  cwd: worktreeRoot,
  encoding: 'utf8',
  maxBuffer: 16 * 1024 * 1024,
});

function loadBaselineModule() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'm1031-baseline-'));
  try {
    const rewritten = baselineSource.replace(/from '(\.\.\/[^']+)'/g, (_m, spec) => {
      const abs = path.resolve(path.dirname(path.join(worktreeRoot, MODULE_REL)), spec);
      return `from '${pathToFileURL(abs).href}'`;
    });
    const tmpFile = path.join(tmpDir, 'style-record-v2-normalize.mjs');
    fs.writeFileSync(tmpFile, rewritten);
    return { tmpDir, url: pathToFileURL(tmpFile).href };
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

function extractCloneFn(source, deps) {
  const start = source.indexOf('function cloneNormalizedV2Style(t) {');
  assert.ok(start >= 0, 'cloneNormalizedV2Style must exist in source');
  const end = source.indexOf('\n}\n', start);
  assert.ok(end > start, 'cloneNormalizedV2Style body terminator must exist');
  const fnText = source.slice(start, end + 3);
  return new Function(
    'STYLE_V2_META_MAP', 'styleV2MetaOf',
    `${fnText}\nreturn cloneNormalizedV2Style;`,
  )(deps.map, deps.metaOf);
}

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

const COPY_ARRAY_KEYS = [
  'bgColor', 'color', 'borderColor', 'borderWidths', 'radius', 'paddingWidths',
  'textShadowRef', 'filter', 'backdropFilter',
];

function makeCloneTemplate(overrides = {}) {
  const four = (a, b, c, d) => [a, b, c, d];
  return {
    bgColor: four(0.1, 0.2, 0.3, 1),
    color: four(0.9, 0.8, 0.7, 1),
    borderColor: four(0.5, 0.5, 0.5, 1),
    borderWidths: four(1, 2, 3, 4),
    borderWidth: 4,
    borderStyle: 1,
    radius: four(3, 4, 5, 6),
    radiusRaw: null,
    opacity: 0.75,
    mixBlendMode: 'normal',
    isolation: 'auto',
    zIndex: 5,
    display: 1,
    visibility: 0,
    visibilityExplicit: true,
    overflowX: 0,
    overflowY: 0,
    transform: null,
    transformRef: null,
    shadowRef: null,
    textShadowRef: [{ x: 1, y: 2, blur: 3, color: four(0, 0, 0, 0.5) }],
    gradRef: null,
    backgroundLayers: null,
    textGradient: null,
    bgImageResId: null,
    objectFit: null,
    objectPosition: null,
    backdropBlur: 2,
    flags: 0,
    fontSize: 16,
    letterSpacing: 2,
    fontFamilyStrId: 0,
    lineHeight: 24,
    fontWeight: 400,
    fontStyle: 'normal',
    fontFamily: 'Arial',
    fontFamilyList: ['Arial', 'sans-serif'],
    fontFamilyCss: 'Arial, sans-serif',
    clipPath: null,
    resolvedClipPath: null,
    clipBox: null,
    filter: [{ type: 'blur', value: 4 }],
    backdropFilter: [{ type: 'blur', value: 2 }],
    fontVariantNumeric: ['ordinal'],
    animation: null,
    transition: null,
    backgroundClip: null,
    textFillColor: null,
    textStroke: null,
    textOverflow: 'clip',
    textDecoration: null,
    selectionStyle: null,
    transformOrigin: null,
    paddingWidths: four(4, 8, 12, 16),
    whiteSpace: 'normal',
    wordBreak: 'normal',
    overflowWrap: 'normal',
    textAlign: 'left',
    textTransform: 'none',
    ...overrides,
  };
}

function baseWords(rev = STYLE_RECORD_V2_SCHEMA_REV) {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  if (rev === STYLE_RECORD_V2_SCHEMA_REV) {
    for (let w = 120; w <= 127; w += 1) row[w] = 0;
  } else {
    for (let w = 120; w <= 127; w += 1) row[w] = 0;
    row[STYLE_V2_WORD.SCHEMA_REV] = rev;
  }
  row[STYLE_V2_WORD.FONT_SIZE_KIND] = STYLE_V2_KIND.scalar.value;
  row[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(16);
  row[STYLE_V2_WORD.OPACITY_KIND] = STYLE_V2_KIND.scalar.value;
  row[STYLE_V2_WORD.OPACITY_VALUE] = f32Word(0.75);
  row[STYLE_V2_WORD.PADDING_TOP_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_TOP_VALUE] = f32Word(4);
  row[STYLE_V2_WORD.PADDING_LEFT_UNIT] = STYLE_V2_UNIT.px;
  row[STYLE_V2_WORD.PADDING_LEFT_VALUE] = f32Word(8);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.2);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(0.4);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_B] = f32Word(0.6);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.8);
  row[STYLE_V2_PAINT_WORD.COLOR_G] = f32Word(0.7);
  row[STYLE_V2_PAINT_WORD.COLOR_B] = f32Word(0.6);
  row[STYLE_V2_PAINT_WORD.COLOR_A] = f32Word(1);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(3);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT] = f32Word(4);
  if (rev === STYLE_RECORD_V2_SCHEMA_REV_V2 || rev === STYLE_RECORD_V2_SCHEMA_REV_V3) {
    row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = STYLE_V2_REV2_FLAG.OUTLINE_WIDTH_PRESENT_BIT
      | (4 << STYLE_V2_REV2_FLAG.OUTLINE_STYLE_SHIFT)
      | (3 << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT)
      | (1 << STYLE_V2_REV2_FLAG.TEXT_DECORATION_SHIFT);
    if (rev === STYLE_RECORD_V2_SCHEMA_REV_V3) row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] |= (1 << 20);
  }
  return row;
}

function richTables() {
  return {
    textExtras: [{
      fontFamilyId: 1,
      fontStyle: 2,
      whiteSpace: 2,
      wordBreak: 2,
      overflowWrap: 2,
      fontVariantNumericMask: 2 | 16,
      hasTextStroke: true,
      textStrokeWidth: 1.5,
      textStrokeColor: [0, 0, 0, 1],
    }],
    fontFamilies: ['"Times New Roman", Georgia, serif'],
    shadows: [{
      target: SIDE_V2_SHADOW_TARGET.text,
      layers: [{ offsetX: 1, offsetY: 2, blur: 3, spread: 0, color: [0, 0, 0, 0.4], inset: false }],
    }],
    filters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 4 }] }],
    backdropFilters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 2 }] }],
  };
}

function richWords() {
  const row = baseWords(STYLE_RECORD_V2_SCHEMA_REV_V1);
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  row[SIDE_TABLE_REF_WORD.shadows] = 1;
  row[SIDE_TABLE_REF_WORD.filters] = 1;
  row[SIDE_TABLE_REF_WORD.backdropFilters] = 1;
  return row;
}

function assertArraysFreshAndMutable(out) {
  for (const key of COPY_ARRAY_KEYS) {
    assert.ok(Array.isArray(out[key]), `${key} must be an array`);
    assert.equal(Object.isFrozen(out[key]), false, `${key} must be unfrozen`);
  }
  out.bgColor[0] = 0.12345;
  out.color[1] = 0.54321;
  out.borderColor[2] = 0.25;
  out.borderWidths[0] = 99;
  out.radius[0] = 88;
  out.paddingWidths[0] = 77;
  out.textShadowRef.push({ x: 9 });
  out.filter.push({ type: 'opacity', value: 0.5 });
  out.backdropFilter.push({ type: 'blur', value: 99 });
}

const baselineEnv = loadBaselineModule();

let baselineNormalize;
try {
  const baselineMod = await import(baselineEnv.url);
  baselineNormalize = baselineMod.normalizeStyleRecordV2Only;
} finally {
  // keep tmpDir until all imports settled; module graph is already loaded above
  fs.rmSync(baselineEnv.tmpDir, { recursive: true, force: true });
}

test('cloneNormalizedV2Style matches fixed-sha baseline for all-frozen source arrays', () => {
  const metaMapA = new WeakMap();
  const metaMapB = new WeakMap();
  const baselineClone = extractCloneFn(baselineSource, { map: metaMapA, metaOf: (s) => metaMapA.get(s) || null });
  const currentClone = extractCloneFn(currentSource, { map: metaMapB, metaOf: (s) => metaMapB.get(s) || null });
  const template = deepFreeze(makeCloneTemplate());
  const meta = { frozenMeta: true };
  metaMapA.set(template, meta);
  metaMapB.set(template, meta);
  const a = baselineClone(template);
  const b = currentClone(template);
  assert.deepStrictEqual(b, a);
  assert.deepStrictEqual(Object.keys(b), Object.keys(a));
  assert.deepStrictEqual({ ...b }, { ...a });
  for (const key of [...COPY_ARRAY_KEYS, 'fontFamilyList', 'fontVariantNumeric']) {
    assert.notEqual(b[key], template[key], `${key} must be a fresh array even when source is frozen`);
    assert.equal(Object.isFrozen(b[key]), false, `${key} clone must be unfrozen`);
  }
  b.bgColor[0] = 9;
  b.textShadowRef.push({ x: 1 });
  b.filter.length = 0;
  assert.equal(template.bgColor[0], 0.1);
  assert.equal(template.textShadowRef.length, 1);
  assert.equal(template.filter.length, 1);
  assert.equal(metaMapB.get(b), meta, 'clone meta stored in WeakMap');
  assert.deepStrictEqual(Reflect.ownKeys(b), Reflect.ownKeys(a), 'no extra own keys on clone');
  assert.deepStrictEqual(Object.getOwnPropertyNames(b), Object.getOwnPropertyNames(a));
  assert.deepStrictEqual(Object.getOwnPropertySymbols(b), []);
});

test('cloneNormalizedV2Style matches baseline for mutable, empty and null-like boundaries', () => {
  const mapB = new WeakMap();
  const baselineClone = extractCloneFn(baselineSource, { map: new WeakMap(), metaOf: () => null });
  const currentClone = extractCloneFn(currentSource, { map: mapB, metaOf: (s) => mapB.get(s) || null });
  const cases = [
    makeCloneTemplate({ textShadowRef: [], filter: [], backdropFilter: [], fontFamilyList: null, fontVariantNumeric: null }),
    makeCloneTemplate({ fontFamilyList: 'not-an-array', fontVariantNumeric: 'ordinal' }),
    makeCloneTemplate({ fontFamilyList: [], fontVariantNumeric: [] }),
    makeCloneTemplate({
      radiusPercent: 25,
      outlineStyle: 'solid',
      outlineWidthPresent: true,
      fontFamilyList: Object.freeze(['Frozen', 'List']),
    }),
    makeCloneTemplate({ fontFamilyList: null, radiusPercent: undefined }),
  ];
  for (let i = 0; i < cases.length; i += 1) {
    const src = cases[i];
    const a = baselineClone(src);
    const b = currentClone(src);
    assert.deepStrictEqual(b, a, `clone case ${i}`);
    assert.deepStrictEqual(Object.keys(b), Object.keys(a), `key order case ${i}`);
    for (const key of [...COPY_ARRAY_KEYS, 'fontFamilyList', 'fontVariantNumeric']) {
      if (Array.isArray(src[key])) {
        assert.notEqual(b[key], src[key], `${key} fresh array case ${i}`);
        assert.equal(Object.isFrozen(b[key]), false, `${key} unfrozen case ${i}`);
      } else {
        assert.equal(b[key], src[key], `${key} passthrough case ${i}`);
      }
    }
    const snapshotBefore = JSON.stringify(src);
    assertArraysFreshAndMutable(b);
    assert.equal(JSON.stringify(src), snapshotBefore, `mutating clone case ${i} must never mutate template`);
    assert.deepStrictEqual(currentClone(src), a, `re-clone after mutation case ${i}`);
  }
});

test('normalizeStyleRecordV2Only matches baseline across frozen side sources and preserves instance isolation', () => {
  const words = richWords();
  const frozenTables = deepFreeze(richTables());
  const mutableTables = richTables();

  for (const [label, tables] of [['frozen', frozenTables], ['mutable', mutableTables]]) {
    for (let round = 0; round < 3; round += 1) {
      const inputWords = round === 1 ? new Uint32Array(words) : words;
      const expected = baselineNormalize({ words: new Uint32Array(inputWords), tables });
      const actual = currentNormalize({ words: inputWords, tables });
      assert.deepStrictEqual(actual, expected, `${label} round ${round} deepStrictEqual`);
      assert.deepStrictEqual(Object.keys(actual), Object.keys(expected), `${label} round ${round} key order`);
      assert.equal(actual.fontFamilyList.length > 0, true);
      assert.equal(actual.textShadowRef.length, 1);
      assert.equal(actual.filter.length, 1);
      assert.equal(actual.backdropFilter.length, 1);
      assert.equal(Object.isFrozen(actual.filter), false);
      assert.equal(Object.isFrozen(actual.textShadowRef), false);
      assert.equal(Object.isFrozen(actual.fontFamilyList), false);
      assert.equal(Object.isFrozen(actual.bgColor), false);

      const tablesBefore = JSON.stringify(tables);
      const prev = currentNormalize({ words: new Uint32Array(inputWords), tables });
      assert.notEqual(actual.bgColor, prev.bgColor);
      assert.notEqual(actual.textShadowRef, prev.textShadowRef);
      assert.notEqual(actual.filter, prev.filter);
      assert.notEqual(actual.backdropFilter, prev.backdropFilter);
      assert.notEqual(actual.fontFamilyList, prev.fontFamilyList);
      actual.bgColor[0] = 99;
      actual.textShadowRef.push({ poison: true });
      actual.filter.length = 0;
      actual.backdropFilter.push({ poison: true });
      if (Array.isArray(actual.fontFamilyList)) actual.fontFamilyList.push('Poison');
      assert.equal(JSON.stringify(tables), tablesBefore, `${label} source tables must never be mutated by caller edits`);
      const after = currentNormalize({ words: new Uint32Array(inputWords), tables });
      assert.deepStrictEqual(after, baselineNormalize({ words: new Uint32Array(inputWords), tables }));
    }
  }
});

test('normalizeStyleRecordV2Only matches baseline on empty arrays, null fields, rev0..rev3 and context shapes', () => {
  const emptySideTables = {
    shadows: [{ target: SIDE_V2_SHADOW_TARGET.text, layers: [] }],
    filters: [{ steps: [] }],
    backdropFilters: [{ steps: [] }],
    textExtras: [{ fontFamilyId: 0, fontVariantNumericMask: 0 }],
    fontFamilies: [],
  };
  const revs = [
    STYLE_RECORD_V2_SCHEMA_REV,
    STYLE_RECORD_V2_SCHEMA_REV_V1,
    STYLE_RECORD_V2_SCHEMA_REV_V2,
    STYLE_RECORD_V2_SCHEMA_REV_V3,
  ];
  for (const rev of revs) {
    const plain = baseWords(rev);
    for (const input of [
      plain,
      { words: plain, tables: null },
      { words: plain, tables: undefined },
      { words: plain, sideTablesV2: null },
      { words: plain, styleRecordV2SideTables: null },
      { styleRecordV2: plain, sideTablesV2: null },
    ]) {
      const expected = baselineNormalize(input);
      assert.deepStrictEqual(currentNormalize(input), expected, `rev ${rev} input shape ${Object.keys(input).join(',')}`);
    }

    const emptyWords = baseWords(rev);
    emptyWords[SIDE_TABLE_REF_WORD.shadows] = 1;
    emptyWords[SIDE_TABLE_REF_WORD.filters] = 1;
    emptyWords[SIDE_TABLE_REF_WORD.backdropFilters] = 1;
    emptyWords[SIDE_TABLE_REF_WORD.textExtras] = 1;
    const e1 = baselineNormalize({ words: emptyWords, tables: emptySideTables });
    const e2 = currentNormalize({ words: emptyWords, tables: emptySideTables });
    assert.deepStrictEqual(e2, e1, `empty side arrays rev ${rev}`);
    assert.deepStrictEqual(e2.textShadowRef, []);
    assert.deepStrictEqual(e2.filter, []);
    assert.deepStrictEqual(e2.backdropFilter, []);
    assert.equal(e2.fontVariantNumeric, null);
    assert.equal(e2.fontFamilyList, null);
    e2.textShadowRef.push({ ok: true });
    e2.filter.push({ ok: true });
    e2.backdropFilter.push({ ok: true });
    const e3 = currentNormalize({ words: emptyWords, tables: emptySideTables });
    assert.deepStrictEqual(e3, baselineNormalize({ words: emptyWords, tables: emptySideTables }));
    assert.deepStrictEqual(styleV2MetaOf(e3), styleV2MetaOf(currentNormalize({ words: emptyWords, tables: emptySideTables })));
    assert.notEqual(styleV2MetaOf(e3), null);
    assert.deepStrictEqual(e1, baselineNormalize({ words: new Uint32Array(emptyWords), tables: emptySideTables }));
  }

  const plainV1 = baseWords(STYLE_RECORD_V2_SCHEMA_REV_V1);
  for (const bad of [
    null, undefined, 0, 'row', {}, { words: null }, new Uint32Array(64),
    { words: null, styleRecordV2: plainV1 },
    { words: new Uint32Array(10), styleRecordV2: plainV1 },
    { words: new Uint32Array(64), tables: null },
  ]) {
    let expectedCode = null;
    try { baselineNormalize(bad); } catch (err) { expectedCode = err.code || err.name; }
    assert.throws(() => currentNormalize(bad), (err) => (err.code || err.name) === expectedCode);
  }

  const badOverflow = baseWords(STYLE_RECORD_V2_SCHEMA_REV_V1);
  badOverflow[STYLE_V2_WORD.OVERFLOW_X] = 99;
  let overflowExpected;
  try { baselineNormalize(badOverflow); } catch (err) { overflowExpected = err; }
  assert.throws(() => currentNormalize(badOverflow), (err) => {
    return err.code === overflowExpected.code && err.message === overflowExpected.message;
  });
});

test('M1031 r1 P2-1/P2-3: cache-hit clones survive freeze/seal meta attach and match cold ownKeys', async () => {
  const words = richWords();
  const tables = richTables();

  const freshModule = await import('../../src/air-runtime/style-record-v2-normalize.mjs?cold=m1031');
  const cold = freshModule.normalizeStyleRecordV2Only({ words: new Uint32Array(words), tables });
  const hitA = currentNormalize({ words, tables });
  const hitB = currentNormalize({ words, tables });
  assert.notEqual(hitA, hitB, 'hitA must be a cache-hit clone distinct from template');

  const frozenClone = Object.freeze(hitA);
  const frozenMeta = { replaced: 'frozen', tag: 1 };
  assert.equal(attachStyleV2Meta(frozenClone, frozenMeta), frozenClone);
  assert.equal(styleV2MetaOf(frozenClone), frozenMeta, 'attachStyleV2Meta on frozen cache-hit clone must succeed');
  const fromObj = attachStyleV2Meta({}, { source: true });
  copyStyleV2Meta(fromObj, frozenClone);
  assert.deepStrictEqual(styleV2MetaOf(frozenClone), { source: true });

  const sealedClone = Object.seal(hitB);
  const sealedMeta = { replaced: 'sealed', tag: 2 };
  assert.equal(attachStyleV2Meta(sealedClone, sealedMeta), sealedClone);
  assert.equal(styleV2MetaOf(sealedClone), sealedMeta, 'attachStyleV2Meta on sealed cache-hit clone must succeed');

  const freshHit = currentNormalize({ words, tables });
  assert.deepStrictEqual(Reflect.ownKeys(freshHit), Reflect.ownKeys(cold));
  assert.deepStrictEqual(Object.getOwnPropertyNames(freshHit), Object.getOwnPropertyNames(cold));
  assert.deepStrictEqual(Object.keys(freshHit), Object.keys(cold));
  assert.deepStrictEqual(Object.getOwnPropertySymbols(freshHit), Object.getOwnPropertySymbols(cold));
  assert.deepStrictEqual(freshHit, cold, 'content parity between cache-hit clone and cold decode');
});

test('M1031 r1 P2-2: styleV2MetaOf ignores prototype pollution and never fires Proxy get traps', () => {
  const fakeMeta = { shadow: { available: true, forged: true } };
  const pollutedProto = Object.create({ __airRuntimeStyleV2CloneMeta: fakeMeta });
  assert.equal(styleV2MetaOf(pollutedProto), null, 'inherited __airRuntimeStyleV2CloneMeta must not spoof meta');
  assert.equal(styleV2MetaOf(Object.create(null)), null);
  assert.equal(styleV2MetaOf(null), null);
  assert.equal(styleV2MetaOf(undefined), null);
  assert.equal(styleV2MetaOf(42), null);
  assert.equal(styleV2MetaOf('str'), null);

  let getCalls = 0;
  let ownKeysCalls = 0;
  const proxy = new Proxy({}, {
    get() {
      getCalls += 1;
      throw new Error('get trap must never fire in styleV2MetaOf');
    },
    ownKeys() {
      ownKeysCalls += 1;
      return [];
    },
  });
  assert.equal(styleV2MetaOf(proxy), null, 'styleV2MetaOf(proxy) must return null without throwing');
  assert.equal(getCalls, 0, 'Proxy get trap count must be 0');
  assert.equal(ownKeysCalls, 0, 'Proxy ownKeys trap count must be 0');
});
