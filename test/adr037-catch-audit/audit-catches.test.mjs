import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { maskNonCode, auditSource, auditFiles, mainCli } from '../../tools/adr037-catch-audit/audit-catches.mjs';

const BASE_SHA = 'ab8841a04ba8dea0a0abfa7f72010018c4ba61b2';
const TOOL_URL = new URL('../../tools/adr037-catch-audit/audit-catches.mjs', import.meta.url);
const SELF_URL = new URL(import.meta.url);
const REPO_ROOT = new URL('../../', import.meta.url);

function codesOf(result) {
  return result.violations.map((v) => v.code);
}

function warningCodesOf(result) {
  return result.warnings.map((w) => w.code);
}

function countNewlinePositions(text) {
  const positions = [];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') positions.push(i);
  }
  return positions;
}

test('CATCHAUDIT hygiene, BASE_SHA pin, exact exports and function arities', () => {
  assert.equal(BASE_SHA, 'ab8841a04ba8dea0a0abfa7f72010018c4ba61b2');
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);

  const toolRaw = fs.readFileSync(TOOL_URL, 'utf8');
  assert.equal(toolRaw.includes('\r'), false, 'tool source is pure LF');
  const forbiddenMod = 'child' + '_process';
  assert.equal(toolRaw.includes(forbiddenMod), false, 'tool never references child process module');
  assert.equal(toolRaw.includes('require('), false, 'tool has no CommonJS require');
  const nodeImports = [...toolRaw.matchAll(/from\s+['"]node:([^'"]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(nodeImports)].sort(), ['fs', 'path', 'url']);

  const selfRaw = fs.readFileSync(SELF_URL, 'utf8');
  assert.equal(selfRaw.includes('\r'), false, 'test file is pure LF');
  assert.equal(selfRaw.includes(forbiddenMod), false, 'test never references child process module');

  assert.equal(typeof maskNonCode, 'function');
  assert.equal(typeof auditSource, 'function');
  assert.equal(typeof auditFiles, 'function');
  assert.equal(typeof mainCli, 'function');
  assert.equal(maskNonCode.length, 1);
  assert.equal(auditSource.length, 2);
  assert.equal(auditFiles.length, 2);
  assert.equal(mainCli.length, 2);
});

test('maskNonCode preserves exact length and newline positions while blanking comments, strings and regex bodies', () => {
  const src = [
    'const a = 1; // try { } catch { return 1; } trailing comment',
    '/* multi-line comment with "quotes" and `ticks`',
    '   and } catch { } inside */',
    'const s1 = \'catch { "unterminated escape \\" still string\';',
    'const s2 = "try { return \\"globalThis\\"; }";',
    'const r1 = /catch\\s*\\{/g;',
    'return /[\\/]try[{}]/u.test(s1);',
    'const div = total / 2 / 1;',
    'const t = `raw try { catch {`;',
  ].join('\n');

  const masked = maskNonCode(src);
  assert.equal(masked.length, src.length);
  assert.deepEqual(countNewlinePositions(masked), countNewlinePositions(src));
  assert.equal(masked.includes('catch'), false, 'no catch keyword survives inside comments/strings/regex/templates');
  assert.equal(masked.includes('globalThis'), false, 'globalThis inside string is masked');
  assert.ok(masked.includes('const div = total / 2 / 1;'), 'division operators are preserved');
  assert.ok(masked.includes('return '), 'code outside literals is preserved');
  assert.ok(masked.includes('const a = 1;'), 'code before line comment is preserved');
});

test('allowed ADR-038 F2 shapes produce zero violations and advisory warnings never enter hard gate', () => {
  const allowedSources = [
    'function f() { try { a(); } finally { b(); } }',
    'function f() { try { a(); } catch (err) { clean(); throw err; } }',
    "function f() { try { a(); } catch (err) { throw new Foo('x', { cause: err }); } }",
    'function f() { try { a(); } catch (err) { for (const x of items) { continue; } throw err; } }',
    'function f() { try { a(); } catch (err) { const g = () => { return 1; }; g(); throw err; } }',
    'function f() { try { a(); } catch (err) { function cleanup() { return 1; } cleanup(); throw err; } }',
    'function f() { try { a(); } catch (err) { while (ok) { break; } throw err; } }',
    'function f() { try { a(); } catch (err) { throw makeTyped(err); } }',
    'function f() { try { a(); } catch (e) { throw lastErr; } }',
  ];
  for (const src of allowedSources) {
    const res = auditSource(src, 'allowed.mjs');
    assert.equal(res.violationCount, 0, `expected 0 violations for: ${src}; got ${JSON.stringify(res.violations)}`);
    assert.deepEqual(res.violations, []);
    assert.equal(res.warningCount, 0, `expected 0 warnings for: ${src}`);
  }

  const noCause = auditSource("try { a(); } catch (err) { throw new Foo('x'); }", 'warn.mjs');
  assert.equal(noCause.violationCount, 0);
  assert.equal(noCause.warningCount, 1);
  assert.deepEqual(warningCodesOf(noCause), ['THROW_WITHOUT_CAUSE_HINT']);

  const stringContainsCause = auditSource("try { a(); } catch (err) { throw new Foo('no cause here'); }", 'warn2.mjs');
  assert.equal(stringContainsCause.warningCount, 1, "'cause' inside string literal does not satisfy cause hint");

  const logsAndRethrow = auditSource('try { a(); } catch (err) { console.error(err); throw err; }', 'warn3.mjs');
  assert.equal(logsAndRethrow.violationCount, 0);
  assert.ok(warningCodesOf(logsAndRethrow).includes('CATCH_LOGS_AND_RETHROWS'));

  const condThrow = auditSource('try { a(); } catch (err) { if (err) { throw err; } }', 'warn4.mjs');
  assert.equal(condThrow.violationCount, 0);
  assert.deepEqual(warningCodesOf(condThrow), ['REVIEW_THROW_CONTROL_FLOW']);
});

test('each hard violation code is reported with exact stable string and accurate line/column', () => {
  const bareSrc = [
    'function f() {',
    '  try { a(); } catch { return null; }',
    '}',
  ].join('\n');
  const bare = auditSource(bareSrc, 'bare.mjs');
  const bareCodes = codesOf(bare);
  assert.ok(bareCodes.includes('BARE_CATCH_NO_BINDING'));
  assert.ok(bareCodes.includes('CATCH_RETURN'));
  assert.ok(bareCodes.includes('NO_THROW_IN_CATCH'));
  assert.ok(bareCodes.includes('ENDS_WITHOUT_THROW'));
  assert.equal(bare.violationCount, bare.violations.length);
  for (const v of bare.violations) {
    assert.equal(v.file, 'bare.mjs');
    assert.equal(v.line, 2, `${v.code} must point at line 2`);
    assert.ok(v.column >= 15 && v.column <= 30, `column ${v.column} near catch on line 2`);
    assert.equal(typeof v.snippet, 'string');
    assert.ok(v.snippet.includes('catch'));
  }
  const bareCodeEntry = bare.violations.find((v) => v.code === 'BARE_CATCH_NO_BINDING');
  assert.equal(bareCodeEntry.column, bareSrc.split('\n')[1].indexOf('catch') + 1);
  assert.equal(bare.byCode.BARE_CATCH_NO_BINDING, 1);

  const emptySrc = 'function f() {\n  try { a(); } catch (e) {}\n}\n';
  const empty = auditSource(emptySrc, 'empty.mjs');
  assert.deepEqual(codesOf(empty), ['EMPTY_CATCH', 'NO_THROW_IN_CATCH']);
  assert.equal(empty.violations[0].line, 2);
  assert.equal(empty.byCode.EMPTY_CATCH, 1);

  const semiOnly = auditSource('try { a(); } catch (e) { ; ; }', 'semi.mjs');
  assert.ok(codesOf(semiOnly).includes('EMPTY_CATCH'), 'semicolon-only body counts as empty');

  const retSrc = 'function f() {\n  try { a(); }\n  catch (e) {\n    return fallback();\n  }\n}';
  const ret = auditSource(retSrc, 'ret.mjs');
  assert.ok(codesOf(ret).includes('CATCH_RETURN'));
  assert.ok(codesOf(ret).includes('NO_THROW_IN_CATCH'));
  assert.ok(codesOf(ret).includes('ENDS_WITHOUT_THROW'));
  assert.equal(ret.violations.find((v) => v.code === 'CATCH_RETURN').line, 4);
  assert.equal(ret.violations.find((v) => v.code === 'ENDS_WITHOUT_THROW').line, 4);

  const contSrc = 'function f() {\n  for (let i = 0; i < 3; i++) {\n    try { f(); } catch (e) { continue; }\n  }\n}';
  const cont = auditSource(contSrc, 'cont.mjs');
  assert.ok(codesOf(cont).includes('CATCH_CONTINUE_OR_BREAK'));
  assert.ok(codesOf(cont).includes('NO_THROW_IN_CATCH'));
  assert.ok(codesOf(cont).includes('ENDS_WITHOUT_THROW'));
  assert.equal(cont.violations.find((v) => v.code === 'CATCH_CONTINUE_OR_BREAK').line, 3);

  const brkSrc = 'function f() {\n  label: {\n    try { f(); } catch (e) { break label; throw e; }\n  }\n}';
  const brk = auditSource(brkSrc, 'brk.mjs');
  assert.ok(codesOf(brk).includes('CATCH_CONTINUE_OR_BREAK'));
  assert.ok(!codesOf(brk).includes('NO_THROW_IN_CATCH'));
  assert.ok(!codesOf(brk).includes('ENDS_WITHOUT_THROW'));

  const logSrc = 'function f() {\n  try { a(); } catch (e) { log(e); }\n}';
  const log = auditSource(logSrc, 'log.mjs');
  assert.deepEqual(codesOf(log), ['NO_THROW_IN_CATCH', 'ENDS_WITHOUT_THROW']);
  assert.equal(log.violations[0].line, 2);

  const noThrowAfterCleanup = auditSource('try { a(); } catch (e) { cleanup(); doMore(); }', 'clean.mjs');
  assert.ok(codesOf(noThrowAfterCleanup).includes('NO_THROW_IN_CATCH'));
  assert.ok(codesOf(noThrowAfterCleanup).includes('ENDS_WITHOUT_THROW'));

  const ifWithoutBracesReturn = auditSource('try { a(); } catch (e) { if (e) return null; throw e; }', 'ifret.mjs');
  assert.ok(codesOf(ifWithoutBracesReturn).includes('CATCH_RETURN'), 'unbraced if return at top-level is flagged');
});

test('masking negatives: comment/string/template/regex decoys never trigger while adjacent real catch is caught at exact line', () => {
  const realCatchLine = 9;
  const src = [
    '// catch { return null; } and globalThis in line comment',
    '/* try { } catch { } globalThis */',
    '/* multi line',
    '   try { } catch { return 1; } */',
    'const a = "catch { return null }"; const b = \'globalThis try {\';',
    'const t = `try { } catch { return 1 } globalThis`;',
    'const re = /catch\\s*\\{[^}]*return/g;',
    'const div = 100 / 5;',
    'function bad() { try { a(); } catch { return null; } }',
    'function good() { try { a(); } catch (err) { throw err; } }',
  ].join('\n');
  assert.equal(src.split('\n')[realCatchLine - 1].includes('catch { return null; }'), true);

  const res = auditSource(src, 'decoys.mjs');
  assert.ok(res.violationCount >= 1, 'real adjacent catch must be caught');
  for (const v of res.violations) {
    assert.equal(v.line, realCatchLine, `unexpected violation at line ${v.line} (${v.code}) from masked decoy`);
  }
  assert.ok(codesOf(res).includes('BARE_CATCH_NO_BINDING'));
  assert.deepEqual(res.globalThisRefs, [], 'globalThis only in comments/strings/templates is not a code reference');

  const realRef = src + '\nconst g = globalThis;\n';
  const res2 = auditSource(realRef, 'with-global.mjs');
  assert.equal(res2.globalThisRefs.length, 1);
  assert.deepEqual(res2.globalThisRefs[0], { line: realCatchLine + 2, column: 11 });
});

test('nested template literals, comments and braces inside ${ } expressions do not break brace matching', () => {
  const src = [
    'const obj = `outer ${ { a: `inner ${x + `deep ${y}`}` } /* } */ } end ${ /* } */ ok ? "}" : `z ${ { b: 1 } }` } tail`;',
    'try { run(); } catch (err) { throw err; }',
    'try { run(); } catch { cleanup(); }',
  ].join('\n');

  const masked = maskNonCode(src);
  assert.equal(masked.length, src.length);
  assert.deepEqual(countNewlinePositions(masked), countNewlinePositions(src));
  assert.equal(masked.includes('inner'), false);
  assert.ok(masked.includes('x +'), 'expression inside nested template is preserved as code');

  const res = auditSource(src, 'nested-template.mjs');
  assert.ok(res.violations.length > 0, 'bad catch on line 3 detected after complex template');
  for (const v of res.violations) {
    assert.equal(v.line, 3, `expected violations only on line 3, got ${v.code} at ${v.line}`);
  }

  const exprGlobal = auditSource('const s = `${globalThis}`;', 'tpl-global.mjs');
  assert.equal(exprGlobal.globalThisRefs.length, 1, 'globalThis inside template ${ } expression is real code');

  const exprBadCatch = auditSource('const s = `${ (() => { try { f(); } catch { return 1; } })() }`;', 'tpl-catch.mjs');
  assert.ok(codesOf(exprBadCatch).includes('BARE_CATCH_NO_BINDING'), 'real catch inside template expression is audited');
});

test('globalThis counting uses identifier word boundaries on masked code only', () => {
  const src = [
    'const a = globalThis;',
    'const b = myglobalThis + globalThisExtra + _globalThis;',
    '// globalThis',
    '/* globalThis */',
    'const s = "globalThis";',
    'const r = /globalThis/;',
    'const t = `globalThis`;',
  ].join('\n');
  const res = auditSource(src, 'gt.mjs');
  assert.deepEqual(res.globalThisRefs, [{ line: 1, column: 11 }]);
  assert.equal(res.violationCount, 0);
});

test('mutation negatives: clean try/catch flips to violating when throw rethrow is replaced by fallback return', () => {
  const clean = [
    'export function loadThing() {',
    '  try {',
    '    return readRequired();',
    '  } catch (err) {',
    '    releaseHandle();',
    '    throw err;',
    '  }',
    '}',
  ].join('\n');

  const cleanRes = auditSource(clean, 'clean.mjs');
  assert.equal(cleanRes.violationCount, 0);
  assert.deepEqual(cleanRes.violations, []);

  const mutatedReturn = clean.replace('throw err;', 'return fallbackValue;');
  assert.notEqual(mutatedReturn, clean, 'mutation actually changed source');
  const mutRes1 = auditSource(mutatedReturn, 'mutated-return.mjs');
  assert.ok(mutRes1.violationCount >= 1, 'return fallback mutation is caught');
  assert.ok(codesOf(mutRes1).includes('CATCH_RETURN'));
  assert.ok(codesOf(mutRes1).includes('NO_THROW_IN_CATCH'));
  assert.ok(codesOf(mutRes1).includes('ENDS_WITHOUT_THROW'));

  const mutatedBare = clean.replace('catch (err)', 'catch');
  assert.notEqual(mutatedBare, clean);
  const mutRes2 = auditSource(mutatedBare, 'mutated-bare.mjs');
  assert.ok(codesOf(mutRes2).includes('BARE_CATCH_NO_BINDING'), 'dropping binding mutation is caught');

  const mutatedSwallow = clean.replace('throw err;', 'console.log(err);');
  assert.notEqual(mutatedSwallow, clean);
  const mutRes3 = auditSource(mutatedSwallow, 'mutated-swallow.mjs');
  assert.ok(codesOf(mutRes3).includes('NO_THROW_IN_CATCH'), 'swallow mutation is caught');

  const stringDecoy = clean.replace('releaseHandle();', 'const note = "catch { return 1; }"; releaseHandle();');
  assert.equal(auditSource(stringDecoy, 'string-decoy.mjs').violationCount, 0, 'string content mentioning catch is not flagged');
});

test('auditFiles reads fixture files, resolves rootDir, sorts deterministically and aggregates byCode/globalThisRefs', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-audit-test-'));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(tmp, 'b.mjs'), 'try { a(); } catch (e) { return 1; }\nconst x = globalThis;\n', 'utf8');
  fs.writeFileSync(path.join(tmp, 'a.mjs'), 'try { a(); } catch {}\n', 'utf8');
  fs.mkdirSync(path.join(tmp, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(tmp, 'sub', 'c.js'), 'try { a(); } finally { b(); }\n', 'utf8');

  const relFiles = ['sub/c.js', 'b.mjs', 'a.mjs'];
  const res1 = auditFiles(relFiles, { rootDir: tmp });
  const res2 = auditFiles(['a.mjs', 'b.mjs', 'sub/c.js'], { rootDir: tmp });

  assert.equal(res1.filesScanned, 3);
  assert.deepEqual(res1.violations, res2.violations, 'violation ordering is independent of input order');
  assert.deepEqual(res1.byCode, res2.byCode);
  assert.equal(res1.byCode.BARE_CATCH_NO_BINDING, 1);
  assert.equal(res1.byCode.CATCH_RETURN, 1);
  assert.equal(res1.violationCount, Object.values(res1.byCode).reduce((a, b) => a + b, 0));
  assert.equal(res1.warnings.length, res1.warningCount);
  assert.deepEqual(res1.globalThisRefs, [{ file: 'b.mjs', line: 2, column: 11 }]);
  assert.equal(res1.violations[0].file, 'a.mjs', 'sorted by file first');

  const absRes = auditFiles([path.join(tmp, 'a.mjs')]);
  assert.equal(absRes.filesScanned, 1);
  assert.ok(absRes.violationCount > 0);
});

test('real repository smoke check: auditFiles on 5 known src files completes fast with well-shaped report', () => {
  const repoRootPath = decodeURIComponent(REPO_ROOT.pathname).replace(/^\/([A-Za-z]:)/, '$1');
  const webhostDir = path.join(repoRootPath, 'src', 'air-webhost');
  const candidates = fs.readdirSync(webhostDir)
    .filter((name) => name.endsWith('.mjs'))
    .sort()
    .slice(0, 4)
    .map((name) => path.posix.join('src/air-webhost', name));
  candidates.push('src/air-web-boot/errors.mjs');
  assert.equal(candidates.length, 5);

  const t0 = performance.now();
  const report = auditFiles(candidates, { rootDir: repoRootPath });
  const elapsed = performance.now() - t0;

  assert.ok(elapsed < 1000, `auditFiles on 5 repo files took ${elapsed.toFixed(1)}ms (<1000ms required)`);
  assert.equal(report.filesScanned, 5);
  assert.equal(typeof report.violationCount, 'number');
  assert.ok(report.violationCount >= 0);
  assert.equal(typeof report.warningCount, 'number');
  assert.equal(Array.isArray(report.violations), true);
  assert.equal(Array.isArray(report.warnings), true);
  assert.equal(Array.isArray(report.globalThisRefs), true);
  assert.equal(typeof report.byCode, 'object');
  assert.equal(typeof report.blockViolationCount, 'number');
  assert.ok(report.blockViolationCount <= report.violationCount);
  assert.equal(report.uniqueBlocks.length, report.blockViolationCount);
  assert.equal(report.allowedL0Count, report.allowedL0.length);
  assert.equal(report.violations.length, report.violationCount);
  assert.equal(Object.values(report.byCode).reduce((a, b) => a + b, 0), report.violationCount);
  for (const ref of report.globalThisRefs) {
    assert.equal(typeof ref.file, 'string');
    assert.ok(Number.isInteger(ref.line) && ref.line >= 1);
    assert.ok(Number.isInteger(ref.column) && ref.column >= 1);
  }
});

test('blockId is stable per catch block and blockViolationCount aggregates unique violating blocks', (t) => {
  const oneBad = auditSource('function f() {\n  try { a(); } catch { return null; }\n}\n', 'one.mjs');
  assert.ok(oneBad.violationCount >= 2, `expected >=2 raw violations, got ${oneBad.violationCount}`);
  assert.equal(oneBad.violations.every((v) => typeof v.blockId === 'string' && v.blockId.length > 0), true);
  assert.equal(new Set(oneBad.violations.map((v) => v.blockId)).size, 1, 'all codes of one catch share blockId');
  assert.equal(oneBad.blockViolationCount, 1);

  const twoBadSrc = [
    'function f() { try { a(); } catch { return null; } }',
    'function g() {',
    '  try { b(); } catch { cleanup(); }',
    '}',
  ].join('\n');
  const twoBad = auditSource(twoBadSrc, 'two.mjs');
  assert.equal(twoBad.blockViolationCount, 2);
  assert.equal(new Set(twoBad.violations.map((v) => v.blockId)).size, 2, 'different catch blocks never share blockId');

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-audit-blocks-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'a.mjs'), 'try { a(); } catch { return null; }\n', 'utf8');
  fs.writeFileSync(path.join(tmp, 'b.mjs'), 'try { a(); } catch { return null; }\ntry { b(); } catch (e) {}\n', 'utf8');
  const agg = auditFiles(['b.mjs', 'a.mjs'], { rootDir: tmp });
  assert.equal(agg.violationCount > agg.blockViolationCount, true);
  assert.equal(agg.blockViolationCount, 3);
  assert.equal(agg.uniqueBlocks.length, 3);
  assert.equal(agg.pass, false);
  assert.deepEqual(agg.uniqueBlocks.map((b) => b.blockId), [...new Set(agg.violations.map((v) => v.blockId))].sort());
  for (const ub of agg.uniqueBlocks) {
    assert.equal(typeof ub.file, 'string');
    assert.ok(Number.isInteger(ub.line) && ub.line >= 1);
    assert.equal(Array.isArray(ub.codes), true);
    assert.deepEqual(ub.codes, [...new Set(ub.codes)].sort());
    assert.equal(typeof ub.snippet, 'string');
  }
});

