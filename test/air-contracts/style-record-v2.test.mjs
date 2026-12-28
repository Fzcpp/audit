import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  STYLE_RECORD_V2_LAYOUT_WORDS,
  STYLE_RECORD_V2_SCHEMA_REV,
  STYLE_RECORD_V2_STRIDE_WORDS,
  STYLE_V2_ENUM,
  STYLE_V2_KIND,
  STYLE_V2_SIDE_REF,
  STYLE_V2_UNIT,
  STYLE_V2_WORD,
  encodeStyleRecordV2,
  encodeStyleRecordV2Batch,
} from '../../src/air-contracts/style-record-v2.mjs';

const STYLE_RS_TEXT = readFileSync(
  new URL('../../crates/audit-layout-kernel/src/style.rs', import.meta.url),
  'utf8',
).replace(/\r\n?/g, '\n');
const MODULE_SRC_TEXT = readFileSync(
  new URL('../../src/air-contracts/style-record-v2.mjs', import.meta.url),
  'utf8',
);

// ---- Rust source extraction (pure text; no cargo/build) ----

function extractRustModule(source, moduleName) {
  const marker = `pub mod ${moduleName}`;
  const markerIndex = source.indexOf(marker);
  assert.ok(markerIndex >= 0, `Rust source must declare "${marker}"`);
  const openIndex = source.indexOf('{', markerIndex);
  assert.ok(openIndex >= 0, `Rust module "${moduleName}" must open a brace`);
  let depth = 0;
  let index = openIndex;
  let raw = '';
  let code = '';
  const len = source.length;
  while (index < len) {
    const ch = source[index];
    const next = source[index + 1];
    if (ch === '/' && next === '/') {
      const nl = source.indexOf('\n', index);
      index = nl === -1 ? len : nl;
      continue;
    }
    if (ch === '/' && next === '*') {
      let nest = 1;
      index += 2;
      while (index < len && nest > 0) {
        if (source[index] === '/' && source[index + 1] === '*') {
          nest += 1;
          index += 2;
        } else if (source[index] === '*' && source[index + 1] === '/') {
          nest -= 1;
          index += 2;
        } else {
          index += 1;
        }
      }
      continue;
    }
    if (ch === '"') {
      let end = index + 1;
      while (end < len) {
        if (source[end] === '\\') {
          end += 2;
          continue;
        }
        if (source[end] === '"') {
          end += 1;
          break;
        }
        end += 1;
      }
      if (depth > 0) {
        raw += source.slice(index, end);
        code += '""';
      }
      index = end;
      continue;
    }
    if (ch === "'") {
      const charMatch = /^'(?:\\(?:x[0-9a-fA-F]{2}|u\{[0-9a-fA-F]+\}|.)|[^\\'])'/.exec(
        source.slice(index, index + 12),
      );
      if (charMatch) {
        if (depth > 0) {
          raw += charMatch[0];
          code += "''";
        }
        index += charMatch[0].length;
        continue;
      }
      if (depth > 0) {
        raw += ch;
        code += ch;
      }
      index += 1;
      continue;
    }
    if (ch === '{') {
      depth += 1;
      if (depth === 1) {
        index += 1;
        continue;
      }
      raw += ch;
      code += ch;
      index += 1;
      continue;
    }
    if (ch === '}') {
      depth -= 1;
      if (depth === 0) return { rawBody: raw, codeBody: code };
      raw += ch;
      code += ch;
      index += 1;
      continue;
    }
    if (depth > 0) {
      raw += ch;
      code += ch;
    }
    index += 1;
  }
  assert.fail(`Rust module "${moduleName}" has no closing brace`);
}

function parseRustConsts(rawBody) {
  const scalars = new Map();
  for (const match of rawBody.matchAll(
    /pub\s+const\s+([A-Z0-9_]+)\s*:\s*(usize|u32)\s*=\s*([^;]+);/g,
  )) {
    const literal = match[3].trim().replace(/_/g, '');
    assert.match(literal, /^[0-9]+$/, `unexpected literal for ${match[1]}: ${match[3]}`);
    scalars.set(match[1], Number(literal));
  }
  const arrays = new Map();
  for (const match of rawBody.matchAll(
    /pub\s+const\s+([A-Z0-9_]+)\s*:\s*\[&str\s*;\s*(\d+)\s*\]\s*=\s*\[([\s\S]*?)\];/g,
  )) {
    const items = Array.from(match[3].matchAll(/"([^"]*)"/g), (item) => item[1]);
    assert.equal(items.length, Number(match[2]), `array ${match[1]} declared length`);
    arrays.set(match[1], items);
  }
  return { scalars, arrays };
}

const RUST_MODULE = extractRustModule(STYLE_RS_TEXT, 'typed_style_v2');
const RUST = parseRustConsts(RUST_MODULE.rawBody);

// ---- Explicit JS key -> Rust identifier maps (names differ in style on purpose) ----

