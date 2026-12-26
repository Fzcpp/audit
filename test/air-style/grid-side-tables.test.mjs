import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import {
  expandShorthand,
  isShorthand,
  normalizeGridLine,
  parseAlignmentKeyword,
  parseGridAutoFlow,
  parseGridTrackList,
  shorthandLonghands,
} from '../../src/air-style/values.mjs';
import { DIRTY } from '../../src/air-contracts/vnode-contract.mjs';
import { append, doc, el, removeChild, textNode } from './helpers.mjs';

const VP = { width: 1000, height: 800 };

function gridDefaults(overrides = {}) {
  return {
    templateColumns: [],
    templateRows: [],
    autoRows: [{ type: 'auto' }],
    autoColumns: [{ type: 'auto' }],
    autoFlow: 'row',
    columnGap: 0,
    rowGap: 0,
    justifyItems: 'normal',
    alignItems: 'normal',
    alignSelf: 'auto',
    justifySelf: 'auto',
    columnStart: 'auto',
    columnEnd: 'auto',
    rowStart: 'auto',
    rowEnd: 'auto',
    ...overrides,
  };
}

function px(value) {
  return { type: 'length', unit: 'px', value };
}

test('parseGridTrackList parses lengths, fr, auto and content keywords', () => {
  assert.deepEqual(
    parseGridTrackList('120px 1.5fr 20% auto min-content max-content 0'),
    [
      px(120),
      { type: 'fr', value: 1.5 },
      { type: 'length', unit: '%', value: 20 },
      { type: 'auto' },
      { type: 'min-content' },
      { type: 'max-content' },
      px(0),
    ],
  );
  assert.deepEqual(parseGridTrackList('  none  '), []);
  assert.deepEqual(parseGridTrackList('calc(100% - 20px) 1fr'), [
    { type: 'length', unit: 'calc', value: 0, expression: 'calc(100% - 20px)' },
    { type: 'fr', value: 1 },
  ]);
});

test('parseGridTrackList expands repeat, minmax, fit-content and line names', () => {
  assert.deepEqual(parseGridTrackList('repeat(3, 1fr)'), [
    { type: 'repeat', count: 3, tracks: [{ type: 'fr', value: 1 }] },
  ]);
  assert.deepEqual(parseGridTrackList('repeat(auto-fill, minmax(120px, 1fr))'), [
    {
      type: 'repeat',
      count: 'auto-fill',
      tracks: [{
        type: 'minmax',
        min: px(120),
        max: { type: 'fr', value: 1 },
      }],
    },
  ]);
  assert.deepEqual(parseGridTrackList('repeat(auto-fit, 100px minmax(min-content, 120px))'), [
    {
      type: 'repeat',
      count: 'auto-fit',
      tracks: [
        px(100),
        { type: 'minmax', min: { type: 'min-content' }, max: px(120) },
      ],
    },
  ]);
  assert.deepEqual(parseGridTrackList('fit-content(20%)'), [
    { type: 'fit-content', value: { type: 'length', unit: '%', value: 20 } },
  ]);
  assert.deepEqual(parseGridTrackList('[main-start] 1fr [main-end]'), [
    { type: 'line-names', names: ['main-start'] },
    { type: 'fr', value: 1 },
    { type: 'line-names', names: ['main-end'] },
  ]);
  assert.deepEqual(parseGridTrackList('repeat(2, [a] 1fr)'), [
    {
      type: 'repeat',
      count: 2,
      tracks: [{ type: 'line-names', names: ['a'] }, { type: 'fr', value: 1 }],
    },
  ]);
});

test('parseGridTrackList rejects malformed and unsupported track lists', () => {
  const invalid = [
    '',
    'none 1fr',
    '-10px',
    'repeat(0, 1fr)',
    'repeat(1.5, 1fr)',
    'repeat(-1, 1fr)',
    'repeat(2, 1fr',
    'repeat(2, repeat(2, 1fr))',
    'minmax(1fr, 100px)',
    'minmax(100px)',
    'minmax(100px, 50px, 1fr)',
    'fit-content(10px 20px)',
    'subgrid',
    '1fr / 2fr',
    '100px, 1fr',
    'unknown',
    '[a]',
    '[unclosed 1fr',
    '1fr]',
  ];
  for (const value of invalid) {
    assert.equal(parseGridTrackList(value), null, `expected null for ${JSON.stringify(value)}`);
  }
  assert.equal(parseGridTrackList(null), null);
  assert.equal(parseGridTrackList(42), null);
});

