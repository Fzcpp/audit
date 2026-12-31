import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import {
  TABLE_STYLE_INITIAL,
  TABLE_STYLE_PROPS,
  buildTableStyle,
  isValidTableStyleValue,
  parseBorderCollapse,
  parseBorderSpacing,
  parseCaptionSide,
  parseEmptyCells,
  parseTableLayout,
} from '../../src/air-style/table-style.mjs';

// M160 VALCUT VC1: border-spacing lengths evaluate through the bound value
// core adapter (no JS fallback). Bind the real unified core wasm for these
// tests and restore the previous provider afterwards.
const wasmModule = new WebAssembly.Module(
  new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const adapter = createValueCoreAdapter({
  exports: wasmInstance.exports,
  memory: wasmInstance.exports.memory,
});
const initialProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => adapter);
});
after(() => {
  setValueCoreAdapterProvider(initialProvider);
});

test('table keyword parsers normalize case and reject unknown values', () => {
  assert.equal(parseTableLayout('auto'), 'auto');
  assert.equal(parseTableLayout(' FIXED '), 'fixed');
  for (const bad of ['', 'aut', 'none', 'inherit', 'initial', 'auto fixed']) {
    assert.equal(parseTableLayout(bad), null, `table-layout ${JSON.stringify(bad)}`);
  }
  assert.equal(parseTableLayout(null), null);
  assert.equal(parseTableLayout(42), null);

  assert.equal(parseBorderCollapse('collapse'), 'collapse');
  assert.equal(parseBorderCollapse('SEPARATE'), 'separate');
  for (const bad of ['', 'collapsed', 'none', 'initial']) {
    assert.equal(parseBorderCollapse(bad), null, `border-collapse ${JSON.stringify(bad)}`);
  }

  assert.equal(parseEmptyCells('show'), 'show');
  assert.equal(parseEmptyCells('Hide'), 'hide');
  for (const bad of ['', 'hidden', 'visible']) {
    assert.equal(parseEmptyCells(bad), null, `empty-cells ${JSON.stringify(bad)}`);
  }
});

test('parseCaptionSide accepts the full CSS Tables keyword set', () => {
  for (const good of [
    'top', 'bottom', 'left', 'right',
    'block-start', 'block-end', 'inline', 'inline-start', 'inline-end',
  ]) {
    assert.equal(parseCaptionSide(good), good);
  }
  assert.equal(parseCaptionSide('BLOCK-START'), 'block-start');
  assert.equal(parseCaptionSide(' inline-end '), 'inline-end');
  for (const bad of ['', 'middle', 'above', 'top bottom', 'initial']) {
    assert.equal(parseCaptionSide(bad), null, `caption-side ${JSON.stringify(bad)}`);
  }
});

test('parseBorderSpacing accepts one or two non-negative length tokens verbatim', () => {
  assert.deepEqual(parseBorderSpacing('0'), ['0']);
  assert.deepEqual(parseBorderSpacing('2px'), ['2px']);
  assert.deepEqual(parseBorderSpacing('2px 4px'), ['2px', '4px']);
  assert.deepEqual(parseBorderSpacing('  1em   50%  '), null);
  assert.deepEqual(parseBorderSpacing('1em 2rem'), ['1em', '2rem']);
  assert.deepEqual(parseBorderSpacing('1PX 2Px'), ['1PX', '2Px']);
  assert.deepEqual(parseBorderSpacing('0 0'), ['0', '0']);
  assert.deepEqual(parseBorderSpacing('calc(2px + 3px)'), ['calc(2px + 3px)']);
  assert.deepEqual(parseBorderSpacing('calc(2px + 3px) 4px'), ['calc(2px + 3px)', '4px']);
});