const WORD_RUST_CONST = {
  SCHEMA_REV: 'TYPED_STYLE_WORD_SCHEMA_REV',
  DISPLAY: 'TYPED_STYLE_WORD_DISPLAY',
  POSITION: 'TYPED_STYLE_WORD_POSITION',
  BOX_SIZING: 'TYPED_STYLE_WORD_BOX_SIZING',
  OVERFLOW: 'TYPED_STYLE_WORD_OVERFLOW',
  OVERFLOW_X: 'TYPED_STYLE_WORD_OVERFLOW_X',
  OVERFLOW_Y: 'TYPED_STYLE_WORD_OVERFLOW_Y',
  WIDTH_UNIT: 'TYPED_STYLE_WORD_WIDTH_UNIT',
  WIDTH_VALUE: 'TYPED_STYLE_WORD_WIDTH_VALUE',
  HEIGHT_UNIT: 'TYPED_STYLE_WORD_HEIGHT_UNIT',
  HEIGHT_VALUE: 'TYPED_STYLE_WORD_HEIGHT_VALUE',
  MIN_WIDTH_UNIT: 'TYPED_STYLE_WORD_MIN_WIDTH_UNIT',
  MIN_WIDTH_VALUE: 'TYPED_STYLE_WORD_MIN_WIDTH_VALUE',
  MAX_WIDTH_UNIT: 'TYPED_STYLE_WORD_MAX_WIDTH_UNIT',
  MAX_WIDTH_VALUE: 'TYPED_STYLE_WORD_MAX_WIDTH_VALUE',
  MIN_HEIGHT_UNIT: 'TYPED_STYLE_WORD_MIN_HEIGHT_UNIT',
  MIN_HEIGHT_VALUE: 'TYPED_STYLE_WORD_MIN_HEIGHT_VALUE',
  MAX_HEIGHT_UNIT: 'TYPED_STYLE_WORD_MAX_HEIGHT_UNIT',
  MAX_HEIGHT_VALUE: 'TYPED_STYLE_WORD_MAX_HEIGHT_VALUE',
  MARGIN_TOP_UNIT: 'TYPED_STYLE_WORD_MARGIN_TOP_UNIT',
  MARGIN_TOP_VALUE: 'TYPED_STYLE_WORD_MARGIN_TOP_VALUE',
  MARGIN_RIGHT_UNIT: 'TYPED_STYLE_WORD_MARGIN_RIGHT_UNIT',
  MARGIN_RIGHT_VALUE: 'TYPED_STYLE_WORD_MARGIN_RIGHT_VALUE',
  MARGIN_BOTTOM_UNIT: 'TYPED_STYLE_WORD_MARGIN_BOTTOM_UNIT',
  MARGIN_BOTTOM_VALUE: 'TYPED_STYLE_WORD_MARGIN_BOTTOM_VALUE',
  MARGIN_LEFT_UNIT: 'TYPED_STYLE_WORD_MARGIN_LEFT_UNIT',
  MARGIN_LEFT_VALUE: 'TYPED_STYLE_WORD_MARGIN_LEFT_VALUE',
  PADDING_TOP_UNIT: 'TYPED_STYLE_WORD_PADDING_TOP_UNIT',
  PADDING_TOP_VALUE: 'TYPED_STYLE_WORD_PADDING_TOP_VALUE',
  PADDING_RIGHT_UNIT: 'TYPED_STYLE_WORD_PADDING_RIGHT_UNIT',
  PADDING_RIGHT_VALUE: 'TYPED_STYLE_WORD_PADDING_RIGHT_VALUE',
  PADDING_BOTTOM_UNIT: 'TYPED_STYLE_WORD_PADDING_BOTTOM_UNIT',
  PADDING_BOTTOM_VALUE: 'TYPED_STYLE_WORD_PADDING_BOTTOM_VALUE',
  PADDING_LEFT_UNIT: 'TYPED_STYLE_WORD_PADDING_LEFT_UNIT',
  PADDING_LEFT_VALUE: 'TYPED_STYLE_WORD_PADDING_LEFT_VALUE',
  BORDER_TOP_WIDTH_UNIT: 'TYPED_STYLE_WORD_BORDER_TOP_WIDTH_UNIT',
  BORDER_TOP_WIDTH_VALUE: 'TYPED_STYLE_WORD_BORDER_TOP_WIDTH_VALUE',
  BORDER_RIGHT_WIDTH_UNIT: 'TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_UNIT',
  BORDER_RIGHT_WIDTH_VALUE: 'TYPED_STYLE_WORD_BORDER_RIGHT_WIDTH_VALUE',
  BORDER_BOTTOM_WIDTH_UNIT: 'TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_UNIT',
  BORDER_BOTTOM_WIDTH_VALUE: 'TYPED_STYLE_WORD_BORDER_BOTTOM_WIDTH_VALUE',
  BORDER_LEFT_WIDTH_UNIT: 'TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_UNIT',
  BORDER_LEFT_WIDTH_VALUE: 'TYPED_STYLE_WORD_BORDER_LEFT_WIDTH_VALUE',
  TOP_UNIT: 'TYPED_STYLE_WORD_TOP_UNIT',
  TOP_VALUE: 'TYPED_STYLE_WORD_TOP_VALUE',
  RIGHT_UNIT: 'TYPED_STYLE_WORD_RIGHT_UNIT',
  RIGHT_VALUE: 'TYPED_STYLE_WORD_RIGHT_VALUE',
  BOTTOM_UNIT: 'TYPED_STYLE_WORD_BOTTOM_UNIT',
  BOTTOM_VALUE: 'TYPED_STYLE_WORD_BOTTOM_VALUE',
  LEFT_UNIT: 'TYPED_STYLE_WORD_LEFT_UNIT',
  LEFT_VALUE: 'TYPED_STYLE_WORD_LEFT_VALUE',
  ROW_GAP_UNIT: 'TYPED_STYLE_WORD_ROW_GAP_UNIT',
  ROW_GAP_VALUE: 'TYPED_STYLE_WORD_ROW_GAP_VALUE',
  COLUMN_GAP_UNIT: 'TYPED_STYLE_WORD_COLUMN_GAP_UNIT',
  COLUMN_GAP_VALUE: 'TYPED_STYLE_WORD_COLUMN_GAP_VALUE',
  GAP_UNIT: 'TYPED_STYLE_WORD_GAP_UNIT',
  GAP_VALUE: 'TYPED_STYLE_WORD_GAP_VALUE',
  FLEX_DIRECTION: 'TYPED_STYLE_WORD_FLEX_DIRECTION',
  FLEX_WRAP: 'TYPED_STYLE_WORD_FLEX_WRAP',
  FLEX_GROW_KIND: 'TYPED_STYLE_WORD_FLEX_GROW_KIND',
  FLEX_GROW_VALUE: 'TYPED_STYLE_WORD_FLEX_GROW_VALUE',
  FLEX_SHRINK_KIND: 'TYPED_STYLE_WORD_FLEX_SHRINK_KIND',
  FLEX_SHRINK_VALUE: 'TYPED_STYLE_WORD_FLEX_SHRINK_VALUE',
  FLEX_BASIS_UNIT: 'TYPED_STYLE_WORD_FLEX_BASIS_UNIT',
  FLEX_BASIS_VALUE: 'TYPED_STYLE_WORD_FLEX_BASIS_VALUE',
  ORDER_KIND: 'TYPED_STYLE_WORD_ORDER_KIND',
  ORDER_VALUE: 'TYPED_STYLE_WORD_ORDER_VALUE',
  JUSTIFY_CONTENT: 'TYPED_STYLE_WORD_JUSTIFY_CONTENT',
  ALIGN_ITEMS: 'TYPED_STYLE_WORD_ALIGN_ITEMS',
  ALIGN_SELF: 'TYPED_STYLE_WORD_ALIGN_SELF',
  ALIGN_CONTENT: 'TYPED_STYLE_WORD_ALIGN_CONTENT',
  JUSTIFY_ITEMS: 'TYPED_STYLE_WORD_JUSTIFY_ITEMS',
  JUSTIFY_SELF: 'TYPED_STYLE_WORD_JUSTIFY_SELF',
  ASPECT_RATIO_KIND: 'TYPED_STYLE_WORD_ASPECT_RATIO_KIND',
  ASPECT_RATIO_VALUE: 'TYPED_STYLE_WORD_ASPECT_RATIO_VALUE',
  FONT_SIZE_KIND: 'TYPED_STYLE_WORD_FONT_SIZE_KIND',
  FONT_SIZE_VALUE: 'TYPED_STYLE_WORD_FONT_SIZE_VALUE',
  LINE_HEIGHT_KIND: 'TYPED_STYLE_WORD_LINE_HEIGHT_KIND',
  LINE_HEIGHT_VALUE: 'TYPED_STYLE_WORD_LINE_HEIGHT_VALUE',
  TEXT_ALIGN: 'TYPED_STYLE_WORD_TEXT_ALIGN',
  WHITE_SPACE: 'TYPED_STYLE_WORD_WHITE_SPACE',
  Z_INDEX_KIND: 'TYPED_STYLE_WORD_Z_INDEX_KIND',
  Z_INDEX_VALUE: 'TYPED_STYLE_WORD_Z_INDEX_VALUE',
  OPACITY_KIND: 'TYPED_STYLE_WORD_OPACITY_KIND',
  OPACITY_VALUE: 'TYPED_STYLE_WORD_OPACITY_VALUE',
  VERTICAL_ALIGN: 'TYPED_STYLE_WORD_VERTICAL_ALIGN',
};

const UNIT_RUST_CONST = {
  autoNone: 'TYPED_STYLE_UNIT_AUTO_NONE',
  px: 'TYPED_STYLE_UNIT_PX',
  percent: 'TYPED_STYLE_UNIT_PERCENT',
  em: 'TYPED_STYLE_UNIT_EM',
  rem: 'TYPED_STYLE_UNIT_REM',
  vw: 'TYPED_STYLE_UNIT_VW',
  vh: 'TYPED_STYLE_UNIT_VH',
  autoKeyword: 'TYPED_STYLE_UNIT_AUTO_KEYWORD',
};

const ENUM_RUST_CONST = {
  display: 'TYPED_STYLE_DISPLAY_KEYWORDS',
  position: 'TYPED_STYLE_POSITION_KEYWORDS',
  boxSizing: 'TYPED_STYLE_BOX_SIZING_KEYWORDS',
  overflow: 'TYPED_STYLE_OVERFLOW_KEYWORDS',
  flexDirection: 'TYPED_STYLE_FLEX_DIRECTION_KEYWORDS',
  flexWrap: 'TYPED_STYLE_FLEX_WRAP_KEYWORDS',
  alignment: 'TYPED_STYLE_ALIGNMENT_KEYWORDS',
  textAlign: 'TYPED_STYLE_TEXT_ALIGN_KEYWORDS',
  whiteSpace: 'TYPED_STYLE_WHITE_SPACE_KEYWORDS',
  verticalAlign: 'TYPED_STYLE_VERTICAL_ALIGN_KEYWORDS',
};

