// PSEUDOFAMHOT (M736): recordV2FontFamily resolves the inherited font family
// from the 0-based kernel pool first and falls back to the live
// `getStyleRecordV2Interner(tables).fontFamilies` Map with an allocation-free
// first-match scan. These tests pin the exact resolution order and live
// mutation behavior: pool hit, interner fallback, missing/0 ids, pool
// replacement and in-place pool / interner mutation.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createPseudoElementsFromLayout } from '../../src/air-assembly/pseudo-elements.mjs';
import {
  SIDE_TABLE_REF_WORD,
  getStyleRecordV2Interner,
} from '../../src/air-contracts/style-side-tables-core.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS } from '../../src/air-contracts/style-record-v2.mjs';

const VIEWPORT = Object.freeze({ width: 200, height: 100 });

function v2RowWithExtras(extrasId) {
  const row = new Uint32Array(STYLE_RECORD_V2_STRIDE_WORDS);
  row[SIDE_TABLE_REF_WORD.textExtras] = extrasId >>> 0;
  return row;
}

function styleFromTables(tables, { extrasId = 1 } = {}) {
  const node = { nodeType: 1, tagName: 'DIV', className: '', childNodes: [] };
  const resolver = {
    resolveNode: () => v2RowWithExtras(extrasId),
    getStyleRecordV2SideTables: () => tables,
    getPseudoContent: () => '"x"',
  };
  const layoutPseudos = new Map([
    [node, new Map([['::before', { x: 0, y: 0, w: 12, h: 8 }]])],
  ]);
  const descriptors = createPseudoElementsFromLayout({
    root: node,
    layoutPseudos,
    styleResolver: resolver,
    viewport: VIEWPORT,
    pseudoHooks: {
      getPseudoStyle: () => ({}),
      getPseudoContent: () => '"x"',
    },
  });
  assert.ok(Array.isArray(descriptors) && descriptors.length === 1, 'one pseudo descriptor expected');
  return descriptors[0].style;
}

function familyFor(tables, options) {
  return styleFromTables(tables, options).fontFamily;
}

test('pool hit: 0-based fontFamilies pool resolves id 1 to pool[0]', () => {
  const tables = {
    textExtras: [{ fontFamilyId: 1 }, { fontFamilyId: 2 }],
    fontFamilies: ['monospace', 'Georgia, serif'],
  };
  assert.equal(familyFor(tables, { extrasId: 1 }), 'monospace');
  assert.equal(familyFor(tables, { extrasId: 2 }), 'Georgia, serif');
});

test('interner fallback: empty or missing pool entry resolves through the live interner Map', () => {
  const tables = {
    textExtras: [{ fontFamilyId: 2 }, { fontFamilyId: 1 }],
    fontFamilies: ['', ''],
  };
  const interner = getStyleRecordV2Interner(tables);
  interner.fontFamilies.set('Georgia', 2);
  interner.fontFamilies.set('Courier New', 1);
  assert.equal(familyFor(tables, { extrasId: 1 }), 'Georgia');
  assert.equal(familyFor(tables, { extrasId: 2 }), 'Courier New');

  const noPool = { textExtras: [{ fontFamilyId: 1 }] };
  getStyleRecordV2Interner(noPool).fontFamilies.set('Tahoma', 1);
  assert.equal(familyFor(noPool), 'Tahoma');
});

test('missing or zero fontFamilyId and out-of-range extras resolve to undefined', () => {
  const zero = { textExtras: [{ fontFamilyId: 0 }], fontFamilies: ['monospace'] };
  assert.equal(familyFor(zero), undefined);
  assert.equal('fontFamily' in styleFromTables(zero), false);

  assert.equal(familyFor({ textExtras: [{}], fontFamilies: ['monospace'] }), undefined);
  assert.equal(familyFor({ textExtras: [{ fontFamilyId: 1.5 }], fontFamilies: ['monospace'] }), undefined);
  assert.equal(familyFor({ textExtras: [{ fontFamilyId: -1 }], fontFamilies: ['monospace'] }), undefined);
  assert.equal(familyFor({ textExtras: [{ fontFamilyId: 3 }], fontFamilies: ['monospace'] }), undefined);

  const tables = { textExtras: [{ fontFamilyId: 1 }], fontFamilies: ['monospace'] };
  assert.equal(familyFor(tables, { extrasId: 0 }), undefined);
  assert.equal(familyFor(tables, { extrasId: 4 }), undefined);
  assert.equal(familyFor({ fontFamilies: ['monospace'] }), undefined);
});

test('pool replacement is observed immediately (no stale pool cache)', () => {
  const tables = {
    textExtras: [{ fontFamilyId: 1 }],
    fontFamilies: ['monospace'],
  };
  assert.equal(familyFor(tables), 'monospace');
  tables.fontFamilies = ['Courier'];
  assert.equal(familyFor(tables), 'Courier');
  tables.fontFamilies = [];
  assert.equal(familyFor(tables), undefined);
  tables.fontFamilies = ['Arial'];
  getStyleRecordV2Interner(tables).fontFamilies.set('Courier', 1);
  assert.equal(familyFor(tables), 'Arial', 'pool hit still wins over an interner entry');
});

test('in-place pool mutation (element write, push, truncation) is observed without invalidation', () => {
  const pool = ['monospace'];
  const tables = { textExtras: [{ fontFamilyId: 1 }], fontFamilies: pool };
  assert.equal(familyFor(tables), 'monospace');
  pool[0] = 'Verdana';
  assert.equal(familyFor(tables), 'Verdana');

  const empty = [];
  const growing = { textExtras: [{ fontFamilyId: 1 }], fontFamilies: empty };
  assert.equal(familyFor(growing), undefined);
  empty.push('Tahoma');
  assert.equal(familyFor(growing), 'Tahoma');
  empty.length = 0;
  assert.equal(familyFor(growing), undefined);
});

test('in-place interner Map mutation (add, duplicate first-match, delete) is observed live', () => {
  const tables = { textExtras: [{ fontFamilyId: 3 }], fontFamilies: [] };
  assert.equal(familyFor(tables), undefined);
  const families = getStyleRecordV2Interner(tables).fontFamilies;
  families.set('Lato', 3);
  assert.equal(familyFor(tables), 'Lato');
  families.set('Roboto', 3);
  assert.equal(familyFor(tables), 'Lato', 'first valid match in Map insertion order wins');
  families.delete('Lato');
  assert.equal(familyFor(tables), 'Roboto');

  const blankFirst = { textExtras: [{ fontFamilyId: 7 }], fontFamilies: [] };
  const blankMap = getStyleRecordV2Interner(blankFirst).fontFamilies;
  blankMap.set('', 7);
  assert.equal(familyFor(blankFirst), undefined);
  blankMap.set('Valid', 7);
  assert.equal(familyFor(blankFirst), 'Valid');
});
