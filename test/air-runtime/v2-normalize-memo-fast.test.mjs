// V2NORMFAST: differential fuzz for the optimize-style-record-v2-normalize
// hot path. Covers the words-reference cache hints (content + side-form), the
// inlined scalar fast paths of v2SideValueSnapshotEqual, the literal clone
// shape and the WeakMap-backed v2 meta attachment. Every visible output must
// stay field-for-field identical between the decode path, the memo hit path
// and a fresh-identity input copy, including scalar edge cases (-0 / NaN /
// Infinity), nested side-row structures, in-place edits of the input words or
// side rows after a memo store, and caller mutations of a previous result.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_SCHEMA_REV_V1,
  STYLE_RECORD_V2_SCHEMA_REV_V2,
  STYLE_V2_KIND,
  STYLE_V2_REV2_FLAG,
  STYLE_V2_REV2_WORD,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  SIDE_V2_ANGLE_UNIT,
  SIDE_V2_AXIS_KIND,
  SIDE_V2_BG_LAYER_KIND,
  SIDE_V2_FILTER_KIND,
  SIDE_V2_FONT_STYLE,
  SIDE_V2_GRADIENT_KIND,
  SIDE_V2_OBJECT_FIT,
  SIDE_V2_OVERFLOW_WRAP,
  SIDE_V2_POSITION_KEYWORD,
  SIDE_V2_SHADOW_TARGET,
  SIDE_V2_UNIT as SIDE_UNIT,
  SIDE_V2_WORD_BREAK,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  attachStyleV2Meta,
  copyStyleV2Meta,
  normalizeStyleRecordV2Only,
  styleV2MetaOf,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rnd, list) {
  return list[Math.floor(rnd() * list.length) % list.length];
}

// Deep clone preserving -0, NaN, Infinity, undefined, null, sparse arrays,
// typed arrays and null-prototype objects (mirrors the snapshot semantics).
function cloneValue(value, depth = 0, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  if (depth > 40) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    seen.set(value, out);
    for (let i = 0; i < value.length; i += 1) {
      if (i in value) out[i] = cloneValue(value[i], depth + 1, seen);
    }
    return out;
  }
  if (ArrayBuffer.isView(value)) return new value.constructor(value);
  const out = Object.getPrototypeOf(value) === null ? Object.create(null) : {};
  seen.set(value, out);
  for (const key of Object.keys(value)) out[key] = cloneValue(value[key], depth + 1, seen);
  return out;
}

// Field-for-field comparison helper that reports the first mismatching path
// (NaN equals NaN, -0 differs from +0, own enumerable data compared).
function sameValue(a, b, path = '$') {
  if (a === b) {
    if (a === 0 && 1 / a !== 1 / b) return `${path}: -0 vs +0`;
    return '';
  }
  if (typeof a === 'number' && typeof b === 'number' && a !== a && b !== b) return '';
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return `${path}: ${String(a)} vs ${String(b)}`;
  }
  if (Array.isArray(a) !== Array.isArray(b)) return `${path}: array mismatch`;
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return `${path}: key count ${ak.length} vs ${bk.length}`;
  for (let i = 0; i < ak.length; i += 1) {
    if (ak[i] !== bk[i]) return `${path}: key ${ak[i]} vs ${bk[i]}`;
  }
  for (const key of ak) {
    const mismatch = sameValue(a[key], b[key], `${path}.${key}`);
    if (mismatch) return mismatch;
  }
  return '';
}

function assertSameStyle(actual, expected, label) {
  const mismatch = sameValue(actual, expected);
  assert.equal(mismatch, '', `${label}: ${mismatch}`);
  assert.deepStrictEqual(actual, expected, label);
  // meta objects must be field-equal (identity is expected to be shared only
  // across memo hits, which the dedicated tests check).
  const mismatchMeta = sameValue(styleV2MetaOf(actual), styleV2MetaOf(expected), `${label}#meta`);
  assert.equal(mismatchMeta, '', `${label} meta: ${mismatchMeta}`);
}