const KIND_RUST_CONST = {
  scalar: {
    unset: 'TYPED_STYLE_SCALAR_KIND_UNSET',
    value: 'TYPED_STYLE_SCALAR_KIND_VALUE',
  },
  lineHeight: {
    unset: 'TYPED_STYLE_LINE_HEIGHT_KIND_UNSET',
    unitless: 'TYPED_STYLE_LINE_HEIGHT_KIND_UNITLESS',
    px: 'TYPED_STYLE_LINE_HEIGHT_KIND_PX',
    normal: 'TYPED_STYLE_LINE_HEIGHT_KIND_NORMAL',
  },
  order: {
    unset: 'TYPED_STYLE_ORDER_KIND_UNSET',
    integer: 'TYPED_STYLE_ORDER_KIND_INTEGER',
  },
  aspectRatio: {
    unset: 'TYPED_STYLE_ASPECT_RATIO_KIND_UNSET',
    ratio: 'TYPED_STYLE_ASPECT_RATIO_KIND_RATIO',
  },
  zIndex: {
    unset: 'TYPED_STYLE_Z_INDEX_KIND_UNSET',
    integer: 'TYPED_STYLE_Z_INDEX_KIND_INTEGER',
    auto: 'TYPED_STYLE_Z_INDEX_KIND_AUTO',
  },
};

const SIDE_REF_RUST_CONST = {
  gradientTableId: 'TYPED_STYLE_WORD_GRADIENT_REF',
  shadowTableId: 'TYPED_STYLE_WORD_SHADOW_REF',
  transformTableId: 'TYPED_STYLE_WORD_TRANSFORM_REF',
  clipShapeId: 'TYPED_STYLE_WORD_CLIP_SHAPE_REF',
  filterChainId: 'TYPED_STYLE_WORD_FILTER_REF',
  backdropFilterChainId: 'TYPED_STYLE_WORD_BACKDROP_FILTER_REF',
  backgroundLayersId: 'TYPED_STYLE_WORD_BG_LAYERS_REF',
};

// ---- Bit helpers ----

const f32Buffer = new ArrayBuffer(4);
const f32View = new Float32Array(f32Buffer);
const u32View = new Uint32Array(f32Buffer);

function f32Bits(value) {
  f32View[0] = value;
  return u32View[0];
}

function assertWords(fields, expectedPairs, label = '') {
  const record = encodeStyleRecordV2(fields);
  assert.ok(record instanceof Uint32Array, 'encoder must return Uint32Array');
  assert.equal(record.length, STYLE_RECORD_V2_STRIDE_WORDS);
  const expected = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  for (const [word, value] of expectedPairs) expected[word] = value;
  for (let word = 0; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(
      record[word],
      expected[word],
      `${label} word ${word} expected 0x${expected[word].toString(16)}, got 0x${record[word].toString(16)}`,
    );
  }
  return record;
}

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const key of Object.keys(value)) deepFreeze(value[key]);
  }
  return value;
}

// ---- Cross-language source guards ----

test('M1442 cross-language: stride, schema rev and layout words match Rust typed_style_v2', () => {
  assert.equal(RUST.scalars.get('TYPED_STYLE_STRIDE_WORDS'), 128);
  assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, RUST.scalars.get('TYPED_STYLE_STRIDE_WORDS'));
  assert.equal(STYLE_RECORD_V2_STRIDE_WORDS, 128);

  assert.equal(RUST.scalars.get('TYPED_STYLE_SCHEMA_REV'), 0);
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV, RUST.scalars.get('TYPED_STYLE_SCHEMA_REV'));
  assert.equal(STYLE_RECORD_V2_SCHEMA_REV, 0);

  assert.equal(RUST.scalars.get('TYPED_STYLE_LAYOUT_WORDS'), 86);
  assert.equal(STYLE_RECORD_V2_LAYOUT_WORDS, RUST.scalars.get('TYPED_STYLE_LAYOUT_WORDS'));
  assert.equal(STYLE_RECORD_V2_LAYOUT_WORDS, 86);
});

test('M1442 cross-language: STYLE_V2_WORD maps exactly the Rust word constants the decoder reads', () => {
  assert.deepEqual(
    Object.keys(STYLE_V2_WORD).sort(),
    Object.keys(WORD_RUST_CONST).sort(),
    'JS WORD key set must equal explicit Rust mapping key set',
  );
  for (const [key, rustName] of Object.entries(WORD_RUST_CONST)) {
    assert.ok(RUST.scalars.has(rustName), `Rust constant ${rustName} must exist`);
    assert.equal(
      STYLE_V2_WORD[key],
      RUST.scalars.get(rustName),
      `${key} must equal ${rustName}`,
    );
  }

  const values = Object.values(STYLE_V2_WORD);
  assert.equal(new Set(values).size, STYLE_RECORD_V2_LAYOUT_WORDS, 'word indices must be unique');
  for (let word = 0; word < STYLE_RECORD_V2_LAYOUT_WORDS; word += 1) {
    assert.ok(values.includes(word), `word 0..${STYLE_RECORD_V2_LAYOUT_WORDS - 1} must be covered: missing ${word}`);
  }
  for (const value of values) {
    assert.ok(Number.isInteger(value) && value >= 0 && value < STYLE_RECORD_V2_LAYOUT_WORDS);
  }

  // Rust code references: identifiers used beyond their own `pub const` declaration.
  const counts = new Map();
  for (const match of RUST_MODULE.codeBody.matchAll(/TYPED_STYLE_WORD_[A-Z0-9_]+/g)) {
    counts.set(match[0], (counts.get(match[0]) ?? 0) + 1);
  }
  assert.equal(counts.size, STYLE_RECORD_V2_STRIDE_WORDS, 'Rust must declare 128 TYPED_STYLE_WORD_* constants');
  const decodedRustNames = Array.from(counts.entries())
    .filter(([name, count]) => count > 1 && !/^TYPED_STYLE_WORD_RESERVED_[0-7]$/.test(name))
    .map(([name]) => name)
    .sort();
  assert.deepEqual(
    decodedRustNames,
    Object.values(WORD_RUST_CONST).sort(),
    'Rust decoder code must reference exactly the STYLE_V2_WORD constants',
  );

  const untouchedRustNames = Array.from(counts.entries())
    .filter(([name, count]) => count === 1 && !/^TYPED_STYLE_WORD_RESERVED_[0-7]$/.test(name))
    .map(([name]) => name)
    .sort();
  assert.equal(untouchedRustNames.length, 34, 'words 86..119 (22 paint/font + 12 refs) are not decoded');
  const untouchedIndices = untouchedRustNames.map((name) => RUST.scalars.get(name)).sort((a, b) => a - b);
  const expectedUntouched = [];
  for (let word = STYLE_RECORD_V2_LAYOUT_WORDS; word < 120; word += 1) expectedUntouched.push(word);
  assert.deepEqual(untouchedIndices, expectedUntouched, 'paint/font/ref words 86..119 must not be in STYLE_V2_WORD');

  for (let index = 0; index < 8; index += 1) {
    assert.equal(RUST.scalars.get(`TYPED_STYLE_WORD_RESERVED_${index}`), 120 + index);
  }
  assert.ok(
    values.every((word) => word < 120),
    'no STYLE_V2_WORD entry may alias reserved words 120..127',
  );
});

