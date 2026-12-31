import test from 'node:test';
import assert from 'node:assert/strict';

import { StyleResolver } from '../../src/air-style/resolver.mjs';
import { STYLE_V2_WORD } from '../../src/air-contracts/style-record-v2.mjs';
import { readV2F32 } from '../../src/air-runtime/style-record-v2-normalize.mjs';
const readRowF32 = (row, word) => readV2F32(row, word);
import {
  expandShorthand,
  parseClipPath,
  parseFilterList,
  parseGridTrackList,
  parseObjectPosition,
} from '../../src/air-style/values.mjs';
import { doc, el } from './helpers.mjs';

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

test('P2-2 resolver applies multi-token place-items and place-self values', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { display: 'grid', placeItems: 'last baseline center' } },
    { selector: '.b', declarations: { display: 'grid', placeSelf: 'auto last baseline' } },
    { selector: '.c', declarations: { display: 'grid', placeItems: 'first baseline last baseline' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  r.resolveTree(doc([a, b, c]), { viewport: VP });

  assert.deepEqual([r.getGridStyle(a).alignItems, r.getGridStyle(a).justifyItems], ['last baseline', 'center']);
  assert.deepEqual([r.getGridStyle(b).alignSelf, r.getGridStyle(b).justifySelf], ['auto', 'last baseline']);
  assert.deepEqual([r.getGridStyle(c).alignItems, r.getGridStyle(c).justifyItems], ['first baseline', 'last baseline']);
});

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
    'inset(calc(2 * 3))',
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
  assert.deepEqual(parseFilterList('brightness(1e1%)'), [{ type: 'brightness', value: 0.1 }]);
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

test('P2-6 resolver rejects none, repeat and line names on grid-auto tracks', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.a', declarations: { display: 'grid', gridAutoRows: 'none', gridAutoColumns: 'repeat(3, 1fr)' } },
    { selector: '.b', declarations: { display: 'grid', gridAutoRows: '[a] 1fr', gridAutoColumns: '1px [a] 1px' } },
    { selector: '.c', declarations: { display: 'grid', gridAutoRows: 'minmax(40px, auto)', gridAutoColumns: '60px' } },
    { selector: '.d', declarations: { display: 'grid', gridAutoRows: '30px' } },
  ]);
  const a = el('div', { className: 'a' });
  const b = el('div', { className: 'b' });
  const c = el('div', { className: 'c' });
  const d = el('div', { className: 'd', style: { gridAutoRows: 'repeat(3, 1fr)' } });
  r.resolveTree(doc([a, b, c, d]), { viewport: VP });

  assert.deepEqual(r.getGridStyle(a).autoRows, [{ type: 'auto' }]);
  assert.deepEqual(r.getGridStyle(a).autoColumns, [{ type: 'auto' }]);
  assert.deepEqual(r.getGridStyle(b).autoRows, [{ type: 'auto' }]);
  assert.deepEqual(r.getGridStyle(b).autoColumns, [{ type: 'auto' }]);
  assert.deepEqual(r.getGridStyle(c).autoRows, [{ type: 'minmax', min: px(40), max: { type: 'auto' } }]);
  assert.deepEqual(r.getGridStyle(c).autoColumns, [px(60)]);
  assert.deepEqual(r.getGridStyle(d).autoRows, [px(30)]);
});

test('P2-1 invalid inline grid longhands do not erase valid stylesheet values', () => {
  const r = new StyleResolver();
  r.setRules([{
    selector: '.x',
    declarations: {
      display: 'grid',
      gridTemplateColumns: '1fr 2fr',
      gridTemplateRows: '10px',
      gridAutoFlow: 'column',
      alignItems: 'center',
    },
  }]);
  const cols = el('div', { className: 'x', style: { gridTemplateColumns: 'bogus' } });
  const rows = el('div', { className: 'x', style: { gridTemplateRows: 'subgrid' } });
  const flow = el('div', { className: 'x', style: { gridAutoFlow: 'diagonal' } });
  const align = el('div', { className: 'x', style: { alignItems: 'bogus' } });
  r.resolveTree(doc([cols, rows, flow, align]), { viewport: VP });

  assert.deepEqual(r.getGridStyle(cols).templateColumns, [{ type: 'fr', value: 1 }, { type: 'fr', value: 2 }]);
  assert.deepEqual(r.getGridStyle(rows).templateRows, [px(10)]);
  assert.equal(r.getGridStyle(flow).autoFlow, 'column');
  assert.equal(r.getGridStyle(align).alignItems, 'center');
});