test('normalizeGridLine, parseGridAutoFlow and parseAlignmentKeyword validate keywords', () => {
  assert.equal(normalizeGridLine('auto'), 'auto');
  assert.equal(normalizeGridLine('2'), '2');
  assert.equal(normalizeGridLine('+03'), '3');
  assert.equal(normalizeGridLine('-1'), '-1');
  assert.equal(normalizeGridLine('span 2'), 'span 2');
  assert.equal(normalizeGridLine('2 span'), 'span 2');
  assert.equal(normalizeGridLine('header'), 'header');
  assert.equal(normalizeGridLine('header 2'), 'header 2');
  assert.equal(normalizeGridLine('2 header'), 'header 2');
  assert.equal(normalizeGridLine('span 2 header'), 'span 2 header');
  for (const bad of ['0', '-0', 'span', 'span 0', 'span -1', 'span span', 'auto 2', 'header 2 extra', 'inherit', 'initial', '', 'none']) {
    assert.equal(normalizeGridLine(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  assert.equal(parseGridAutoFlow('row'), 'row');
  assert.equal(parseGridAutoFlow('COLUMN'), 'column');
  assert.equal(parseGridAutoFlow('dense'), 'row dense');
  assert.equal(parseGridAutoFlow('dense column'), 'column dense');
  assert.equal(parseGridAutoFlow('row dense'), 'row dense');
  for (const bad of ['', 'row column', 'dense dense', 'diagonal', 'row dense extra']) {
    assert.equal(parseGridAutoFlow(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }

  assert.equal(parseAlignmentKeyword('align-items', 'CENTER'), 'center');
  assert.equal(parseAlignmentKeyword('align-items', 'first   baseline'), 'first baseline');
  assert.equal(parseAlignmentKeyword('justify-items', 'left'), 'left');
  assert.equal(parseAlignmentKeyword('align-self', 'auto'), 'auto');
  assert.equal(parseAlignmentKeyword('justify-self', 'right'), 'right');
  assert.equal(parseAlignmentKeyword('align-items', 'left'), null);
  assert.equal(parseAlignmentKeyword('align-items', 'bogus'), null);
  assert.equal(parseAlignmentKeyword('display', 'center'), null);
});

test('grid shorthands expand place-items, place-self, grid lines, grid-template and grid-gap', () => {
  for (const prop of ['place-items', 'place-self', 'grid-column', 'grid-row', 'grid-area', 'grid-template', 'grid-gap']) {
    assert.equal(isShorthand(prop), true, `${prop} should be a shorthand`);
  }
  assert.deepEqual(shorthandLonghands('place-items'), ['align-items', 'justify-items']);
  assert.deepEqual(shorthandLonghands('place-self'), ['align-self', 'justify-self']);
  assert.deepEqual(shorthandLonghands('grid-column'), ['grid-column-start', 'grid-column-end']);
  assert.deepEqual(shorthandLonghands('grid-area'), ['grid-row-start', 'grid-column-start', 'grid-row-end', 'grid-column-end']);
  assert.deepEqual(shorthandLonghands('grid-template'), ['grid-template-rows', 'grid-template-columns']);

  assert.deepEqual(expandShorthand('place-items', 'center start'), { 'align-items': 'center', 'justify-items': 'start' });
  assert.deepEqual(expandShorthand('place-items', 'first baseline'), { 'align-items': 'first baseline', 'justify-items': 'first baseline' });
  assert.deepEqual(expandShorthand('place-self', 'end center'), { 'align-self': 'end', 'justify-self': 'center' });
  assert.deepEqual(expandShorthand('place-self', 'auto'), { 'align-self': 'auto', 'justify-self': 'auto' });
  assert.equal(expandShorthand('place-items', 'left center'), null);
  assert.equal(expandShorthand('place-self', 'center banana'), null);
  assert.equal(expandShorthand('place-self', 'center end extra'), null);

  assert.deepEqual(expandShorthand('grid-column', '1 / -1'), { 'grid-column-start': '1', 'grid-column-end': '-1' });
  assert.deepEqual(expandShorthand('grid-column', 'span 2'), { 'grid-column-start': 'span 2', 'grid-column-end': 'auto' });
  assert.deepEqual(expandShorthand('grid-row', 'header'), { 'grid-row-start': 'header', 'grid-row-end': 'header' });
  assert.equal(expandShorthand('grid-row', '/ 3'), null);
  assert.deepEqual(expandShorthand('grid-area', '1 / 2 / 3 / 4'), {
    'grid-row-start': '1',
    'grid-column-start': '2',
    'grid-row-end': '3',
    'grid-column-end': '4',
  });
  assert.deepEqual(expandShorthand('grid-area', 'header'), {
    'grid-row-start': 'header',
    'grid-column-start': 'header',
    'grid-row-end': 'header',
    'grid-column-end': 'header',
  });
  assert.deepEqual(expandShorthand('grid-template', '80px 1fr / repeat(2, 120px)'), {
    'grid-template-rows': '80px 1fr',
    'grid-template-columns': 'repeat(2, 120px)',
  });
  assert.deepEqual(expandShorthand('grid-template', 'none'), {
    'grid-template-rows': 'none',
    'grid-template-columns': 'none',
  });
  assert.equal(expandShorthand('grid-template', '"head" 1fr / 1fr'), null);
  assert.equal(expandShorthand('grid-template', '80px'), null);
  assert.deepEqual(expandShorthand('grid-gap', '8px 12px'), { 'row-gap': '8px', 'column-gap': '12px' });
});

test('getGridStyle returns null before resolution, for plain nodes and text nodes', () => {
  const r = new StyleResolver();
  const plain = el('div');
  assert.equal(r.getGridStyle(plain), null);
  assert.equal(r.getGridStyle(null), null);
  r.setRules([]);
  r.resolveTree(plain, { viewport: VP });
  assert.equal(r.getGridStyle(plain), null);
  assert.equal(r.getGridStyle(textNode('hi')), null);
  r.invalidateAll();
  assert.equal(r.getGridStyle(plain), null);
});

test('getGridStyle returns documented defaults for display grid and inline-grid containers', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.g', declarations: { display: 'grid' } },
    { selector: '.ig', declarations: { display: 'inline-grid' } },
    { selector: '.f', declarations: { display: 'flex', gap: '4px' } },
  ]);
  const g = el('div', { className: 'g' });
  const ig = el('span', { className: 'ig' });
  const f = el('div', { className: 'f' });
  r.resolveTree(doc([g, ig, f]), { viewport: VP });
  assert.deepEqual(r.getGridStyle(g), gridDefaults());
  assert.deepEqual(r.getGridStyle(ig), gridDefaults());
  assert.equal(r.getGridStyle(f), null);
});

test('getGridStyle parses template tracks, auto tracks, flow and gaps', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.g',
    declarations: {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
      gridTemplateRows: 'auto 80px',
      gridAutoRows: 'minmax(40px, auto)',
      gridAutoColumns: '60px',
      gridAutoFlow: 'dense column',
      columnGap: '1rem',
      rowGap: '12px',
    },
  }]);
  const g = el('div', { className: 'g' });
  r.resolveTree(g, { viewport: VP });
  assert.deepEqual(r.getGridStyle(g), gridDefaults({
    templateColumns: [{
      type: 'repeat',
      count: 'auto-fit',
      tracks: [{ type: 'minmax', min: px(140), max: { type: 'fr', value: 1 } }],
    }],
    templateRows: [{ type: 'auto' }, px(80)],
    autoRows: [{ type: 'minmax', min: px(40), max: { type: 'auto' } }],
    autoColumns: [px(60)],
    autoFlow: 'column dense',
    columnGap: 16,
    rowGap: 12,
  }));
});

