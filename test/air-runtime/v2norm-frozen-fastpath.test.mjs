// V2NORM: deeply frozen side-table rows skip the snapshot deep compare on
// side-form cache hits by reference identity, while non-frozen rows keep
// content-compare invalidation and replaced frozen rows still invalidate.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  STYLE_V2_WORD,
  encodeStyleRecordV2,
} from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { normalizeStyleRecordV2Only } from '../../src/air-runtime/style-record-v2-normalize.mjs';

function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function baseRow() {
  const row = encodeStyleRecordV2({ fontSize: 16, opacity: 0.75 });
  row[SIDE_TABLE_REF_WORD.textExtras] = 1;
  return row;
}

test('repeated normalization of deeply frozen side rows yields equal results', () => {
  const row = baseRow();
  const frozenRow = deepFreeze({ fontFamilyId: 1 });
  const tables = deepFreeze({
    textExtras: [frozenRow],
    fontFamilies: ['"Times New Roman", Georgia, serif'],
  });
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Times New Roman');
  assert.deepEqual(first.fontFamilyList, ['Times New Roman', 'Georgia', 'serif']);
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(second, first);
  assert.notEqual(second, first, 'cache hit must return a fresh top-level style');
  assert.notEqual(second.fontFamilyList, first.fontFamilyList);
  const third = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(third, first);
  assert.equal(third.fontSize, 16);
  assert.equal(third.opacity, 0.75);
});

test('mutating a non-frozen side row in place invalidates on the next call', () => {
  const row = baseRow();
  const tables = {
    textExtras: [{ fontFamilyId: 1 }],
    fontFamilies: ['"Times New Roman", Georgia, serif', 'Verdana, sans-serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Times New Roman');
  tables.textExtras[0].fontFamilyId = 2;
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(second.fontFamily, 'Verdana', 'in-place mutation of a non-frozen row must invalidate');
  assert.equal(second.fontFamilyCss, 'Verdana, sans-serif');
  assert.notDeepEqual(second.fontFamilyList, first.fontFamilyList);
});

test('replacing a frozen side row with a different frozen row invalidates', () => {
  const row = baseRow();
  const tables = {
    textExtras: [deepFreeze({ fontFamilyId: 1 })],
    fontFamilies: ['"Times New Roman", Georgia, serif', 'Verdana, sans-serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Times New Roman');
  const sameContent = normalizeStyleRecordV2Only({ words: row, tables });
  assert.deepEqual(sameContent, first);

  tables.textExtras[0] = deepFreeze({ fontFamilyId: 2 });
  const changed = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(changed.fontFamily, 'Verdana', 'replaced frozen row with new content must invalidate');
  assert.equal(changed.fontFamilyCss, 'Verdana, sans-serif');

  tables.textExtras[0] = deepFreeze({ fontFamilyId: 1 });
  const restored = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(restored.fontFamily, 'Times New Roman');
});

test('frozen rows with getters are never treated as immutable cache references', () => {
  const row = baseRow();
  let familyId = 1;
  const getterRow = Object.freeze({
    get fontFamilyId() {
      return familyId;
    },
  });
  const tables = {
    textExtras: [getterRow],
    fontFamilies: ['"Times New Roman", Georgia, serif', 'Verdana, sans-serif'],
  };
  const first = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(first.fontFamily, 'Times New Roman');
  familyId = 2;
  const second = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(second.fontFamily, 'Verdana', 'frozen accessor row must still content-compare');
});

test('unchanged word inputs stay independent of frozen row cache state', () => {
  const row = baseRow();
  const frozen = deepFreeze({ fontFamilyId: 1 });
  const tables = { textExtras: [frozen], fontFamilies: ['"Times New Roman", Georgia, serif'] };
  normalizeStyleRecordV2Only({ words: row, tables });
  row[STYLE_V2_WORD.FONT_SIZE_VALUE] = new Uint32Array(new Float32Array([24]).buffer)[0];
  const resized = normalizeStyleRecordV2Only({ words: row, tables });
  assert.equal(resized.fontSize, 24);
  assert.equal(resized.fontFamily, 'Times New Roman');
});
