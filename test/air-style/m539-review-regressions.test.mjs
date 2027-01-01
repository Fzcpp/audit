import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { createKernelTestHarness } from './helpers/kernel-test-harness.mjs';
import { STYLE_RECORD_V2_STRIDE_WORDS, STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { SIDE_TABLE_REF_WORD } from '../../src/air-contracts/style-side-tables-core.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
import {
  createValueCoreAdapter,
  getValueCoreAdapterProvider,
  setValueCoreAdapterProvider,
} from '../../src/air-style/value-core-adapter.mjs';
import { doc, el } from './helpers.mjs';

const VALUE_CORE_EXPORTS = new WebAssembly.Instance(
  new WebAssembly.Module(
    new Uint8Array(readFileSync(new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url))),
  ),
  {},
).exports;
const valueCoreAdapter = createValueCoreAdapter({
  exports: VALUE_CORE_EXPORTS,
  memory: VALUE_CORE_EXPORTS.memory,
});
let priorValueCoreProvider = null;
test.before(() => {
  priorValueCoreProvider = getValueCoreAdapterProvider();
  setValueCoreAdapterProvider(() => valueCoreAdapter);
});
test.after(() => {
  setValueCoreAdapterProvider(priorValueCoreProvider ?? null);
});
const expandShorthand = (prop, value, options) => valueCoreAdapter.expandShorthand(prop, value, options);
const parseClipPath = (text, options) => valueCoreAdapter.parseClipPath(text, options);
const parseFilterList = (text, options) => valueCoreAdapter.parseFilterList(text, options);
const parseGridTrackList = (text, options) => valueCoreAdapter.parseGridTrackList(text, options);
const parseObjectPosition = (text, options) => valueCoreAdapter.parseObjectPosition(text, options);

const VP = { width: 1000, height: 800 };
const L = (value, unit) => ({ type: 'length', value, unit });
const K = (value) => ({ type: 'keyword', value });
const CENTER_POS = () => ({ x: K('center'), y: K('center') });
const px = (value) => L(value, 'px');
const calcLength = (expression) => ({ type: 'length', value: 0, unit: 'calc', expression });

test('P2-2 expandPlace parses baseline pairs in either or both slots', () => {
  assert.deepEqual(expandShorthand('place-items', 'last baseline center'), {
    'align-items': 'last baseline',
    'justify-items': 'center',
  });
  assert.deepEqual(expandShorthand('place-self', 'auto last baseline'), {
    'align-self': 'auto',
    'justify-self': 'last baseline',
  });
  assert.deepEqual(expandShorthand('place-items', 'first baseline last baseline'), {
    'align-items': 'first baseline',
    'justify-items': 'last baseline',
  });
  assert.deepEqual(expandShorthand('place-items', 'center last baseline'), {
    'align-items': 'center',
    'justify-items': 'last baseline',
  });
  assert.deepEqual(expandShorthand('place-items', 'last baseline'), {
    'align-items': 'last baseline',
    'justify-items': 'last baseline',
  });
  for (const bad of ['center center center', 'first center', 'baseline first', 'last center', 'first baseline center extra']) {
    assert.equal(expandShorthand('place-items', bad), null, `expected null for place-items ${bad}`);
    assert.equal(expandShorthand('place-self', bad), null, `expected null for place-self ${bad}`);
  }
});

test('P2-2 kernel applies longhand align/justify items and self values', () => {
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { display: 'grid', gridTemplateColumns: '1fr', alignItems: 'center', justifyItems: 'end' } },
    { selector: '.b', declarations: { display: 'grid', gridTemplateColumns: '1fr', alignSelf: 'auto', justifySelf: 'start' } },
    { selector: '.c', declarations: { display: 'grid', gridTemplateColumns: '1fr', alignItems: 'start', justifyItems: 'center' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const res = harness.resolveTree(doc([a, b, c]), { viewport: VP });
    assert.equal(res.nodeErrors.length, 0);
    assert.deepEqual([harness.getGridStyle(a).alignItems, harness.getGridStyle(a).justifyItems], ['center', 'end']);
    assert.deepEqual([harness.getGridStyle(b).alignSelf, harness.getGridStyle(b).justifySelf], ['auto', 'start']);
    assert.deepEqual([harness.getGridStyle(c).alignItems, harness.getGridStyle(c).justifyItems], ['start', 'center']);
  } finally {
    harness.dispose();
  }
});