test('grid side table honors cascade specificity, order, inline priority and !important', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { display: 'grid', gridTemplateColumns: '1fr 1fr', alignItems: 'start' } },
    { selector: 'div.x', declarations: { gridTemplateColumns: '100px 1fr' } },
    { selector: '.x', declarations: { alignItems: 'end !important' } },
    { selector: '.o', declarations: { display: 'grid', gridAutoFlow: 'column' }, order: 1 },
    { selector: '.o', declarations: { gridAutoFlow: 'row' }, order: 5 },
  ]);
  const n1 = el('div', { className: 'x' });
  const n2 = el('div', { className: 'x', style: { gridTemplateColumns: 'repeat(2, 1fr)', alignItems: 'center' } });
  const n3 = el('div', { className: 'x', style: { alignItems: 'center !important' } });
  const o = el('div', { className: 'o' });
  r.resolveTree(doc([n1, n2, n3, o]), { viewport: VP });

  const s1 = r.getGridStyle(n1);
  assert.deepEqual(s1.templateColumns, [px(100), { type: 'fr', value: 1 }]);
  assert.equal(s1.alignItems, 'end');

  const s2 = r.getGridStyle(n2);
  assert.deepEqual(s2.templateColumns, [{
    type: 'repeat',
    count: 2,
    tracks: [{ type: 'fr', value: 1 }],
  }]);
  assert.equal(s2.alignItems, 'end');

  const s3 = r.getGridStyle(n3);
  assert.deepEqual(s3.templateColumns, [px(100), { type: 'fr', value: 1 }]);
  assert.equal(s3.alignItems, 'center');

  assert.equal(r.getGridStyle(o).autoFlow, 'row');
});

