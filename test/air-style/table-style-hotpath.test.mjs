import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TABLE_LAYOUT_KEYWORDS,
  BORDER_COLLAPSE_KEYWORDS,
  CAPTION_SIDE_KEYWORDS,
  EMPTY_CELLS_KEYWORDS,
  parseTableLayout,
  parseBorderCollapse,
  parseCaptionSide,
  parseEmptyCells,
} from '../../src/air-style/table-style.mjs';

function upperAll(s) {
  return s.toUpperCase();
}

test('keyword parsers match their keyword tables exactly', () => {
  for (const kw of TABLE_LAYOUT_KEYWORDS) {
    assert.equal(parseTableLayout(kw), kw);
    assert.equal(parseTableLayout(upperAll(kw)), kw);
    assert.equal(parseTableLayout(`  \t${kw}\n `), kw);
  }
  for (const kw of BORDER_COLLAPSE_KEYWORDS) {
    assert.equal(parseBorderCollapse(kw), kw);
    assert.equal(parseBorderCollapse(upperAll(kw)), kw);
    assert.equal(parseBorderCollapse(`\f${kw}\r`), kw);
  }
  for (const kw of CAPTION_SIDE_KEYWORDS) {
    assert.equal(parseCaptionSide(kw), kw);
    assert.equal(parseCaptionSide(upperAll(kw)), kw);
    assert.equal(parseCaptionSide(` ${kw} `), kw);
  }
  for (const kw of EMPTY_CELLS_KEYWORDS) {
    assert.equal(parseEmptyCells(kw), kw);
    assert.equal(parseEmptyCells(upperAll(kw)), kw);
    assert.equal(parseEmptyCells(`  ${kw}  `), kw);
  }
});

test('keyword parsers reject non-keywords, non-strings and non-CSS case folds', () => {
  assert.equal(parseTableLayout('grid'), null);
  assert.equal(parseTableLayout(''), null);
  assert.equal(parseTableLayout(0), null);
  assert.equal(parseTableLayout(null), null);
  assert.equal(parseTableLayout(undefined), null);
  assert.equal(parseTableLayout({}), null);
  assert.equal(parseBorderCollapse('collapsed'), null);
  assert.equal(parseCaptionSide('BLOC\u212A-START'), null);
  assert.equal(parseCaptionSide('\u00a0top\u00a0'), null);
  assert.equal(parseCaptionSide('\vtop\v'), null);
  assert.equal(parseEmptyCells('SHOW '), 'show');
  assert.equal(parseEmptyCells(' hide'), 'hide');
  assert.equal(parseEmptyCells('sh ow'), null);
});

test('repeated calls are stable and memo eviction does not change results', () => {
  const first = parseCaptionSide('INLINE-START');
  assert.equal(first, 'inline-start');
  for (let i = 0; i < 1000; i += 1) {
    assert.equal(parseCaptionSide('inline-start'), 'inline-start');
    assert.equal(parseTableLayout('FIXED'), 'fixed');
    assert.equal(parseBorderCollapse('Collapse'), 'collapse');
    assert.equal(parseEmptyCells('HIDE'), 'hide');
  }
  assert.equal(parseCaptionSide('INLINE-START'), first);

  for (let i = 0; i < 600; i += 1) {
    parseTableLayout(`bogus-value-${i}`);
  }
  assert.equal(parseTableLayout('AUTO'), 'auto');
  assert.equal(parseCaptionSide('block-end'), 'block-end');
  assert.equal(parseCaptionSide('bogus-value-0'), null);
  assert.equal(parseTableLayout('fixed'), 'fixed');
});

test('returned values are primitives and cannot be mutated into the cache', () => {
  const a = parseTableLayout('auto');
  const b = parseTableLayout('auto');
  assert.equal(typeof a, 'string');
  assert.equal(a, b);
  assert.equal(a, 'auto');
  const c = parseCaptionSide('top');
  assert.ok(Object.isFrozen(CAPTION_SIDE_KEYWORDS));
  assert.equal(c, 'top');
  assert.equal(parseCaptionSide('top'), 'top');
});