test('M1442 cross-language: Rust TYPED_STYLE_LENGTH_SLOTS word pairs and auto flags match encoder', () => {
  const entries = [];
  for (const match of RUST_MODULE.rawBody.matchAll(
    /TypedLengthSlot\s*\{\s*unit_word:\s*(TYPED_STYLE_WORD_[A-Z0-9_]+),\s*value_word:\s*(TYPED_STYLE_WORD_[A-Z0-9_]+),\s*field:\s*Field::([A-Za-z]+),\s*allow_auto:\s*(true|false),\s*name:\s*"([A-Za-z]+)"\s*\}/g,
  )) {
    entries.push({
      unitConst: match[1],
      valueConst: match[2],
      field: match[3],
      allowAuto: match[4] === 'true',
      name: match[5],
    });
  }
  assert.equal(entries.length, 26, 'Rust TYPED_STYLE_LENGTH_SLOTS must declare 26 length slots');
  for (const entry of entries) {
    const unitKey = entry.unitConst.replace('TYPED_STYLE_WORD_', '');
    const valueKey = entry.valueConst.replace('TYPED_STYLE_WORD_', '');
    assert.equal(STYLE_V2_WORD[unitKey], RUST.scalars.get(entry.unitConst), entry.name);
    assert.equal(STYLE_V2_WORD[valueKey], RUST.scalars.get(entry.valueConst), entry.name);

    const record = encodeStyleRecordV2({ [entry.name]: { value: 12, unit: 'px' } });
    assert.equal(record[STYLE_V2_WORD[unitKey]], STYLE_V2_UNIT.px, entry.name);
    assert.equal(record[STYLE_V2_WORD[valueKey]], f32Bits(12), entry.name);

    if (entry.allowAuto) {
      const autoRecord = encodeStyleRecordV2({ [entry.name]: 'auto' });
      assert.equal(autoRecord[STYLE_V2_WORD[unitKey]], STYLE_V2_UNIT.autoKeyword, `${entry.name} allows auto`);
      assert.equal(autoRecord[STYLE_V2_WORD[valueKey]], 0);
    } else {
      assert.throws(
        () => encodeStyleRecordV2({ [entry.name]: 'auto' }),
        RangeError,
        `${entry.name} must reject auto like Rust UnitNotAllowed`,
      );
    }
  }

  const payloadSlots = Array.from(
    RUST_MODULE.rawBody.matchAll(/\(\s*(TYPED_STYLE_WORD_[A-Z0-9_]+)\s*,\s*"[a-zA-Z]+"\s*\)/g),
    (match) => match[1],
  );
  assert.equal(payloadSlots.length, 32, 'Rust TYPED_STYLE_F32_PAYLOAD_SLOTS must declare 32 f32 payload words');
  const mappedNames = new Set(Object.values(WORD_RUST_CONST));
  for (const name of payloadSlots) {
    assert.ok(mappedNames.has(name), `f32 payload word ${name} must be covered by STYLE_V2_WORD`);
  }
});

test('M1442 cross-language: STYLE_V2_UNIT codes match Rust unit tag constants', () => {
  assert.deepEqual(Object.keys(STYLE_V2_UNIT).sort(), Object.keys(UNIT_RUST_CONST).sort());
  for (const [key, rustName] of Object.entries(UNIT_RUST_CONST)) {
    assert.ok(RUST.scalars.has(rustName), `Rust constant ${rustName} must exist`);
    assert.equal(STYLE_V2_UNIT[key], RUST.scalars.get(rustName), `${key} must equal ${rustName}`);
  }
});

test('M1442 cross-language: STYLE_V2_ENUM keyword tables match Rust keyword arrays code-for-code', () => {
  assert.deepEqual(Object.keys(STYLE_V2_ENUM).sort(), Object.keys(ENUM_RUST_CONST).sort());
  for (const [tableKey, rustName] of Object.entries(ENUM_RUST_CONST)) {
    const rustTable = RUST.arrays.get(rustName);
    assert.ok(rustTable, `Rust keyword table ${rustName} must exist`);
    assert.equal(rustTable[0], '', `${rustName}[0] must be the unset sentinel`);
    const jsTable = STYLE_V2_ENUM[tableKey];
    assert.ok(Object.isFrozen(jsTable), `${tableKey} enum table must be frozen`);
    const jsEntries = Object.entries(jsTable);
    assert.equal(
      jsEntries.length,
      rustTable.length - 1,
      `${tableKey} must cover every non-sentinel keyword in ${rustName}`,
    );
    for (const [keyword, code] of jsEntries) {
      assert.equal(
        rustTable[code],
        keyword,
        `${tableKey}.${keyword} code ${code} must match ${rustName}[${code}]`,
      );
    }
  }
});

test('M1442 cross-language: STYLE_V2_KIND codes match Rust kind constants', () => {
  assert.deepEqual(Object.keys(STYLE_V2_KIND).sort(), Object.keys(KIND_RUST_CONST).sort());
  for (const [groupKey, group] of Object.entries(KIND_RUST_CONST)) {
    const jsGroup = STYLE_V2_KIND[groupKey];
    assert.ok(Object.isFrozen(jsGroup), `STYLE_V2_KIND.${groupKey} must be frozen`);
    assert.deepEqual(Object.keys(jsGroup).sort(), Object.keys(group).sort());
    for (const [kindKey, rustName] of Object.entries(group)) {
      assert.ok(RUST.scalars.has(rustName), `Rust constant ${rustName} must exist`);
      assert.equal(jsGroup[kindKey], RUST.scalars.get(rustName), `${groupKey}.${kindKey} must equal ${rustName}`);
    }
  }
});

test('M1442 cross-language: STYLE_V2_SIDE_REF aligns with Rust ref words and never collides', () => {
  const requiredKeys = [
    'gradientTableId',
    'shadowTableId',
    'clipShapeId',
    'transformTableId',
    'filterChainId',
    'backdropFilterChainId',
    'backgroundLayersId',
    'fontFamilyTableId',
  ];
  assert.deepEqual(Object.keys(STYLE_V2_SIDE_REF).sort(), requiredKeys.slice().sort());

  for (const [key, rustName] of Object.entries(SIDE_REF_RUST_CONST)) {
    assert.ok(RUST.scalars.has(rustName), `Rust ref constant ${rustName} must exist`);
    assert.equal(STYLE_V2_SIDE_REF[key], RUST.scalars.get(rustName), `${key} must equal ${rustName}`);
  }

  const allocated = [];
  for (const [key, word] of Object.entries(STYLE_V2_SIDE_REF)) {
    if (key === 'fontFamilyTableId') {
      assert.equal(word, null, 'fontFamilyTableId has no rev-0 word slot (all 108..119 assigned, 120..127 reserved-zero)');
      continue;
    }
    assert.ok(Number.isInteger(word), `${key} must be an integer word index`);
    assert.ok(
      word >= STYLE_RECORD_V2_LAYOUT_WORDS && word < 120,
      `${key} word ${word} must sit in the ignored/ref region 86..119`,
    );
    assert.ok(!Object.values(STYLE_V2_WORD).includes(word), `${key} must not collide with decoded words`);
    allocated.push(word);
  }
  assert.equal(new Set(allocated).size, allocated.length, 'side-ref words must be unique');
  assert.deepEqual(allocated.slice().sort((a, b) => a - b), [108, 109, 110, 111, 112, 113, 114]);

  // Rust pre-assigns all 12 ref words 108..119, which is why fontFamilyTableId is unallocated in rev 0.
  const rustRefNames = Array.from(RUST.scalars.keys())
    .filter((name) => /^TYPED_STYLE_WORD_.*_REF$/.test(name))
    .sort();
  assert.equal(rustRefNames.length, 12);
  const rustRefWords = rustRefNames.map((name) => RUST.scalars.get(name)).sort((a, b) => a - b);
  assert.deepEqual(rustRefWords, [108, 109, 110, 111, 112, 113, 114, 115, 116, 117, 118, 119]);
  assert.equal(/TYPED_STYLE_WORD_FONT_FAMILY/.test(STYLE_RS_TEXT), false);
  assert.equal(/FONT_FAMILY/.test(RUST_MODULE.rawBody), false);
  assert.equal(STYLE_RS_TEXT.includes('TYPED_STYLE_WORD_RESERVED_0: usize = 120;'), true);
});