test(
  'P2-2 kernel applies multi-token place-items and place-self values',
  () => {
    const harness = createKernelTestHarness([
      { selector: '.a', declarations: { display: 'grid', gridTemplateColumns: '1fr', placeItems: 'last baseline center' } },
      { selector: '.b', declarations: { display: 'grid', gridTemplateColumns: '1fr', placeSelf: 'auto last baseline' } },
      { selector: '.c', declarations: { display: 'grid', gridTemplateColumns: '1fr', placeItems: 'first baseline last baseline' } },
      { selector: '.d', declarations: { display: 'grid', gridTemplateColumns: '1fr', placeItems: 'center' } },
    ]);
    try {
      const a = el('div', { className: 'a' });
      const b = el('div', { className: 'b' });
      const c = el('div', { className: 'c' });
      const d = el('div', { className: 'd', style: { placeItems: 'bogus start' } });
      harness.resolveTree(doc([a, b, c, d]), { viewport: VP });
      assert.deepEqual([harness.getGridStyle(a).alignItems, harness.getGridStyle(a).justifyItems], ['last baseline', 'center']);
      assert.deepEqual([harness.getGridStyle(b).alignSelf, harness.getGridStyle(b).justifySelf], ['auto', 'last baseline']);
      assert.deepEqual([harness.getGridStyle(c).alignItems, harness.getGridStyle(c).justifyItems], ['first baseline', 'last baseline']);
      // Invalid inline place-items is dropped, so the valid stylesheet
      // place-items: center longhands survive.
      assert.deepEqual([harness.getGridStyle(d).alignItems, harness.getGridStyle(d).justifyItems], ['center', 'center']);
    } finally {
      harness.dispose();
    }
  },
);

test('P2-3 parseClipPath allows negative inset offsets and validates calc math', () => {
  assert.deepEqual(parseClipPath('inset(-10px -20% 2%)'), {
    type: 'inset',
    top: L(-10, 'px'),
    right: L(-20, '%'),
    bottom: L(2, '%'),
    left: L(-20, '%'),
    round: null,
  });
  assert.deepEqual(parseClipPath('inset(calc(-10px))').top, calcLength('calc(-10px)'));
  assert.deepEqual(parseClipPath('inset(-10px round 4px)').top, L(-10, 'px'));
  assert.deepEqual(parseClipPath('circle(calc(50% - 4px))').radius, calcLength('calc(50% - 4px)'));
  assert.deepEqual(parseClipPath('circle(calc(50% - 2000px))').radius, calcLength('calc(50% - 2000px)'));

  const invalid = [
    'inset(calc(bogus))',
    'inset(calc(1px +))',
    'polygon(calc(1px +) 0, 0 0, 1px 1px)',
    'polygon(calc(bogus) 0, 0 0, 1px 1px)',
    'circle(calc(-10px))',
    'ellipse(calc(-1px) 10px)',
    'ellipse(10px calc(-1px))',
    'inset(1px round calc(-2px))',
  ];
  for (const value of invalid) {
    assert.equal(parseClipPath(value), null, `expected null for ${value}`);
  }
});

test(
  'P2-3 parseClipPath rejects dimensionless calc math (kernel gap: calc result dimension not validated)',
  () => {
    assert.equal(parseClipPath('inset(calc(2 * 3))'), null, 'a <number> calc result is not a valid clip-path length');
  },
);