test('strict L0 allow marker exempts only nearby well-formed markers and dedupes per block', () => {
  const goodMarker = '// catch-audit-allow: L0-json-parse Public JSON helper returns null on syntax error per API contract';
  const badTry = 'try { return JSON.parse(s); } catch { return null; }';

  const adjacent = auditSource(`${goodMarker}\n${badTry}\n`, 'l0-adj.mjs');
  assert.equal(adjacent.blockViolationCount, 0);
  assert.equal(adjacent.violationCount, 0);
  assert.deepEqual(adjacent.violations, []);
  assert.equal(adjacent.allowedL0.length, 1);
  assert.equal(adjacent.allowedL0[0].reason, 'L0-json-parse');
  assert.equal(adjacent.allowedL0[0].note, 'Public JSON helper returns null on syntax error per API contract');
  assert.equal(adjacent.allowedL0[0].line, 2);
  assert.ok(Array.isArray(adjacent.allowedL0[0].codes) && adjacent.allowedL0[0].codes.length >= 2);

  const threeAway = auditSource(`${goodMarker}\n// line 2\nconst pad = 1;\n${badTry}\n`, 'l0-3.mjs');
  assert.equal(threeAway.allowedL0.length, 1);
  assert.equal(threeAway.blockViolationCount, 0);

  const sixAway = auditSource(`${goodMarker}\n// l2\n// l3\n// l4\n// l5\n// l6\n${badTry}\n`, 'l0-6.mjs');
  assert.equal(sixAway.blockViolationCount, 1);
  assert.equal(sixAway.allowedL0.length, 0);

  const malformedCases = [
    '// catch-audit-allow: L0-x short\n' + badTry,
    '// catch-audit-allow: json-parse Public JSON helper returns null on syntax error per API contract\n' + badTry,
    '// catch-audit-allow: L0-Json-Parse Public JSON helper returns null on syntax error per API contract\n' + badTry,
    '// catch-audit-allow: L0-json-parse Public JSON helper returns null on syntax error per API contract\n// catch-audit-allow: L0-json-parse short\n' + badTry,
  ];
  for (const src of malformedCases) {
    const res = auditSource(src, 'l0-bad.mjs');
    assert.equal(res.blockViolationCount, 1, `malformed marker must not exempt: ${src.split('\n')[0]}`);
    assert.equal(res.allowedL0.length, 0);
  }

  const multiMarkers = auditSource(
    `${goodMarker}\n// catch-audit-allow: L0-other-reason Another sufficiently long explanation for this block\n${badTry}\n`,
    'l0-multi.mjs',
  );
  assert.equal(multiMarkers.allowedL0.length, 1, 'deduped one entry per blockId');
  assert.equal(multiMarkers.allowedL0[0].reason, 'L0-other-reason', 'closest valid marker within 3 lines wins');

  const cleanWithMarker = auditSource(`${goodMarker}\ntry { a(); } catch (err) { throw err; }\n`, 'l0-clean.mjs');
  assert.equal(cleanWithMarker.allowedL0.length, 0, 'clean catch has no violating codes to exempt');
  assert.equal(cleanWithMarker.violationCount, 0);
});

