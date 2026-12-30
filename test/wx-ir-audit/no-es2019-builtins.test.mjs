import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  RULE_INFO,
  checkWxSources,
  scanSourceDetailed,
  scanSourceText,
  usageText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');
const ACORN_MJS_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'vendor', 'acorn', 'acorn.mjs');
const RULE = 'no-es2019-builtins';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-es2019-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFile(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  return abs;
}

function runCliProcess(args, cwd = AUDIT_DIR) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 60000,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function brokenFragment(code) {
  return `const s = 'unclosed\n${code}\n`;
}

function normalizeRulePositions(violations, lineShift) {
  return violations
    .map((v) => `${v.rule}@${v.line + lineShift}:${v.col}`)
    .sort();
}

const SINGLE_HIT_CASES = [
  ['Object.fromEntries(pairs);', 'fromEntries'],
  ['Object["fromEntries"](pairs);', '"fromEntries"'],
  ['Object.hasOwn(o, "k");', 'hasOwn'],
  ['Object.groupBy(xs, fn);', 'groupBy'],
  ['Promise.allSettled(ps);', 'allSettled'],
  ['Promise.any(ps);', 'any'],
  ['Promise.withResolvers();', 'withResolvers'],
  ['Promise.try(fn);', 'try'],
  ['Array.fromAsync(xs);', 'fromAsync'],
  ['Map.groupBy(xs, fn);', 'groupBy'],
  ['RegExp.escape(s);', 'escape'],
  ['Math.f16round(x);', 'f16round'],
  ['Atomics.waitAsync(ia, 0);', 'waitAsync'],
  ['Iterator.from(iter);', 'from'],
  ['BigInt("1");', 'BigInt'],
  ['new BigInt64Array(1);', 'BigInt64Array'],
  ['new BigUint64Array(1);', 'BigUint64Array'],
  ['new AggregateError(errs);', 'AggregateError'],
  ['new WeakRef(obj);', 'WeakRef'],
  ['new FinalizationRegistry(cb);', 'FinalizationRegistry'],
  ['structuredClone(value);', 'structuredClone'],
  ['const g = globalThis;', 'globalThis'],
  ['arr.flat();', 'flat'],
  ['arr.flatMap(fn);', 'flatMap'],
  ['str.trimStart();', 'trimStart'],
  ['str.trimEnd();', 'trimEnd'],
  ['str.matchAll(re);', 'matchAll'],
  ['str.replaceAll("a", "b");', 'replaceAll'],
  ['arr.at(-1);', 'at'],
  ['arr.findLast(fn);', 'findLast'],
  ['arr.findLastIndex(fn);', 'findLastIndex'],
  ['arr.toReversed();', 'toReversed'],
  ['arr.toSorted();', 'toSorted'],
  ['arr.toSpliced(0, 1);', 'toSpliced'],
  ['arr.with(0, 1);', 'with'],
  ['str.isWellFormed();', 'isWellFormed'],
  ['str.toWellFormed();', 'toWellFormed'],
  ['set.union(other);', 'union'],
  ['set.intersection(other);', 'intersection'],
  ['set.difference(other);', 'difference'],
  ['set.symmetricDifference(other);', 'symmetricDifference'],
  ['set.isSubsetOf(other);', 'isSubsetOf'],
  ['set.isSupersetOf(other);', 'isSupersetOf'],
  ['set.isDisjointFrom(other);', 'isDisjointFrom'],
  ['arr?.flatMap?.(fn);', 'flatMap'],
  ['arr["flatMap"](fn);', '"flatMap"'],
  ['Array.prototype.flatMap.call(arr, fn);', 'flatMap'],
  ['const f = String.prototype.trimStart;', 'trimStart'],
  ['const f = Uint8Array.prototype.at;', 'at'],
  ['const { fromEntries } = Object;', 'fromEntries'],
  ['const { allSettled } = Promise;', 'allSettled'],
  ['window.BigInt("1");', 'BigInt'],
];

test('RULE_INFO registers no-es2019-builtins as an error rule with docs and default policy', () => {
  const info = RULE_INFO.find((r) => r.rule === RULE);
  assert.ok(info, 'no-es2019-builtins must be listed in RULE_INFO');
  assert.equal(info.severity, 'error');
  assert.match(info.label, /ES2018/);
  assert.match(info.label, /ES2019/);
  assert.match(info.docs, /docs\/07-WEIXIN-PLATFORM-CONSTRAINTS\.md/);
  assert.match(usageText(), /no-es2019-builtins\s+error/);
});

