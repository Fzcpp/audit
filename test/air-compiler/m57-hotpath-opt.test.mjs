// M57 air-compiler hot-path optimizations: the memo/fast-path/codec changes
// must be behavior-identical to the pre-M57 implementations (parity against
// fresh uncached computation, byte-determinism, fail-closed decode, and the
// page-side cssText no-read). Timing is not asserted (wall-clock teeth are
// flaky); the structural assertions below fail if a memo is bypassed.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  normalizeMediaQuery,
  normalizeMediaCacheSize,
  clearNormalizeMediaCache,
  normalizeDeclaration,
  compileSelector,
  compileSelectorCached,
} from '../../tools/air-compiler/selector-compile.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { extractRulesFromPage } from '../../tools/air-compiler/css-extract.mjs';
import { adaptCompilerRulesToResolver } from '../../tools/air-compiler/rule-adapter.mjs';

test('M57 normalizeMediaQuery memo: shared view, structural parity, non-string path', () => {
  clearNormalizeMediaCache();
  const text = 'screen and (min-width: 600px) and (max-width: 900px)';
  const first = normalizeMediaQuery(text);
  assert.equal(normalizeMediaCacheSize(), 1);
  const second = normalizeMediaQuery(text);
  assert.equal(second, first, 'memo returns the shared result object');
  assert.deepEqual(first, { minWidth: 600, maxWidth: 900 });

  clearNormalizeMediaCache();
  assert.equal(normalizeMediaCacheSize(), 0);
  const fresh = normalizeMediaQuery(text);
  assert.notEqual(fresh, first);
  assert.deepEqual(fresh, first);

  // Unsupported-feature queries memoize too (pure function, never throws).
  const bad = normalizeMediaQuery('print and (hover: hover)');
  assert.equal(normalizeMediaQuery('print and (hover: hover)'), bad);
  assert.ok(Array.isArray(bad.unsupported) && bad.unsupported.length > 0);

  // Null / empty / non-string keep the legacy shapes and are not cached.
  assert.equal(normalizeMediaQuery(null), null);
  assert.equal(normalizeMediaQuery(undefined), null);
  assert.equal(normalizeMediaQuery(''), null);
  assert.deepEqual(normalizeMediaQuery(42), { unsupported: ['42'] });
  assert.deepEqual(normalizeMediaQuery(true), { unsupported: ['true'] });
});

test('M57 normalizeMediaQuery memo: multi-branch equality matches legacy JSON-key comparison', () => {
  clearNormalizeMediaCache();
  // Identical branches collapse to the single-branch result.
  assert.deepEqual(
    normalizeMediaQuery('(min-width: 100px), (min-width: 100px)'),
    { minWidth: 100 },
  );
  // Differing branches stay unsupported (fail-closed), never a widened range.
  const mixed = normalizeMediaQuery('(min-width: 100px), (min-width: 200px)');
  assert.deepEqual(mixed, { unsupported: ['(min-width: 100px), (min-width: 200px)'] });
  // A branch that matches everything (`screen`) nulls the whole query.
  assert.equal(normalizeMediaQuery('screen, (min-width: 100px)'), null);
});

test('M57 normalizeDeclaration fast path: clean inputs identical to legacy cleaning', () => {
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
  ];
  for (const [prop, value] of cases) {
    const got = normalizeDeclaration(prop, value);
    // Force the slow path by dirtying the input with a trailing `;` + spaces:
    // legacy cleaning strips them, so the result must match modulo `raw`.
    const slow = normalizeDeclaration(` ${prop} `, ` ${value}; `);
    assert.equal(got.prop, slow.prop, `${prop}: ${value}`);
    assert.equal(got.kind, slow.kind, `${prop}: ${value}`);
    assert.deepEqual(got.normalized, slow.normalized, `${prop}: ${value}`);
  }
  // Dirty inputs still take the legacy path end-to-end (whitespace collapse,
  // trailing-semicolon and !important stripping).
  assert.equal(normalizeDeclaration('width', '  12px ; ').normalized.value, 12);
  assert.equal(normalizeDeclaration('color', 'RED !IMPORTANT').kind, 'color');
  assert.equal(normalizeDeclaration(' width ', '12px').prop, 'width');
  assert.equal(normalizeDeclaration('--x', '  a  b  ').normalized, 'a b');
});

test('M57 compileSelectorCached still shares the M44 memo after ident-char fast paths', () => {
  const branch = 'div.card-1:hover > #main[data-x="1"]';
  const cached = compileSelectorCached(branch);
  assert.equal(compileSelectorCached(branch), cached);
  assert.deepEqual(cached, compileSelector(branch));
  assert.equal(cached.key, 'div.card-1:hover > #main[data-x="1"]');
  // Non-ASCII idents still parse (code-point fast path must not regress them).
  assert.equal(compileSelector('.\u00e9lan').ast.selectors[0].compounds[0].parts[0].name, '\u00e9lan');
  assert.throws(() => compileSelector('a::after'), /pseudo-elements are not supported/);
});