test('mainCli gate exit code follows blockViolationCount, inventory exits 0, JSON report and top files use unique blocks', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-audit-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(tmp, 'src', 'dirty.mjs'),
    'try { a(); } catch { return null; }\ntry { b(); } catch { return null; }\n',
    'utf8',
  );
  fs.writeFileSync(path.join(tmp, 'src', 'clean.mjs'), 'try { a(); } catch (err) { throw err; }\n', 'utf8');

  const out = [];
  const io = { cwd: tmp, writeOut: (s) => out.push(s) };
  assert.equal(mainCli(['--root', tmp], io), 1, 'dirty fixture fails gate');
  const stdout = out.join('');
  assert.match(stdout, /blockViolationCount=2 \(raw violations=\d+, filesScanned=2, allowedL0=0, allowedL2=0, globalThisRefs=\d+\)/);
  assert.ok(stdout.includes('byCode:'));
  assert.ok(stdout.includes('top 10 files by unique block count:'));
  assert.ok(stdout.includes('2\tsrc/dirty.mjs'));

  assert.equal(mainCli(['--root', tmp, '--inventory', '--json', 'out/report.json'], io), 0, 'inventory always exits 0');
  const report = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'report.json'), 'utf8'));
  assert.equal(report.blockViolationCount, 2);
  assert.equal(report.uniqueBlocks.length, 2);
  assert.equal(report.allowedL0Count, 0);
  assert.deepEqual(report.allowedL0, []);
  assert.equal(report.allowedL2Count, 0);
  assert.deepEqual(report.allowedL2, []);
  assert.equal(report.pass, false);

  fs.writeFileSync(
    path.join(tmp, 'src', 'dirty.mjs'),
    '// catch-audit-allow: L0-json-parse Public JSON helper returns null on syntax error per API contract\ntry { a(); } catch { return null; }\n\n\n\ntry { b(); } catch { cleanup(); }\n',
    'utf8',
  );
  assert.equal(mainCli(['--root', tmp], io), 1, 'remaining un-exempted block still fails gate');
  assert.equal(mainCli(['--root', tmp, '--json', 'out/report2.json'], io), 1);
  const report2 = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'report2.json'), 'utf8'));
  assert.equal(report2.blockViolationCount, 1);
  assert.equal(report2.allowedL0Count, 1);
  assert.equal(report2.allowedL0[0].reason, 'L0-json-parse');
  assert.equal(report2.violations.every((v) => v.blockId !== report2.allowedL0[0].blockId), true);

  fs.writeFileSync(
    path.join(tmp, 'src', 'dirty.mjs'),
    '// catch-audit-allow: L0-json-parse Public JSON helper returns null on syntax error per API contract\ntry { a(); } catch { return null; }\n',
    'utf8',
  );
  assert.equal(mainCli(['--root', tmp], io), 0, 'fully exempted fixture passes gate');
});