test('ES2019+ globals, static members, and instance methods report rule, severity, and exact column', () => {
  for (const [code, marker] of SINGLE_HIT_CASES) {
    const violations = scanSourceText(code, 'case.mjs');
    assert.equal(violations.length, 1, `${code} => ${JSON.stringify(violations)}`);
    const v = violations[0];
    assert.equal(v.rule, RULE, code);
    assert.equal(v.severity, 'error', code);
    assert.equal(v.file, 'case.mjs', code);
    assert.equal(v.line, 1, code);
    assert.equal(v.col, code.indexOf(marker) + 1, `${code} column must point at ${marker}`);
    assert.equal(v.snippet, code, code);
  }
});

test('globalThis holder references report both the holder identifier and the ES2019+ member', () => {
  const direct = scanSourceText('globalThis.BigInt("1");', 'g.mjs');
  assert.deepEqual(direct.map((v) => [v.rule, v.line, v.col, v.severity]), [
    [RULE, 1, 1, 'error'],
    [RULE, 1, 12, 'error'],
  ]);

  const destructuredSrc = 'const { BigInt: big } = globalThis;';
  const destructured = scanSourceText(destructuredSrc, 'g.mjs');
  assert.deepEqual(destructured.map((v) => [v.rule, v.line, v.col]), [
    [RULE, 1, destructuredSrc.indexOf('BigInt') + 1],
    [RULE, 1, destructuredSrc.indexOf('globalThis') + 1],
  ]);
});

const CLEAN_CASES = [
  'Object.entries(o); Object.values(o); Object.keys(o); Object.assign({}, o); Object.create(null);',
  'Array.isArray(x); Array.from(xs); Array.of(1);',
  'Promise.resolve(1); Promise.all(ps); Promise.race(ps);',
  'const a = obj.flatMap; const b = obj.at; const c = obj.with;',
  'const o = { fromEntries: 1, hasOwn: 2, groupBy: 3, BigInt: 4, flatMap: 5, globalThis: 6 };',
  'class C { flatMap() {} at() {} static BigInt() {} } const d = new C();',
  'function flatMap(x) { return x; } function BigInt(x) { return x; }',
  'function f(BigInt) { return 1; } function g({ globalThis }) { return 1; }',
  'const s = "Object.fromEntries(x) arr.flatMap(f) BigInt(1) globalThis";',
  'const t = `template Object.fromEntries(x) Promise.allSettled(ps) arr.at(0)`;',
  '// comment Object.fromEntries(x) globalThis\n/* flatMap() BigInt() */',
  'const re = /Object\\.fromEntries|BigInt|\\.flatMap\\(/;',
  'str.padStart(2, "0"); str.padEnd(2, "0"); str.includes("a"); str.startsWith("a"); str.slice(1);',
  'arr.map(fn); arr.filter(fn); arr.reduce(fn, 0); arr.find(fn); arr.includes(1); arr.indexOf(1);',
  'set.add(1); set.has(1); set.delete(1); map.get("k"); map.set("k", 1);',
  'const { fromEntries: renameEntries } = otherObj;',
];

test('ES2018-era builtins, property keys, bindings, strings, comments, and regexes stay clean', () => {
  for (const code of CLEAN_CASES) {
    assert.deepEqual(scanSourceText(code, 'clean.mjs'), [], `${code} must stay clean`);
  }
});

const PARITY_CASES = [
  'Object.fromEntries(pairs);',
  'Object["fromEntries"](pairs);',
  'Object.hasOwn(o, "k");',
  'Promise.allSettled(ps);',
  'Promise.try(fn);',
  'Array.fromAsync(rows);',
  'BigInt("1");',
  'new AggregateError(errs);',
  'const g = globalThis;',
  'globalThis.BigInt("1");',
  'window.BigInt("1");',
  'arr.flatMap(fn);',
  'str.trimStart();',
  'arr.at(-1);',
  'arr.with(0, 1);',
  'arr?.flatMap?.(fn);',
  'Array.prototype.flatMap.call(arr, fn);',
  'const f = String.prototype.trimStart;',
  'function f(BigInt) { return 1; }',
  'const o = { fromEntries: 1, flatMap: 2, BigInt: 3 }; o.flatMap;',
];

test('tokenizer fallback matches AST positions for ES2019+ builtin shapes', () => {
  for (const code of PARITY_CASES) {
    const astViolations = scanSourceText(code, 'valid.mjs');
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true, `fixture must exercise tokenizer fallback: ${JSON.stringify(code)}`);
    assert.deepEqual(
      normalizeRulePositions(detailed.violations, -1),
      normalizeRulePositions(astViolations, 0),
      `fallback must match AST mode for ${JSON.stringify(code)}`,
    );
    assert.ok(detailed.violations.every((v) => v.rule === RULE && v.severity === 'error'));
  }
});