test('M1442 exported tables are frozen', () => {
  for (const [name, table] of [
    ['STYLE_V2_WORD', STYLE_V2_WORD],
    ['STYLE_V2_UNIT', STYLE_V2_UNIT],
    ['STYLE_V2_ENUM', STYLE_V2_ENUM],
    ['STYLE_V2_KIND', STYLE_V2_KIND],
    ['STYLE_V2_SIDE_REF', STYLE_V2_SIDE_REF],
  ]) {
    assert.ok(Object.isFrozen(table), `${name} must be frozen`);
  }
  assert.throws(() => {
    STYLE_V2_WORD.DISPLAY = 99;
  }, TypeError);
  assert.throws(() => {
    STYLE_V2_ENUM.display.flex = 99;
  }, TypeError);
  assert.throws(() => {
    STYLE_V2_UNIT.px = 99;
  }, TypeError);
  assert.throws(() => {
    STYLE_V2_SIDE_REF.gradientTableId = 99;
  }, TypeError);
});

test('M1442 src module is browser/wx pure (no node: imports, no host globals)', () => {
  assert.equal(/\bfrom\s+['"]node:/.test(MODULE_SRC_TEXT), false, 'must not import node: modules');
  assert.equal(MODULE_SRC_TEXT.includes('node:'), false, 'must not mention node: specifiers');
  assert.equal(/^\s*import\b/m.test(MODULE_SRC_TEXT), false, 'leaf module must have zero imports');
  assert.equal(/\brequire\s*\(/.test(MODULE_SRC_TEXT), false, 'must not require()');
  assert.equal(/\bprocess\b/.test(MODULE_SRC_TEXT), false, 'must not touch process');
  assert.equal(/\bBuffer\b/.test(MODULE_SRC_TEXT), false, 'must not touch Buffer');
  assert.equal(/\bglobalThis\b/.test(MODULE_SRC_TEXT), false, 'must not depend on host globals');
});

// ---- Encoder behavior ----

const F32_EXPECTED = {
  '50.5': 0x424a0000,
  '-10': 0xc1200000,
  '1.5': 0x3fc00000,
  '0.5': 0x3f000000,
  '16': 0x41800000,
  '0.1': 0x3dcccccd,
  '-2.5': 0xc0200000,
  '16777217': 0x4b800000,
};

test('M1442 f32 bit helper matches known IEEE-754 bit patterns used by expectations', () => {
  for (const [literal, bits] of Object.entries(F32_EXPECTED)) {
    assert.equal(f32Bits(Number(literal)), bits, `f32Bits(${literal})`);
  }
});

test('M1442 encodeStyleRecordV2({}) is the all-zero canonical default record', () => {
  const record = encodeStyleRecordV2({});
  assert.ok(record instanceof Uint32Array);
  assert.equal(record.length, STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(record.byteLength, STYLE_RECORD_V2_STRIDE_WORDS * 4);
  assert.equal(record.byteLength, 512);
  for (let word = 0; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(record[word], 0, `default word ${word} must be 0 (Rust 0 = unset / empty JSON {})`);
  }
  const second = encodeStyleRecordV2({});
  assert.notEqual(record, second);
  assert.notEqual(record.buffer, second.buffer);
});

test('M1442 undefined/null fields encode exactly like absent fields (all zero)', () => {
  const fields = {
    display: undefined,
    position: null,
    width: undefined,
    height: null,
    maxWidth: null,
    marginTop: undefined,
    paddingLeft: null,
    borderBottomWidth: undefined,
    top: null,
    left: undefined,
    rowGap: null,
    columnGap: undefined,
    gap: null,
    flexDirection: undefined,
    flexWrap: null,
    flexGrow: undefined,
    flexShrink: null,
    flexBasis: undefined,
    order: null,
    justifyContent: undefined,
    alignItems: null,
    alignSelf: undefined,
    alignContent: null,
    justifyItems: undefined,
    justifySelf: null,
    aspectRatio: undefined,
    fontSize: null,
    lineHeight: undefined,
    textAlign: null,
    whiteSpace: undefined,
    zIndex: null,
    opacity: undefined,
    verticalAlign: null,
  };
  assertWords(fields, [], 'undefined/null fields');
});

test('M1442 enum words encode at exact Rust word indices', () => {
  const cases = [
    [{ display: 'none' }, [[1, 1]]],
    [{ display: 'flex' }, [[1, 5]]],
    [{ display: 'inline-block' }, [[1, 4]]],
    [{ display: 'inline-grid' }, [[1, 8]]],
    [{ display: 'table-cell' }, [[1, 13]]],
    [{ display: 'flow-root' }, [[1, 14]]],
    [{ position: 'static' }, [[2, 1]]],
    [{ position: 'relative' }, [[2, 2]]],
    [{ position: 'sticky' }, [[2, 5]]],
    [{ boxSizing: 'content-box' }, [[3, 1]]],
    [{ boxSizing: 'border-box' }, [[3, 2]]],
    [{ overflow: 'visible' }, [[4, 1]]],
    [{ overflow: 'hidden' }, [[4, 2]]],
    [{ overflowX: 'scroll' }, [[5, 3]]],
    [{ overflowX: 'auto' }, [[5, 4]]],
    [{ overflowY: 'clip' }, [[6, 5]]],
    [{ flexDirection: 'row' }, [[57, 1]]],
    [{ flexDirection: 'row-reverse' }, [[57, 2]]],
    [{ flexDirection: 'column' }, [[57, 3]]],
    [{ flexDirection: 'column-reverse' }, [[57, 4]]],
    [{ flexWrap: 'nowrap' }, [[58, 1]]],
    [{ flexWrap: 'wrap' }, [[58, 2]]],
    [{ flexWrap: 'wrap-reverse' }, [[58, 3]]],
    [{ justifyContent: 'space-between' }, [[67, 10]]],
    [{ alignItems: 'center' }, [[68, 4]]],
    [{ alignSelf: 'safe center' }, [[69, 17]]],
    [{ alignContent: 'space-evenly' }, [[70, 12]]],
    [{ justifyItems: 'start' }, [[71, 6]]],
    [{ justifySelf: 'top' }, [[72, 21]]],
    [{ textAlign: 'center' }, [[79, 3]]],
    [{ textAlign: '-webkit-center' }, [[79, 7]]],
    [{ whiteSpace: 'pre-wrap' }, [[80, 4]]],
    [{ verticalAlign: 'middle' }, [[85, 2]]],
    [{ verticalAlign: 'super' }, [[85, 8]]],
    [{ display: '' }, []],
    [{ display: '  ' }, []],
  ];
  for (const [fields, expected] of cases) {
    assertWords(fields, expected, JSON.stringify(fields));
  }
});

test('M1442 length words encode unit tags and f32 payload bits at exact Rust word indices', () => {
  const cases = [
    [{ width: { value: 60, unit: 'px' } }, [[7, 1], [8, f32Bits(60)]]],
    [{ width: { value: 50.5, unit: 'px' } }, [[7, 1], [8, 0x424a0000]]],
    [{ width: { value: 50, unit: '%' } }, [[7, 2], [8, f32Bits(50)]]],
    [{ width: { value: 50, unit: 'percent' } }, [[7, 2], [8, f32Bits(50)]]],
    [{ width: 'auto' }, [[7, 7], [8, 0]]],
    [{ width: { value: 99, unit: 'auto' } }, [[7, 7], [8, 0]]],
    [{ width: 'none' }, []],
    [{ width: 33.25 }, [[7, 1], [8, f32Bits(33.25)]]],
    [{ width: { value: 1.5, unit: 'em' } }, [[7, 3], [8, 0x3fc00000]]],
    [{ width: { value: 2, unit: 'rem' } }, [[7, 4], [8, f32Bits(2)]]],
    [{ width: { value: 10, unit: 'vw' } }, [[7, 5], [8, f32Bits(10)]]],
    [{ width: { value: 10, unit: 'vh' } }, [[7, 6], [8, f32Bits(10)]]],
    [{ width: { value: 0.1, unit: 'px' } }, [[7, 1], [8, 0x3dcccccd]]],
    [{ height: { value: 200, unit: 'px' } }, [[9, 1], [10, f32Bits(200)]]],
    [{ minWidth: 'auto' }, [[11, 7], [12, 0]]],
    [{ minWidth: { value: 25, unit: '%' } }, [[11, 2], [12, f32Bits(25)]]],
    [{ maxWidth: { value: 100, unit: '%' } }, [[13, 2], [14, f32Bits(100)]]],
    [{ maxWidth: 'none' }, []],
    [{ minHeight: { value: 0, unit: 'px' } }, [[15, 1], [16, 0]]],
    [{ minHeight: 'auto' }, [[15, 7], [16, 0]]],
    [{ maxHeight: { value: 50, unit: 'vh' } }, [[17, 6], [18, f32Bits(50)]]],
    [{ marginTop: { value: -10, unit: 'px' } }, [[19, 1], [20, 0xc1200000]]],
    [{ marginRight: 'auto' }, [[21, 7], [22, 0]]],
    [{ marginBottom: { value: 5, unit: '%' } }, [[23, 2], [24, f32Bits(5)]]],
    [{ marginLeft: { value: -2.5, unit: 'em' } }, [[25, 3], [26, 0xc0200000]]],
    [{ paddingTop: { value: 1.5, unit: 'px' } }, [[27, 1], [28, 0x3fc00000]]],
    [{ paddingRight: { value: 12, unit: 'rem' } }, [[29, 4], [30, f32Bits(12)]]],
    [{ paddingBottom: { value: 2, unit: 'em' } }, [[31, 3], [32, f32Bits(2)]]],
    [{ paddingLeft: { value: 4, unit: 'vw' } }, [[33, 5], [34, f32Bits(4)]]],
    [{ borderTopWidth: { value: 2, unit: 'px' } }, [[35, 1], [36, f32Bits(2)]]],
    [{ borderRightWidth: { value: 1, unit: 'px' } }, [[37, 1], [38, f32Bits(1)]]],
    [{ borderBottomWidth: { value: 3, unit: 'px' } }, [[39, 1], [40, f32Bits(3)]]],
    [{ borderLeftWidth: { value: 0.5, unit: 'px' } }, [[41, 1], [42, 0x3f000000]]],
    [{ top: 'auto' }, [[43, 7], [44, 0]]],
    [{ right: { value: 8, unit: 'px' } }, [[45, 1], [46, f32Bits(8)]]],
    [{ bottom: { value: 10, unit: '%' } }, [[47, 2], [48, f32Bits(10)]]],
    [{ left: { value: -5, unit: 'px' } }, [[49, 1], [50, f32Bits(-5)]]],
    [{ rowGap: { value: 8, unit: 'px' } }, [[51, 1], [52, f32Bits(8)]]],
    [{ columnGap: { value: 2, unit: '%' } }, [[53, 2], [54, f32Bits(2)]]],
    [{ gap: { value: 4, unit: 'px' } }, [[55, 1], [56, f32Bits(4)]]],
    [{ flexBasis: 'auto' }, [[63, 7], [64, 0]]],
    [{ flexBasis: { value: 50, unit: '%' } }, [[63, 2], [64, f32Bits(50)]]],
    [{ width: { value: 16777217, unit: 'px' } }, [[7, 1], [8, 0x4b800000]]],
  ];
  for (const [fields, expected] of cases) {
    assertWords(fields, expected, JSON.stringify(fields));
  }
});

test('M1442 flex, order, alignment, typography and paint-adjacent fields encode exactly', () => {
  const cases = [
    [{ flexGrow: 1 }, [[59, 1], [60, f32Bits(1)]]],
    [{ flexGrow: 0 }, [[59, 1], [60, 0]]],
    [{ flexShrink: 0.5 }, [[61, 1], [62, 0x3f000000]]],
    [{ order: 3 }, [[65, 1], [66, 3]]],
    [{ order: -2 }, [[65, 1], [66, 0xfffffffe]]],
    [{ order: 0 }, [[65, 1], [66, 0]]],
    [{ aspectRatio: 1.5 }, [[73, 1], [74, 0x3fc00000]]],
    [{ aspectRatio: 'auto' }, []],
    [{ fontSize: 16 }, [[75, 1], [76, 0x41800000]]],
    [{ fontSize: 0 }, [[75, 1], [76, 0]]],
    [{ textAlign: 'left' }, [[79, 1]]],
    [{ textAlign: 'center' }, [[79, 3]]],
    [{ whiteSpace: 'normal' }, [[80, 1]]],
    [{ whiteSpace: 'break-spaces' }, [[80, 6]]],
    [{ zIndex: 5 }, [[81, 1], [82, 5]]],
    [{ zIndex: -1 }, [[81, 1], [82, 0xffffffff]]],
    [{ zIndex: 0 }, [[81, 1], [82, 0]]],
    [{ zIndex: 'auto' }, [[81, 2], [82, 0]]],
    [{ opacity: 0.5 }, [[83, 1], [84, 0x3f000000]]],
    [{ opacity: 0 }, [[83, 1], [84, 0]]],
    [{ verticalAlign: 'baseline' }, [[85, 1]]],
  ];
  for (const [fields, expected] of cases) {
    assertWords(fields, expected, JSON.stringify(fields));
  }
});

test('M1442 lineHeight distinguishes unitless, px, normal and unset per Rust kinds', () => {
  const cases = [
    [{ lineHeight: 1.5 }, [[77, 1], [78, 0x3fc00000]]],
    [{ lineHeight: 0 }, [[77, 1], [78, 0]]],
    [{ lineHeight: '1.5' }, [[77, 1], [78, 0x3fc00000]]],
    [{ lineHeight: '1.25' }, [[77, 1], [78, f32Bits(1.25)]]],
    [{ lineHeight: { value: 1.2, unit: 'unitless' } }, [[77, 1], [78, f32Bits(1.2)]]],
    [{ lineHeight: { value: 1.2 } }, [[77, 1], [78, f32Bits(1.2)]]],
    [{ lineHeight: { value: 24, unit: 'px' } }, [[77, 2], [78, f32Bits(24)]]],
    [{ lineHeight: '24px' }, [[77, 2], [78, f32Bits(24)]]],
    [{ lineHeight: '24.5px' }, [[77, 2], [78, f32Bits(24.5)]]],
    [{ lineHeight: 'normal' }, [[77, 3], [78, 0]]],
    [{ lineHeight: { unit: 'normal' } }, [[77, 3], [78, 0]]],
    [{ lineHeight: '' }, []],
  ];
  for (const [fields, expected] of cases) {
    assertWords(fields, expected, JSON.stringify(fields));
  }
  assert.throws(() => encodeStyleRecordV2({ lineHeight: '1.5em' }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: 'bogus' }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: { value: 1, unit: 'ch' } }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: { unit: 'px' } }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: { value: 1, unit: 2 } }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: true }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ lineHeight: [1] }), TypeError);
});