test('L2 explicit callback allow marker exempts only its block into separate allowedL2 accounting', (t) => {
  const l2Marker = '// catch-audit-allow: L2-explicit-callback caller onError handles listener errors';
  const l2Src = `${l2Marker}\ntry { cb(); } catch (err) { onError(err); }\n`;

  const res = auditSource(l2Src, 'l2-ok.mjs');
  assert.equal(res.blockViolationCount, 0);
  assert.equal(res.allowedL0Count, 0);
  assert.deepEqual(res.allowedL0, []);
  assert.equal(res.allowedL2Count, 1);
  assert.equal(res.allowedL2.length, 1);
  assert.equal(res.violations.length, 0);
  assert.equal(res.violationCount, 0);
  assert.equal(res.pass, true);
  assert.equal(res.allowedL2[0].reason, 'L2-explicit-callback');
  assert.equal(res.allowedL2[0].note, 'caller onError handles listener errors');
  assert.equal(res.allowedL2[0].line, 2);
  assert.equal(res.allowedL2[0].file, 'l2-ok.mjs');
  assert.equal(typeof res.allowedL2[0].blockId, 'string');
  assert.ok(Array.isArray(res.allowedL2[0].codes) && res.allowedL2[0].codes.includes('NO_THROW_IN_CATCH'));
  assert.equal(Object.prototype.hasOwnProperty.call(res.allowedL2[0], 'slug'), false);

  const mixedSrc = [
    '// catch-audit-allow: L2-explicit-callback caller onError handles listener errors',
    'try { cb2(); } catch (err) { onError(err); }',
    '',
    '',
    '// catch-audit-allow: L0-json-parse Public JSON helper returns null on syntax error per API contract',
    'try { JSON.parse(s); } catch { return null; }',
  ].join('\n');
  const mixed = auditSource(mixedSrc, 'mixed.mjs');
  assert.equal(mixed.blockViolationCount, 0);
  assert.equal(mixed.allowedL0Count, 1);
  assert.equal(mixed.allowedL2Count, 1);
  assert.equal(mixed.allowedL0[0].reason, 'L0-json-parse');
  assert.equal(mixed.allowedL2[0].reason, 'L2-explicit-callback');
  assert.deepEqual(
    mixed.allowedL2.map((e) => e.blockId),
    [...mixed.allowedL2.map((e) => e.blockId)].sort(),
    'allowedL2 is sorted by blockId asc',
  );
  assert.notEqual(mixed.allowedL2[0].blockId, mixed.allowedL0[0].blockId);

  const cleanWithL2 = auditSource(`${l2Marker}\ntry { cb(); } catch (err) { onError(err); throw err; }\n`, 'l2-clean.mjs');
  assert.equal(cleanWithL2.allowedL2Count, 0, 'clean catch has no violating codes to exempt');
  assert.equal(cleanWithL2.violationCount, 0);

  const threeAway = auditSource(`${l2Marker}\n// pad 1\nconst pad = 1;\ntry { cb(); } catch (err) { onError(err); }\n`, 'l2-3.mjs');
  assert.equal(threeAway.allowedL2Count, 1);
  assert.equal(threeAway.blockViolationCount, 0);

  const fourAway = auditSource(`${l2Marker}\n// p1\n// p2\nconst pad = 1;\ntry { cb(); } catch (err) { onError(err); }\n`, 'l2-4.mjs');
  assert.equal(fourAway.allowedL2Count, 0);
  assert.equal(fourAway.blockViolationCount, 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-audit-l2-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'b.mjs'), `${l2Marker}\ntry { cb(); } catch (err) { onError(err); }\n`, 'utf8');
  fs.writeFileSync(path.join(tmp, 'a.mjs'), `${l2Marker}\ntry { cb(); } catch (err) { onError(err); }\n`, 'utf8');
  const agg = auditFiles(['b.mjs', 'a.mjs'], { rootDir: tmp });
  assert.equal(agg.allowedL2Count, 2);
  assert.equal(agg.allowedL2.length, 2);
  assert.equal(agg.allowedL0Count, 0);
  assert.equal(agg.blockViolationCount, 0);
  assert.equal(agg.violationCount, 0);
  assert.equal(agg.pass, true);
  assert.deepEqual(agg.allowedL2.map((e) => e.file), ['a.mjs', 'b.mjs']);
});