test('P2-1 invalid higher-specificity, later-order and important grid values are ignored', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.spec', declarations: { display: 'grid', gridTemplateColumns: '1fr' } },
    { selector: '#spec-id', declarations: { gridTemplateColumns: 'bogus' } },
    { selector: '.ord', declarations: { display: 'grid', gridTemplateColumns: '2fr' }, order: 1 },
    { selector: '.ord', declarations: { gridTemplateColumns: 'bogus' }, order: 5 },
    { selector: '.imp', declarations: { display: 'grid', gridTemplateColumns: '3fr' } },
    { selector: '.imp', declarations: { gridTemplateColumns: 'bogus !important' } },
  ]);
  const spec = el('div', { className: 'spec', id: 'spec-id' });
  const ord = el('div', { className: 'ord' });
  const imp = el('div', { className: 'imp' });
  r.resolveTree(doc([spec, ord, imp]), { viewport: VP });

  assert.deepEqual(r.getGridStyle(spec).templateColumns, [{ type: 'fr', value: 1 }]);
  assert.deepEqual(r.getGridStyle(ord).templateColumns, [{ type: 'fr', value: 2 }]);
  assert.deepEqual(r.getGridStyle(imp).templateColumns, [{ type: 'fr', value: 3 }]);
});

test('P2-1 invalid grid shorthands do not erase valid longhands or null the side record', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.s', declarations: { display: 'grid', gridColumn: '2', placeItems: 'center', gridTemplateColumns: '1fr' } },
    { selector: '.t', declarations: { display: 'grid', alignItems: 'end', gridTemplateColumns: '3fr' } },
    { selector: '.only', declarations: { gridColumn: '0' } },
  ]);
  const col = el('div', { className: 's', style: { gridColumn: '0' } });
  const place = el('div', { className: 's', style: { placeItems: 'bogus start' } });
  const tpl = el('div', { className: 's', style: { gridTemplate: 'bogus' } });
  const longFromShort = el('div', { className: 't', style: { placeItems: 'bogus start' } });
  const tplLong = el('div', { className: 't', style: { gridTemplate: 'bogus / 2fr' } });
  const only = el('div', { className: 'only' });
  r.resolveTree(doc([col, place, tpl, longFromShort, tplLong, only]), { viewport: VP });

  const colStyle = r.getGridStyle(col);
  assert.ok(colStyle);
  assert.equal(colStyle.columnStart, '2');
  assert.equal(colStyle.columnEnd, 'auto');
  assert.deepEqual([r.getGridStyle(place).alignItems, r.getGridStyle(place).justifyItems], ['center', 'center']);
  assert.deepEqual(r.getGridStyle(tpl).templateColumns, [{ type: 'fr', value: 1 }]);
  assert.equal(r.getGridStyle(longFromShort).alignItems, 'end');
  assert.deepEqual(r.getGridStyle(tplLong).templateColumns, [{ type: 'fr', value: 3 }]);
  assert.ok(r.getGridStyle(only));
  assert.equal(r.getGridStyle(only).columnStart, 'auto');
});

test('P2-1 invalid gap longhands and shorthands fall back to valid lower values', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.g', declarations: { display: 'grid', gap: '8px 12px' } },
    { selector: '.h', declarations: { display: 'grid', rowGap: '7px' } },
  ]);
  const gapLong = el('div', { className: 'g', style: { rowGap: 'bogus' } });
  const gapShort = el('div', { className: 'g', style: { gap: 'bogus' } });
  const longShort = el('div', { className: 'h', style: { gap: 'bogus' } });
  r.resolveTree(doc([gapLong, gapShort, longShort]), { viewport: VP });

  assert.deepEqual([r.getGridStyle(gapLong).rowGap, r.getGridStyle(gapLong).columnGap], [8, 12]);
  assert.deepEqual([r.getGridStyle(gapShort).rowGap, r.getGridStyle(gapShort).columnGap], [8, 12]);
  assert.deepEqual([r.getGridStyle(longShort).rowGap, r.getGridStyle(longShort).columnGap], [7, 0]);
});

test('P2-1 invalid inline box-extras values do not erase valid stylesheet values', () => {
  const r = new StyleResolver();
  const polygon = 'polygon(0 0, 50% 0, 0 50%)';
  r.setRules([{
    selector: '.x',
    declarations: {
      objectFit: 'cover',
      objectPosition: 'left top',
      clipPath: polygon,
      filter: 'blur(4px)',
      backdropFilter: 'blur(2px)',
      fontVariantNumeric: 'tabular-nums',
    },
  }]);
  const fit = el('div', { className: 'x', style: { objectFit: 'potato' } });
  const pos = el('div', { className: 'x', style: { objectPosition: 'bogus' } });
  const clip = el('div', { className: 'x', style: { clipPath: 'bogus' } });
  const filter = el('div', { className: 'x', style: { filter: 'bogus(1px)' } });
  const backdrop = el('div', { className: 'x', style: { backdropFilter: 'opacity(%)' } });
  const fvn = el('div', { className: 'x', style: { fontVariantNumeric: 'bogus-nums' } });
  const hue = el('div', { className: 'x', style: { filter: 'hue-rotate(1)' } });
  r.resolveTree(doc([fit, pos, clip, filter, backdrop, fvn, hue]), { viewport: VP });

  assert.equal(r.getBoxExtras(fit).objectFit, 'cover');
  assert.equal(r.getBoxExtras(pos).objectPosition, 'left top');
  assert.deepEqual(r.getBoxExtras(clip).clipPath, parseClipPath(polygon));
  assert.deepEqual(r.getBoxExtras(filter).filter, [{ type: 'blur', value: 4 }]);
  assert.deepEqual(r.getBoxExtras(backdrop).backdropFilter, [{ type: 'blur', value: 2 }]);
  assert.deepEqual(r.getBoxExtras(fvn).fontVariantNumeric, ['tabular-nums']);
  assert.deepEqual(r.getBoxExtras(hue).filter, [{ type: 'blur', value: 4 }]);
});

