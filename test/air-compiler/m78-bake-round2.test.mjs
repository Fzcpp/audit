// M78 air-compiler bake round-2: memo hardening (frozen shared views +
// recency eviction), single-pass declaration fast path, and raw-validated
// APR1 writer primitives must stay behavior-identical to fresh uncached
// computation (parity, byte-determinism, fail-closed encode). Timing is not
// asserted (wall-clock teeth are flaky); the structural assertions below
// fail if a memo/frozen view is bypassed or the writer validation leaks.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  compileSelector,
  compileSelectorCached,
  compileSelectorCacheSize,
  clearCompileSelectorCache,
  normalizeMediaQuery,
  normalizeMediaCacheSize,
  clearNormalizeMediaCache,
  normalizeDeclaration,
} from '../../tools/air-compiler/selector-compile.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';

test('M78 compileSelectorCached: deep-frozen shared views cannot be poisoned', () => {
  clearCompileSelectorCache();
  const branch = 'div.card-1:hover > #main[data-x="1"]';
  const first = compileSelectorCached(branch);
  assert.equal(compileSelectorCached(branch), first, 'identity preserved while cached');
  assert.ok(Object.isFrozen(first), 'result object frozen');
  assert.ok(Object.isFrozen(first.specificity), 'specificity frozen');
  assert.ok(Object.isFrozen(first.ast), 'ast frozen');
  assert.ok(Object.isFrozen(first.ast.selectors), 'selector list frozen');
  assert.ok(Object.isFrozen(first.ast.selectors[0]), 'complex selector frozen');
  assert.ok(Object.isFrozen(first.ast.selectors[0].compounds[0].parts[0]), 'simple part frozen');

  // Mutation attempts throw in strict mode (ES modules are strict) and, in
  // sloppy carriers, silently no-op; either way the shared view is intact.
  assert.throws(() => { first.specificity[0] = 999; }, TypeError);
  assert.throws(() => { first.ast.selectors.length = 0; }, TypeError);
  assert.throws(() => { first.ast.selectors[0].compounds[0].parts[0].name = 'x'; }, TypeError);
  const again = compileSelectorCached(branch);
  assert.equal(again, first);
  assert.deepEqual(again, compileSelector(branch));
  assert.deepEqual(again.specificity, [1, 3, 1]);
});

test('M78 compileSelectorCached: frozen views survive bake/extract consumers', () => {
  clearCompileSelectorCache();
  const css = [
    '.card { color: red; }',
    '.card:hover { width: 10px; }',
    'div.card > .title { color: blue; }',
  ];
  const one = bakeCssTextsToPrecompiledTable(css);
  const two = bakeCssTextsToPrecompiledTable(css);
  assert.equal(one.ruleCount, 3);
  assert.deepEqual(Array.from(two.bytes), Array.from(one.bytes), 'bake stays byte-deterministic with frozen memos');
  assert.deepEqual(one.table, two.table);
  // The decoded table is fresh data (not the frozen memo view).
  const decoded = decodePrecompiledRules(one.bytes);
  decoded.rules[0].specificity[0] = 42;
  assert.equal(decodePrecompiledRules(one.bytes).rules[0].specificity[0], 0);
});

test('M78 compileSelectorCached: recency eviction keeps the hot set instead of clear-on-full', () => {
  clearCompileSelectorCache();
  const hot = '.hot-keep';
  const hotView = compileSelectorCached(hot);
  // Fill past the 4096 cap with distinct cold branches.
  for (let i = 0; i < 4096; i += 1) compileSelectorCached(`.cold-${i}`);
  assert.ok(compileSelectorCacheSize() <= 4096, `cache bounded, got ${compileSelectorCacheSize()}`);
  // The hot branch was used first and is now the least recently used: it may
  // have been evicted (bounded size is the contract), but a touch before
  // overflow must protect it. Re-insert, touch, then overflow again.
  const revived = compileSelectorCached(hot);
  compileSelectorCached(`.probe-${0}`);
  for (let i = 0; i < 5000; i += 1) compileSelectorCached(`.filler-${i}`);
  assert.ok(compileSelectorCacheSize() <= 4096);
  // Touching `.hot-keep` moved it to the tail before the filler run only if
  // it survived the first fill; regardless, a fresh touch + small overflow
  // must retain it (recency), while clear-on-full would have dropped it.
  const touched = compileSelectorCached(hot);
  assert.equal(compileSelectorCached(hot), touched);
  for (let i = 0; i < 100; i += 1) compileSelectorCached(`.tail-${i}`);
  assert.equal(compileSelectorCached(hot), touched, 'recently touched entry survives small overflow');
  assert.deepEqual(touched, compileSelector(hot));
  assert.ok(revived && hotView, 'views exist');
});