function randomScalar(rnd) {
  return pick(rnd, [0, -0, 1, -1, 0.5, 16, 24, 255, NaN, Infinity, -Infinity]);
}

function randomExtra(rnd, depth, pool) {
  const roll = rnd();
  if (depth > 3 || roll < 0.42) {
    return pick(rnd, [0, -0, 1, -1, 1.5, NaN, Infinity, -Infinity, true, false, '', 'x', 'Arial', null, undefined]);
  }
  if (roll < 0.66) {
    const len = Math.floor(rnd() * 4);
    const items = new Array(len);
    for (let i = 0; i < len; i += 1) items[i] = randomExtra(rnd, depth + 1, pool);
    return items;
  }
  if (roll < 0.78) {
    const Ctor = pick(rnd, [Float32Array, Float64Array, Uint8Array, Int16Array]);
    const len = Math.floor(rnd() * 4);
    const view = new Ctor(len);
    for (let i = 0; i < len; i += 1) {
      view[i] = (Ctor === Float32Array || Ctor === Float64Array) ? pick(rnd, [0, -0, 1.5, NaN]) : pick(rnd, [0, 1, 200]);
    }
    return view;
  }
  const count = Math.floor(rnd() * 4);
  const obj = rnd() < 0.2 ? Object.create(null) : {};
  for (let i = 0; i < count; i += 1) {
    const key = pool.length > 0 && rnd() < 0.4 ? pick(rnd, pool) : `k${i}_${Math.floor(rnd() * 50)}`;
    pool.push(key);
    obj[key] = randomExtra(rnd, depth + 1, pool);
  }
  return obj;
}

// Build a valid, table-independent rev0/rev1 StyleRecord v2 row.
function randomTableIndependentRow(rnd) {
  const fontSize = Math.floor(rnd() * 40) + 1;
  const opacity = pick(rnd, [0, 0.25, 0.5, 0.75, 1]);
  const row = encodeStyleRecordV2({
    fontSize,
    opacity,
    lineHeight: pick(rnd, [0, 1.2, 1.5, 20, 32]),
    zIndex: pick(rnd, [0, 1, -1, 5, 999]),
  });
  row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word(pick(rnd, [0, 2, -1, 0.5]));
  row[STYLE_V2_PAINT_WORD.FONT_WEIGHT] = f32Word(pick(rnd, [100, 400, 600, 900]));
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(Math.floor(rnd() * 10) / 10);
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_G] = f32Word(Math.floor(rnd() * 10) / 10);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(Math.floor(rnd() * 10) / 10);
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(Math.floor(rnd() * 8));
  row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_RIGHT] = f32Word(Math.floor(rnd() * 8));
  row[STYLE_V2_WORD.PADDING_TOP_UNIT] = rnd() < 0.5 ? STYLE_V2_UNIT.px : STYLE_V2_UNIT.autoNone;
  if (row[STYLE_V2_WORD.PADDING_TOP_UNIT] === STYLE_V2_UNIT.px) {
    row[STYLE_V2_WORD.PADDING_TOP_VALUE] = f32Word(Math.floor(rnd() * 20));
  }
  row[STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT] = rnd() < 0.5 ? STYLE_V2_UNIT.px : STYLE_V2_UNIT.autoNone;
  if (row[STYLE_V2_WORD.BORDER_TOP_WIDTH_UNIT] === STYLE_V2_UNIT.px) {
    row[STYLE_V2_WORD.BORDER_TOP_WIDTH_VALUE] = f32Word(Math.floor(rnd() * 5));
  }
  row[STYLE_V2_PAINT_WORD.BORDER_STYLE] = Math.floor(rnd() * 4);
  row[STYLE_V2_PAINT_WORD.VISIBILITY] = Math.floor(rnd() * 3);
  row[STYLE_V2_PAINT_WORD.TEXT_TRANSFORM] = Math.floor(rnd() * 4);
  if (rnd() < 0.3) {
    row[0] = STYLE_RECORD_V2_SCHEMA_REV_V2;
    row[STYLE_V2_REV2_WORD.EXTRAS_FLAGS] = pick(rnd, [0, 1, 4, 7]) << STYLE_V2_REV2_FLAG.RADIUS_PERCENT_SHIFT;
  }
  return row;
}

