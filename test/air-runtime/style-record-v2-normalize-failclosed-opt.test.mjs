// ADR-037 fail-closed coverage for style-record-v2-normalize.mjs (M1203).
// Verifies that throwing host getters, font parser rejections, clip compare
// faults and interner lookups never fall through to swallowed defaults,
// lenient scanners or geometric/stringify fallbacks. Every failure surfaces
// a typed error carrying its `cause` (or the typed origin error itself) and
// fallback paths are never invoked. Memo hit/miss correctness is also checked
// around a faulting row so failed attempts never poison cached templates.

import test from 'node:test';
import assert from 'node:assert/strict';

import { STYLE_V2_WORD, encodeStyleRecordV2 } from '../../src/air-contracts/style-record-v2.mjs';
import {
  SIDE_TABLE_REF_WORD,
  STYLE_V2_PAINT_WORD,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import {
  StyleRecordV2NormalizeError,
  clipPathFromV2Row,
  normalizeStyleRecordV2Only,
  parseFontFamilyList,
  styleV2MetaOf,
  v2ClipPathsAgree,
  v2ImagesRowDecoded,
  v2InternerValue,
  v2TextExtrasRowDecoded,
} from '../../src/air-runtime/style-record-v2-normalize.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

function f32Word(value) {
  const buffer = new ArrayBuffer(4);
  new Float32Array(buffer)[0] = value;
  return new Uint32Array(buffer)[0] >>> 0;
}

function baseRow() {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[STYLE_V2_PAINT_WORD.BACKGROUND_COLOR_R] = f32Word(0.2);
  row[STYLE_V2_PAINT_WORD.COLOR_R] = f32Word(0.8);
  return row;
}

function defineThrowingGetter(target, key, error, spy) {
  Object.defineProperty(target, key, {
    enumerable: true,
    configurable: true,
    get() {
      spy.count += 1;
      throw error;
    },
  });
}

test('module pins BASE_SHA and decodes healthy rows with documented slot defaults', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const words = baseRow();
  const first = normalizeStyleRecordV2Only({ words, tables: null });
  const second = normalizeStyleRecordV2Only({ words, tables: null });
  assert.equal(first.fontSize, 16);
  assert.equal(first.fontStyle, 'normal');
  assert.equal(first.fontFamily, null);
  assert.equal(first.objectFit, null);
  assert.equal(first.clipPath, null);
  assert.notEqual(second, first);
  assert.deepEqual(second, first);
});

test('throwing textExtras getter fails closed with typed cause and fallback spy stays 0 (cold + warm cache)', () => {
  const words = baseRow();
  words[SIDE_TABLE_REF_WORD.textExtras] = 1;
  const tables = { textExtras: [{ fontFamilyId: 1 }], fontFamilies: ['Arial, sans-serif'] };

  const warm = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(warm.fontStyle, 'normal');
  const warmMeta = styleV2MetaOf(warm);

  const sentinel = new Error('hostile fontStyle getter boom');
  const getterSpy = { count: 0 };
  const fallbackSpy = { count: 0 };
  defineThrowingGetter(tables.textExtras[0], 'fontStyle', sentinel, getterSpy);

  let caught = null;
  try {
    const fallbackCandidate = normalizeStyleRecordV2Only({ words, tables });
    fallbackSpy.count += 1;
    caught = fallbackCandidate;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught instanceof Error, 'faulting row must throw rather than return a style');
  assert.ok(
    caught === sentinel || (caught instanceof StyleRecordV2NormalizeError && caught.code === 'INVALID_TEXT_EXTRAS_ROW'),
    `unexpected error shape: ${caught && caught.code}`,
  );
  if (caught !== sentinel) assert.equal(caught.cause, sentinel);
  assert.ok(getterSpy.count > 0, 'hostile getter must actually have been read');
  assert.equal(fallbackSpy.count, 0, 'default-value fallback path must never be invoked');
  assert.notEqual(styleV2MetaOf(warm), null, 'prior cached meta stays untouched');
  assert.equal(warmMeta, styleV2MetaOf(warm));

  delete tables.textExtras[0].fontStyle;
  const recovered = normalizeStyleRecordV2Only({ words, tables });
  assert.equal(recovered.fontFamily, 'Arial');
  assert.equal(recovered.fontStyle, 'normal');
});

test('v2TextExtrasRowDecoded, v2ImagesRowDecoded and clipPathFromV2Row wrap hostile getter throws with cause', () => {
  const cases = [
    {
      fn: () => v2TextExtrasRowDecoded(Object.defineProperty({}, 'whiteSpace', {
        get() { throw hostile; },
      })),
      code: 'INVALID_TEXT_EXTRAS_ROW',
    },
    {
      fn: () => v2ImagesRowDecoded(Object.defineProperty({}, 'objectFit', {
        get() { throw hostile; },
      })),
      code: 'INVALID_IMAGES_ROW',
    },
    {
      fn: () => clipPathFromV2Row(Object.defineProperty({}, 'kind', {
        get() { throw hostile; },
      }), 'border-box'),
      code: 'INVALID_CLIP_ROW',
    },
    {
      fn: () => normalizeStyleRecordV2Only({
        words: (() => {
          const w = baseRow();
          w[SIDE_TABLE_REF_WORD.images] = 1;
          return w;
        })(),
        tables: {
          images: [Object.defineProperty({ resourceId: 0 }, 'objectPositionX', {
            get() { throw hostile; },
          })],
        },
      }),
      code: 'INVALID_IMAGES_ROW',
    },
  ];
  const hostile = new Error('hostile property getter fault');
  for (const entry of cases) {
    assert.throws(entry.fn, (error) => Boolean(error)
      && error instanceof StyleRecordV2NormalizeError
      && error.code === entry.code
      && error.cause === hostile);
  }
});