test('P2-1 invalid higher-specificity box-extras values are ignored', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.x', declarations: { objectFit: 'cover', filter: 'blur(3px)', fontVariantNumeric: 'ordinal' } },
    { selector: '#box-id', declarations: { objectFit: 'potato', filter: 'opacity(%)', fontVariantNumeric: 'bogus-nums' } },
  ]);
  const n = el('div', { className: 'x', id: 'box-id' });
  r.resolveTree(n, { viewport: VP });

  assert.equal(r.getBoxExtras(n).objectFit, 'cover');
  assert.deepEqual(r.getBoxExtras(n).filter, [{ type: 'blur', value: 3 }]);
  assert.deepEqual(r.getBoxExtras(n).fontVariantNumeric, ['ordinal']);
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

  const r = new StyleResolver();
  const polygon = 'polygon(0 0, 50% 0, 0 50%)';
  r.setRules([{ selector: '.x', declarations: { clipPath: polygon } }]);
  const bad = el('div', { className: 'x', style: { clipPath: 'ellipse(10px)' } });
  const good = el('div', { className: 'x', style: { clipPath: 'ellipse(10px 20px)' } });
  r.resolveTree(doc([bad, good]), { viewport: VP });
  assert.deepEqual(r.getBoxExtras(bad).clipPath, parseClipPath(polygon));
  assert.deepEqual(r.getBoxExtras(good).clipPath, parseClipPath('ellipse(10px 20px)'));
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
  for (const bad of ['calc(bogus) 1fr', 'calc(1px +) 1fr', 'calc(2 * 3) 1fr', 'calc(1px + 2) 1fr']) {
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

  const r = new StyleResolver();
  r.setRules([{ selector: '.px', declarations: { display: 'grid', gridTemplateColumns: '10px 10px' } }]);
  const n = el('div', { className: 'px', style: { gridTemplateColumns: 'calc(100% - 1200px) 1fr' } });
  r.resolveTree(n, { viewport: { width: 1440, height: 900 } });
  assert.deepEqual(r.getGridStyle(n).templateColumns, [
    calcLength('calc(100% - 1200px)'),
    { type: 'fr', value: 1 },
  ]);
});

test('R2 P2-4 filter and gap validation resolve em against the element own computed font-size', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { fontSize: '10px' } },
    { selector: '.own', declarations: { filter: 'blur(9px)', backdropFilter: 'blur(9px)' } },
    { selector: '.gap', declarations: { display: 'grid', gap: 'calc(1em - 5px)' } },
  ]);
  const own = el('div', {
    className: 'own',
    style: { fontSize: '40px', filter: 'blur(1em)', backdropFilter: 'blur(calc(0.5em - 15px))' },
  });
  const gap = el('div', { className: 'gap', style: { fontSize: '40px' } });
  const parent = el('div', { className: 'p', children: [own, gap] });
  r.resolveTree(parent, { viewport: VP });

  assert.deepEqual(r.getBoxExtras(own).filter, [{ type: 'blur', value: 40 }]);
  assert.deepEqual(r.getBoxExtras(own).backdropFilter, [{ type: 'blur', value: 5 }]);
  assert.deepEqual([r.getGridStyle(gap).rowGap, r.getGridStyle(gap).columnGap], [35, 35]);
});