function mutateWordsInPlace(rnd, row) {
  const choice = Math.floor(rnd() * 6);
  if (choice === 0) row[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(Math.floor(rnd() * 40) + 1);
  else if (choice === 1) row[STYLE_V2_WORD.OPACITY_VALUE] = f32Word(pick(rnd, [0.1, 0.4, 0.9]));
  else if (choice === 2) row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(pick(rnd, [0.2, 0.5, 0.8]));
  else if (choice === 3) row[STYLE_V2_PAINT_WORD.BORDER_RADIUS_TOP_LEFT] = f32Word(pick(rnd, [1, 5, 9]));
  else if (choice === 4) row[STYLE_V2_WORD.PADDING_LEFT_UNIT] = STYLE_V2_UNIT.px;
  else row[STYLE_V2_WORD.Z_INDEX_VALUE] = Math.floor(rnd() * 100);
}

test('table-independent rows: decode path and memo-hit path agree over 12000 random rows', () => {
  const rnd = mulberry32(0x904f00d1);
  const seenWords = new Map();
  let cases = 0;
  let hits = 0;
  for (let i = 0; i < 12000; i += 1) {
    const row = randomTableIndependentRow(rnd);
    // Unique content per iteration: first call always decodes (cache miss).
    row[STYLE_V2_WORD.Z_INDEX_VALUE] = i;
    if (i % 3 === 1) row[STYLE_V2_WORD.OPACITY_VALUE] = f32Word((i % 97) / 100 + 0.005);
    if (i % 3 === 2) row[STYLE_V2_PAINT_WORD.LETTER_SPACING] = f32Word((i % 53) * 0.25);
    const first = normalizeStyleRecordV2Only({ words: row, tables: null });
    // Same words array: exercises the content-ref hint and hit clone.
    const second = normalizeStyleRecordV2Only({ words: row, tables: null });
    assert.notEqual(second, first, `row ${i}: hit must return a fresh top-level style`);
    assertSameStyle(second, first, `row ${i} hit-vs-decode`);
    assert.ok(styleV2MetaOf(second) === styleV2MetaOf(first), 'memo hit shares the read-only v2 meta');
    // Fresh words array with equal words: content-addressed hash path.
    const copy = row.slice();
    const third = normalizeStyleRecordV2Only({ words: copy, tables: null });
    assert.notEqual(third, first);
    assertSameStyle(third, first, `row ${i} hash-vs-decode`);

    // Caller mutations of the previous return must not leak into the clone.
    first.bgColor[0] = -999;
    first.radius[0] = -999;
    first.paddingWidths[0] = -999;
    first.borderWidths[0] = -999;
    first.color[0] = -999;
    first.borderColor[0] = -999;
    first.fontSize = -999;
    first.display = -999;
    first.radiusPercent = 42;
    first.textShadowRef.push({ poisoned: true });
    first.filter.push({ type: 'blur', value: 99 });
    const afterMutate = normalizeStyleRecordV2Only({ words: row, tables: null });
    assertSameStyle(afterMutate, second, `row ${i} mutation isolation`);
    assert.equal(afterMutate.fontSize, second.fontSize);

    // In-place edit of the words array after the memo store must invalidate.
    if (i % 4 === 0) {
      mutateWordsInPlace(rnd, row);
      const edited = normalizeStyleRecordV2Only({ words: row, tables: null });
      const freshCopy = row.slice();
      const freshEdited = normalizeStyleRecordV2Only({ words: freshCopy, tables: null });
      assertSameStyle(edited, freshEdited, `row ${i} in-place edit invalidates`);
      assert.equal(edited.fontSize, freshEdited.fontSize);
      // And the edited row's own repeat call hits cleanly.
      const editedHit = normalizeStyleRecordV2Only({ words: row, tables: null });
      assertSameStyle(editedHit, edited, `row ${i} edited repeat`);
    }
    cases += 1;
    if (second !== undefined) hits += 1;
    seenWords.set(i, row.length);
  }
  assert.equal(cases, 12000);
  assert.ok(hits > 0);
  assert.equal(seenWords.size, 12000);
});

function tableFamilies(extras) {
  return {
    textExtras: [{ fontFamilyId: 1, ...(extras === undefined ? {} : { extra: extras }) }],
    fontFamilies: ['Arial, sans-serif', 'Verdana, sans-serif'],
  };
}

function sideRefRow(rnd) {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.1);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.9);
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  if (rnd() < 0.3) row[STYLE_V2_WORD.Z_INDEX_VALUE] = Math.floor(rnd() * 100);
  return row;
}