test('P2-4 parseClipPath accepts closest-corner and farthest-corner radii', () => {
  assert.deepEqual(parseClipPath('circle(closest-corner at center)'), {
    type: 'circle',
    radius: K('closest-corner'),
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('circle(farthest-corner)').radius, K('farthest-corner'));
  assert.deepEqual(parseClipPath('ellipse(closest-corner 20%)'), {
    type: 'ellipse',
    radiusX: K('closest-corner'),
    radiusY: L(20, '%'),
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('ellipse(farthest-corner farthest-corner at center top)'), {
    type: 'ellipse',
    radiusX: K('farthest-corner'),
    radiusY: K('farthest-corner'),
    position: { x: K('center'), y: K('top') },
  });
  for (const bad of ['ellipse(closest-side at center)', 'ellipse(50%)', 'ellipse(closest-corner)', 'ellipse(10px)']) {
    assert.equal(parseClipPath(bad), null, `expected null for ${bad}`);
  }
});

test('P2-5 parseFilterList accepts unitless zero hue and CSS exponent numbers only', () => {
  for (const value of ['hue-rotate(0)', 'hue-rotate(+0)', 'hue-rotate(-0)', 'hue-rotate(0.0)', 'hue-rotate(0deg)']) {
    assert.deepEqual(parseFilterList(value), [{ type: 'hue-rotate', value: 0 }], value);
  }
  assert.deepEqual(parseFilterList('contrast(1e2%)'), [{ type: 'contrast', value: 1 }]);
  // Kernel filter channels are f32: 1e1% = 0.1 rounds to Math.fround(0.1).
  assert.deepEqual(parseFilterList('brightness(1e1%)'), [{ type: 'brightness', value: Math.fround(0.1) }]);
  assert.deepEqual(parseFilterList('grayscale(1e2%)'), [{ type: 'grayscale', value: 1 }]);

  for (const value of [
    'hue-rotate(1)',
    'hue-rotate(0px)',
    'hue-rotate(0%)',
    'opacity(%)',
    'brightness(%)',
    'brightness(0x10%)',
    'opacity(0x10)',
    'contrast(1e%)',
    'opacity(Infinity)',
    'opacity(NaN)',
    'sepia(1..2%)',
  ]) {
    assert.equal(parseFilterList(value), null, `expected null for ${value}`);
  }
});

test('P2-6 parseGridTrackList enforces auto-repeat and auto-track grammar', () => {
  assert.deepEqual(parseGridTrackList('100px repeat(auto-fill, minmax(120px, 1fr)) 20%'), [
    px(100),
    { type: 'repeat', count: 'auto-fill', tracks: [{ type: 'minmax', min: px(120), max: { type: 'fr', value: 1 } }] },
    L(20, '%'),
  ]);
  assert.deepEqual(parseGridTrackList('[a] repeat(auto-fit, 100px) [b]'), [
    { type: 'line-names', names: ['a'] },
    { type: 'repeat', count: 'auto-fit', tracks: [px(100)] },
    { type: 'line-names', names: ['b'] },
  ]);

  const invalidTemplates = [
    'repeat(auto-fill, 1fr)',
    'repeat(auto-fit, 1fr)',
    'repeat(auto-fill, 10px) repeat(auto-fit, 20%)',
    'repeat(auto-fill, 10px) repeat(auto-fill, 20px)',
    'auto repeat(auto-fill, 100px) auto',
    'min-content repeat(auto-fill, min-content) min-content',
    'repeat(auto-fill, min-content) min-content',
    '1fr repeat(auto-fill, 100px)',
    'repeat(auto-fill, 100px) 1fr',
    'repeat(auto-fill, auto)',
    'repeat(auto-fill, fit-content(100px))',
  ];
  for (const value of invalidTemplates) {
    assert.equal(parseGridTrackList(value), null, `expected null for template ${value}`);
  }

  assert.deepEqual(parseGridTrackList('1fr auto minmax(10px, 1fr) fit-content(20px)', { kind: 'auto' }), [
    { type: 'fr', value: 1 },
    { type: 'auto' },
    { type: 'minmax', min: px(10), max: { type: 'fr', value: 1 } },
    { type: 'fit-content', value: px(20) },
  ]);
  for (const value of ['none', '[a] 1fr', '1px [a] 1px', 'repeat(3, 1fr)', 'repeat(auto-fill, 100px)']) {
    assert.equal(parseGridTrackList(value, { kind: 'auto' }), null, `expected null for auto ${value}`);
  }
});

test('P2-6 kernel rejects none, repeat and line names on grid-auto tracks', () => {
  // The kernel only emits a gridTracks row when an explicit template track
  // list exists, so each rule carries grid-template-columns to exercise the
  // auto-track grammar through getGridStyle.
  const harness = createKernelTestHarness([
    { selector: '.a', declarations: { display: 'grid', gridTemplateColumns: '1fr', gridAutoRows: 'none', gridAutoColumns: 'repeat(3, 1fr)' } },
    { selector: '.b', declarations: { display: 'grid', gridTemplateColumns: '1fr', gridAutoRows: '[a] 1fr', gridAutoColumns: '1px [a] 1px' } },
    { selector: '.c', declarations: { display: 'grid', gridTemplateColumns: '1fr', gridAutoRows: 'minmax(40px, auto)', gridAutoColumns: '60px' } },
    { selector: '.d', declarations: { display: 'grid', gridTemplateColumns: '1fr', gridAutoRows: '30px' } },
  ]);
  try {
    const a = el('div', { className: 'a' });
    const b = el('div', { className: 'b' });
    const c = el('div', { className: 'c' });
    const d = el('div', { className: 'd', style: { gridAutoRows: 'repeat(3, 1fr)' } });
    harness.resolveTree(doc([a, b, c, d]), { viewport: VP });

    assert.deepEqual(harness.getGridStyle(a).autoRows, [{ type: 'auto' }]);
    assert.deepEqual(harness.getGridStyle(a).autoColumns, [{ type: 'auto' }]);
    assert.deepEqual(harness.getGridStyle(b).autoRows, [{ type: 'auto' }]);
    assert.deepEqual(harness.getGridStyle(b).autoColumns, [{ type: 'auto' }]);
    assert.deepEqual(harness.getGridStyle(c).autoRows, [{ type: 'minmax', min: px(40), max: { type: 'auto' } }]);
    assert.deepEqual(harness.getGridStyle(c).autoColumns, [px(60)]);
    assert.deepEqual(harness.getGridStyle(d).autoRows, [px(30)]);
  } finally {
    harness.dispose();
  }
});

test('P2-1 invalid inline grid longhands do not erase valid stylesheet values', () => {
  const harness = createKernelTestHarness([{
    selector: '.x',
    declarations: {
      display: 'grid',
      gridTemplateColumns: '1fr 2fr',
      gridTemplateRows: '10px',
      gridAutoFlow: 'column',
      alignItems: 'center',
    },
  }]);
  try {
    const cols = el('div', { className: 'x', style: { gridTemplateColumns: 'bogus' } });
    const rows = el('div', { className: 'x', style: { gridTemplateRows: 'subgrid' } });
    const flow = el('div', { className: 'x', style: { gridAutoFlow: 'diagonal' } });
    const align = el('div', { className: 'x', style: { alignItems: 'bogus' } });
    harness.resolveTree(doc([cols, rows, flow, align]), { viewport: VP });

    assert.deepEqual(harness.getGridStyle(cols).templateColumns, [{ type: 'fr', value: 1 }, { type: 'fr', value: 2 }]);
    assert.deepEqual(harness.getGridStyle(rows).templateRows, [px(10)]);
    assert.equal(harness.getGridStyle(flow).autoFlow, 'column');
    assert.equal(harness.getGridStyle(align).alignItems, 'center');
  } finally {
    harness.dispose();
  }
});

test('P2-1 invalid higher-specificity, later-order and important grid values are ignored', () => {
  const harness = createKernelTestHarness([
    { selector: '.spec', declarations: { display: 'grid', gridTemplateColumns: '1fr' } },
    { selector: '#spec-id', declarations: { gridTemplateColumns: 'bogus' } },
    { selector: '.ord', declarations: { display: 'grid', gridTemplateColumns: '2fr' }, order: 1 },
    { selector: '.ord', declarations: { gridTemplateColumns: 'bogus' }, order: 5 },
    { selector: '.imp', declarations: { display: 'grid', gridTemplateColumns: '3fr' } },
    { selector: '.imp', declarations: { gridTemplateColumns: 'bogus !important' } },
  ]);
  try {
    const spec = el('div', { className: 'spec', id: 'spec-id' });
    const ord = el('div', { className: 'ord' });
    const imp = el('div', { className: 'imp' });
    harness.resolveTree(doc([spec, ord, imp]), { viewport: VP });

    assert.deepEqual(harness.getGridStyle(spec).templateColumns, [{ type: 'fr', value: 1 }]);
    assert.deepEqual(harness.getGridStyle(ord).templateColumns, [{ type: 'fr', value: 2 }]);
    assert.deepEqual(harness.getGridStyle(imp).templateColumns, [{ type: 'fr', value: 3 }]);
  } finally {
    harness.dispose();
  }
});

test('P2-1 invalid grid shorthands do not erase valid longhands or null the side record', () => {
  const harness = createKernelTestHarness([
    { selector: '.s', declarations: { display: 'grid', gridColumn: '2', gridTemplateColumns: '1fr' } },
    { selector: '.t', declarations: { display: 'grid', alignItems: 'end', gridTemplateColumns: '3fr' } },
  ]);
  try {
    const col = el('div', { className: 's', style: { gridColumn: '0' } });
    const tpl = el('div', { className: 's', style: { gridTemplate: 'bogus' } });
    const longFromShort = el('div', { className: 't', style: { placeItems: 'bogus start' } });
    const tplLong = el('div', { className: 't', style: { gridTemplate: 'bogus / 2fr' } });
    harness.resolveTree(doc([col, tpl, longFromShort, tplLong]), { viewport: VP });

    const colStyle = harness.getGridStyle(col);
    assert.ok(colStyle);
    assert.equal(colStyle.columnStart, '2');
    assert.equal(colStyle.columnEnd, 'auto');
    assert.deepEqual(harness.getGridStyle(tpl).templateColumns, [{ type: 'fr', value: 1 }]);
    assert.equal(harness.getGridStyle(longFromShort).alignItems, 'end');
    assert.deepEqual(harness.getGridStyle(tplLong).templateColumns, [{ type: 'fr', value: 3 }]);
  } finally {
    harness.dispose();
  }
});

test('P2-1 placement-only and invalid grid-column: 0 follow UST1 non-empty gridTracks row contract', () => {
  const harness = createKernelTestHarness([
    { selector: '.only', declarations: { gridColumn: '0' } },
    { selector: '.placed', declarations: { gridColumn: '2' } },
    { selector: '.full', declarations: { display: 'grid', gridTemplateColumns: '1fr 2fr', gridColumn: '2' } },
  ]);
  try {
    const only = el('div', { className: 'only' });
    const placed = el('div', { className: 'placed' });
    const full = el('div', { className: 'full' });
    harness.resolveTree(doc([only, placed, full]), { viewport: VP });
    const tables = harness.getStyleRecordV2SideTables();

    // CSS grid line 0 is invalid, so the cascade drops grid-column: 0 and the
    // child keeps a valid v2 row with no grid side record.
    const onlyRow = harness.getStyleRecordV2(only);
    assert.ok(onlyRow instanceof Uint32Array, 'v2 row exists for the invalid placement-only child');
    assert.equal(onlyRow.length, STYLE_RECORD_V2_STRIDE_WORDS, 'v2 row is the 128-word record');
    assert.equal(harness.getGridStyle(only), null, 'invalid grid-column: 0 yields no grid side record');
    assert.equal(onlyRow[SIDE_TABLE_REF_WORD.gridTracks] >>> 0, 0, 'invalid placement references no gridTracks row');

    // Valid placement without template tracks emits a 1-auto-track gridTracks
    // row so the placement payload survives the UST1 non-empty track contract.
    const placedRow = harness.getStyleRecordV2(placed);
    assert.ok(placedRow instanceof Uint32Array, 'v2 row exists for the valid placement-only child');
    const placedStyle = harness.getGridStyle(placed);
    assert.ok(placedStyle !== null, 'placement-only child keeps a grid side record');
    assert.equal(placedStyle.columnStart, '2', 'columnStart carries the declared grid line');
    assert.equal(placedStyle.columnEnd, 'auto', 'columnEnd stays auto');
    assert.ok(placedRow[SIDE_TABLE_REF_WORD.gridTracks] >>> 0 !== 0, 'valid placement references a gridTracks row');

    // Positive control: an explicit template track list makes the placement
    // observable through getGridStyle.
    const fullStyle = harness.getGridStyle(full);
    assert.ok(fullStyle, 'grid with explicit template tracks keeps a grid side record');
    assert.equal(fullStyle.templateColumns.length, 2, 'templateColumns carries both explicit tracks');
    assert.equal(fullStyle.columnStart, '2', 'placement columnStart survives alongside template tracks');
    assert.equal(fullStyle.columnEnd, 'auto', 'placement columnEnd stays auto');

    // The templated grid and the placement-only child each contribute a
    // gridTracks row; the invalid grid-column: 0 child adds none.
    assert.equal(tables.gridTracks.length, 2, 'UST1 gridTracks holds the templated and placement-only rows');
  } finally {
    harness.dispose();
  }
});

test('P2-1 invalid gap longhands and shorthands fall back to valid lower values', () => {
  const harness = createKernelTestHarness([
    { selector: '.g', declarations: { display: 'grid', gridTemplateColumns: '1fr', gap: '8px 12px' } },
    { selector: '.h', declarations: { display: 'grid', gridTemplateColumns: '1fr', rowGap: '7px' } },
  ]);
  try {
    const gapLong = el('div', { className: 'g', style: { rowGap: 'bogus' } });
    const gapShort = el('div', { className: 'g', style: { gap: 'bogus' } });
    const longShort = el('div', { className: 'h', style: { gap: 'bogus' } });
    harness.resolveTree(doc([gapLong, gapShort, longShort]), { viewport: VP });

    assert.deepEqual([harness.getGridStyle(gapLong).rowGap, harness.getGridStyle(gapLong).columnGap], [8, 12]);
    assert.deepEqual([harness.getGridStyle(gapShort).rowGap, harness.getGridStyle(gapShort).columnGap], [8, 12]);
    assert.deepEqual([harness.getGridStyle(longShort).rowGap, harness.getGridStyle(longShort).columnGap], [7, 0]);
  } finally {
    harness.dispose();
  }
});

test('P2-1 invalid inline box-extras values do not erase valid stylesheet values', () => {
  const harness = createKernelTestHarness([{
    selector: '.x',
    declarations: {
      objectFit: 'cover',
      objectPosition: 'left top',
      clipPath: 'polygon(0 0, 50% 0, 0 50%)',
      filter: 'blur(4px)',
      backdropFilter: 'blur(2px)',
      fontVariantNumeric: 'tabular-nums',
    },
  }]);
  try {
    const fit = el('div', { className: 'x', style: { objectFit: 'potato' } });
    const pos = el('div', { className: 'x', style: { objectPosition: 'bogus' } });
    const clip = el('div', { className: 'x', style: { clipPath: 'bogus' } });
    const filter = el('div', { className: 'x', style: { filter: 'bogus(1px)' } });
    const backdrop = el('div', { className: 'x', style: { backdropFilter: 'opacity(%)' } });
    const fvn = el('div', { className: 'x', style: { fontVariantNumeric: 'bogus-nums' } });
    const hue = el('div', { className: 'x', style: { filter: 'hue-rotate(1)' } });
    harness.resolveTree(doc([fit, pos, clip, filter, backdrop, fvn, hue]), { viewport: VP });

    assert.equal(harness.getComputedBox(fit).objectFit, 'cover');
    assert.equal(harness.getComputedBox(pos).objectPosition, 'left top');
    assert.deepEqual(harness.getComputedBox(clip).clipPath, parseClipPath('polygon(0 0, 50% 0, 0 50%)'));
    assert.deepEqual(harness.getComputedBox(filter).filter, [{ type: 'blur', value: 4 }]);
    assert.deepEqual(harness.getComputedBox(backdrop).backdropFilter, [{ type: 'blur', value: 2 }]);
    assert.deepEqual(harness.getComputedBox(fvn).fontVariantNumeric, ['tabular-nums']);
    assert.deepEqual(harness.getComputedBox(hue).filter, [{ type: 'blur', value: 4 }]);
  } finally {
    harness.dispose();
  }
});

test('P2-1 invalid higher-specificity box-extras values are ignored', () => {
  const harness = createKernelTestHarness([
    { selector: '.x', declarations: { objectFit: 'cover', filter: 'blur(3px)', fontVariantNumeric: 'ordinal' } },
    { selector: '#box-id', declarations: { objectFit: 'potato', filter: 'opacity(%)', fontVariantNumeric: 'bogus-nums' } },
  ]);
  try {
    const n = el('div', { className: 'x', id: 'box-id' });
    harness.resolveTree(n, { viewport: VP });

    assert.equal(harness.getComputedBox(n).objectFit, 'cover');
    assert.deepEqual(harness.getComputedBox(n).filter, [{ type: 'blur', value: 3 }]);
    assert.deepEqual(harness.getComputedBox(n).fontVariantNumeric, ['ordinal']);
  } finally {
    harness.dispose();
  }
});

test('R2 P2-1 ellipse requires zero or two radii and cascade keeps a valid clip-path', () => {
  for (const bad of [
    'ellipse(50%)',
    'ellipse(closest-side)',
    'ellipse(10px)',
    'ellipse(closest-side at center)',
    'ellipse(farthest-side at 100% 0%)',
    'ellipse(50% 20% 10%)',
  ]) {
    assert.equal(parseClipPath(bad), null, `expected null for ${bad}`);
  }
  assert.deepEqual(parseClipPath('ellipse(closest-side farthest-side)'), {
    type: 'ellipse',
    radiusX: K('closest-side'),
    radiusY: K('farthest-side'),
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('ellipse(10px 20px)').radiusX, px(10));

  const harness = createKernelTestHarness([{ selector: '.x', declarations: { clipPath: 'polygon(0 0, 50% 0, 0 50%)' } }]);
  try {
    const bad = el('div', { className: 'x', style: { clipPath: 'ellipse(10px)' } });
    const good = el('div', { className: 'x', style: { clipPath: 'ellipse(10px 20px)' } });
    harness.resolveTree(doc([bad, good]), { viewport: VP });
    assert.deepEqual(harness.getComputedBox(bad).clipPath, parseClipPath('polygon(0 0, 50% 0, 0 50%)'));
    assert.equal(harness.getComputedBox(good).clipPath.type, 'ellipse');
    assert.deepEqual(harness.getComputedBox(good).clipPath.radiusX, px(10));
    assert.deepEqual(harness.getComputedBox(good).clipPath.radiusY, px(20));
  } finally {
    harness.dispose();
  }
});

test('R2 P2-2 auto-repeat accepts fixed-repeat neighbors and fixed-breadth minmax', () => {
  assert.deepEqual(parseGridTrackList('repeat(2, 100px) repeat(auto-fill, 50px)'), [
    { type: 'repeat', count: 2, tracks: [px(100)] },
    { type: 'repeat', count: 'auto-fill', tracks: [px(50)] },
  ]);
  const wpt = '[one] repeat(2, minmax(10px, auto)) [two] 30px [three] repeat(auto-fill, 10px) 40px [four five] repeat(2, minmax(10px, auto)) [six]';
  const parsed = parseGridTrackList(wpt);
  assert.ok(parsed);
  assert.equal(parsed.length, 10);
  assert.deepEqual(parsed[1], {
    type: 'repeat',
    count: 2,
    tracks: [{ type: 'minmax', min: px(10), max: { type: 'auto' } }],
  });
  assert.deepEqual(parsed[5], { type: 'repeat', count: 'auto-fill', tracks: [px(10)] });
  assert.deepEqual(parsed[8], {
    type: 'repeat',
    count: 2,
    tracks: [{ type: 'minmax', min: px(10), max: { type: 'auto' } }],
  });
  assert.deepEqual(parseGridTrackList('repeat(auto-fill, minmax(100px, auto))'), [
    {
      type: 'repeat',
      count: 'auto-fill',
      tracks: [{ type: 'minmax', min: px(100), max: { type: 'auto' } }],
    },
  ]);
  assert.deepEqual(parseGridTrackList('repeat(auto-fit, [three] minmax(max-content, 6em) [four])'), [
    {
      type: 'repeat',
      count: 'auto-fit',
      tracks: [
        { type: 'line-names', names: ['three'] },
        { type: 'minmax', min: { type: 'max-content' }, max: { type: 'length', unit: 'em', value: 6 } },
        { type: 'line-names', names: ['four'] },
      ],
    },
  ]);
  assert.deepEqual(parseGridTrackList('[] 150px [] 1fr []'), [px(150), { type: 'fr', value: 1 }]);
  assert.deepEqual(parseGridTrackList('repeat(1, [] 10px [])'), [
    { type: 'repeat', count: 1, tracks: [px(10)] },
  ]);
  for (const bad of [
    'repeat(auto-fill, minmax(min-content, 1fr))',
    'min-content repeat(auto-fill, minmax(min-content, 1fr)) min-content',
    'repeat(auto-fit, 100px minmax(min-content, 2fr))',
    'repeat(2, 1fr) repeat(auto-fill, 50px)',
    'repeat(2, 100px) repeat(auto-fill, 50px) 1fr',
    'auto repeat(auto-fill, auto) auto',
    'repeat(auto-fill, fit-content(100px))',
    '[one] 10px [two] [three]',
    '[auto] 1px',
  ]) {
    assert.equal(parseGridTrackList(bad), null, `expected null for ${bad}`);
  }
});

test('R2 P2-3 percentage-bearing calc tracks and radii stay valid unless provably negative', () => {
  assert.deepEqual(parseGridTrackList('calc(100% - 1200px) 1fr'), [
    calcLength('calc(100% - 1200px)'),
    { type: 'fr', value: 1 },
  ]);
  assert.deepEqual(parseClipPath('circle(calc(50% - 2000px))'), {
    type: 'circle',
    radius: calcLength('calc(50% - 2000px)'),
    position: CENTER_POS(),
  });
  assert.deepEqual(parseClipPath('ellipse(calc(50% - 2000px) calc(10% + 2px))'), {
    type: 'ellipse',
    radiusX: calcLength('calc(50% - 2000px)'),
    radiusY: calcLength('calc(10% + 2px)'),
    position: CENTER_POS(),
  });
  for (const bad of ['calc(bogus) 1fr', 'calc(1px +) 1fr', 'calc(1px + 2) 1fr']) {
    assert.equal(parseGridTrackList(bad), null, `expected null for ${bad}`);
  }
  for (const bad of [
    'circle(calc(bogus))',
    'circle(calc(-10px))',
    'circle(calc(0px - 1px))',
    'circle(calc(-0.5em - 10px))',
    'ellipse(calc(-1px) calc(50% - 2000px))',
  ]) {
    assert.equal(parseClipPath(bad), null, `expected null for ${bad}`);
  }
  assert.ok(parseClipPath('circle(calc(-0.5em + 10px))'));
});

test(
  'R2 P2-3 calc grid tracks reject dimensionless calc math (kernel gap: calc result dimension not validated)',
  () => {
    assert.equal(parseGridTrackList('calc(2 * 3) 1fr'), null, 'a <number> calc result is not a valid grid track size');
  },
);

test(
  'R2 P2-3 kernel resolves percentage-bearing calc grid tracks (kernel gap: calc tracks rejected)',
  () => {
    const harness = createKernelTestHarness([{ selector: '.px', declarations: { display: 'grid', gridTemplateColumns: '10px 10px' } }]);
    try {
      const n = el('div', { className: 'px', style: { gridTemplateColumns: 'calc(100% - 1200px) 1fr' } });
      harness.resolveTree(n, { viewport: { width: 1440, height: 900 } });
      assert.deepEqual(harness.getGridStyle(n).templateColumns, [
        calcLength('calc(100% - 1200px)'),
        { type: 'fr', value: 1 },
      ]);
    } finally {
      harness.dispose();
    }
  },
);

test('R2 P2-4 filter and gap validation resolve em against the element own computed font-size', () => {
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { fontSize: '10px' } },
    { selector: '.own', declarations: { filter: 'blur(9px)', backdropFilter: 'blur(9px)' } },
    { selector: '.gap', declarations: { display: 'grid', gridTemplateColumns: '1fr', gap: 'calc(1em - 5px)' } },
  ]);
  try {
    const own = el('div', {
      className: 'own',
      style: { fontSize: '40px', filter: 'blur(1em)', backdropFilter: 'blur(calc(0.5em - 15px))' },
    });
    const gap = el('div', { className: 'gap', style: { fontSize: '40px' } });
    const parent = el('div', { className: 'p', children: [own, gap] });
    harness.resolveTree(parent, { viewport: VP });

    assert.deepEqual(harness.getComputedBox(own).filter, [{ type: 'blur', value: 40 }]);
    assert.deepEqual(harness.getComputedBox(own).backdropFilter, [{ type: 'blur', value: 5 }]);
    assert.deepEqual([harness.getGridStyle(gap).rowGap, harness.getGridStyle(gap).columnGap], [35, 35]);
  } finally {
    harness.dispose();
  }
});