test('place-items and place-self shorthands feed grid alignment with longhand overrides', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { display: 'grid', placeItems: 'center start', placeSelf: 'end center' } },
    { selector: '.b', declarations: { display: 'grid', placeSelf: 'stretch start', justifySelf: 'left' } },
    { selector: '.c', declarations: { display: 'grid', alignItems: 'center', placeItems: 'start end' } },
    { selector: '.d', declarations: { display: 'grid', placeItems: 'start end', alignItems: 'center' } },
    { selector: '.e', declarations: { display: 'grid', placeItems: 'first baseline' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  const e = el('div', { className: 'e' });
  r.resolveTree(doc([a, b, c, d, e]), { viewport: VP });

  assert.deepEqual(
    [r.getGridStyle(a).alignItems, r.getGridStyle(a).justifyItems, r.getGridStyle(a).alignSelf, r.getGridStyle(a).justifySelf],
    ['center', 'start', 'end', 'center'],
  );
  assert.deepEqual([r.getGridStyle(b).alignSelf, r.getGridStyle(b).justifySelf], ['stretch', 'left']);
  assert.deepEqual([r.getGridStyle(c).alignItems, r.getGridStyle(c).justifyItems], ['start', 'end']);
  assert.deepEqual([r.getGridStyle(d).alignItems, r.getGridStyle(d).justifyItems], ['center', 'end']);
  assert.deepEqual([r.getGridStyle(e).alignItems, r.getGridStyle(e).justifyItems], ['first baseline', 'first baseline']);
});

test('gap and grid-gap shorthands resolve row and column gaps to pixels', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { display: 'grid', gap: '8px 12px' } },
    { selector: '.b', declarations: { display: 'grid', gap: '1em' } },
    { selector: '.c', declarations: { display: 'grid', gridGap: '10px 20%' } },
    { selector: '.d', declarations: { display: 'grid', gap: 'normal' } },
    { selector: '.e', declarations: { display: 'grid', gap: '-4px' } },
    { selector: '.f', declarations: { display: 'grid', columnGap: '2rem', rowGap: 'calc(4px + 6px)' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  const e = el('div', { className: 'e' });
  const f = el('div', { className: 'f' });
  r.resolveTree(doc([a, b, c, d, e, f]), { viewport: VP });

  assert.deepEqual([r.getGridStyle(a).rowGap, r.getGridStyle(a).columnGap], [8, 12]);
  assert.deepEqual([r.getGridStyle(b).rowGap, r.getGridStyle(b).columnGap], [16, 16]);
  assert.deepEqual([r.getGridStyle(c).rowGap, r.getGridStyle(c).columnGap], [10, 200]);
  assert.deepEqual([r.getGridStyle(d).rowGap, r.getGridStyle(d).columnGap], [0, 0]);
  assert.deepEqual([r.getGridStyle(e).rowGap, r.getGridStyle(e).columnGap], [0, 0]);
  assert.deepEqual([r.getGridStyle(f).rowGap, r.getGridStyle(f).columnGap], [10, 32]);
});