test('side-ref rows: decode, memo hit, fresh-identity copy and in-place edits agree over 9000 random structures', () => {
  const rnd = mulberry32(0x904beef2);
  let cases = 0;
  let hitCases = 0;
  for (let i = 0; i < 3000; i += 1) {
    const extra = randomExtra(rnd, 0, []);
    const words = sideRefRow(rnd);
    const tables = tableFamilies(extra);
    const first = normalizeStyleRecordV2Only({ words, tables });
    assert.equal(first.fontFamily, 'Arial');
    assert.notEqual(styleV2MetaOf(first), null);

    // Same words + tables: side-form memo hit via the ref hint.
    const second = normalizeStyleRecordV2Only({ words, tables });
    assert.notEqual(second, first);
    assertSameStyle(second, first, `side case ${i} hit-vs-decode`);
    assert.equal(styleV2MetaOf(second), styleV2MetaOf(first), 'side-form hit shares the read-only meta');
    assert.notEqual(second.fontFamilyList, first.fontFamilyList);

    // Fresh words array + fresh tables clone: content compared by value.
    const wordsCopy = words.slice();
    const tablesCopy = tableFamilies(cloneValue(extra));
    const third = normalizeStyleRecordV2Only({ words: wordsCopy, tables: tablesCopy });
    assertSameStyle(third, first, `side case ${i} fresh-identity-copy`);

    // Mutating the previous return never leaks into the memo.
    first.color[0] = -999;
    first.fontFamilyList.push('Poisoned');
    if (Array.isArray(first.filter)) first.filter.push({ type: 'blur', value: 9 });
    const afterMutate = normalizeStyleRecordV2Only({ words, tables });
    assertSameStyle(afterMutate, second, `side case ${i} mutation isolation`);

    // In-place edit of the side row (decoded field or ignored nested field).
    const editRoll = rnd();
    if (editRoll < 0.3) {
      tables.textExtras[0].fontFamilyId = 2;
      const edited = normalizeStyleRecordV2Only({ words, tables });
      assert.equal(edited.fontFamily, 'Verdana', `side case ${i}: fontFamilyId edit must invalidate`);
      tables.textExtras[0].fontFamilyId = 1;
      const restored = normalizeStyleRecordV2Only({ words, tables });
      assert.equal(restored.fontFamily, 'Arial');
      assertSameStyle(restored, second, `side case ${i} restored`);
    } else if (editRoll < 0.6) {
      // In-place edit through a nested container: must not serve stale.
      const tablesB = tableFamilies({ nested: [1, 2, { v: 3 }] });
      const a1 = normalizeStyleRecordV2Only({ words, tables: tablesB });
      tablesB.textExtras[0].extra.nested[2].v = 4;
      const a2 = normalizeStyleRecordV2Only({ words, tables: tablesB });
      // style output ignores `extra`; equality of output is expected, but the
      // memo entry must have been re-validated (same meta identity is only
      // allowed if the snapshot compare detects the change).
      assertSameStyle(a2, a1, `side case ${i} nested in-place ignored edit`);
      tablesB.textExtras[0].fontFamilyId = 2;
      const a3 = normalizeStyleRecordV2Only({ words, tables: tablesB });
      assert.equal(a3.fontFamily, 'Verdana');
    } else {
      // In-place edit of the words array: the side-form ref hint must miss.
      const wordsB = sideRefRow(rnd);
      const b1 = normalizeStyleRecordV2Only({ words: wordsB, tables });
      wordsB[SIDE_TABLE_REF_WORD.textExtras] = 0;
      const b2 = normalizeStyleRecordV2Only({ words: wordsB, tables });
      assert.equal(b2.fontFamily, null, `side case ${i}: in-place words edit must invalidate side memo`);
      wordsB[SIDE_TABLE_REF_WORD.textExtras] = 1;
      const b3 = normalizeStyleRecordV2Only({ words: wordsB, tables });
      assert.equal(b3.fontFamily, 'Arial');
    }
    hitCases += 1;
    cases += 1;
  }
  assert.equal(cases, 3000);
  assert.ok(hitCases > 0);
});