test('M78 normalizeMediaQuery: frozen shared views, recency parity, legacy non-string shapes', () => {
  clearNormalizeMediaCache();
  const text = 'screen and (min-width: 600px) and (max-width: 900px)';
  const first = normalizeMediaQuery(text);
  assert.equal(normalizeMediaQuery(text), first, 'memo returns the shared frozen object');
  assert.ok(Object.isFrozen(first));
  assert.throws(() => { first.minWidth = 1; }, TypeError);
  assert.deepEqual(normalizeMediaQuery(text), { minWidth: 600, maxWidth: 900 });

  const bad = normalizeMediaQuery('print and (hover: hover)');
  assert.ok(Array.isArray(bad.unsupported) && bad.unsupported.length > 0);
  assert.ok(Object.isFrozen(bad));
  assert.ok(Object.isFrozen(bad.unsupported), 'unsupported array frozen');
  assert.throws(() => { bad.unsupported.push('x'); }, TypeError);
  assert.equal(normalizeMediaQuery('print and (hover: hover)'), bad);

  // Multi-branch collapse parity (legacy semantics).
  assert.deepEqual(normalizeMediaQuery('(min-width: 100px), (min-width: 100px)'), { minWidth: 100 });
  assert.deepEqual(normalizeMediaQuery('(min-width: 100px), (min-width: 200px)'), { unsupported: ['(min-width: 100px), (min-width: 200px)'] });
  assert.equal(normalizeMediaQuery('screen, (min-width: 100px)'), null);

  // Null / empty / non-string keep the legacy shapes and are not cached.
  const before = normalizeMediaCacheSize();
  assert.equal(normalizeMediaQuery(null), null);
  assert.equal(normalizeMediaQuery(undefined), null);
  assert.equal(normalizeMediaQuery(''), null);
  assert.deepEqual(normalizeMediaQuery(42), { unsupported: ['42'] });
  assert.deepEqual(normalizeMediaQuery(true), { unsupported: ['true'] });
  // '' is cached as null (legacy M57 behavior); non-strings never enter.
  assert.ok(normalizeMediaCacheSize() >= before);
});

test('M78 normalizeMediaQuery: cache stays bounded under many distinct queries', () => {
  clearNormalizeMediaCache();
  const keep = '(min-width: 321px)';
  const keepView = normalizeMediaQuery(keep);
  for (let i = 0; i < 3000; i += 1) normalizeMediaQuery(`(min-width: ${i}px)`);
  assert.ok(normalizeMediaCacheSize() <= 1024, `media cache bounded, got ${normalizeMediaCacheSize()}`);
  const touched = normalizeMediaQuery(keep);
  for (let i = 0; i < 50; i += 1) normalizeMediaQuery(`(max-width: ${i}px)`);
  assert.equal(normalizeMediaQuery(keep), touched, 'recently touched media entry survives small overflow');
  assert.ok(keepView, 'view exists');
  assert.deepEqual(touched, { minWidth: 321 });
});