test('grid-column, grid-row and grid-area shorthands populate line fields', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { gridColumn: '1 / -1', gridRow: 'span 2 / 4' } },
    { selector: '.b', declarations: { gridArea: '1 / 2 / 3 / 4' } },
    { selector: '.c', declarations: { gridColumn: 'header' } },
    { selector: '.d', declarations: { gridColumn: '2' } },
    { selector: '.e', declarations: { gridArea: 'main' } },
    { selector: '.f', declarations: { gridColumn: '1 / -1', gridColumnStart: '3' } },
    { selector: '.g', declarations: { gridRow: '2 span header / auto' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  const e = el('div', { className: 'e' });
  const f = el('div', { className: 'f' });
  const g = el('div', { className: 'g' });
  r.resolveTree(doc([a, b, c, d, e, f, g]), { viewport: VP });

  const sa = r.getGridStyle(a);
  assert.deepEqual([sa.columnStart, sa.columnEnd, sa.rowStart, sa.rowEnd], ['1', '-1', 'span 2', '4']);
  assert.deepEqual(sa.templateColumns, []);
  assert.equal(sa.autoFlow, 'row');

  const sb = r.getGridStyle(b);
  assert.deepEqual([sb.rowStart, sb.columnStart, sb.rowEnd, sb.columnEnd], ['1', '2', '3', '4']);
  assert.deepEqual([r.getGridStyle(c).columnStart, r.getGridStyle(c).columnEnd], ['header', 'header']);
  assert.deepEqual([r.getGridStyle(d).columnStart, r.getGridStyle(d).columnEnd], ['2', 'auto']);
  assert.deepEqual(
    [r.getGridStyle(e).rowStart, r.getGridStyle(e).columnStart, r.getGridStyle(e).rowEnd, r.getGridStyle(e).columnEnd],
    ['main', 'main', 'main', 'main'],
  );
  assert.deepEqual([r.getGridStyle(f).columnStart, r.getGridStyle(f).columnEnd], ['3', '-1']);
  assert.deepEqual([r.getGridStyle(g).rowStart, r.getGridStyle(g).rowEnd], ['span 2 header', 'auto']);
});

test('grid-template shorthand sets rows and columns and can be overridden', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { display: 'grid', gridTemplate: '80px 1fr / repeat(2, 120px)' } },
    { selector: '.b', declarations: { display: 'grid', gridTemplate: 'none' } },
    { selector: '.c', declarations: { display: 'grid', gridTemplate: '80px' } },
    { selector: '.d', declarations: { display: 'grid', gridTemplateColumns: '1fr', gridTemplate: '80px / 1fr 2fr' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd' });
  r.resolveTree(doc([a, b, c, d]), { viewport: VP });

  assert.deepEqual(r.getGridStyle(a).templateRows, [px(80), { type: 'fr', value: 1 }]);
  assert.deepEqual(r.getGridStyle(a).templateColumns, [{
    type: 'repeat',
    count: 2,
    tracks: [px(120)],
  }]);
  assert.deepEqual(r.getGridStyle(b).templateRows, []);
  assert.deepEqual(r.getGridStyle(b).templateColumns, []);
  assert.deepEqual(r.getGridStyle(c).templateRows, []);
  assert.deepEqual(r.getGridStyle(c).templateColumns, []);
  assert.deepEqual(r.getGridStyle(d).templateRows, [px(80)]);
  assert.deepEqual(r.getGridStyle(d).templateColumns, [{ type: 'fr', value: 1 }, { type: 'fr', value: 2 }]);
});

test('explicit inherit copies grid declarations from the parent without auto-inheriting', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { display: 'grid', alignItems: 'center', gridTemplateColumns: 'repeat(2, 1fr)', gridAutoFlow: 'column' } },
    { selector: '.c', declarations: { alignItems: 'inherit', gridAutoFlow: 'inherit' } },
    { selector: '.d', declarations: { gridTemplateColumns: 'inherit' } },
  ]);
  const c = el('span', { className: 'c' });
  const g = el('em');
  append(c, g);
  const d = el('span', { className: 'd' });
  const p = el('div', { className: 'p', children: [c, d] });
  r.resolveTree(p, { viewport: VP });

  const cs = r.getGridStyle(c);
  assert.equal(cs.alignItems, 'center');
  assert.equal(cs.autoFlow, 'column');
  assert.deepEqual(cs.templateColumns, []);
  assert.equal(r.getGridStyle(g), null);

  const ds = r.getGridStyle(d);
  assert.deepEqual(ds.templateColumns, [{
    type: 'repeat',
    count: 2,
    tracks: [{ type: 'fr', value: 1 }],
  }]);
  assert.equal(ds.alignItems, 'normal');
  assert.equal(ds.autoFlow, 'row');
});