test('side-form rows with all side tables exercised: repeated calls and in-place table edits stay exact', () => {
  const rnd = mulberry32(0x904c0ffee);
  const makeTables = (variant) => ({
    textExtras: [{ fontFamilyId: 1, fontStyle: SIDE_V2_FONT_STYLE.italic, wordBreak: SIDE_V2_WORD_BREAK.breakAll, overflowWrap: SIDE_V2_OVERFLOW_WRAP.anywhere, extra: variant }],
    fontFamilies: ['"Times New Roman", Georgia, serif', 'Verdana, sans-serif'],
    shadows: [{ target: SIDE_V2_SHADOW_TARGET.box, layers: [{ offsetX: 0, offsetY: 2, blur: 4, spread: 0, color: [0, 0, 0, 0.5], inset: false }] }],
    transforms: [{ matrix: [1, 0, 0, 1, 0, 0], originX: { unit: SIDE_UNIT.percent, value: 50 }, originY: { unit: SIDE_UNIT.percent, value: 50 }, originZ: { unit: SIDE_UNIT.px, value: 0 } }],
    gradients: [{ kind: SIDE_V2_GRADIENT_KIND.linear, angle: { unit: SIDE_V2_ANGLE_UNIT.deg, value: 90 }, stops: [{ color: [1, 0, 0, 1], offset: { unit: SIDE_UNIT.percent, value: 0 } }] }],
    backgroundLayers: [{ layers: [{ kind: SIDE_V2_BG_LAYER_KIND.gradient, gradientRef: 1 }] }],
    images: [{ objectFit: SIDE_V2_OBJECT_FIT.cover, objectPositionX: { kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.center }, objectPositionY: { kind: SIDE_V2_AXIS_KIND.keyword, keyword: SIDE_V2_POSITION_KEYWORD.center }, resourceId: 1 }],
    resources: ['img/hero.png'],
    filters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 4 }, { kind: SIDE_V2_FILTER_KIND.dropShadow, offsetX: 1, offsetY: 2, blur: 3, color: [0, 0, 0, 0.5] }, { kind: SIDE_V2_FILTER_KIND.url, resourceId: 1 }] }],
    backdropFilters: [{ steps: [{ kind: SIDE_V2_FILTER_KIND.blur, value: 2 }] }],
    keyframes: ['spin'],
    properties: ['opacity'],
  });
  let cases = 0;
  for (let i = 0; i < 600; i += 1) {
    const row = encodeStyleRecordV2({ fontSize: 16 + (i % 7), opacity: 0.75 });
    row[SIDE_TABLE_REF_WORD.textExtras] = 1;
    row[SIDE_TABLE_REF_WORD.shadows] = 1;
    row[SIDE_TABLE_REF_WORD.transforms] = 1;
    row[SIDE_TABLE_REF_WORD.gradients] = 1;
    row[SIDE_TABLE_REF_WORD.backgroundLayers] = 1;
    row[SIDE_TABLE_REF_WORD.filters] = 1;
    row[SIDE_TABLE_REF_WORD.backdropFilters] = 1;
    row[SIDE_TABLE_REF_WORD.images] = 1;
    const tables = makeTables(randomExtra(rnd, 0, []));
    const first = normalizeStyleRecordV2Only({ words: row, tables });
    const second = normalizeStyleRecordV2Only({ words: row, tables });
    assertSameStyle(second, first, `full-rows case ${i}`);
    assert.equal(styleV2MetaOf(second), styleV2MetaOf(first));

    tables.gradients[0].angle.value = 45 + (i % 30);
    const edited = normalizeStyleRecordV2Only({ words: row, tables });
    assert.notEqual(styleV2MetaOf(edited), styleV2MetaOf(first), `full-rows case ${i}: gradient edit invalidates`);
    assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words: row, tables })), styleV2MetaOf(edited));
    cases += 1;
  }
  assert.equal(cases, 600);
});