test('malformed L2 markers and strict nearest catch-audit-allow line never exempt', () => {
  const badTry = 'try { cb(); } catch (err) { onError(err); }';
  const malformedMarkers = [
    '// catch-audit-allow: L2-explicit-callback ok',
    '// catch-audit-allow: L2-explicit-callback 12345',
    '// catch-audit-allow: L2-Explicit caller onError handles listener errors',
    '// catch-audit-allow: L2-explicit-callback',
    '// catch-audit-allow: L1-explicit-callback caller onError handles listener errors',
  ];
  for (const marker of malformedMarkers) {
    const res = auditSource(`${marker}\n${badTry}\n`, 'l2-bad.mjs');
    assert.equal(res.blockViolationCount, 1, `malformed L2 marker must not exempt: ${marker}`);
    assert.equal(res.allowedL2Count, 0);
    assert.deepEqual(res.allowedL2, []);
    assert.equal(res.allowedL0Count, 0);
    assert.equal(res.pass, false);
  }

  const validL0AtMinus2 = [
    '// catch-audit-allow: L0-json-parse Public JSON helper returns null on syntax error per API contract',
    '// catch-audit-allow: L2-bad x',
    badTry,
  ].join('\n');
  const blockedL0 = auditSource(validL0AtMinus2, 'l2-block-l0.mjs');
  assert.equal(blockedL0.blockViolationCount, 1, 'closer malformed L2 line blocks older valid L0 marker');
  assert.equal(blockedL0.allowedL0Count, 0);
  assert.equal(blockedL0.allowedL2Count, 0);

  const validL2BlockedByInvalidL0 = [
    '// catch-audit-allow: L2-explicit-callback caller onError handles listener errors',
    '// catch-audit-allow: L0-bad x',
    badTry,
  ].join('\n');
  const blockedL2 = auditSource(validL2BlockedByInvalidL0, 'l0-block-l2.mjs');
  assert.equal(blockedL2.blockViolationCount, 1, 'closer malformed L0 line blocks older valid L2 marker');
  assert.equal(blockedL2.allowedL0Count, 0);
  assert.equal(blockedL2.allowedL2Count, 0);
});