test('no-es2019-builtins honours rule severities, CLI exit codes, and --warn-only', () => {
  const src = 'const x = Object.fromEntries(pairs);\n';
  const col = src.indexOf('fromEntries') + 1;
  assert.equal(scanSourceText(src, 'a.mjs', { ruleSeverities: { [RULE]: 'off' } }).length, 0);
  const warn = scanSourceText(src, 'a.mjs', { ruleSeverities: { [RULE]: 'warn' } });
  assert.equal(warn.length, 1);
  assert.equal(warn[0].severity, 'warn');

  withTempDir((dir) => {
    const file = writeFile(dir, 'feat.mjs', src);
    const defaultCli = runCliProcess([file], dir);
    assert.equal(defaultCli.status, 1, `${defaultCli.stdout}\n${defaultCli.stderr}`);
    assert.match(defaultCli.stdout, new RegExp(`feat\\.mjs:1:${col} ERROR \\[${RULE}\\]`));
    assert.match(defaultCli.stdout, /FAIL: filesScanned=1, skipped=0, errors=1, warnings=0/);

    const offCli = runCliProcess([file, '--rules', `${RULE}:off`], dir);
    assert.equal(offCli.status, 0, `${offCli.stdout}\n${offCli.stderr}`);
    assert.match(offCli.stdout, /PASS: filesScanned=1/);

    const warnOnlyCli = runCliProcess([file, '--warn-only'], dir);
    assert.equal(warnOnlyCli.status, 0, `${warnOnlyCli.stdout}\n${warnOnlyCli.stderr}`);
    assert.match(warnOnlyCli.stdout, new RegExp(`WARN  \\[${RULE}\\]`));
    assert.match(warnOnlyCli.stdout, /warnings=1/);

    const report = checkWxSources({ inputs: [file], cwd: dir });
    assert.equal(report.pass, false);
    assert.equal(report.errorCount, 1);
    assert.equal(report.warnCount, 0);
    assert.equal(report.summaryByRule[RULE], 1);
    assert.equal(report.errorCount + report.warnCount, report.violations.length);
  });
});

test('default scan of src/ keeps legacy rules clean and reports only no-es2019-builtins', () => {
  const report = checkWxSources({ inputs: [path.join(AUDIT_DIR, 'src')], cwd: AUDIT_DIR });
  assert.equal(report.parseFallbackCount, 0, 'all audit/src files parse cleanly with Acorn');
  assert.equal(report.warnCount, 0);
  assert.equal(report.errorCount, report.violations.length);
  for (const [rule, count] of Object.entries(report.summaryByRule)) {
    if (rule === RULE) continue;
    assert.equal(count, 0, `${rule} must stay clean on src/`);
  }
  assert.equal(report.summaryByRule[RULE], report.violations.length);
  assert.equal(report.pass, report.violations.length === 0);
});

test('default audit over src/platform/wx runs full AST coverage and reports only configured rule matches', () => {
  const wxDir = path.join(AUDIT_DIR, 'src', 'platform', 'wx');
  const report = checkWxSources({ inputs: [wxDir], cwd: AUDIT_DIR });
  assert.ok(report.filesScanned > 0);
  assert.equal(report.filesAstParsed, report.filesScanned);
  assert.equal(report.parseFallbackCount, 0);
  assert.equal(report.pass, report.errorCount === 0);
  for (const v of report.violations) {
    assert.ok(RULE_INFO.some((r) => r.rule === v.rule), `known rule ${v.rule}`);
    assert.equal(v.severity, 'error');
    assert.equal(typeof v.snippet, 'string');
  }
  for (const [rule, count] of Object.entries(report.summaryByRule)) {
    if (rule === RULE) continue;
    assert.equal(count, 0, `${rule} must stay clean on src/platform/wx`);
  }
  assert.equal(report.errorCount, report.violations.length);

  const cli = runCliProcess([wxDir], AUDIT_DIR);
  assert.equal(cli.status, report.pass ? 0 : 1, `${cli.stdout}\n${cli.stderr}`);
  assert.match(cli.stdout, new RegExp(`filesScanned=${report.filesScanned}, skipped=0, errors=${report.errorCount}`));
});

test('default scan flags ES2019+ builtin sites in vendored acorn.mjs only under the new rule', () => {
  const report = checkWxSources({ inputs: [ACORN_MJS_PATH], cwd: AUDIT_DIR });
  assert.equal(report.parseFallbackCount, 0);
  assert.ok(report.violations.length > 0);
  assert.ok(report.violations.every((v) => v.rule === RULE && v.severity === 'error'));
  assert.equal(report.summaryByRule[RULE], report.violations.length);
  for (const [rule, count] of Object.entries(report.summaryByRule)) {
    if (rule === RULE) continue;
    assert.equal(count, 0, `${rule} must stay clean on vendored acorn.mjs`);
  }
});