test('M1442 order and zIndex encode i32 two-complement bits matching Rust "as i32" casts', () => {
  assertWords({ order: -1 }, [[65, 1], [66, 0xffffffff]]);
  assertWords({ order: -2147483648 }, [[65, 1], [66, 0x80000000]]);
  assertWords({ order: 2147483647 }, [[65, 1], [66, 0x7fffffff]]);
  assert.equal(0xffffffff | 0, -1, 'sanity: u32 bits 0xffffffff read back as i32 -1');
  assertWords({ zIndex: -2147483648 }, [[81, 1], [82, 0x80000000]]);
  assertWords({ zIndex: 2147483647 }, [[81, 1], [82, 0x7fffffff]]);

  for (const bad of [1.5, NaN, Infinity, -Infinity, 2147483648, -2147483649, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => encodeStyleRecordV2({ order: bad }), RangeError, `order ${bad}`);
    assert.throws(() => encodeStyleRecordV2({ zIndex: bad }), RangeError, `zIndex ${bad}`);
  }
  for (const bad of ['3', true, {}, []]) {
    assert.throws(() => encodeStyleRecordV2({ order: bad }), TypeError, `order ${String(bad)}`);
  }
  for (const bad of ['3', 'fixed', true, {}, []]) {
    assert.throws(() => encodeStyleRecordV2({ zIndex: bad }), TypeError, `zIndex ${String(bad)}`);
  }
});