test('R2 P2-5 malformed object-position calc does not override valid lower-priority values', () => {
  for (const bad of ['calc(bogus)', 'calc(bogus) 20px', 'calc(1px +) 20px', 'min(bogus)']) {
    assert.equal(parseObjectPosition(bad), null, `expected null for ${bad}`);
  }
  assert.equal(parseObjectPosition('calc(50% - 20px) center'), 'calc(50% - 20px) center');
  assert.equal(parseObjectPosition('20px calc(100% - 4px)'), '20px calc(100% - 4px)');
  assert.deepEqual(parseFilterList('hue-rotate(0e0)'), [{ type: 'hue-rotate', value: 0 }]);

  const harness = createKernelTestHarness([{ selector: '.x', declarations: { objectPosition: 'left top' } }]);
  try {
    const bad = el('div', { className: 'x', style: { objectPosition: 'calc(bogus) 20px' } });
    const bad2 = el('div', { className: 'x', style: { objectPosition: 'min(bogus)' } });
    harness.resolveTree(doc([bad, bad2]), { viewport: VP });
    assert.equal(harness.getComputedBox(bad).objectPosition, 'left top');
    assert.equal(harness.getComputedBox(bad2).objectPosition, 'left top');
  } finally {
    harness.dispose();
  }
});

