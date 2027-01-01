/**
 * M619: media query evaluation and APR1 rule-table scan memoization.
 * Covers cached-vs-reference equivalence, viewport resize flips, full viewport
 * key coverage, bounded cache clearing and unchanged comma / or / not /
 * parenthesis semantics.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { matchesMedia } from '../../src/air-style/media-query.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import { encodePrecompiledRules } from '../../tools/air-compiler/precompiled-rules.mjs';
import {
  getBaseHideRulesApr1Bytes,
  mergeApr1Rules,
  scanApr1Table,
} from '../../src/air-style/kernel-rules.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';

// Cache-free naive evaluator for the supported media grammar, used as the
// reference for cached matchesMedia results across viewports.
function refMatches(media, vp) {
  if (media === null || media === undefined || media === '') return true;
  const width = Number.isFinite(Number(vp.width)) ? Number(vp.width) : 0;
  const height = Number.isFinite(Number(vp.height)) ? Number(vp.height) : 0;
  const pointer = vp.pointer === undefined ? 'fine' : vp.pointer;
  const hover = vp.hover === undefined ? 'hover' : vp.hover;
  const anyPointer = vp.anyPointer === undefined ? pointer : vp.anyPointer;
  const anyHover = vp.anyHover === undefined ? hover : vp.anyHover;
  let motion = vp.prefersReducedMotion;
  motion = motion === true ? 'reduce' : motion === false || motion === undefined ? 'no-preference' : String(motion);
  const explicitAspect = typeof vp.aspectRatio === 'number' && vp.aspectRatio > 0 ? vp.aspectRatio : null;
  const aspect = explicitAspect !== null ? explicitAspect : (height > 0 ? width / height : null);
  for (const group of media.split(',')) {
    const trimmed = group.trim();
    if (!trimmed) continue;
    let ok = true;
    for (const part of trimmed.toLowerCase().split(/\s+and\s+/)) {
      const p = part.trim();
      if (!p) { ok = false; break; }
      if (p === 'all' || p === 'screen' || p === 'only screen') continue;
      let m;
      if (p === '(pointer)') { if (pointer === 'none') ok = false; continue; }
      if (p === '(hover)') { if (hover === 'none') ok = false; continue; }
      if (p === '(any-pointer)') { if (anyPointer === 'none') ok = false; continue; }
      if (p === '(any-hover)') { if (anyHover === 'none') ok = false; continue; }
      if (p === '(prefers-reduced-motion)') { if (motion !== 'reduce') ok = false; continue; }
      m = /^\(\s*min-width\s*:\s*([0-9.]+)(?:px)?\s*\)$/.exec(p);
      if (m) { if (!(width >= parseFloat(m[1]))) ok = false; continue; }
      m = /^\(\s*max-width\s*:\s*([0-9.]+)(?:px)?\s*\)$/.exec(p);
      if (m) { if (!(width <= parseFloat(m[1]))) ok = false; continue; }
      m = /^\(\s*min-height\s*:\s*([0-9.]+)(?:px)?\s*\)$/.exec(p);
      if (m) { if (!(height >= parseFloat(m[1]))) ok = false; continue; }
      m = /^\(\s*max-height\s*:\s*([0-9.]+)(?:px)?\s*\)$/.exec(p);
      if (m) { if (!(height <= parseFloat(m[1]))) ok = false; continue; }
      m = /^\(\s*width\s*:\s*([0-9.]+)(?:px)?\s*\)$/.exec(p);
      if (m) { if (width !== parseFloat(m[1])) ok = false; continue; }
      m = /^\(\s*height\s*:\s*([0-9.]+)(?:px)?\s*\)$/.exec(p);
      if (m) { if (height !== parseFloat(m[1])) ok = false; continue; }
      m = /^\(\s*prefers-reduced-motion\s*:\s*(reduce|no-preference)\s*\)$/.exec(p);
      if (m) { if (motion !== m[1]) ok = false; continue; }
      m = /^\(\s*pointer\s*:\s*(coarse|fine|none)\s*\)$/.exec(p);
      if (m) { if (pointer !== m[1]) ok = false; continue; }
      m = /^\(\s*any-pointer\s*:\s*(coarse|fine|none)\s*\)$/.exec(p);
      if (m) { if (anyPointer !== m[1]) ok = false; continue; }
      m = /^\(\s*hover\s*:\s*(hover|none)\s*\)$/.exec(p);
      if (m) { if (hover !== m[1]) ok = false; continue; }
      m = /^\(\s*any-hover\s*:\s*(hover|none)\s*\)$/.exec(p);
      if (m) { if (anyHover !== m[1]) ok = false; continue; }
      m = /^\(\s*min-aspect-ratio\s*:\s*([0-9.]+)\s*\/\s*([0-9.]+)\s*\)$/.exec(p);
      if (m) { if (aspect === null || !(aspect >= parseFloat(m[1]) / parseFloat(m[2]))) ok = false; continue; }
      m = /^\(\s*max-aspect-ratio\s*:\s*([0-9.]+)\s*\/\s*([0-9.]+)\s*\)$/.exec(p);
      if (m) { if (aspect === null || !(aspect <= parseFloat(m[1]) / parseFloat(m[2]))) ok = false; continue; }
      m = /^\(\s*aspect-ratio\s*:\s*([0-9.]+)\s*\/\s*([0-9.]+)\s*\)$/.exec(p);
      if (m) { if (aspect === null || Math.abs(aspect - parseFloat(m[1]) / parseFloat(m[2])) > 1e-9) ok = false; continue; }
      ok = false;
    }
    if (ok) return true;
  }
  return false;
}

const QUERIES = [
  '(min-width: 600px)',
  '(max-width: 600px)',
  '(min-width: 600px) and (max-width: 900px)',
  'screen and (min-width: 700px)',
  'only screen and (max-height: 700px)',
  'all and (min-width: 500px)',
  '(min-width: 1000px), (max-width: 900px)',
  '(max-width: 500px), screen and (min-height: 500px)',
  '(pointer: coarse)',
  '(hover: none)',
  '(any-pointer: coarse)',
  '(any-hover: none)',
  '(prefers-reduced-motion: reduce)',
  '(min-width: 900px), (pointer: coarse)',
  'not screen',
  'not (min-width: 900px)',
  'print',
  '(orientation: landscape)',
  '(unknown-feature: yes)',
  '(width: 800px)',
  '(height: 600px)',
  '(width: 800)',
  '(aspect-ratio: 16/9)',
  '(min-aspect-ratio: 1/1)',
  '(max-aspect-ratio: 4/3)',
  '(pointer)',
  '(hover)',
  '(any-pointer)',
  '(any-hover)',
  '(prefers-reduced-motion)',
];

const VIEWPORTS = [
  { width: 800, height: 600 },
  { width: 500, height: 900 },
  { width: 900, height: 600 },
  { width: 599.5, height: 600 },
  { width: 600, height: 600 },
  { width: 601, height: 701 },
  { width: 800, height: 600, pointer: 'coarse', hover: 'none', prefersReducedMotion: 'reduce' },
  { width: 800, height: 600, pointer: 'none', anyPointer: 'coarse', anyHover: 'none' },
  { width: 800, height: 600, anyPointer: 'coarse', anyHover: 'none' },
  { width: 800, height: 600, prefersReducedMotion: true },
  { width: 800, height: 600, prefersReducedMotion: false },
  { width: 800, height: 450 },
  { width: 0, height: 0 },
];

test('M619 matchesMedia cached results equal a cache-free reference across queries and viewports', () => {
  for (let pass = 0; pass < 3; pass += 1) {
    for (const viewport of VIEWPORTS) {
      for (const query of QUERIES) {
        const actual = matchesMedia(query, viewport);
        const expected = refMatches(query, viewport);
        assert.equal(
          actual,
          expected,
          `pass ${pass} query ${query} viewport ${JSON.stringify(viewport)}`,
        );
      }
    }
  }
  for (let i = QUERIES.length - 1; i >= 0; i -= 1) {
    for (let j = VIEWPORTS.length - 1; j >= 0; j -= 1) {
      assert.equal(matchesMedia(QUERIES[i], VIEWPORTS[j]), refMatches(QUERIES[i], VIEWPORTS[j]));
    }
  }
});

test('M619 same query across viewport resizes flips at the min-width boundary', () => {
  const query = '(min-width: 600px)';
  const vp = { width: 800, height: 600 };
  assert.equal(matchesMedia(query, vp), true);
  vp.width = 500;
  assert.equal(matchesMedia(query, vp), false, 'in-place resize below the boundary flips the cached result');
  vp.width = 599;
  assert.equal(matchesMedia(query, vp), false);
  vp.width = 600;
  assert.equal(matchesMedia(query, vp), true, 'boundary is inclusive');
  vp.width = 800;
  assert.equal(matchesMedia(query, vp), true);
  for (const width of [1200, 400, 800, 300, 640, 1000]) {
    const v = { width, height: 720 };
    assert.equal(matchesMedia(query, v), width >= 600, `min-width width ${width}`);
    assert.equal(matchesMedia('screen and (max-width: 500px)', v), width <= 500, `max-width width ${width}`);
  }
});

test('M619 cache keys include pointer/hover/reduced-motion/aspect scalars, not just width/height', () => {
  const base = { width: 800, height: 600 };
  assert.equal(matchesMedia('(pointer: coarse)', base), false);
  assert.equal(matchesMedia('(pointer: coarse)', { ...base, pointer: 'coarse' }), true);
  assert.equal(matchesMedia('(hover: none)', base), false);
  assert.equal(matchesMedia('(hover: none)', { ...base, hover: 'none' }), true);
  assert.equal(matchesMedia('(any-pointer: coarse)', base), false);
  assert.equal(matchesMedia('(any-pointer: coarse)', { ...base, anyPointer: 'coarse' }), true);
  assert.equal(matchesMedia('(any-hover: none)', base), false);
  assert.equal(matchesMedia('(any-hover: none)', { ...base, anyHover: 'none' }), true);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', base), false);
  assert.equal(matchesMedia('(prefers-reduced-motion: reduce)', { ...base, prefersReducedMotion: true }), true);
  assert.equal(matchesMedia('(aspect-ratio: 4/3)', base), true);
  assert.equal(matchesMedia('(aspect-ratio: 4/3)', { ...base, aspectRatio: '1/1' }), false);
  const nested = { width: 800, height: 600, env: { pointer: 'coarse' } };
  assert.equal(matchesMedia('(pointer: coarse)', nested), true);
  nested.env.pointer = 'fine';
  assert.equal(matchesMedia('(pointer: coarse)', nested), false);
  const objQuery = { minWidth: 600 };
  assert.equal(matchesMedia(objQuery, { width: 800, height: 600 }), true);
  assert.equal(matchesMedia(objQuery, { width: 500, height: 600 }), false);
});

test('M619 comma OR, and chains, not and parenthesis semantics stay unchanged', () => {
  const vp = { width: 800, height: 600 };
  assert.equal(matchesMedia('(min-width: 1000px), (max-width: 900px)', vp), true);
  assert.equal(matchesMedia('(min-width: 1000px), (max-width: 700px)', vp), false);
  assert.equal(matchesMedia('(max-width: 500px), screen and (min-height: 500px)', vp), true);
  assert.equal(matchesMedia('screen and (min-width: 600px) and (max-width: 900px)', vp), true);
  assert.equal(matchesMedia('screen and (min-width: 600px) and (max-width: 700px)', vp), false);
  assert.equal(matchesMedia('not screen', vp), false);
  assert.equal(matchesMedia('not (min-width: 900px)', vp), false);
  assert.equal(matchesMedia('not all', vp), false);
  assert.equal(matchesMedia('(min-width: 100px) and (unknown: 1)', vp), false);
  assert.equal(matchesMedia('   ', vp), false);
  assert.equal(matchesMedia(',', vp), false);
  assert.equal(matchesMedia('', vp), true);
  assert.equal(matchesMedia(null, vp), true);
  assert.equal(matchesMedia(['(min-width: 900px)', '(max-width: 850px)'], vp), true);
  assert.equal(matchesMedia(['(min-width: 900px)', '(min-width: 1000px)'], vp), false);
});

test('M619 media query caches stay bounded and keep results correct after clear', () => {
  const mqSource = readFileSync(new URL('../../src/air-style/media-query.mjs', import.meta.url), 'utf8');
  assert.ok(mqSource.includes('const MEDIA_RESULT_MEMO_LIMIT = 1024;'));
  assert.ok(mqSource.includes('const MEDIA_EVAL_MEMO_LIMIT = 1024;'));
  assert.ok(mqSource.includes('const MEDIA_PARSE_MEMO_LIMIT = 512;'));
  assert.ok(mqSource.includes('if (mediaGroupParseMemo.size >= MEDIA_PARSE_MEMO_LIMIT) mediaGroupParseMemo.clear();'));
  assert.ok(mqSource.includes('if (matchMediaGroupMemo.size >= MEDIA_EVAL_MEMO_LIMIT) matchMediaGroupMemo.clear();'));
  assert.ok(mqSource.includes('if (stringMemo.size >= MEDIA_RESULT_MEMO_LIMIT) stringMemo.clear();'));
  assert.ok(mqSource.includes('const key = `${vpKey}|${media}`;'));
  assert.ok(mqSource.includes('const key = `${viewportMediaKey(vp)}|${group}`;'));
  for (let i = 0; i < 1500; i += 1) {
    const query = `(min-width: ${i}px)`;
    assert.equal(matchesMedia(query, { width: 750, height: 600 }), i <= 750, query);
  }
  for (let w = 0; w < 1200; w += 1) {
    assert.equal(matchesMedia('(min-width: 600px)', { width: w, height: 500 }), w >= 600, `width ${w}`);
  }
  assert.equal(matchesMedia('(min-width: 100px)', { width: 750, height: 600 }), true);
  assert.equal(matchesMedia('(min-width: 1499px)', { width: 750, height: 600 }), false);
  assert.equal(matchesMedia('(min-width: 600px)', { width: 0, height: 500 }), false);
  assert.equal(matchesMedia('(min-width: 600px)', { width: 1199, height: 500 }), true);
});

function apr1Of(rules, extra = {}) {
  const tableRules = rules.map((rule, index) => {
    const ast = typeof rule.selector === 'string' ? parseSelectorList(rule.selector) : rule.selector;
    return {
      selector: ast,
      declarations: Object.entries(rule.declarations).map(([prop, value]) => ({
        prop,
        value: String(value),
        important: false,
      })),
      media: rule.media === undefined ? null : rule.media,
      specificity: ast.specificity,
      order: rule.order === undefined ? index : rule.order,
    };
  });
  return encodePrecompiledRules({ version: 1, rules: tableRules, ...extra });
}

test('M619 scanApr1Table memo returns equivalent summaries keyed by content and clones pseudo elements', () => {
  const bytes = apr1Of([
    { selector: '.a', declarations: { color: '#112233' } },
    { selector: '.card::before', declarations: { content: '"x"', color: '#ff0000' } },
    { selector: '.c::after', declarations: { color: '#00ff00' } },
  ]);
  const first = scanApr1Table(bytes);
  assert.equal(first.ruleCount, 3);
  assert.deepEqual(first.pseudoElements, ['::before', '::after']);
  const second = scanApr1Table(bytes.slice());
  assert.deepEqual(second, first, 'content-equal table returns the same summary');
  assert.notEqual(second.pseudoElements, first.pseudoElements, 'summary arrays are fresh copies');
  second.pseudoElements.push('::mutated');
  const third = scanApr1Table(bytes);
  assert.deepEqual(third.pseudoElements, ['::before', '::after'], 'mutating a summary cannot poison the memo');
  const mergedA = mergeApr1Rules(bytes);
  const mergedB = mergeApr1Rules(bytes);
  assert.equal(mergedA.ruleCount, 4);
  assert.deepEqual(Array.from(mergedA.bytes), Array.from(mergedB.bytes));
  assert.deepEqual(mergedA.pseudoElements, ['::before', '::after']);
  assert.deepEqual(mergedB.pseudoElements, mergedA.pseudoElements);
  assert.notEqual(mergedA.bytes, mergedB.bytes, 'merge still hands out a fresh buffer');
  assert.deepEqual(Array.from(scanApr1Table(getBaseHideRulesApr1Bytes()).pseudoElements), []);
  const mutated = bytes.slice();
  scanApr1Table(mutated);
  mutated[0] = 0x58;
  assert.throws(
    () => scanApr1Table(mutated),
    (err) => err instanceof StyleKernelResolverError && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
    'mutated bytes are not served from the memo',
  );
  assert.deepEqual(scanApr1Table(bytes), first, 'the original content stays cached');
});

test('M619 scanApr1Table memo stays bounded and keeps results correct after clearing', () => {
  const krSource = readFileSync(new URL('../../src/air-style/kernel-rules.mjs', import.meta.url), 'utf8');
  assert.ok(krSource.includes('const APR1_SCAN_MEMO_LIMIT = 32;'));
  assert.ok(krSource.includes('const APR1_SCAN_MEMO_MAX_BYTES = 4 * 1024 * 1024;'));
  assert.ok(krSource.includes('apr1ScanMemo.size >= APR1_SCAN_MEMO_LIMIT'));
  assert.ok(krSource.includes('apr1ScanMemoBytes + input.length > APR1_SCAN_MEMO_MAX_BYTES'));
  assert.ok(krSource.includes('apr1ScanMemo.clear();'));
  const tables = [];
  for (let i = 0; i < 40; i += 1) {
    const t = apr1Of([{ selector: `.c${i}`, declarations: { color: '#000000' } }]);
    const s = scanApr1Table(t);
    assert.equal(s.ruleCount, 1, `table ${i}`);
    assert.ok(s.rulesEnd > s.rulesStart);
    tables.push(t);
  }
  for (let i = 0; i < 40; i += 1) {
    const s = scanApr1Table(tables[i]);
    assert.equal(s.ruleCount, 1, `recomputed table ${i}`);
    assert.equal(s.flags, 0);
  }
});