test('M1442 negative zero is canonicalized to +0 f32 bits (matches Rust Display normalization)', () => {
  assert.ok(Math.fround(-0) === 0, 'sanity: -0 is === 0 in JS');
  assert.equal(f32Bits(-0), 0x80000000, 'sanity: raw -0 bits are 0x80000000');
  assertWords({ width: { value: -0, unit: 'px' } }, [[7, 1], [8, 0]]);
  assertWords({ marginLeft: { value: -0, unit: 'px' } }, [[25, 1], [26, 0]]);
  assertWords({ opacity: -0 }, [[83, 1], [84, 0]]);
  assertWords({ fontSize: -0 }, [[75, 1], [76, 0]]);
  assertWords({ flexGrow: -0 }, [[59, 1], [60, 0]]);
  assertWords({ lineHeight: -0 }, [[77, 1], [78, 0]]);
  assertWords({ aspectRatio: -0 }, [[73, 1], [74, 0]]);
});

test('M1442 every auto-capable length slot accepts auto; other slots reject it like Rust', () => {
  const autoCapable = new Set([
    'width', 'height', 'minWidth', 'minHeight',
    'marginTop', 'marginRight', 'marginBottom', 'marginLeft',
    'top', 'right', 'bottom', 'left', 'flexBasis',
  ]);
  const lengthWords = {
    width: 7,
    height: 9,
    minWidth: 11,
    maxWidth: 13,
    minHeight: 15,
    maxHeight: 17,
    marginTop: 19,
    marginRight: 21,
    marginBottom: 23,
    marginLeft: 25,
    paddingTop: 27,
    paddingRight: 29,
    paddingBottom: 31,
    paddingLeft: 33,
    borderTopWidth: 35,
    borderRightWidth: 37,
    borderBottomWidth: 39,
    borderLeftWidth: 41,
    top: 43,
    right: 45,
    bottom: 47,
    left: 49,
    rowGap: 51,
    columnGap: 53,
    gap: 55,
    flexBasis: 63,
  };
  assert.equal(Object.keys(lengthWords).length, 26);
  assert.equal(autoCapable.size, 13);
  for (const [field, unitWord] of Object.entries(lengthWords)) {
    const valueWord = unitWord + 1;
    if (autoCapable.has(field)) {
      assertWords({ [field]: 'auto' }, [[unitWord, 7], [valueWord, 0]], `${field} auto string`);
      assertWords({ [field]: { value: 42, unit: 'auto' } }, [[unitWord, 7], [valueWord, 0]], `${field} auto unit`);
    } else {
      assert.throws(() => encodeStyleRecordV2({ [field]: 'auto' }), RangeError, `${field} auto string`);
      assert.throws(() => encodeStyleRecordV2({ [field]: { value: 1, unit: 'auto' } }), RangeError, `${field} auto unit`);
    }
    assertWords({ [field]: 'none' }, [], `${field} none`);
    assertWords({ [field]: { value: 9, unit: 'none' } }, [], `${field} none unit`);
    assertWords({ [field]: null }, [], `${field} null`);
    assertWords({ [field]: undefined }, [], `${field} undefined`);
  }
});

test('M1442 every enum keyword in every table encodes to its exact Rust code', () => {
  const enumFields = {
    display: { word: 1, table: 'display' },
    position: { word: 2, table: 'position' },
    boxSizing: { word: 3, table: 'boxSizing' },
    overflow: { word: 4, table: 'overflow' },
    overflowX: { word: 5, table: 'overflow' },
    overflowY: { word: 6, table: 'overflow' },
    flexDirection: { word: 57, table: 'flexDirection' },
    flexWrap: { word: 58, table: 'flexWrap' },
    justifyContent: { word: 67, table: 'alignment' },
    alignItems: { word: 68, table: 'alignment' },
    alignSelf: { word: 69, table: 'alignment' },
    alignContent: { word: 70, table: 'alignment' },
    justifyItems: { word: 71, table: 'alignment' },
    justifySelf: { word: 72, table: 'alignment' },
    textAlign: { word: 79, table: 'textAlign' },
    whiteSpace: { word: 80, table: 'whiteSpace' },
    verticalAlign: { word: 85, table: 'verticalAlign' },
  };
  let encoded = 0;
  for (const [field, config] of Object.entries(enumFields)) {
    const table = STYLE_V2_ENUM[config.table];
    for (const [keyword, code] of Object.entries(table)) {
      assertWords({ [field]: keyword }, [[config.word, code]], `${field}=${keyword}`);
      encoded += 1;
    }
  }
  assert.ok(encoded >= 100, `enum matrix must cover every keyword (encoded ${encoded})`);
});

test('M1442 combined record fills every decoded word and leaves paint/ref/reserved at zero', () => {
  const allFields = {
    display: 'flex',
    position: 'absolute',
    boxSizing: 'border-box',
    overflow: 'hidden',
    overflowX: 'auto',
    overflowY: 'scroll',
    width: { value: 100, unit: 'px' },
    height: { value: 50, unit: '%' },
    minWidth: { value: 10, unit: 'em' },
    maxWidth: { value: 500, unit: 'px' },
    minHeight: { value: 4, unit: 'rem' },
    maxHeight: { value: 90, unit: 'vh' },
    marginTop: { value: 1, unit: 'vw' },
    marginRight: 'auto',
    marginBottom: { value: -8, unit: 'px' },
    marginLeft: { value: 5, unit: '%' },
    paddingTop: { value: 2, unit: 'px' },
    paddingRight: { value: 3, unit: 'px' },
    paddingBottom: { value: 4, unit: 'px' },
    paddingLeft: { value: 5, unit: 'px' },
    borderTopWidth: { value: 1, unit: 'px' },
    borderRightWidth: { value: 2, unit: 'px' },
    borderBottomWidth: { value: 3, unit: 'px' },
    borderLeftWidth: { value: 4, unit: 'px' },
    top: 'auto',
    right: { value: 6, unit: 'px' },
    bottom: { value: 7, unit: '%' },
    left: { value: 8, unit: 'px' },
    rowGap: { value: 9, unit: 'px' },
    columnGap: { value: 10, unit: '%' },
    gap: { value: 11, unit: 'px' },
    flexDirection: 'column-reverse',
    flexWrap: 'wrap',
    flexGrow: 2,
    flexShrink: 0.25,
    flexBasis: { value: 25, unit: '%' },
    order: -3,
    justifyContent: 'space-evenly',
    alignItems: 'flex-end',
    alignSelf: 'baseline',
    alignContent: 'center',
    justifyItems: 'end',
    justifySelf: 'bottom',
    aspectRatio: 1.5,
    fontSize: 14,
    lineHeight: { value: 20, unit: 'px' },
    textAlign: 'justify',
    whiteSpace: 'pre-wrap',
    zIndex: 10,
    opacity: 0.75,
    verticalAlign: 'super',
  };
  assert.equal(Object.keys(allFields).length, 51, 'combined record must exercise all 51 decoded fields');

  const expected = [
    [0, 0],
    [1, 5],
    [2, 3],
    [3, 2],
    [4, 2],
    [5, 4],
    [6, 3],
    [7, 1], [8, f32Bits(100)],
    [9, 2], [10, f32Bits(50)],
    [11, 3], [12, f32Bits(10)],
    [13, 1], [14, f32Bits(500)],
    [15, 4], [16, f32Bits(4)],
    [17, 6], [18, f32Bits(90)],
    [19, 5], [20, f32Bits(1)],
    [21, 7], [22, 0],
    [23, 1], [24, f32Bits(-8)],
    [25, 2], [26, f32Bits(5)],
    [27, 1], [28, f32Bits(2)],
    [29, 1], [30, f32Bits(3)],
    [31, 1], [32, f32Bits(4)],
    [33, 1], [34, f32Bits(5)],
    [35, 1], [36, f32Bits(1)],
    [37, 1], [38, f32Bits(2)],
    [39, 1], [40, f32Bits(3)],
    [41, 1], [42, f32Bits(4)],
    [43, 7], [44, 0],
    [45, 1], [46, f32Bits(6)],
    [47, 2], [48, f32Bits(7)],
    [49, 1], [50, f32Bits(8)],
    [51, 1], [52, f32Bits(9)],
    [53, 2], [54, f32Bits(10)],
    [55, 1], [56, f32Bits(11)],
    [57, 4],
    [58, 2],
    [59, 1], [60, f32Bits(2)],
    [61, 1], [62, f32Bits(0.25)],
    [63, 2], [64, f32Bits(25)],
    [65, 1], [66, (-3) >>> 0],
    [67, 12],
    [68, 3],
    [69, 5],
    [70, 4],
    [71, 7],
    [72, 22],
    [73, 1], [74, f32Bits(1.5)],
    [75, 1], [76, f32Bits(14)],
    [77, 2], [78, f32Bits(20)],
    [79, 4],
    [80, 4],
    [81, 1], [82, 10],
    [83, 1], [84, f32Bits(0.75)],
    [85, 8],
  ];
  const record = assertWords(allFields, expected, 'combined record');

  // Word 0 is schema rev 0; words 22 and 44 are payload words of the `auto`
  // keyword slots (marginRight/top), which carry no f32 payload and stay 0.
  const zeroByDesign = new Set([0, 22, 44]);
  for (let word = 0; word < STYLE_RECORD_V2_LAYOUT_WORDS; word += 1) {
    if (zeroByDesign.has(word)) continue;
    assert.notEqual(record[word], 0, `decoded word ${word} must be populated by the combined record`);
  }
  for (let word = STYLE_RECORD_V2_LAYOUT_WORDS; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(record[word], 0, `non-decoded word ${word} (paint/ref/reserved) must stay 0`);
  }

  const frozen = deepFreeze({ ...allFields, width: { value: 100, unit: 'px' }, marginRight: 'auto' });
  const frozenRecord = encodeStyleRecordV2(frozen);
  assert.deepEqual(frozenRecord, record, 'frozen input must encode identically and not be mutated');
});