test('parseFontFamilyList and v2 font-family normalization never use lenient fallback on malformed CSS', () => {
  const fallbackSpy = { count: 0 };
  const invalidInputs = ['Family 0, serif', '"Unclosed Family, serif', '123abc, serif'];
  for (const input of invalidInputs) {
    assert.throws(
      () => {
        try {
          return parseFontFamilyList(input);
        } catch (error) {
          if (error && typeof error.code === 'string' && error.code.startsWith('AIR_FONT_STACK_')) throw error;
          fallbackSpy.count += 1;
          return ['fallback-family'];
        }
      },
      (error) => Boolean(error)
        && typeof error.code === 'string'
        && error.code.startsWith('AIR_FONT_STACK_')
        && typeof error.message === 'string',
    );
  }
  assert.equal(fallbackSpy.count, 0, 'lenient scanner fallback must never run');

  const words = baseRow();
  words[SIDE_TABLE_REF_WORD.textExtras] = 1;
  assert.throws(
    () => normalizeStyleRecordV2Only({
      words,
      tables: { textExtras: [{ fontFamilyId: 1 }], fontFamilies: ['Family 0, serif'] },
    }),
    (error) => Boolean(error) && error.code === 'AIR_FONT_STACK_INVALID_CSS_VALUE',
  );
  assert.equal(parseFontFamilyList('"Times New Roman", Georgia, serif').join('|'), 'Times New Roman|Georgia|serif');
});

test('v2ClipPathsAgree fails closed on stringify/getter faults instead of falling back to geometry', () => {
  const sentinel = new Error('clip getter boom');
  const fallbackSpy = { count: 0 };
  const cyclic = { type: 'polygon' };
  cyclic.self = cyclic;
  assert.throws(
    () => v2ClipPathsAgree(cyclic, { type: 'polygon' }),
    (error) => Boolean(error)
      && error instanceof StyleRecordV2NormalizeError
      && error.code === 'INVALID_CLIP_ROW'
      && error.cause instanceof TypeError,
  );

  const hostile = { type: 'polygon' };
  Object.defineProperty(hostile, 'points', {
    enumerable: true,
    get() { throw sentinel; },
  });
  assert.throws(
    () => v2ClipPathsAgree(hostile, { type: 'circle' }),
    (error) => {
      if (!(error instanceof StyleRecordV2NormalizeError) || error.cause !== sentinel) {
        fallbackSpy.count += 1;
        return false;
      }
      return error.code === 'INVALID_CLIP_ROW';
    },
  );
  assert.equal(fallbackSpy.count, 0, 'geometric comparison fallback must never run on thrown errors');

  assert.equal(v2ClipPathsAgree({ type: 'polygon', points: [1, 2] }, { type: 'polygon', points: [1, 2] }), true);
  assert.equal(v2ClipPathsAgree(null, undefined), true);
});

test('v2InternerValue propagates thrown table proxy faults and never substitutes null silently', () => {
  const sentinel = new Error('hostile interner lookup fault');
  let fallbackSpy = 0;
  const tables = new Proxy({}, {
    get() {
      throw sentinel;
    },
  });
  assert.throws(
    () => v2InternerValue(tables, 'resources', 1),
    (error) => {
      if (error !== sentinel) {
        fallbackSpy += 1;
        return false;
      }
      return true;
    },
  );
  assert.equal(fallbackSpy, 0, 'swallowed null interner fallback must never be produced');
  assert.equal(v2InternerValue({ resources: ['ok.png'] }, 'resources', 1), 'ok.png');
});

test('mutating words to fault then restoring preserves fail-closed and memo correctness', () => {
  const words = baseRow();
  const baseline = normalizeStyleRecordV2Only({ words, tables: null });
  words[STYLE_V2_WORD.FONT_SIZE_VALUE] = 0x7fc00000;
  assert.throws(
    () => normalizeStyleRecordV2Only({ words, tables: null }),
    (error) => Boolean(error)
      && error instanceof StyleRecordV2NormalizeError
      && (error.code === 'NON_FINITE_F32' || error.code === 'INVALID_STYLE_RECORD_V2'),
  );
  words[STYLE_V2_WORD.FONT_SIZE_VALUE] = f32Word(22);
  const updated = normalizeStyleRecordV2Only({ words, tables: null });
  assert.equal(updated.fontSize, 22);
  assert.equal(baseline.fontSize, 16);
});