test('initial and unset reset grid values to defaults and skip inheritance', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { display: 'grid', placeItems: 'center end', gridColumn: '1 / -1', gap: '10px' } },
    { selector: '.c', declarations: { display: 'grid', placeItems: 'initial', gap: 'unset', gridColumn: 'unset' } },
    { selector: '.b', declarations: { display: 'grid', alignItems: 'inherit', alignSelf: 'inherit' } },
  ]);
  const c = el('span', { className: 'c' });
  const b = el('span', { className: 'b' });
  const p = el('div', { className: 'p', children: [c, b] });
  r.resolveTree(p, { viewport: VP });

  const ps = r.getGridStyle(p);
  assert.equal(ps.alignItems, 'center');
  assert.equal(ps.justifyItems, 'end');
  assert.deepEqual([ps.columnStart, ps.columnEnd], ['1', '-1']);
  assert.deepEqual([ps.rowGap, ps.columnGap], [10, 10]);

  assert.deepEqual(r.getGridStyle(c), gridDefaults());
  const bs = r.getGridStyle(b);
  assert.equal(bs.alignItems, 'center');
  assert.equal(bs.alignSelf, 'auto');
});

test('invalid grid values fall back to documented defaults', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.bad',
    declarations: {
      display: 'grid',
      gridTemplateColumns: 'repeat(0, 1fr)',
      gridTemplateRows: '-10px',
      gridAutoRows: 'subgrid',
      gridAutoFlow: 'diagonal',
      alignItems: 'bogus',
      justifyItems: 'leftish',
      alignSelf: '0',
      justifySelf: 'start end',
      gap: '-5px',
      gridColumn: '0 / nope',
      gridRow: 'span 0',
    },
  }]);
  const node = el('div', { className: 'bad' });
  r.resolveTree(node, { viewport: VP });
  assert.deepEqual(r.getGridStyle(node), gridDefaults());
});

test('grid side table follows resolveNode, invalidateAll, resolveDirty and node removal', () => {
  const r = new StyleResolver();
  r.setRules([{ selector: '.d', declarations: { display: 'grid', gridAutoFlow: 'column' } }]);
  const node = el('div', { className: 'd' });
  assert.equal(r.getGridStyle(node), null);
  r.resolveNode(node, { viewport: VP });
  const first = r.getGridStyle(node);
  assert.equal(first.autoFlow, 'column');
  assert.equal(r.getGridStyle(node), first);

  node.style = { gridAutoFlow: 'row dense' };
  r.resolveDirty([{ node, mask: DIRTY.STYLE }], { viewport: VP });
  const second = r.getGridStyle(node);
  assert.equal(second.autoFlow, 'row dense');
  assert.notEqual(second, first);

  r.invalidateAll();
  assert.equal(r.getGridStyle(node), null);
  r.resolveTree(node, { viewport: VP });
  assert.equal(r.getGridStyle(node).autoFlow, 'row dense');

  const parent = el('div');
  const child = el('span', { className: 'd' });
  append(parent, child);
  r.resolveTree(parent, { viewport: VP });
  assert.equal(r.getGridStyle(child).autoFlow, 'column');
  removeChild(parent, child);
  r.resolveTree(parent, { viewport: VP });
  assert.equal(r.getGridStyle(child), null);
});

test('grid side table supports resolved pseudo-elements via the optional pseudoElement argument', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.q::before',
    declarations: { content: '""', display: 'grid', gridTemplateColumns: '1fr 2fr' },
  }]);
  const q = el('div', { className: 'q' });
  r.resolveTree(q, { viewport: VP });
  assert.equal(r.getGridStyle(q), null);
  assert.equal(r.getGridStyle(q, '::before'), null);
  assert.ok(r.resolvePseudo(q, '::before', { viewport: VP }));
  const ps = r.getGridStyle(q, '::before');
  assert.deepEqual(ps.templateColumns, [{ type: 'fr', value: 1 }, { type: 'fr', value: 2 }]);
  assert.equal(r.getGridStyle(q, '::after'), null);
  assert.equal(r.getGridStyle(q, '!!'), null);
  assert.equal(r.getGridStyle(q), null);
});
