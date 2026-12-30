/**
 * M250 APR1 rule-table helpers: BASE_HIDE_RULES merge and pseudo-element scan.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parse as acornParse } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import { parseSelectorList } from '../../src/air-style/selector.mjs';
import {
  encodePrecompiledRules,
  decodePrecompiledRules,
} from '../../tools/air-compiler/precompiled-rules.mjs';
import { BASE_HIDE_RULES, NON_RENDERED_SELECTOR } from '../../src/air-assembly/css-text.mjs';
import {
  APR1_HEADER_BYTES,
  BASE_HIDE_RULES_APR1_HEX,
  getBaseHideRulesApr1Bytes,
  mergeApr1Rules,
  scanApr1Table,
} from '../../src/air-style/kernel-rules.mjs';
import {
  STYLE_KERNEL_RESOLVER_ERROR,
  StyleKernelResolverError,
} from '../../src/air-style/kernel-common.mjs';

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

function expectedBaseRule() {
  const source = BASE_HIDE_RULES[0];
  assert.equal(source.selector, NON_RENDERED_SELECTOR);
  const ast = parseSelectorList(source.selector);
  return {
    selector: ast,
    declarations: source.declarations.map((decl) => ({
      prop: decl.prop,
      value: decl.value,
      important: decl.important,
    })),
    media: null,
    specificity: ast.specificity.slice(),
    order: source.order,
  };
}

test('M250 BASE_HIDE_RULES APR1 constant decodes to the exact BASE_HIDE_RULES entry', () => {
  const bytes = getBaseHideRulesApr1Bytes();
  const decoded = decodePrecompiledRules(bytes);
  assert.equal(decoded.rules.length, 1);
  assert.deepEqual(decoded.rules[0], expectedBaseRule());
  // Returned bytes are a fresh copy: mutating them cannot poison later merges.
  const bytesCopy = getBaseHideRulesApr1Bytes();
  assert.notEqual(bytesCopy, bytes);
  bytesCopy[0] = 0x00;
  assert.equal(getBaseHideRulesApr1Bytes()[0], 0x41, 'cache not poisoned by caller mutation');
  assert.equal(scanApr1Table(getBaseHideRulesApr1Bytes()).ruleCount, 1);
  const scan = scanApr1Table(bytes);
  assert.equal(scan.ruleCount, 1);
  assert.equal(scan.flags, 0);
  assert.equal(scan.diagnosticCount, 0);
  assert.equal(scan.bucketCount, 0);
  assert.deepEqual(scan.pseudoElements, []);
  assert.equal(BASE_HIDE_RULES_APR1_HEX.length, bytes.length * 2);
  // Mutation teeth: flipping one byte must be detected by the scanner (data
  // integrity guard: an edited constant cannot silently drift from the rule).
  const mutated = bytes.slice();
  mutated[12] ^= 0x01;
  assert.throws(() => scanApr1Table(mutated), (err) => err instanceof StyleKernelResolverError
    && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID);
});

test('M250 mergeApr1Rules appends the base-hide rule with order preserved and scans pseudo elements', () => {
  const authorBytes = apr1Of([
    { selector: '.a', declarations: { color: '#112233' } },
    { selector: '.card::before', declarations: { content: '"x"', color: '#ff0000' } },
    { selector: '.b', media: { minWidth: 600 }, declarations: { display: 'flex' } },
    { selector: '.c::after', declarations: { color: '#00ff00' } },
  ]);
  const merged = mergeApr1Rules(authorBytes);
  assert.equal(merged.authorRuleCount, 4);
  assert.equal(merged.appendedRuleCount, 1);
  assert.equal(merged.ruleCount, 5);
  assert.deepEqual(merged.pseudoElements, ['::before', '::after']);

  const decoded = decodePrecompiledRules(merged.bytes);
  assert.equal(decoded.rules.length, 5);
  const authorDecoded = decodePrecompiledRules(authorBytes);
  assert.deepEqual(decoded.rules.slice(0, 4), authorDecoded.rules);
  assert.deepEqual(decoded.rules[4], expectedBaseRule());
  assert.equal(decoded.rules[4].order, -1000000);
  assert.ok(decoded.rules[4].order < decoded.rules[0].order, 'base-hide rule sorts below author rules');

  // Original bytes stay untouched; merge is a pure transformation.
  assert.deepEqual(decodePrecompiledRules(authorBytes).rules.length, 4);
  // Trailing metadata preservation: diagnostics + selector buckets keep their
  // byte positions (bucket rule indices are unchanged by the appended rule).
  const withMeta = apr1Of(
    [
      { selector: '.a', declarations: { color: '#112233' } },
      { selector: '.b', declarations: { display: 'flex' } },
    ],
    {
      diagnostics: [{ selectorKey: '.a', reason: 'kept' }],
      selectorBuckets: [{ key: 'class:a', ruleIndices: [0] }],
    },
  );
  const metaMerged = mergeApr1Rules(withMeta);
  const metaDecoded = decodePrecompiledRules(metaMerged.bytes);
  assert.equal(metaDecoded.rules.length, 3);
  assert.deepEqual(metaDecoded.diagnostics, [{ selectorKey: '.a', reason: 'kept' }]);
  assert.deepEqual(metaDecoded.selectorBuckets, [{ key: 'class:a', ruleIndices: [0] }]);
  assert.equal(metaDecoded.rules[2].order, -1000000);

  // includeBaseHideRules: false returns an identical copy with no appended rule.
  const plain = mergeApr1Rules(authorBytes, { includeBaseHideRules: false });
  assert.equal(plain.ruleCount, 4);
  assert.equal(plain.appendedRuleCount, 0);
  assert.deepEqual(Array.from(plain.bytes), Array.from(authorBytes));
  assert.notEqual(plain.bytes, authorBytes, 'returns a copy, not the caller buffer');
});

test('M250 mergeApr1Rules supports caller-supplied baseRulesApr1 tables', () => {
  const authorBytes = apr1Of([{ selector: '.a', declarations: { color: '#000000' } }]);
  const baseBytes = apr1Of([
    { selector: '.hide', declarations: { display: 'none' }, order: -500000 },
    { selector: '.hide::marker', declarations: { color: '#111111' }, order: -400000 },
  ]);
  const merged = mergeApr1Rules(authorBytes, { baseRulesApr1: baseBytes });
  assert.equal(merged.ruleCount, 3);
  assert.equal(merged.appendedRuleCount, 2);
  assert.deepEqual(merged.pseudoElements, ['::marker']);
  const decoded = decodePrecompiledRules(merged.bytes);
  assert.equal(decoded.rules.length, 3);
  assert.equal(decoded.rules[0].order, 0);
  assert.equal(decoded.rules[1].order, -500000);
  assert.equal(decoded.rules[2].order, -400000);
});

test('M250 scanApr1Table / mergeApr1Rules fail closed on malformed APR1 inputs', () => {
  const valid = apr1Of([{ selector: '.a', declarations: { color: '#000000' } }]);
  const expectInvalid = (bytes, label, options) => {
    assert.throws(
      () => mergeApr1Rules(bytes, options),
      (err) => err instanceof StyleKernelResolverError
        && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID,
      label,
    );
  };
  expectInvalid(new Uint8Array(0), 'empty bytes');
  expectInvalid(new Uint8Array(4), 'short magic');
  const badMagic = valid.slice();
  badMagic[0] = 0x58;
  expectInvalid(badMagic, 'bad magic');
  const badVersion = valid.slice();
  badVersion[4] = 2;
  expectInvalid(badVersion, 'bad version');
  const badFlags = valid.slice();
  badFlags[8] = 0x04;
  expectInvalid(badFlags, 'unknown flag bit');
  const trailing = Uint8Array.from([...valid, 0]);
  expectInvalid(trailing, 'trailing byte');
  for (const cut of [16, 20, valid.length - 1]) {
    expectInvalid(valid.slice(0, cut), `truncated at ${cut}`);
  }
  assert.throws(() => mergeApr1Rules('not bytes'), (err) => err instanceof StyleKernelResolverError
    && err.code === STYLE_KERNEL_RESOLVER_ERROR.RULES_INVALID);
  // A base table carrying diagnostics/buckets cannot be spliced rule-only.
  const baseWithDiag = apr1Of(
    [{ selector: '.base', declarations: { display: 'none' } }],
    { diagnostics: [{ reason: 'x' }] },
  );
  expectInvalid(valid, 'base table with diagnostics', { baseRulesApr1: baseWithDiag });
  // Corrupt selector AST tag inside a rule record is rejected before splicing.
  const corrupt = valid.slice();
  const ruleListTagOffset = APR1_HEADER_BYTES;
  corrupt[ruleListTagOffset] = 0x7f;
  expectInvalid(corrupt, 'corrupt list tag');
});

test('M311 kernel-rules source stays ES2018-parseable for the wx engine bundle', () => {
  const source = readFileSync(new URL('../../src/air-style/kernel-rules.mjs', import.meta.url), 'utf8');
  assert.doesNotThrow(
    () => acornParse(source, { ecmaVersion: 2018, sourceType: 'module' }),
    'kernel-rules.mjs must parse as ES2018 (tools/wx-build engine-bundle target)',
  );
});