test('M57 APR1 codec: byte-deterministic under the pre-sized writer, subarray + ArrayBuffer decode parity', () => {
  const css = [
    '.a { color: #fff; width: 1px; }',
    '.b:hover > .c { margin: 0; }',
    '@media screen and (min-width: 600px) { .d { display: flex; } }',
  ];
  const one = encodePrecompiledRules(bakeCssTextsToPrecompiledTable(css).table);
  const two = encodePrecompiledRules(bakeCssTextsToPrecompiledTable(css).table);
  assert.deepEqual(Array.from(two), Array.from(one), 'identical input, identical bytes');

  const whole = decodePrecompiledRules(one);
  // Subarray view (non-zero byteOffset) must decode identically.
  const padded = new Uint8Array(one.length + 11);
  padded.set(one, 5);
  const sub = decodePrecompiledRules(padded.subarray(5, 5 + one.length));
  assert.deepEqual(sub, whole);
  // Bare ArrayBuffer input.
  const ab = one.buffer.slice(one.byteOffset, one.byteOffset + one.byteLength);
  assert.deepEqual(decodePrecompiledRules(ab), whole);
});

test('M57 APR1 codec: lone surrogates round-trip exactly (whole-buffer and subarray paths)', () => {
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
  const padded = new Uint8Array(bytes.length + 4);
  padded.set(bytes, 2);
  const sub = decodePrecompiledRules(padded.subarray(2, 2 + bytes.length));
  assert.equal(sub.rules[0].selector.selectors[0].parts[0].simples[0].name, 'a\uD800b');
  assert.equal(sub.rules[0].declarations[0].value, '\uDFFF');
});

test('M57 APR1 codec stays fail-closed: bad magic / truncation still throw after the codec fast paths', () => {
  const bytes = encodePrecompiledRules(bakeCssTextsToPrecompiledTable(['.a { color: red; }']).table);
  const badMagic = bytes.slice();
  badMagic[0] = 0;
  assert.throws(() => decodePrecompiledRules(badMagic), RangeError);
  assert.throws(() => decodePrecompiledRules(bytes.subarray(0, bytes.length - 3)), RangeError);
  assert.throws(() => decodePrecompiledRules(new Uint8Array(0)), RangeError);
});

test('M57 css-extract page collector no longer reads rule.cssText', async () => {
  let cssTextReads = 0;
  const style = {
    length: 1,
    item: (i) => (i === 0 ? 'color' : null),
    getPropertyValue: (prop) => (prop === 'color' ? 'red' : ''),
    getPropertyPriority: () => '',
  };
  const rule = {
    type: 1,
    selectorText: '.card',
    style,
    get cssText() {
      cssTextReads += 1;
      return '.card { color: red; }';
    },
  };
  const evaluateFn = async (pageFn) => pageFn({
    documentOverride: { styleSheets: [{ cssRules: [rule] }] },
  });
  const result = await extractRulesFromPage(evaluateFn);
  assert.equal(result.rules.length, 1);
  assert.equal(result.rules[0].selectorKey, '.card');
  assert.equal(cssTextReads, 0, 'collector must not re-serialize rule.cssText');
});

test('M57 rule-adapter declaration fast path: important suffix + color-function counting unchanged', () => {
  const rules = [{
    selectorKey: '.a',
    selectorAst: compileSelector('.a').ast,
    media: null,
    supports: null,
    container: null,
    order: 0,
    declarations: [
      { prop: 'color', raw: 'hsl(120, 100%, 25%)', important: true },
      { prop: 'color', raw: 'red !important', important: true },
      { prop: 'color', raw: 'red', important: true },
      { prop: 'width', raw: '10px', important: false },
    ],
  }];
  const adapted = adaptCompilerRulesToResolver(rules);
  assert.equal(adapted.rules.length, 1);
  const decls = adapted.rules[0].declarations;
  assert.equal(decls[0].value, 'hsl(120, 100%, 25%) !important');
  assert.equal(decls[1].value, 'red !important', 'already-important raw is not re-appended');
  assert.equal(decls[2].value, 'red !important');
  assert.equal(decls[3].value, '10px');
  assert.equal(adapted.stats.colorFunctionPassthroughCount, 1);
});

test('M57 end-to-end determinism: repeated bakes stay byte-identical with all memos warm', () => {
  const css = [];
  for (let i = 0; i < 60; i += 1) {
    css.push(`.r${i % 8} { color: rgb(${i % 200}, 1, 2); width: ${i}px; }`);
    css.push(`@media screen and (min-width: ${300 + (i % 5) * 100}px) { .m${i % 8} { display: block; } }`);
  }
  const first = bakeCssTextsToPrecompiledTable(css);
  const second = bakeCssTextsToPrecompiledTable(css);
  assert.equal(first.ruleCount, second.ruleCount);
  assert.deepEqual(Array.from(second.bytes), Array.from(first.bytes));
  assert.equal(first.sourceCssSha256, second.sourceCssSha256);
});