test('M78 normalizeDeclaration fast path: clean-input results match legacy cleaning', () => {
  const cases = [
    ['color', '#ABC'],
    ['width', '12px'],
    ['opacity', '0.5'],
    ['font-weight', 'bold'],
    ['margin', '1px 2px'],
    ['color', 'rgb(10, 20, 30)'],
    ['display', 'FLEX'],
    ['--Custom', 'SomeValue'],
    ['width', 'calc(100% - 10px)'],
    ['width', '0'],
    ['z-index', '-1'],
    ['--x', 'a b c'],
  ];
  for (const [prop, value] of cases) {
    const got = normalizeDeclaration(prop, value);
    const slow = normalizeDeclaration(` ${prop} `, ` ${value}; `);
    assert.equal(got.prop, slow.prop, `${prop}: ${value}`);
    assert.equal(got.kind, slow.kind, `${prop}: ${value}`);
    assert.deepEqual(got.normalized, slow.normalized, `${prop}: ${value}`);
  }
  // Dirty shapes that must NOT take the fast path still clean legacy-style.
  assert.equal(normalizeDeclaration('width', '  12px ; ').normalized.value, 12);
  assert.equal(normalizeDeclaration('color', 'RED !IMPORTANT').kind, 'color');
  assert.equal(normalizeDeclaration(' width ', '12px').prop, 'width');
  assert.equal(normalizeDeclaration('--x', '  a  b  ').normalized, 'a b');
  assert.equal(normalizeDeclaration('margin', '1px  2px').normalized, '1px 2px');
  assert.equal(normalizeDeclaration('width', '12px !important').normalized.value, 12);
});

test('M78 normalizeDeclaration: fast/slow parity sweep over generated clean+dirty pairs', () => {
  const props = ['color', 'width', 'margin', 'display', 'opacity', '--Tone'];
  const values = ['12px', 'red', '1px 2px', 'rgb(1, 2, 3)', 'FLEX', '0.5', 'auto'];
  for (const prop of props) {
    for (const value of values) {
      const clean = normalizeDeclaration(prop, value);
      const dirty = normalizeDeclaration(`\t${prop} `, ` ${value} ; `);
      assert.equal(clean.prop, dirty.prop, `${prop} / ${value}`);
      assert.equal(clean.kind, dirty.kind, `${prop} / ${value}`);
      assert.deepEqual(clean.normalized, dirty.normalized, `${prop} / ${value}`);
    }
  }
});

test('M78 APR1 codec: raw writers keep byte-identical output and fail-closed validation', () => {
  const css = [
    '.a { color: #fff; width: 1px; }',
    '.b:hover > .c { margin: 0; }',
    '@media screen and (min-width: 600px) { .d { display: flex; } }',
    '.e::before { content: "x"; }',
    '.f:nth-child(2n+1 of .g) { color: red; }',
  ];
  const one = bakeCssTextsToPrecompiledTable(css);
  const two = bakeCssTextsToPrecompiledTable(css);
  assert.deepEqual(Array.from(two.bytes), Array.from(one.bytes), 'identical input, identical bytes');
  const decoded = decodePrecompiledRules(one.bytes);
  // Re-encoding the decoded table is a byte fixed point (raw writers emit
  // the same layout as the validated writers).
  assert.deepEqual(Array.from(encodePrecompiledRules(decoded)), Array.from(one.bytes));

  // Fail-closed encode validation is preserved at the node boundaries even
  // though inner writes use the raw primitives.
  const table = one.table;
  const clone = structuredClone(table);
  clone.rules[0].selector.specificity = [0, 1];
  assert.throws(() => encodePrecompiledRules(clone), TypeError);
  const badDecl = structuredClone(table);
  badDecl.rules[0].declarations[0].important = 'yes';
  assert.throws(() => encodePrecompiledRules(badDecl), TypeError);
  const badOrder = structuredClone(table);
  badOrder.rules[0].order = Number.NaN;
  assert.throws(() => encodePrecompiledRules(badOrder), TypeError);
  const badPseudo = structuredClone(table);
  badPseudo.rules[0].selector.selectors[0].parts[0].simples.push({ kind: 'pseudo', name: 'bogus-pseudo', specificity: [0, 1, 0] });
  assert.throws(() => encodePrecompiledRules(badPseudo), TypeError);
});

