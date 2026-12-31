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
  TABLE_STYLE_FIELDS_BY_PROP,
  TABLE_STYLE_INITIAL,
  TABLE_STYLE_PROPS,
  buildTableStyle,
  isValidTableStyleValue,
  parseBorderCollapse,
  parseBorderSpacing,
  parseCaptionSide,
  parseEmptyCells,
} from '../../src/air-style/table-style.mjs';
import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { validateTableStyleRecord } from '../../src/air-contracts/side-records.mjs';
import { layoutTree } from '../air-layout/helpers.mjs';
import { doc, el } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

// M160 VALCUT VC1: value parsing evaluates through the bound value core
// adapter (no JS fallback). Bind the real unified core wasm for these tests
// and restore the previous provider afterwards.
const wasmModule = new WebAssembly.Module(
  new Uint8Array(readFileSync(fileURLToPath(new URL('../../crates/audit-core/dist-v5/audit_core.wasm', import.meta.url)))),
);
const wasmInstance = new WebAssembly.Instance(wasmModule, {});
const valueCoreAdapter = createValueCoreAdapter({
  exports: wasmInstance.exports,
  memory: wasmInstance.exports.memory,
});
const initialValueCoreProvider = getValueCoreAdapterProvider();
before(() => {
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
after(() => {
  setValueCoreAdapterProvider(initialValueCoreProvider);
});

function assertStrictTableRecord(borderSpacing, extra = {}) {
  const rec = { ...TABLE_STYLE_INITIAL, borderSpacing, ...extra };
  assert.deepEqual(validateTableStyleRecord(rec, { strict: true }), { ok: true, errors: [] });
}

function layoutTableGrid({ borderCollapse = 'separate', borderSpacing = '0px', rules = [] } = {}) {
  const r = createKernelTestHarness([
    { selector: '.t', declarations: { borderCollapse, borderSpacing, tableLayout: 'fixed' } },
    { selector: 'td', declarations: { width: '40px', height: '10px' } },
    ...rules,
  ]);
  try {
    const td1 = el('td');
    const td2 = el('td');
    const row1 = el('tr', { children: [td1, td2] });
    const td3 = el('td');
    const td4 = el('td');
    const row2 = el('tr', { children: [td3, td4] });
    const table = el('table', { className: 't', style: { width: '200px' }, children: [row1, row2] });
    const root = el('div', { children: [table] });
    r.resolveTree(root, { viewport: VP });
    const res = layoutTree(root, {
      viewport: VP,
      getStyleRecordV2: (node) => r.getStyleRecordV2(node),
      getStyleRecordV2SideTables: () => r.getStyleRecordV2SideTables(),
      getTableStyle: (node) => r.getTableStyle(node) || undefined,
    });
    const rectOf = (node) => {
      const box = res.nodes.get(node);
      return box ? [box.x, box.y, box.w, box.h] : null;
    };
    return {
      style: r.getTableStyle(table),
      rects: { td1: rectOf(td1), td2: rectOf(td2), td3: rectOf(td3), table: rectOf(table) },
    };
  } finally {
    r.dispose();
  }
}

test('table style defaults and keyword helpers match CSS Tables initial values', () => {
  assert.deepEqual({ ...TABLE_STYLE_INITIAL }, {
    tableLayout: 'auto',
    borderCollapse: 'separate',
    borderSpacing: '0px',
    captionSide: 'top',
    emptyCells: 'show',
  });
  assert.deepEqual(TABLE_STYLE_FIELDS_BY_PROP['border-spacing'], 'borderSpacing');
  assert.ok(TABLE_STYLE_PROPS.includes('border-collapse'));
  assert.ok(TABLE_STYLE_PROPS.includes('border-spacing'));

  assert.equal(parseBorderCollapse('collapse'), 'collapse');
  assert.equal(parseBorderCollapse('  CoLlApSe  '), 'collapse');
  assert.equal(parseBorderCollapse('SEPARATE'), 'separate');
  for (const bad of ['collapsed', 'separated', 'hidden', 'none', '', 'collapse separate', 'initial', 'inherit']) {
    assert.equal(parseBorderCollapse(bad), null, `border-collapse ${JSON.stringify(bad)}`);
  }

  assert.equal(parseCaptionSide('top'), 'top');
  assert.equal(parseCaptionSide('bottom'), 'bottom');
  assert.equal(parseCaptionSide(' Block-End '), 'block-end');
  for (const bad of ['center', 'above', 'top bottom', '']) {
    assert.equal(parseCaptionSide(bad), null, `caption-side ${JSON.stringify(bad)}`);
  }

  assert.equal(parseEmptyCells('show'), 'show');
  assert.equal(parseEmptyCells(' HIDE '), 'hide');
  for (const bad of ['visible', 'hidden', 'collapse', '']) {
    assert.equal(parseEmptyCells(bad), null, `empty-cells ${JSON.stringify(bad)}`);
  }

  // Declaring one longhand fills every other field with its initial value.
  const rec = buildTableStyle(new Map([['border-spacing', '6px 10px']]), new Set(['border-spacing']));
  assert.deepEqual(rec, {
    tableLayout: 'auto',
    borderCollapse: 'separate',
    borderSpacing: '6px 10px',
    captionSide: 'top',
    emptyCells: 'show',
  });
  assertStrictTableRecord(rec.borderSpacing, { borderCollapse: rec.borderCollapse, captionSide: rec.captionSide, emptyCells: rec.emptyCells });
  assert.equal(buildTableStyle(new Map(), new Set()), null);
  assert.equal(buildTableStyle(new Map([['border-collapse', 'collapse']]), new Set()).borderSpacing, '0px');
});

test('border-spacing single value maps to equal horizontal and vertical axes', () => {
  for (const [input, canonical] of [
    ['0', '0'],
    ['0px', '0px'],
    ['7px', '7px'],
    ['  23px  ', '23px'],
    ['2.5em', '2.5em'],
  ]) {
    const parsed = parseBorderSpacing(input);
    assert.deepEqual(parsed, [canonical], `parseBorderSpacing(${input})`);
    assert.equal(parsed.length, 1);

    const rec = buildTableStyle(new Map([['border-spacing', input]]), new Set(['border-spacing']));
    assert.equal(rec.borderSpacing, canonical, `buildTableStyle single ${input} stays single token verbatim`);
    assert.equal(rec.borderCollapse, 'separate');
    assertStrictTableRecord(rec.borderSpacing);
  }

  // Kernel resolver default (no border-spacing declared) resolves to initial '0px'.
  const r = createKernelTestHarness([{ selector: '.t', declarations: { borderCollapse: 'separate' } }]);
  try {
    const table = el('table', { className: 't' });
    r.resolveTree(table, { viewport: VP });
    assert.equal(r.getTableStyle(table).borderSpacing, '0px');
    assert.equal(r.getTableStyle(table).borderCollapse, 'separate');
  } finally {
    r.dispose();
  }

  // End-to-end geometry: single '23px' gives equal X and Y gaps (23px each).
  const single = layoutTableGrid({ borderSpacing: '23px' });
  assert.equal(single.style.borderSpacing, '23px');
  assert.deepEqual(single.rects.td1, [23, 23, 40, 10]);
  assert.deepEqual(single.rects.td2, [23 + 40 + 23, 23, 40, 10]);
  assert.deepEqual(single.rects.td3, [23, 23 + 10 + 23, 40, 10]);

  // Default 0px single spacing produces zero gaps on both axes.
  const zero = layoutTableGrid({});
  assert.equal(zero.style.borderSpacing, '0px');
  assert.deepEqual(zero.rects.td1, [0, 0, 40, 10]);
  assert.deepEqual(zero.rects.td2, [40, 0, 40, 10]);
  assert.deepEqual(zero.rects.td3, [0, 10, 40, 10]);
});

test('border-spacing two values keep horizontal X first and vertical Y second (no swap)', () => {
  for (const [input, expected] of [
    ['11px 29px', ['11px', '29px']],
    ['29px 11px', ['29px', '11px']],
    ['  5px   17px  ', ['5px', '17px']],
    ['1em 2rem', ['1em', '2rem']],
    ['0 3px', ['0', '3px']],
  ]) {
    const parsed = parseBorderSpacing(input);
    assert.deepEqual(parsed, expected, `parseBorderSpacing(${input}) order`);
    assert.equal(parsed[0], expected[0], 'index 0 is horizontal X');
    assert.equal(parsed[1], expected[1], 'index 1 is vertical Y');

    const rec = buildTableStyle(new Map([['border-spacing', input]]), new Set(['border-spacing']));
    assert.equal(rec.borderSpacing, `${expected[0]} ${expected[1]}`);
    assertStrictTableRecord(rec.borderSpacing);
  }

  // End-to-end geometry with distinct X=11 and Y=29: swapping axes breaks these rects.
  const xy = layoutTableGrid({ borderSpacing: '11px 29px' });
  assert.equal(xy.style.borderSpacing, '11px 29px');
  assert.deepEqual(xy.rects.td1, [11, 29, 40, 10]);
  assert.deepEqual(xy.rects.td2, [11 + 40 + 11, 29, 40, 10]);
  assert.deepEqual(xy.rects.td3, [11, 29 + 10 + 29, 40, 10]);

  // Reverse the inputs: X and Y must swap accordingly.
  const yx = layoutTableGrid({ borderSpacing: '29px 11px' });
  assert.equal(yx.style.borderSpacing, '29px 11px');
  assert.deepEqual(yx.rects.td1, [29, 11, 40, 10]);
  assert.deepEqual(yx.rects.td2, [29 + 40 + 29, 11, 40, 10]);
  assert.deepEqual(yx.rects.td3, [29, 11 + 10 + 11, 40, 10]);
});

test('border-collapse collapse ignores border-spacing in layout while keeping its computed value', () => {
  const collapsed = layoutTableGrid({ borderCollapse: 'collapse', borderSpacing: '11px 29px' });
  assert.equal(collapsed.style.borderCollapse, 'collapse');
  assert.equal(collapsed.style.borderSpacing, '11px 29px');
  assert.deepEqual(collapsed.rects.td1, [0, 0, 40, 10]);
  assert.deepEqual(collapsed.rects.td2, [40, 0, 40, 10]);
  assert.deepEqual(collapsed.rects.td3, [0, 10, 40, 10]);

  // separate with default 0px gives the same zero-gap cell placement.
  const separateZero = layoutTableGrid({ borderCollapse: 'separate', borderSpacing: '0px' });
  assert.deepEqual(separateZero.rects.td1, collapsed.rects.td1);
  assert.deepEqual(separateZero.rects.td2, collapsed.rects.td2);
  assert.deepEqual(separateZero.rects.td3, collapsed.rects.td3);

  // initial on border-collapse resets to 'separate', re-enabling the spacing.
  const initialCollapse = layoutTableGrid({
    borderCollapse: 'collapse',
    borderSpacing: '11px 29px',
    rules: [{ selector: 'table.t', declarations: { borderCollapse: 'initial' } }],
  });
  assert.equal(initialCollapse.style.borderCollapse, 'separate');
  assert.deepEqual(initialCollapse.rects.td2, [11 + 40 + 11, 29, 40, 10]);
  assert.deepEqual(initialCollapse.rects.td3, [11, 29 + 10 + 29, 40, 10]);

  // initial on border-spacing resets to '0px' even when a non-zero spacing was declared.
  const initialSpacing = layoutTableGrid({
    borderCollapse: 'separate',
    borderSpacing: '11px 29px',
    rules: [{ selector: 'table.t', declarations: { borderSpacing: 'initial' } }],
  });
  assert.equal(initialSpacing.style.borderSpacing, '0px');
  assert.deepEqual(initialSpacing.rects.td2, [40, 0, 40, 10]);
  assert.deepEqual(initialSpacing.rects.td3, [0, 10, 40, 10]);
});

test('negative border-spacing values are rejected (never partially clamped) and lower valid declarations win', () => {
  const negatives = [
    '-1px',
    '-0.01em',
    '2px -4px',
    '-3px 4px',
    '0px -1px',
    '4px 5px -1px',
    'calc(-2px)',
    'calc(2px - 5px)',
    'calc(-1em - 1px)',
    'calc(1px * -2)',
    'calc(4px / -2)',
    'min(1px, -2px)',
    'max(-1px, -2px)',
    '2px calc(3px - 10px)',
  ];
  for (const value of negatives) {
    assert.equal(parseBorderSpacing(value), null, `parseBorderSpacing(${value})`);
    assert.equal(isValidTableStyleValue('border-spacing', value), false, `isValidTableStyleValue ${value}`);
  }

  // Negative zero compares >= 0 per CSS length semantics.
  assert.deepEqual(parseBorderSpacing('-0px'), ['-0px']);
  assert.deepEqual(parseBorderSpacing('0px -0px'), ['0px', '-0px']);

  // A token with one negative and one positive component is rejected as a whole,
  // not clamped to '0px 4px'; buildTableStyle falls back to initial '0px'.
  const garbage = buildTableStyle(
    new Map([['border-spacing', '-3px 4px'], ['border-collapse', 'separate']]),
    new Set(['border-spacing', 'border-collapse']),
  );
  assert.equal(garbage.borderSpacing, '0px');
  assertStrictTableRecord(garbage.borderSpacing);

  // Cascade: higher-specificity invalid negative declaration is ignored and the
  // lower valid declaration wins; a node with only an invalid negative gets null.
  const r = createKernelTestHarness([
    { selector: '.t', declarations: { borderSpacing: '12px 18px' } },
    { selector: 'table.t.bad', declarations: { borderSpacing: '7px -2px' } },
    { selector: '.only-neg', declarations: { borderSpacing: '-9px' } },
    { selector: '.two-neg', declarations: { borderSpacing: '-1px -2px' } },
  ]);
  try {
    const okT = el('table', { className: 't bad' });
    const onlyNeg = el('table', { className: 'only-neg' });
    const twoNeg = el('table', { className: 'two-neg' });
    r.resolveTree(doc([okT, onlyNeg, twoNeg]), { viewport: VP });
    assert.equal(r.getTableStyle(okT).borderSpacing, '12px 18px');
    assert.equal(r.getTableStyle(onlyNeg), null);
    assert.equal(r.getTableStyle(twoNeg), null);
  } finally {
    r.dispose();
  }
});

test('border-spacing rejects non-length units and tokens outside the M858 side-record grammar', () => {
  const invalid = [
    '50%', '2px 10%', 'auto', 'none', 'thin', '1', '2', '1 2',
    '1pt', '1cm', '1ch', '2px 1ch', '1e3px', '1E3px', '0e5px', '0e0', '1e-2px',
    '2px, 4px', 'calc(50% + 1px)', 'calc(0%)', 'calc(1ch + 1px)', 'min(1px, 2ch)',
    'calc(env(safe-area-inset-top) + 2px)',
    'calc(1px * 1px)', 'calc(1px / 0)', 'calc(2 + 3)', 'calc(0)', 'calc(2px +)',
    'calc(1px)calc(2px)', 'calc(1px)+2px', 'min(1px, 2px)-1px',
    'inherit', 'initial', 'unset', 'revert', '', '   ', 'var(--s)',
  ];
  for (const value of invalid) {
    assert.equal(parseBorderSpacing(value), null, `rejects ${JSON.stringify(value)}`);
    assert.equal(isValidTableStyleValue('border-spacing', value), false, `validator rejects ${JSON.stringify(value)}`);
  }
  assert.equal(parseBorderSpacing(null), null);
  assert.equal(parseBorderSpacing(undefined), null);
  assert.equal(parseBorderSpacing(5), null);
  assert.equal(parseBorderSpacing(['2px']), null);

  const accepted = [
    '0', '0px', '+0px', '+2PX', '.5em 1.25rem', '2.5vw 3vh', '-0px',
    'calc(2px + 3px) 4px', 'min(1px, 2em)', 'max(0px, 2vh)', 'clamp(1px, 2em, 4px)',
  ];
  for (const value of accepted) {
    const parsed = parseBorderSpacing(value);
    assert.notEqual(parsed, null, `accepts ${JSON.stringify(value)}`);
    const rec = buildTableStyle(new Map([['border-spacing', value]]), new Set(['border-spacing']));
    assert.equal(rec.borderSpacing, parsed.join(' '));
    assertStrictTableRecord(rec.borderSpacing);
  }
});

test('border-spacing calc() validation uses interval sign without ctx and exact evaluation with lengthCtx', () => {
  // Provably non-negative expressions that depend on differing bases must not be
  // rejected without a length context (two-point zero/big probing used to reject these).
  assert.deepEqual(parseBorderSpacing('calc(5vw - 5vh - 1px)'), ['calc(5vw - 5vh - 1px)']);
  assert.deepEqual(parseBorderSpacing('calc(2em - 2rem - 1px)'), ['calc(2em - 2rem - 1px)']);
  assert.deepEqual(parseBorderSpacing('calc(1em - 20px) 4px'), ['calc(1em - 20px)', '4px']);

  // Provably negative for every non-negative basis -> rejected without ctx.
  for (const value of ['calc(2px - 5px)', 'calc(-1em - 1px)', 'calc(-2vw - 1px)', 'calc(-2vw - 3vh - 1px)', 'min(2px, -1px)', 'clamp(-5px, -3px, -1px)']) {
    assert.equal(parseBorderSpacing(value), null, `no-ctx rejects ${value}`);
    assert.equal(parseBorderSpacing(`${value} 2px`), null, `no-ctx rejects pair ${value}`);
  }

  // calc(-2vw - 3vh) is 0px at zero viewport (non-negative) and negative on a
  // real viewport: context-dependent without ctx, rejected with a real viewport.
  assert.deepEqual(parseBorderSpacing('calc(-2vw - 3vh)'), ['calc(-2vw - 3vh)']);
  assert.equal(parseBorderSpacing('calc(-2vw - 3vh)', { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 } }), null);

  const smallFont = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 1000, height: 800 }, percentBase: 1000 };
  const largeFont = { parentFontSize: 32, rootFontSize: 16, viewport: { width: 1000, height: 800 }, percentBase: 1000 };
  assert.equal(parseBorderSpacing('calc(1em - 20px)', smallFont), null, '16px - 20px < 0 rejected');
  assert.equal(isValidTableStyleValue('border-spacing', 'calc(1em - 20px)', smallFont), false);
  assert.deepEqual(parseBorderSpacing('calc(1em - 20px)', largeFont), ['calc(1em - 20px)'], '32px - 20px > 0 accepted');
  assert.equal(isValidTableStyleValue('border-spacing', 'calc(1em - 20px)', largeFont), true);

  const wideShort = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 2000, height: 800 }, percentBase: 2000 };
  const narrowTall = { parentFontSize: 16, rootFontSize: 16, viewport: { width: 800, height: 2000 }, percentBase: 800 };
  assert.deepEqual(parseBorderSpacing('calc(5vw - 5vh - 1px)', wideShort), ['calc(5vw - 5vh - 1px)']);
  assert.equal(parseBorderSpacing('calc(5vw - 5vh - 1px)', narrowTall), null);
  // Percentage terms are rejected even when their computed value is non-negative.
  assert.equal(parseBorderSpacing('calc(10% + 1px)', wideShort), null);

  // Unitless exponents inside calc() (P2-1): the trailing 'e' must not be
  // captured as a unit. These match evaluateCalc + the strict side-record
  // validator and must be accepted both without and with a lengthCtx.
  const unitlessExponents = [
    'calc(2px * 1e2)',
    'calc(3vh / 1e2)',
    'calc(1.5e1 * 0.5vw)',
    'calc(10px / 1e1)',
    'calc(2px * 1e+2)',
    'calc(2px * 1E2)',
    'calc(1e2px)',
    'calc(.5e1px)',
    'min(1e2px, 2px)',
  ];
  for (const value of unitlessExponents) {
    assert.deepEqual(parseBorderSpacing(value), [value], `no-ctx accepts ${value}`);
    assert.deepEqual(parseBorderSpacing(value, wideShort), [value], `ctx accepts ${value}`);
    assert.equal(isValidTableStyleValue('border-spacing', value), true, `isValid ${value}`);
    const rec = buildTableStyle(new Map([['border-spacing', value]]), new Set(['border-spacing']));
    assert.equal(rec.borderSpacing, value, `buildTableStyle keeps ${value}`);
    assertStrictTableRecord(rec.borderSpacing);
  }

  // Exponent-looking forms with a real bad unit stay rejected on every path.
  for (const value of ['calc(2px * 1e2px)', 'calc(2px * 1e2ch)', 'calc(2px * 1e)', 'calc(2px * 1ch)']) {
    assert.equal(parseBorderSpacing(value), null, `no-ctx rejects ${value}`);
    assert.equal(parseBorderSpacing(value, wideShort), null, `ctx rejects ${value}`);
  }

  // buildTableStyle honors lengthCtx for the effective value as well.
  const recNeg = buildTableStyle(new Map([['border-spacing', 'calc(1em - 20px) 3px']]), new Set(['border-spacing']), smallFont);
  assert.equal(recNeg.borderSpacing, '0px');
  const recPos = buildTableStyle(new Map([['border-spacing', 'calc(1em - 20px) 3px']]), new Set(['border-spacing']), largeFont);
  assert.equal(recPos.borderSpacing, 'calc(1em - 20px) 3px');
});