test('M1442 rejects unknown fields, bad keywords/units, non-finite values and invalid shapes', () => {
  // Unknown fields (including Rust paint/font words the layout decoder ignores)
  for (const unknown of ['letterSpacing', 'fontWeight', 'textTransform', 'borderStyle', 'widht', 'gradientTableId']) {
    assert.throws(
      () => encodeStyleRecordV2({ [unknown]: 1 }),
      TypeError,
      `unknown field ${unknown} must be rejected`,
    );
  }
  assert.throws(() => encodeStyleRecordV2({ display: 'flex', bogus: undefined }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ letterSpacing: 0 }), /unknown style field "letterSpacing"/);

  // Prototype keys never resolve as enum keywords
  assert.throws(() => encodeStyleRecordV2({ display: 'toString' }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ display: 'bogus' }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ display: 5 }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ display: true }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ justifyContent: 'space-betweenx' }), RangeError);

  // Units
  assert.throws(() => encodeStyleRecordV2({ width: { value: 10, unit: 'ch' } }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ width: { value: 10, unit: 'calc' } }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ width: { value: 10, unit: 1 } }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: '50%' }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: { value: undefined, unit: 'px' } }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: { value: '10', unit: 'px' } }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: [10, 'px'] }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: true }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: NaN }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ height: { value: Number.NEGATIVE_INFINITY, unit: 'px' } }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ marginLeft: NaN }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ width: 1e39 }), RangeError);
  assert.throws(() => encodeStyleRecordV2({ opacity: Number.NaN }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ opacity: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ opacity: '0.5' }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ fontSize: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ fontSize: '16px' }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ flexGrow: Number.NaN }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ flexShrink: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ aspectRatio: Number.POSITIVE_INFINITY }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ aspectRatio: '16 / 9' }), TypeError);
  assert.throws(() => encodeStyleRecordV2({ opacity: 1e39 }), RangeError);

  // Input shapes
  for (const bad of [null, undefined, [], 42, 'style', true]) {
    assert.throws(() => encodeStyleRecordV2(bad), TypeError, `fields ${String(bad)}`);
  }

  // Inherited properties are not read
  const inherited = Object.create({ display: 'flex', width: { value: 10, unit: 'px' } });
  assertWords(inherited, [], 'inherited properties');

  // Own symbol keys are ignored, own string keys are checked
  const withSymbol = { [Symbol('x')]: 1 };
  assertWords(withSymbol, [], 'symbol key');
});

test('M1442 encodeStyleRecordV2Batch packs records contiguously without mutating inputs', () => {
  const inputs = [
    {
      display: 'flex',
      width: { value: 60, unit: 'px' },
      marginTop: -10,
      zIndex: -1,
    },
    {},
    {
      position: 'absolute',
      opacity: 0.5,
      lineHeight: 1.5,
      order: -3,
      justifyContent: 'safe center',
      flexBasis: 'auto',
    },
    {
      display: 'grid',
      gap: { value: 20, unit: '%' },
      aspectRatio: 1.5,
      verticalAlign: 'middle',
    },
  ];
  const snapshot = JSON.parse(JSON.stringify(inputs));
  const frozenInputs = deepFreeze(inputs.map((item) => ({ ...item })));
  const batch = encodeStyleRecordV2Batch(frozenInputs);

  assert.ok(batch instanceof Uint32Array);
  assert.equal(batch.length, inputs.length * STYLE_RECORD_V2_STRIDE_WORDS);
  assert.equal(batch.byteLength, inputs.length * STYLE_RECORD_V2_STRIDE_WORDS * 4);

  for (let index = 0; index < inputs.length; index += 1) {
    const single = encodeStyleRecordV2(snapshot[index]);
    const offset = index * STYLE_RECORD_V2_STRIDE_WORDS;
    assert.deepEqual(
      batch.subarray(offset, offset + STYLE_RECORD_V2_STRIDE_WORDS),
      single,
      `record ${index} packed at exact stride offset`,
    );
  }
  assert.deepEqual(JSON.parse(JSON.stringify(inputs)), snapshot, 'inputs must not be mutated');

  // Empty batch
  const empty = encodeStyleRecordV2Batch([]);
  assert.ok(empty instanceof Uint32Array);
  assert.equal(empty.length, 0);

  // Returned buffer is independent of later encodes
  const before = batch.slice();
  const another = encodeStyleRecordV2Batch([{ display: 'block' }]);
  assert.notEqual(another.buffer, batch.buffer);
  assert.deepEqual(batch, before);

  // Invalid batch inputs / entries
  assert.throws(() => encodeStyleRecordV2Batch(), TypeError);
  assert.throws(() => encodeStyleRecordV2Batch({}), TypeError);
  assert.throws(() => encodeStyleRecordV2Batch('[]'), TypeError);
  assert.throws(() => encodeStyleRecordV2Batch([{}, null]), TypeError);
  assert.throws(() => encodeStyleRecordV2Batch([{ display: 'flex' }, { display: 'bogus' }]), RangeError);
  assert.throws(() => encodeStyleRecordV2Batch([{ unknownField: 1 }]), TypeError);
});

test('M1442 reserved words and side-ref slots always stay zero and never encode', () => {
  for (const word of Object.values(STYLE_V2_SIDE_REF)) {
    if (word === null) continue;
    assert.ok(word >= STYLE_RECORD_V2_LAYOUT_WORDS && word < 120);
  }
  const populated = encodeStyleRecordV2({
    display: 'flex',
    width: { value: 10, unit: 'px' },
    zIndex: 'auto',
    opacity: 1,
  });
  for (let word = STYLE_RECORD_V2_LAYOUT_WORDS; word < STYLE_RECORD_V2_STRIDE_WORDS; word += 1) {
    assert.equal(populated[word], 0, `word ${word} must remain 0 (no side refs, reserved-zero)`);
  }
  assert.equal(populated[STYLE_V2_WORD.Z_INDEX_KIND], STYLE_V2_KIND.zIndex.auto);
  assert.equal(populated[STYLE_V2_WORD.Z_INDEX_VALUE], 0);
});