test('L2 exempted block still reports globalThis references and never mixes into allowedL0', () => {
  const src = [
    '// catch-audit-allow: L2-explicit-callback globalThis listener callback routes errors via caller hook',
    'try { globalThis.cb(); } catch (err) { globalThis.onError(err); }',
  ].join('\n');
  const res = auditSource(src, 'l2-gt.mjs');
  assert.equal(res.blockViolationCount, 0);
  assert.equal(res.violations.length, 0);
  assert.equal(res.allowedL0Count, 0);
  assert.equal(res.allowedL2Count, 1);
  assert.equal(res.pass, true);
  assert.equal(res.globalThisRefs.length, 2, 'globalThisRefs are still counted on exempted L2 blocks');
  assert.deepEqual(res.globalThisRefs, [{ line: 2, column: 7 }, { line: 2, column: 40 }]);
});

test('mainCli gate exit code and JSON report handle allowedL2 separately from allowedL0', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'catch-audit-l2-cli-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.mkdirSync(path.join(tmp, 'src'), { recursive: true });
  const fixturePath = path.join(tmp, 'src', 'listener.mjs');
  const l2Only = '// catch-audit-allow: L2-explicit-callback caller onError handles listener errors\ntry { cb(); } catch (err) { onError(err); }\n';

  fs.writeFileSync(fixturePath, l2Only, 'utf8');
  const out = [];
  const io = { cwd: tmp, writeOut: (s) => out.push(s) };

  assert.equal(mainCli(['--root', tmp, '--json', 'out/l2-report.json'], io), 0, 'only valid L2 block passes gate');
  const stdout = out.join('');
  assert.match(stdout, /blockViolationCount=0 \(raw violations=0, filesScanned=1, allowedL0=0, allowedL2=1, globalThisRefs=0\)/);
  const report = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'l2-report.json'), 'utf8'));
  assert.equal(report.blockViolationCount, 0);
  assert.equal(report.pass, true);
  assert.equal(report.allowedL0Count, 0);
  assert.deepEqual(report.allowedL0, []);
  assert.equal(report.allowedL2Count, 1);
  assert.equal(report.allowedL2.length, 1);
  assert.equal(report.allowedL2[0].reason, 'L2-explicit-callback');
  assert.deepEqual(report.violations, []);

  fs.writeFileSync(fixturePath, `${l2Only}\n\n\n\ntry { other(); } catch { return null; }\n`, 'utf8');
  assert.equal(mainCli(['--root', tmp, '--json', 'out/l2-mixed-report.json'], io), 1, 'unexempted block alongside L2 block fails gate');
  const mixedReport = JSON.parse(fs.readFileSync(path.join(tmp, 'out', 'l2-mixed-report.json'), 'utf8'));
  assert.equal(mixedReport.blockViolationCount, 1);
  assert.equal(mixedReport.allowedL2Count, 1);
  assert.equal(mixedReport.allowedL0Count, 0);
  assert.equal(mixedReport.pass, false);
  assert.equal(mixedReport.violations.every((v) => v.blockId !== mixedReport.allowedL2[0].blockId), true);
  assert.equal(mainCli(['--root', tmp, '--inventory'], io), 0, 'inventory mode exits 0 even with unexempted blocks');

  fs.writeFileSync(fixturePath, '// catch-audit-allow: L2-explicit-callback bad\ntry { cb(); } catch (err) { onError(err); }\n', 'utf8');
  assert.equal(mainCli(['--root', tmp], io), 1, 'malformed L2 marker fails gate');
});