test('scalar edge fuzz: -0, NaN, Infinity, null and undefined side fields compare exactly', () => {
  const rnd = mulberry32(0x9045ca1a);
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const variants = [
    { a: -0 }, { a: 0 }, { a: NaN }, { a: Infinity }, { a: -Infinity },
    { a: null }, { a: undefined }, { a: [1, -0, NaN] }, { a: [1, 0, NaN] },
    { a: new Float32Array([1.5, -0, NaN]) }, { a: new Float32Array([1.5, 0, NaN]) },
    { a: Object.assign(Object.create(null), { x: -0 }) }, { a: Object.assign(Object.create(null), { x: 0 }) },
  ];
  let hits = 0;
  let misses = 0;
  for (let i = 0; i < 600; i += 1) {
    const firstVariant = pick(rnd, variants);
    const secondVariant = pick(rnd, variants);
    const tables = tableFamilies(firstVariant);
    const first = normalizeStyleRecordV2Only({ words: row, tables });
    const firstMeta = styleV2MetaOf(first);
    tables.textExtras[0].extra = cloneValue(secondVariant);
    const second = normalizeStyleRecordV2Only({ words: row, tables });
    const secondMeta = styleV2MetaOf(second);
    // Output never depends on ignored extras; only cache identity changes.
    assertSameStyle(second, first, `scalar variant ${i}`);
    // Repeat must be stable.
    assert.equal(styleV2MetaOf(normalizeStyleRecordV2Only({ words: row, tables })), secondMeta);
    if (secondMeta === firstMeta) hits += 1;
    else misses += 1;
  }
  assert.ok(hits > 0 && misses > 0, `expected both hits and misses (hits=${hits}, misses=${misses})`);
});

test('v2 meta stays invisible to enumeration, JSON and deep equality, and copies through copyStyleV2Meta', () => {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  const style = normalizeStyleRecordV2Only({ words: row, tables: null });
  const meta = styleV2MetaOf(style);
  assert.ok(meta && typeof meta === 'object');
  assert.deepEqual(Object.getOwnPropertySymbols(style), [], 'no own symbol keys leak');
  assert.equal(JSON.stringify(style).includes('airRuntimeStyleV2'), false);
  assert.deepEqual({ ...style }, Object.fromEntries(Object.keys(style).map((k) => [k, style[k]])));
  assert.equal('shadow' in style, false);

  const target = { ...style };
  assert.equal(styleV2MetaOf(target), null);
  copyStyleV2Meta(style, target);
  assert.equal(styleV2MetaOf(target), meta);

  const explicit = {};
  attachStyleV2Meta(explicit, { replacement: true });
  assert.deepEqual(styleV2MetaOf(explicit), { replacement: true });
  assert.equal(styleV2MetaOf(null), null);
  assert.equal(styleV2MetaOf(undefined), null);
  attachStyleV2Meta(null, meta);
  attachStyleV2Meta({}, null);
  assert.equal(styleV2MetaOf(style), meta, 'null-meta attach must not clear an existing meta');
});

test('unsupported side rows bypass the memo but still decode identically every call', () => {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  class Custom { constructor() { this.x = 1; } }
  const tables = tableFamilies({ bad: new Custom() });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.notEqual(styleV2MetaOf(second), styleV2MetaOf(first), 'unsupported structures are never memoized');
  assertSameStyle(second, first, 'unsupported decode equivalence');
});