test('R2 P2-5 malformed object-position calc does not override valid lower-priority values', () => {
  for (const bad of ['calc(bogus)', 'calc(bogus) 20px', 'calc(1px +) 20px', 'min(bogus)', 'calc(2 * 3) center']) {
    assert.equal(parseObjectPosition(bad), null, `expected null for ${bad}`);
  }
  assert.equal(parseObjectPosition('calc(50% - 20px) center'), 'calc(50% - 20px) center');
  assert.equal(parseObjectPosition('20px calc(100% - 4px)'), '20px calc(100% - 4px)');
  assert.deepEqual(parseFilterList('hue-rotate(0e0)'), [{ type: 'hue-rotate', value: 0 }]);

  const r = new StyleResolver();
  r.setRules([{ selector: '.x', declarations: { objectPosition: 'left top' } }]);
  const bad = el('div', { className: 'x', style: { objectPosition: 'calc(bogus) 20px' } });
  const bad2 = el('div', { className: 'x', style: { objectPosition: 'min(bogus)' } });
  const good = el('div', { className: 'x', style: { objectPosition: 'calc(50% - 20px) center' } });
  r.resolveTree(doc([bad, bad2, good]), { viewport: VP });
  assert.equal(r.getBoxExtras(bad).objectPosition, 'left top');
  assert.equal(r.getBoxExtras(bad2).objectPosition, 'left top');
  assert.equal(r.getBoxExtras(good).objectPosition, 'calc(50% - 20px) center');
});

test('R3 P2-1 gap shorthand calc resolves em against own font-size and vw against viewport', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { fontSize: '10px' } },
    { selector: '.g', declarations: { display: 'grid', gap: '8px' } },
  ]);
  const emGap = el('div', { className: 'g', style: { fontSize: '40px', gap: 'calc(1em - 20px)' } });
  const emGridGap = el('div', { className: 'g', style: { fontSize: '40px', gridGap: 'calc(1em - 20px)' } });
  const vwGap = el('div', { className: 'g', style: { gap: 'calc(10vw - 20px)' } });
  const parent = el('div', { className: 'p', children: [emGap, emGridGap, vwGap] });
  const res = r.resolveTree(parent, { viewport: { width: 1440, height: 900 } });

  assert.deepEqual([r.getGridStyle(emGap).rowGap, r.getGridStyle(emGap).columnGap], [20, 20]);
  assert.deepEqual([r.getGridStyle(emGridGap).rowGap, r.getGridStyle(emGridGap).columnGap], [20, 20]);
  assert.deepEqual([r.getGridStyle(vwGap).rowGap, r.getGridStyle(vwGap).columnGap], [124, 124]);
  assert.equal(readRowF32(res.stylesV2.get(emGap), STYLE_V2_WORD.ROW_GAP_VALUE), 20);
  assert.equal(readRowF32(res.stylesV2.get(emGap), STYLE_V2_WORD.COLUMN_GAP_VALUE), 20);
  assert.equal(readRowF32(res.stylesV2.get(vwGap), STYLE_V2_WORD.ROW_GAP_VALUE), 124);
});

test('R3 P2-1 negative gap and axis-mismatched row-gap calc do not override or write negative slots', () => {
  const r = new StyleResolver();
  r.setRules([
    { selector: '.p', declarations: { fontSize: '10px' } },
    { selector: '.g', declarations: { display: 'grid', gap: '8px' } },
    { selector: '.row', declarations: { display: 'grid', gap: '8px 9px' } },
  ]);
  const negGap = el('div', { className: 'g', style: { fontSize: '10px', gap: 'calc(1em - 15px)' } });
  const negRow = el('div', { className: 'g', style: { rowGap: 'calc(50% - 500px)' } });
  const posRow = el('div', { className: 'g', style: { rowGap: 'calc(60% - 500px)' } });
  const negCol = el('div', { className: 'row', style: { columnGap: 'calc(60% - 900px)' } });
  const parent = el('div', { className: 'p', children: [negGap, negRow, posRow, negCol] });
  const res = r.resolveTree(parent, { viewport: { width: 1440, height: 900 } });

  assert.deepEqual([r.getGridStyle(negGap).rowGap, r.getGridStyle(negGap).columnGap], [8, 8]);
  assert.deepEqual([r.getGridStyle(negRow).rowGap, r.getGridStyle(negRow).columnGap], [8, 8]);
  assert.equal(r.getGridStyle(posRow).rowGap, 40);
  assert.equal(r.getGridStyle(posRow).columnGap, 8);
  assert.deepEqual([r.getGridStyle(negCol).rowGap, r.getGridStyle(negCol).columnGap], [8, 9]);
  assert.equal(readRowF32(res.stylesV2.get(negGap), STYLE_V2_WORD.ROW_GAP_VALUE), 8);
  assert.equal(readRowF32(res.stylesV2.get(negGap), STYLE_V2_WORD.COLUMN_GAP_VALUE), 8);
  assert.equal(readRowF32(res.stylesV2.get(negRow), STYLE_V2_WORD.ROW_GAP_VALUE), 8);
  assert.equal(readRowF32(res.stylesV2.get(posRow), STYLE_V2_WORD.ROW_GAP_VALUE), 40);
  assert.equal(readRowF32(res.stylesV2.get(negCol), STYLE_V2_WORD.COLUMN_GAP_VALUE), 9);
});
