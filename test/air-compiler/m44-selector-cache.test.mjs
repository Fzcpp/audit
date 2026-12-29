// M44 selector-compile memo: bake/extract share one parse+specificity+
// serialize per distinct branch text. Errors are never cached; non-string
// input keeps the legacy SelectorCompileError path.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SelectorCompileError,
  compileSelector,
  compileSelectorCached,
  compileSelectorCacheSize,
  clearCompileSelectorCache,
} from '../../tools/air-compiler/selector-compile.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';

test('M44 compileSelectorCached: repeated branch compiles once and matches uncached output', () => {
  clearCompileSelectorCache();
  const branch = 'div.card, #main .card:hover';
  const first = compileSelectorCached(branch);
  assert.equal(compileSelectorCacheSize(), 1);
  const second = compileSelectorCached(branch);
  assert.equal(second, first, 'memo returns the shared compiled view');
  assert.deepEqual(second, compileSelector(branch));
  assert.equal(first.key, 'div.card, #main .card:hover');
  assert.deepEqual(first.specificity, [1, 2, 0]);

  clearCompileSelectorCache();
  assert.equal(compileSelectorCacheSize(), 0);
  const fresh = compileSelectorCached(branch);
  assert.notEqual(fresh, first);
  assert.deepEqual(fresh, first);
});

test('M44 compileSelectorCached: invalid and non-string input throws without caching', () => {
  clearCompileSelectorCache();
  assert.throws(
    () => compileSelectorCached('a::after'),
    (err) => err instanceof SelectorCompileError && err.position === 1,
  );
  assert.equal(compileSelectorCacheSize(), 0, 'failures are never memoized');
  assert.throws(
    () => compileSelectorCached(42),
    (err) => err instanceof SelectorCompileError,
  );
  assert.equal(compileSelectorCacheSize(), 0);
});

test('M44 bake: repeated selector branches bake deterministically through the memo', () => {
  clearCompileSelectorCache();
  const css = [
    '.card { color: red; }',
    '.card { width: 10px; }',
    'div.card:hover > .title { color: blue; }',
    '.card { height: 5px; }',
  ];
  const one = bakeCssTextsToPrecompiledTable(css);
  const two = bakeCssTextsToPrecompiledTable(css);
  assert.equal(one.ruleCount, 4);
  assert.deepEqual(Array.from(two.bytes), Array.from(one.bytes), 'bake stays byte-deterministic');
  assert.ok(compileSelectorCacheSize() >= 2, 'distinct branches memoized across bakes');
});