test(
  'R2 P2-5 dimensionless calc object-position fails closed (kernel gap: calc result dimension not validated)',
  () => {
    assert.equal(parseObjectPosition('calc(2 * 3) center'), null, 'a <number> calc result is not a valid object-position axis');
  },
);

test(
  'R2 P2-5 kernel keeps calc object-position strings (kernel gap: calc object-position not representable)',
  () => {
    const harness = createKernelTestHarness([{ selector: '.x', declarations: { objectPosition: 'left top' } }]);
    try {
      const good = el('div', { className: 'x', style: { objectPosition: 'calc(50% - 20px) center' } });
      harness.resolveTree(good, { viewport: VP });
      assert.equal(harness.getComputedBox(good).objectPosition, 'calc(50% - 20px) center');
    } finally {
      harness.dispose();
    }
  },
);

test('R3 P2-1 gap shorthand calc resolves em against own font-size and vw against viewport', () => {
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { fontSize: '10px' } },
    { selector: '.g', declarations: { display: 'grid', gridTemplateColumns: '1fr', gap: '8px' } },
  ]);
  try {
    const emGap = el('div', { className: 'g', style: { fontSize: '40px', gap: 'calc(1em - 20px)' } });
    const emGridGap = el('div', { className: 'g', style: { fontSize: '40px', gridGap: 'calc(1em - 20px)' } });
    const vwGap = el('div', { className: 'g', style: { gap: 'calc(10vw - 20px)' } });
    const parent = el('div', { className: 'p', children: [emGap, emGridGap, vwGap] });
    const res = harness.resolveTree(parent, { viewport: { width: 1440, height: 900 } });

    assert.deepEqual([harness.getGridStyle(emGap).rowGap, harness.getGridStyle(emGap).columnGap], [20, 20]);
    assert.deepEqual([harness.getGridStyle(emGridGap).rowGap, harness.getGridStyle(emGridGap).columnGap], [20, 20]);
    assert.deepEqual([harness.getGridStyle(vwGap).rowGap, harness.getGridStyle(vwGap).columnGap], [124, 124]);
    assert.equal(readV2F32(res.stylesV2.get(emGap), STYLE_V2_WORD.ROW_GAP_VALUE), 20);
    assert.equal(readV2F32(res.stylesV2.get(emGap), STYLE_V2_WORD.COLUMN_GAP_VALUE), 20);
    assert.equal(readV2F32(res.stylesV2.get(vwGap), STYLE_V2_WORD.ROW_GAP_VALUE), 124);
  } finally {
    harness.dispose();
  }
});