test('parseBorderSpacing rejects percentages, auto, negatives and malformed values', () => {
  const invalid = [
    '',
    '50%',
    '2px 50%',
    'auto',
    'none',
    '-1px',
    '2px -4px',
    '1', // bare non-zero number is not a length
    '2px 4px 6px',
    'thin',
    '2pt', // parseLength grammar has no pt unit
    '2px, 4px',
    'calc(-2px)',
    'calc(2px - 5px)',
    'calc(50% + 2px)',
    'calc(2px + )',
    'bogus',
  ];
  for (const value of invalid) {
    assert.equal(parseBorderSpacing(value), null, `border-spacing ${JSON.stringify(value)}`);
  }
  assert.equal(parseBorderSpacing(null), null);
  assert.equal(parseBorderSpacing(42), null);
});

test('parseBorderSpacing calc validation follows the length context when given', () => {
  const ctx = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 }, percentBase: 1000 };
  // 1em - 20px is negative at 16px font: invalid with context.
  assert.equal(parseBorderSpacing('calc(1em - 20px)', ctx), null);
  // Without a context the sign flips with the font base, so it is not
  // provably negative and the declaration stays valid.
  assert.deepEqual(parseBorderSpacing('calc(1em - 20px)'), ['calc(1em - 20px)']);
  assert.deepEqual(parseBorderSpacing('calc(1em + 20px)', ctx), ['calc(1em + 20px)']);
});

test('isValidTableStyleValue follows the same grammar per property', () => {
  assert.equal(isValidTableStyleValue('table-layout', 'fixed'), true);
  assert.equal(isValidTableStyleValue('table-layout', 'auto fixed'), false);
  assert.equal(isValidTableStyleValue('border-collapse', 'collapse'), true);
  assert.equal(isValidTableStyleValue('border-collapse', 'hidden'), false);
  assert.equal(isValidTableStyleValue('border-spacing', '1px 2px'), true);
  assert.equal(isValidTableStyleValue('border-spacing', '1px 2px 3px'), false);
  assert.equal(isValidTableStyleValue('caption-side', 'block-end'), true);
  assert.equal(isValidTableStyleValue('caption-side', 'band'), false);
  assert.equal(isValidTableStyleValue('empty-cells', 'hide'), true);
  assert.equal(isValidTableStyleValue('empty-cells', 'hidden'), false);
  assert.equal(isValidTableStyleValue('display', 'table'), false);
  assert.deepEqual([...TABLE_STYLE_PROPS], [
    'table-layout', 'border-collapse', 'border-spacing', 'caption-side', 'empty-cells',
  ]);
});

test('buildTableStyle returns null without declarations and initial defaults with them', () => {
  const none = new Set();
  assert.equal(buildTableStyle(new Map(), none), null);

  const declared = new Set(['table-layout']);
  assert.deepEqual(buildTableStyle(new Map(), declared), { ...TABLE_STYLE_INITIAL });

  const effective = new Map([
    ['table-layout', 'FIXED'],
    ['border-collapse', 'collapse'],
    ['border-spacing', '2px 4px'],
    ['caption-side', 'inline-start'],
    ['empty-cells', 'hide'],
  ]);
  assert.deepEqual(buildTableStyle(effective, new Set(TABLE_STYLE_PROPS)), {
    tableLayout: 'fixed',
    borderCollapse: 'collapse',
    borderSpacing: '2px 4px',
    captionSide: 'inline-start',
    emptyCells: 'hide',
  });

  // A single spacing token stays single (feeds both axes at the call site).
  const single = new Map([['border-spacing', '  3px  ']]);
  assert.equal(buildTableStyle(single, new Set(['border-spacing'])).borderSpacing, '3px');

  // Unparseable effective values fall back to the initial value.
  const garbage = new Map([['table-layout', 'nonsense'], ['border-spacing', '-2px']]);
  const rec = buildTableStyle(garbage, new Set(['table-layout', 'border-spacing']));
  assert.equal(rec.tableLayout, 'auto');
  assert.equal(rec.borderSpacing, '0px');
});