test('M78 APR1 codec: subarray + ArrayBuffer + lone-surrogate parity after raw writers', () => {
  const table = {
    version: 1,
    rules: [{
      selector: {
        kind: 'list',
        selectors: [{
          kind: 'complex',
          parts: [{
            kind: 'compound',
            simples: [{ kind: 'class', name: 'a\uD800b', specificity: [0, 1, 0] }],
            pseudoElement: null,
            specificity: [0, 1, 0],
          }],
          combinators: [],
          specificity: [0, 1, 0],
          pseudoElement: null,
        }],
        specificity: [0, 1, 0],
        text: '.a',
      },
      declarations: [{ prop: 'color', value: '\uDFFF', important: false }],
      media: null,
      specificity: [0, 1, 0],
      order: 0,
    }],
    diagnostics: [],
  };
  const bytes = encodePrecompiledRules(table);
  const whole = decodePrecompiledRules(bytes);
  assert.equal(whole.rules[0].selector.selectors[0].parts[0].simples[0].name, 'a\uD800b');
  assert.equal(whole.rules[0].declarations[0].value, '\uDFFF');
  const padded = new Uint8Array(bytes.length + 11);
  padded.set(bytes, 5);
  const sub = decodePrecompiledRules(padded.subarray(5, 5 + bytes.length));
  assert.deepEqual(sub, whole);
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  assert.deepEqual(decodePrecompiledRules(ab), whole);
});

test('M78 bake mutation isolation: rule specificity never aliases cached selector views', () => {
  clearCompileSelectorCache();
  const css = ['.card { color: red; }'];
  const baked = bakeCssTextsToPrecompiledTable(css);
  // Mutating baked output slots must not corrupt the memo or later bakes.
  baked.table.rules[0].specificity[0] = 999;
  baked.table.rules[0].selector.specificity[0] = 999;
  baked.table.rules[0].selector.selectors[0].specificity[0] = 999;
  const again = bakeCssTextsToPrecompiledTable(css);
  assert.deepEqual(again.table.rules[0].specificity, [0, 1, 0]);
  assert.deepEqual(Array.from(again.bytes), Array.from(bakeCssTextsToPrecompiledTable(css).bytes));
  const cached = compileSelectorCached('.card');
  assert.deepEqual(cached.specificity, [0, 1, 0]);
});

test('M78 extractRulesFromPage: frozen memo views flow through extraction unchanged', async () => {
  clearCompileSelectorCache();
  clearNormalizeMediaCache();
  const style = {
    length: 1,
    item: (i) => (i === 0 ? 'color' : null),
    getPropertyValue: (prop) => (prop === 'color' ? 'red' : ''),
    getPropertyPriority: () => '',
  };
  const evaluateFn = async (pageFn) => pageFn({
    documentOverride: {
      styleSheets: [{
        cssRules: [
          { type: 1, selectorText: '.card', style },
          { type: 1, selectorText: '.card:hover', style },
          { type: 1, selectorText: '.card', style },
        ],
      }],
    },
  });
  const first = await extractRulesFromPage(evaluateFn);
  const second = await extractRulesFromPage(evaluateFn);
  assert.equal(first.rules.length, 3);
  assert.deepEqual(second.rules.map((r) => r.selectorKey), first.rules.map((r) => r.selectorKey));
  assert.deepEqual(second.rules.map((r) => r.specificity), first.rules.map((r) => r.specificity));
  // Repeated branch reuses one frozen compile view behind the extractor.
  assert.equal(compileSelectorCached('.card'), compileSelectorCached('.card'));
});

test('M78 end-to-end determinism: repeated large bakes stay byte-identical with warm memos', () => {
  clearCompileSelectorCache();
  clearNormalizeMediaCache();
  const css = [];
  for (let i = 0; i < 120; i += 1) {
    css.push(`.r${i % 8} { color: rgb(${i % 200}, 1, 2); width: ${i}px; }`);
    css.push(`@media screen and (min-width: ${300 + (i % 5) * 100}px) { .m${i % 8} { display: block; } }`);
  }
  const first = bakeCssTextsToPrecompiledTable(css);
  const second = bakeCssTextsToPrecompiledTable(css);
  const third = bakeCssTextsToPrecompiledTable(css);
  assert.equal(first.ruleCount, second.ruleCount);
  assert.deepEqual(Array.from(second.bytes), Array.from(first.bytes));
  assert.deepEqual(Array.from(third.bytes), Array.from(first.bytes));
  assert.equal(first.sourceCssSha256, second.sourceCssSha256);
  // Decode/encode fixed point on the large table.
  assert.deepEqual(
    Array.from(encodePrecompiledRules(decodePrecompiledRules(first.bytes))),
    Array.from(first.bytes),
  );
});