test('R3 P2-1 negative gap and axis-mismatched row-gap calc do not override or write negative slots', () => {
  const harness = createKernelTestHarness([
    { selector: '.p', declarations: { fontSize: '10px' } },
    { selector: '.g', declarations: { display: 'grid', gridTemplateColumns: '1fr', gap: '8px' } },
    { selector: '.row', declarations: { display: 'grid', gridTemplateColumns: '1fr', gap: '8px 9px' } },
  ]);
  try {
    const negGap = el('div', { className: 'g', style: { fontSize: '10px', gap: 'calc(1em - 15px)' } });
    const negRow = el('div', { className: 'g', style: { rowGap: 'calc(50% - 500px)' } });
    const posRow = el('div', { className: 'g', style: { rowGap: 'calc(60% - 500px)' } });
    const negCol = el('div', { className: 'row', style: { columnGap: 'calc(60% - 900px)' } });
    const parent = el('div', { className: 'p', children: [negGap, negRow, posRow, negCol] });
    const res = harness.resolveTree(parent, { viewport: { width: 1440, height: 900 } });

    assert.deepEqual([harness.getGridStyle(negGap).rowGap, harness.getGridStyle(negGap).columnGap], [8, 8]);
    assert.deepEqual([harness.getGridStyle(negRow).rowGap, harness.getGridStyle(negRow).columnGap], [8, 8]);
    assert.equal(harness.getGridStyle(posRow).rowGap, 40);
    assert.equal(harness.getGridStyle(posRow).columnGap, 8);
    assert.deepEqual([harness.getGridStyle(negCol).rowGap, harness.getGridStyle(negCol).columnGap], [8, 9]);
    assert.equal(readV2F32(res.stylesV2.get(negGap), STYLE_V2_WORD.ROW_GAP_VALUE), 8);
    assert.equal(readV2F32(res.stylesV2.get(negGap), STYLE_V2_WORD.COLUMN_GAP_VALUE), 8);
    assert.equal(readV2F32(res.stylesV2.get(negRow), STYLE_V2_WORD.ROW_GAP_VALUE), 8);
    assert.equal(readV2F32(res.stylesV2.get(posRow), STYLE_V2_WORD.ROW_GAP_VALUE), 40);
    assert.equal(readV2F32(res.stylesV2.get(negCol), STYLE_V2_WORD.COLUMN_GAP_VALUE), 9);
  } finally {
    harness.dispose();
  }
});
