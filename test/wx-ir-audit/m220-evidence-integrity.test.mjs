import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  checkWxSources,
  parseCheckWxSourcesArgs,
  scanSourceDetailed,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');

const E = 'ev' + 'al';
const FN = 'Func' + 'tion';
const TD = 'Text' + 'Decoder';
const TE = 'Text' + 'Encoder';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-m220-'));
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

function runCliProcess(args, cwd) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function rulesOf(src, fileName = 'case.mjs') {
  return scanSourceText(src, fileName).map((v) => v.rule);
}

function brokenFragment(code) {
  return `const s = 'unclosed\n${code}\n`;
}

test('indirect references and computed global accesses are flagged in AST mode (M220)', () => {
  const positives = [
    [`(0, ${E})(userCode);`, 'no-eval'],
    [`const e = ${E}; e(userCode);`, 'no-eval'],
    [`const F = ${FN}; new F('x');`, 'no-new-function'],
    [`${FN}.call(null, 'x');`, 'no-new-function'],
    [`window["${E}"](x);`, 'no-eval'],
    [`new globalThis["${TD}"]();`, 'no-text-decoder'],
    [`const { ${E}: run } = window; run(x);`, 'no-eval'],
    [`({ ${E}: run } = window);`, 'no-eval'],
    [`const { ${TE}: enc } = globalThis;`, 'no-text-encoder'],
    [`const { compileStreaming } = WebAssembly;`, 'no-wasm-streaming'],
    [`WebAssembly["compileStreaming"](fetch(u));`, 'no-wasm-streaming'],
    [`const { inflate } = zlib;`, 'no-runtime-inflate'],
    [`zlib["inflate"](buf);`, 'no-runtime-inflate'],
  ];
  for (const [src, rule] of positives) {
    const hits = rulesOf(src).filter((r) => r === rule);
    assert.equal(hits.length, 1, `${src} must flag ${rule} exactly once in AST mode, got ${JSON.stringify(rulesOf(src))}`);
  }

  assert.deepEqual(scanSourceText(`(0, ${E})(userCode);`, 'c.mjs')[0], {
    file: 'c.mjs',
    line: 1,
    col: 5,
    rule: 'no-eval',
    severity: 'error',
    snippet: `(0, ${E})(userCode);`,
  });
  const computedCol = `window["${E}"](x);`.indexOf('"') + 1;
  assert.equal(scanSourceText(`window["${E}"](x);`, 'c.mjs')[0].col, computedCol);

  const negatives = [
    `obj["${E}"](x);`,
    `const holder = { ${E}: 1, ${TD}: 2, ${FN}: 3 };`,
    `class C { ${E}() {} ${FN}() {} }`,
    'typeof WebAssembly.instantiateStreaming === "function";',
    'function compileStreaming(x) { return x; }',
    'const t = cond ? 1 : 2;',
  ];
  for (const src of negatives) {
    assert.deepEqual(rulesOf(src), [], `${src} must stay clean in AST mode`);
  }
});

test('tokenizer fallback matches AST mode for indirect references, computed members, and clean cases (M220)', () => {
  const positives = [
    [`(0, ${E})(userCode);`, 'no-eval'],
    [`const e = ${E}; e(userCode);`, 'no-eval'],
    [`const t = ${E}?.(userCode);`, 'no-eval'],
    [`const F = ${FN}; new F('x');`, 'no-new-function'],
    [`${FN}.call(null, 'x');`, 'no-new-function'],
    [`window["${E}"](x);`, 'no-eval'],
    [`new globalThis["${TD}"]();`, 'no-text-decoder'],
    [`WebAssembly["compileStreaming"](fetch(u));`, 'no-wasm-streaming'],
    ['WebAssembly.compileStreaming(fetch(u));', 'no-wasm-streaming'],
    [`zlib["inflate"](buf);`, 'no-runtime-inflate'],
  ];
  for (const [code, rule] of positives) {
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true, `${code} must exercise tokenizer fallback`);
    const hits = detailed.violations.filter((v) => v.rule === rule);
    assert.equal(hits.length, 1, `${code} must flag ${rule} exactly once in fallback, got ${JSON.stringify(detailed.violations)}`);
  }

  const dedupeCases = [
    [`new window.${FN}('x');`, 'no-new-function'],
    [`window.${E}(x);`, 'no-eval'],
    [`new window.${TD}();`, 'no-text-decoder'],
  ];
  for (const [code, rule] of dedupeCases) {
    const hits = scanSourceDetailed(brokenFragment(code), 'broken.js').violations.filter((v) => v.rule === rule);
    assert.equal(hits.length, 1, `${code} must report ${rule} once, not duplicate, got ${JSON.stringify(hits)}`);
  }

  const negatives = [
    'function compileStreaming(x) { return x; }',
    `obj.${E}(x);`,
    `const o = { ${TD}: 1 };`,
    `const o = { ${E}: 1 };`,
    `class Clean { static ${E}() {} ${TD}() {} }`,
    'typeof WebAssembly.instantiateStreaming === "function";',
    'const re = /' + E + '/;',
  ];
  for (const code of negatives) {
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true);
    assert.deepEqual(detailed.violations, [], `${code} must stay clean in fallback, got ${JSON.stringify(detailed.violations)}`);
  }
});

test('reports annotate static-scan evidence boundary, coverage, and excluded files (M220)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'clean.mjs', 'export const value = 1;\n');
    writeFile(dir, 'partial.mjs', 'interface Props { text: string }\nconst x: Props = { text: "a" };\n');
    writeFile(dir, 'excluded.mjs', `export const bad = ${E}('x');\n`);
    writeFile(dir, 'keep.txt', 'not scanned by directory traversal\n');

    const report = checkWxSources({ inputs: [dir], cwd: dir, allowFile: ['excluded.mjs'] });
    assert.equal(report.schemaVersion, 'wx-ir-audit-report/1');
    assert.equal(report.tool, 'wx-ir-audit/check-wx-sources');
    assert.equal(report.evidenceClass, 'static-source-scan');
    assert.equal(report.staticScanOnly, true);
    assert.equal(report.wxPlatformAcceptance, false);
    assert.deepEqual(report.wxEvidenceTiers, []);
    assert.match(report.evidenceBoundary, /static source scan only/i);
    assert.match(report.evidenceBoundary, /not.*package/i);
    assert.match(report.evidenceBoundary, /error-severity/i);
    assert.match(report.evidenceBoundary, /L1/i);
    assert.match(report.evidenceBoundary, /L2/i);
    assert.match(report.evidenceBoundary, /L3/i);
    assert.match(report.evidenceBoundary, /L4/i);
    assert.deepEqual(report.excludedFiles, ['excluded.mjs']);
    assert.equal(report.skippedFiles, 1);
    assert.equal(report.filesMatched, 3);
    assert.equal(report.filesScanned, 2);
    assert.equal(report.filesAstParsed, 1);
    assert.equal(report.parseFallbackCount, 1);
    assert.equal(report.parseCoverage, 'partial-tokenizer-fallback');
    assert.deepEqual(report.extensions, ['.js', '.mjs', '.cjs']);

    const cleanDir = path.join(dir, 'clean-only');
    writeFile(cleanDir, 'ok.mjs', 'export const ok = 2;\n');
    const cleanReport = checkWxSources({ inputs: [cleanDir], cwd: dir });
    assert.equal(cleanReport.parseCoverage, 'full-ast');
    assert.equal(cleanReport.filesAstParsed, 1);
    assert.deepEqual(cleanReport.excludedFiles, []);
    assert.equal(cleanReport.pass, true);

    const outJson = path.join(dir, 'cli-report.json');
    const cli = runCliProcess([cleanDir, '--out', outJson], dir);
    assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stdout, /evidence boundary: static source scan only/i);
    assert.match(cli.stdout, /not wx platform acceptance/i);
    const saved = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(saved.staticScanOnly, true);
    assert.equal(saved.wxPlatformAcceptance, false);
    assert.equal(saved.evidenceClass, 'static-source-scan');
    assert.equal(saved.parseCoverage, 'full-ast');
  });
});

test('directory traversal follows symlinks without cycles and rejects dangling links (M220)', () => {
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  withTempDir((dir) => {
    const external = path.join(dir, 'external');
    writeFile(external, 'evil.js', `export const bad = ${E}('payload');\n`);

    const root = path.join(dir, 'root');
    writeFile(root, 'ok.js', 'export const ok = 1;\n');
    fs.symlinkSync(external, path.join(root, 'linked'), dirLinkType);
    fs.symlinkSync(root, path.join(root, 'loop'), dirLinkType);

    const report = checkWxSources({ inputs: [root], cwd: dir });
    assert.equal(report.filesScanned, 2, `symlinked directory must be traversed once: ${JSON.stringify(report)}`);
    assert.equal(report.violations.length, 1);
    assert.equal(report.violations[0].rule, 'no-eval');
    assert.equal(report.violations[0].file, 'root/linked/evil.js');
    assert.equal(report.pass, false);

    const danglingRoot = path.join(dir, 'dangling-root');
    writeFile(danglingRoot, 'clean.js', 'export const ok = 3;\n');
    fs.symlinkSync(path.join(dir, 'missing-target'), path.join(danglingRoot, 'dangling'), dirLinkType);

    assert.throws(
      () => checkWxSources({ inputs: [danglingRoot], cwd: dir }),
      (err) => err && (err.code === 'WX_AUDIT_ENTRY_UNREADABLE' || err.code === 'WX_AUDIT_TARGET_NOT_FOUND') && /dangling/i.test(err.message),
    );
    const cli = runCliProcess([danglingRoot], dir);
    assert.equal(cli.status, 2, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stderr, /dangling/i);
  });
});

test('CLI output path safety refuses overwrites, source collisions, and scanned-extension outputs (M220)', () => {
  withTempDir((dir) => {
    const srcDir = path.join(dir, 'src');
    const appFile = writeFile(srcDir, 'app.js', 'export const ok = 1;\n');
    const existing = writeFile(dir, 'report.json', '{"sentinel":"keep"}\n');

    const refused = runCliProcess([srcDir, '--out', existing], dir);
    assert.equal(refused.status, 2, `${refused.stdout}\n${refused.stderr}`);
    assert.match(refused.stderr, /refusing to overwrite existing --out/i);
    assert.equal(fs.readFileSync(existing, 'utf8'), '{"sentinel":"keep"}\n');

    const forced = runCliProcess([srcDir, '--out', existing, '--force'], dir);
    assert.equal(forced.status, 0, `${forced.stdout}\n${forced.stderr}`);
    const overwritten = JSON.parse(fs.readFileSync(existing, 'utf8'));
    assert.equal(overwritten.pass, true);
    assert.equal(overwritten.staticScanOnly, true);

    const sourceCollision = runCliProcess([appFile, '--out', appFile], dir);
    assert.equal(sourceCollision.status, 2, `${sourceCollision.stdout}\n${sourceCollision.stderr}`);
    assert.match(sourceCollision.stderr, /input source file/i);
    assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n');
    const forcedCollision = runCliProcess([appFile, '--out', appFile, '--force'], dir);
    assert.equal(forcedCollision.status, 2, '--force must never overwrite a scanned input source file');

    const insideScan = path.join(srcDir, 'generated.mjs');
    const insideRefused = runCliProcess([srcDir, '--out', insideScan], dir);
    assert.equal(insideRefused.status, 2, `${insideRefused.stdout}\n${insideRefused.stderr}`);
    assert.match(insideRefused.stderr, /scanned input directory/i);
    assert.equal(fs.existsSync(insideScan), false);

    const allowedInside = path.join(srcDir, 'out', 'report.json');
    const allowed = runCliProcess([srcDir, '--out', allowedInside], dir);
    assert.equal(allowed.status, 0, `${allowed.stdout}\n${allowed.stderr}`);
    assert.equal(fs.existsSync(allowedInside), true);

    assert.throws(
      () => parseCheckWxSourcesArgs(['x.js', '--out', 'a.json', '--out', 'b.json']),
      /only once/i,
    );
    const duplicateCli = runCliProcess([appFile, '--out', 'a.json', '--out', 'b.json'], dir);
    assert.equal(duplicateCli.status, 2);
    assert.throws(() => parseCheckWxSourcesArgs(['x.js', '--out', '--']), /requires a value/i);
    const dashOut = runCliProcess([appFile, '--out', '--'], dir);
    assert.equal(dashOut.status, 2, `${dashOut.stdout}\n${dashOut.stderr}`);
    assert.equal(fs.existsSync(path.join(dir, '--')), false);

    const isolated = path.join(dir, 'isolated');
    writeFile(isolated, 'input.js', 'export const ok = 4;\n');
    const noOut = runCliProcess([path.join(isolated, 'input.js')], isolated);
    assert.equal(noOut.status, 0, `${noOut.stdout}\n${noOut.stderr}`);
    assert.deepEqual(fs.readdirSync(isolated), ['input.js'], 'a scan without --out must not write any default report file');
  });
});

test('malformed allowlist/input options fail honestly and missing inputs carry stable error codes (M220)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'a.js', 'export const a = 1;\n');
    assert.throws(
      () => checkWxSources({ inputs: [dir], cwd: dir, allowFile: [42] }),
      /allowFile entries must be non-empty strings/,
    );
    assert.throws(
      () => checkWxSources({ inputs: [dir], cwd: dir, allowFiles: 42 }),
      /allowFiles entries must be non-empty strings/,
    );
    assert.throws(
      () => checkWxSources({ inputs: [dir], cwd: dir, allowFile: [''] }),
      /allowFile entries must be non-empty strings/,
    );
    assert.throws(
      () => checkWxSources({ inputs: 42, cwd: dir }),
      /inputs must be a string, array of strings, or omitted/,
    );
    assert.throws(
      () => checkWxSources({ inputs: [path.join(dir, 'missing.js')], cwd: dir }),
      (err) => err && err.code === 'WX_AUDIT_TARGET_NOT_FOUND' && /target not found or unreadable/i.test(err.message),
    );
  });
});

test('default directory scan covers .cjs alongside .js/.mjs and ignores unrelated extensions (M220)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'a.cjs', `module.exports = ${E}('x');\n`);
    writeFile(dir, 'b.js', 'export const b = 2;\n');
    writeFile(dir, 'c.mjs', 'export const c = 3;\n');
    writeFile(dir, 'd.json', '{}\n');

    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.filesScanned, 3);
    assert.equal(report.violations.length, 1);
    assert.equal(report.violations[0].rule, 'no-eval');
    assert.equal(report.violations[0].file, 'a.cjs');
    assert.equal(report.pass, false);
  });
});


function normalizeRulePositions(violations, lineShift) {
  return violations
    .map((v) => `${v.rule}@${v.line + lineShift}:${v.col}`)
    .sort();
}

test('tokenizer fallback keeps AST parity for ASI blocks, case/ternary colons, declarations, parameters, and methods (M220 r2)', () => {
  const shapes = [
    `function h() { }\n${E}(payload)\n{ }`,
    `foo();\n${E}(payload)\n{ }`,
    `function h() { }\n${FN}('x')\n{ }`,
    `foo();\n${FN}('x')\n{ }`,
    `function h() { }\n${TD}()\n{ }`,
    `foo();\n${TD}()\n{ }`,
    `function h() { }\n${TE}()\n{ }`,
    `foo();\n${TE}()\n{ }`,
    `switch (x) { case ${E}: break; }`,
    `switch (x) { case ${TD}: break; }`,
    `const t = cond ? ${E} : 1;`,
    `const t = cond ? ${TE} : 1;`,
    `function f(${E}){ return ${E}; }`,
    `var ${E};`,
    `let ${E} = 1;`,
    `const ${E} = 1;`,
    `function ${E}(){}`,
    `function ${FN}(){}`,
    `class ${E} {}`,
    `var ${FN};`,
    `const ${FN} = 1;`,
    `try {} catch (${E}) {}`,
    `try {} catch (${TD}) {}`,
    `function f(${TD}) { return new ${TD}(); }`,
    `function f(${FN}) { return ${FN}; }`,
    `const f = (${E}) => ${E}(x);`,
    `const f = async (${E}) => ${E};`,
    `function g(x = ${E}) {}`,
    `function g(x = ${TD}) {}`,
    `function* gen(${E}) { yield ${E}; }`,
    `async function f(${E}) { return ${E}; }`,
    `class C { m(${E}) { return ${E}; } }`,
    `const a = [1, 2].map(function (${E}) { return ${E}; });`,
    `class C { *${E}(){} }`,
    `const o = { *${E}(){} };`,
    `class C { static ${E}() {} }`,
    `class C { async ${E}() {} }`,
    `class C { async *${E}() {} }`,
    `class C { set ${E}(v) {} }`,
    `class C { ${E} = 1; }`,
    `class C { static ${E} = 1; }`,
    `class C { static ${TD}() {} }`,
    `class C { *${TD}(){} }`,
    `class C { [${E}]() {} }`,
    `const o = { ${E}() {} };`,
    `const o = { async ${E}() {} };`,
    `const o = { get ${E}() { return 1; } };`,
    `const o = { set ${E}(v) {} };`,
    `const o = { ${TE}() {} };`,
    `const o = { a: 1, ${E}() {} };`,
    `const o = { ${E}: 1 };`,
    `const o = { ${TD}: 1 };`,
    `const o = { ${E} };`,
    `const t = cond ? a : { ${E}() {} };`,
    `obj.${E}(x);`,
    `${E}: for(;;) break ${E};`,
    `if (${E}(x)) { }`,
    `foo(${E})\n{}`,
    `const f = x => ${E};`,
    `const f = x => ${E}(x);`,
    `for (const ${E} of xs) {}`,
    `function f({ ${E}: x }) {}`,
    `function f({ ${E} }) {}`,
  ];

  for (const code of shapes) {
    const astViolations = scanSourceText(code, 'valid.mjs');
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true, `shape must exercise tokenizer fallback: ${JSON.stringify(code)}`);
    assert.deepEqual(
      normalizeRulePositions(detailed.violations, -1),
      normalizeRulePositions(astViolations, 0),
      `fallback must match AST mode for ${JSON.stringify(code)}`,
    );
    for (const v of detailed.violations) {
      assert.equal(v.severity, 'error', `every parity hit must stay error-severity: ${JSON.stringify(v)}`);
    }
  }

  const direct = `const s = 'unclosed\nfunction h() { }\n${E}(payload)\n{ }\n`;
  const directDetailed = scanSourceDetailed(direct, 'broken.js');
  assert.equal(directDetailed.meta.parseFallback, true);
  assert.deepEqual(
    directDetailed.violations.map((v) => `${v.line}:${v.col}:${v.rule}:${v.severity}`),
    ['3:1:no-eval:error'],
    'an unclosed string followed by an ASI call and a block must still report the call',
  );

  const lastLineCase = `const s = 'unclosed\nswitch (x) { case ${E}: break; }\n`;
  const lastLineDetailed = scanSourceDetailed(lastLineCase, 'broken.js');
  assert.deepEqual(
    lastLineDetailed.violations.map((v) => `${v.line}:${v.col}:${v.rule}`),
    [`2:${lastLineCase.split('\n')[1].indexOf(E) + 1}:no-eval`],
    'case label identifier inside switch must still be reported in fallback',
  );

  const ternaryCase = `const s = 'unclosed\nconst t = cond ? ${FN} : 1;\n`;
  const ternaryDetailed = scanSourceDetailed(ternaryCase, 'broken.js');
  assert.deepEqual(
    ternaryDetailed.violations.map((v) => `${v.line}:${v.col}:${v.rule}`),
    [`2:${ternaryCase.split('\n')[1].indexOf(FN) + 1}:no-new-function`],
    'ternary consequent identifier must still be reported in fallback',
  );
});

test('evidenceBoundary states error-severity PASS semantics and lists all four evidence tiers (M220 r2)', () => {
  withTempDir((dir) => {
    writeFile(dir, 'warn.mjs', 'WebAssembly.compileStreaming(fetch(u));\n');
    const warnReport = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(warnReport.pass, true, 'warn-severity match still PASSes under default policies');
    assert.equal(warnReport.errorCount, 0);
    assert.equal(warnReport.warnCount, 1);
    assert.equal(warnReport.summaryByRule['no-wasm-streaming'], 1);
    assert.match(warnReport.evidenceBoundary, /PASS means no error-severity configured source patterns matched/i);
    assert.match(warnReport.evidenceBoundary, /warn-severity matches and --warn-only downgrades do not block PASS/i);
    assert.match(warnReport.evidenceBoundary, /L1 browser-mock/i);
    assert.match(warnReport.evidenceBoundary, /L2 H5 plugin preview/i);
    assert.match(warnReport.evidenceBoundary, /L3 WeChat devtools simulator/i);
    assert.match(warnReport.evidenceBoundary, /L4 real-device acceptance/i);

    writeFile(dir, 'bad.mjs', `${E}('x');\n`);
    const warnOnlyReport = checkWxSources({ inputs: [dir], cwd: dir, ruleSeverities: { 'no-eval': 'warn' } });
    assert.equal(warnOnlyReport.pass, true, 'downgrading an error rule to warn yields PASS with matched patterns');
    assert.equal(warnOnlyReport.warnCount, 2);
    assert.equal(warnOnlyReport.errorCount, 0);

    const outFile = path.join(dir, 'warn-only-report.json');
    const cli = runCliProcess([dir, '--warn-only', '--out', outFile], dir);
    assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
    assert.match(cli.stdout, /evidence boundary: static source scan only; PASS means no error-severity configured pattern matched/i);
    assert.match(cli.stdout, /L2 H5 plugin preview/i);
    assert.match(cli.stdout, /L4 real-device evidence/i);
    const saved = JSON.parse(fs.readFileSync(outFile, 'utf8'));
    assert.equal(saved.pass, true);
    assert.equal(saved.errorCount, 0);
    assert.match(saved.evidenceBoundary, /error-severity/i);
  });
});

test('empty scans report parseCoverage "none" instead of "full-ast" (M220 r2)', () => {
  withTempDir((dir) => {
    const emptyReport = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(emptyReport.filesScanned, 0);
    assert.equal(emptyReport.filesAstParsed, 0);
    assert.equal(emptyReport.scannedNothing, true);
    assert.equal(emptyReport.pass, false);
    assert.equal(emptyReport.parseCoverage, 'none');

    writeFile(dir, 'note.txt', 'not a scanned extension\n');
    const txtOnly = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(txtOnly.filesScanned, 0);
    assert.equal(txtOnly.scannedNothing, true);
    assert.equal(txtOnly.parseFallbackCount, 0);
    assert.equal(txtOnly.parseCoverage, 'none');
  });
});

test('--out guard canonicalizes symlinked ancestors and rejects hardlink aliases to scanned sources (M220 r2)', () => {
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  withTempDir((dir) => {
    const srcDir = path.join(dir, 'src');
    const appFile = writeFile(srcDir, 'app.js', 'export const ok = 1;\n');
    const linkPath = path.join(dir, 'scanlink');
    fs.symlinkSync(srcDir, linkPath, dirLinkType);

    for (const name of ['generated.js', 'generated.mjs', 'generated.cjs']) {
      const viaLink = runCliProcess([srcDir, '--out', path.join(linkPath, name)], dir);
      assert.equal(viaLink.status, 2, `${name} via symlinked ancestor: ${viaLink.stdout}\n${viaLink.stderr}`);
      assert.match(viaLink.stderr, /scanned input directory/i);
      assert.equal(fs.existsSync(path.join(srcDir, name)), false, `--out via symlinked ancestor must not create ${name} inside the scanned tree`);
    }

    const linkAsInput = runCliProcess([linkPath, '--out', path.join(srcDir, 'generated.js')], dir);
    assert.equal(linkAsInput.status, 2, `${linkAsInput.stdout}\n${linkAsInput.stderr}`);
    assert.match(linkAsInput.stderr, /scanned input directory/i);
    assert.equal(fs.existsSync(path.join(srcDir, 'generated.js')), false);

    const viaLinkReport = path.join(linkPath, 'reports', 'result.json');
    const allowedReport = runCliProcess([srcDir, '--out', viaLinkReport], dir);
    assert.equal(allowedReport.status, 0, `${allowedReport.stdout}\n${allowedReport.stderr}`);
    assert.equal(fs.existsSync(path.join(srcDir, 'reports', 'result.json')), true, 'non-scanned report extension through a symlinked ancestor stays allowed');

    const hardlink = path.join(dir, 'report.json');
    let hardlinkReady = true;
    try {
      fs.linkSync(appFile, hardlink);
    } catch (err) {
      hardlinkReady = false;
      assert.ok(['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'EXDEV', 'EINVAL'].includes(err.code), `unexpected linkSync error: ${err.code}`);
    }
    if (hardlinkReady) {
      const forcedHardlink = runCliProcess([srcDir, '--out', hardlink, '--force'], dir);
      assert.equal(forcedHardlink.status, 2, `${forcedHardlink.stdout}\n${forcedHardlink.stderr}`);
      assert.match(forcedHardlink.stderr, /input source file/i);
      assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n', '--force must never overwrite an input source through a hardlink alias');

      const hardlinkExplicit = path.join(dir, 'report-explicit.json');
      fs.linkSync(appFile, hardlinkExplicit);
      const forcedExplicit = runCliProcess([appFile, '--out', hardlinkExplicit, '--force'], dir);
      assert.equal(forcedExplicit.status, 2, `${forcedExplicit.stdout}\n${forcedExplicit.stderr}`);
      assert.match(forcedExplicit.stderr, /input source file/i);
      assert.equal(fs.readFileSync(appFile, 'utf8'), 'export const ok = 1;\n');
    }

    const danglingLink = path.join(dir, 'outlink.json');
    let fileSymlinkReady = true;
    try {
      fs.symlinkSync(path.join(srcDir, 'generated.js'), danglingLink, 'file');
    } catch (err) {
      fileSymlinkReady = false;
      assert.ok(['EPERM', 'EACCES', 'ENOSYS', 'EINVAL'].includes(err.code), `unexpected symlink error: ${err.code}`);
    }
    if (fileSymlinkReady) {
      assert.equal(fs.lstatSync(danglingLink).isSymbolicLink(), true);
      const dangling = runCliProcess([srcDir, '--out', danglingLink], dir);
      assert.equal(dangling.status, 2, `${dangling.stdout}\n${dangling.stderr}`);
      assert.equal(fs.existsSync(path.join(srcDir, 'generated.js')), false, 'dangling --out symlink targeting a scanned extension inside the tree must be refused');
    }
  });
});

test('tokenizer fallback scans parameter-default expressions instead of mistaking them for bindings (M220 r3)', () => {
  const positives = [
    [`function f(a = [${E}(payload)]) {}`, 'no-eval'],
    [`function f(a = [1, ${E}(payload)]) {}`, 'no-eval'],
    [`function f(a = { ...${E}(payload) }) {}`, 'no-eval'],
    [`function f(a = arr[${E}(payload)]) {}`, 'no-eval'],
    [`function f(a = [...${FN}('x')]) {}`, 'no-new-function'],
    [`function f(a = [...${E}(payload)]) {}`, 'no-eval'],
    [`function f(a = [${TD}()]) {}`, 'no-text-decoder'],
    [`function f(a = [${TE}()]) {}`, 'no-text-encoder'],
    [`function f(a = [inflateSync(payload)]) {}`, 'no-runtime-inflate'],
    [`function f(a = [${E}]) {}`, 'no-eval'],
    [`function f(a = { x: [${E}(payload)] }) {}`, 'no-eval'],
    [`function f([x = [${E}(payload)]]) {}`, 'no-eval'],
    [`function f({ x = [${E}(payload)] }) {}`, 'no-eval'],
    [`function f({ a: { x = [${E}(payload)] } }) {}`, 'no-eval'],
    [`function f(a = 1, b = [${E}(payload)]) {}`, 'no-eval'],
    [`function f(a = (x = [${E}(payload)]) => x) {}`, 'no-eval'],
    [`function f(a = (1, ${E}(payload))) {}`, 'no-eval'],
    [`function f(a = foo(${E}(payload))) {}`, 'no-eval'],
    [`function f(a = { x: ${E}(payload) }) {}`, 'no-eval'],
    [`function f(a = ${E}(payload)) {}`, 'no-eval'],
    [`function f(${E} = [${E}(payload)]) {}`, 'no-eval'],
    [`function f({ [${E}]: x }) {}`, 'no-eval'],
    [`const f = (a = [${E}(payload)]) => a;`, 'no-eval'],
    [`class C { m(a = [${E}(payload)]) {} }`, 'no-eval'],
    [`const o = { m(a = [${E}(payload)]) {} };`, 'no-eval'],
    [`const o = { m(a = { ...${FN}(payload) }) {} };`, 'no-new-function'],
    [`try {} catch ({ x = [${E}(payload)] }) {}`, 'no-eval'],
  ];

  for (const [code, rule] of positives) {
    const astViolations = scanSourceText(code, 'valid.mjs');
    assert.ok(
      astViolations.some((v) => v.rule === rule),
      `AST mode must flag ${rule} in ${JSON.stringify(code)}, got ${JSON.stringify(astViolations)}`,
    );
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true, `fixture must exercise tokenizer fallback: ${JSON.stringify(code)}`);
    const hits = detailed.violations.filter((v) => v.rule === rule);
    assert.equal(
      hits.length,
      1,
      `${JSON.stringify(code)} must flag ${rule} exactly once in fallback, got ${JSON.stringify(detailed.violations)}`,
    );
    assert.equal(hits[0].severity, 'error', `fallback hit must stay error-severity: ${JSON.stringify(hits[0])}`);
    assert.deepEqual(
      normalizeRulePositions(detailed.violations, -1),
      normalizeRulePositions(astViolations, 0),
      `fallback must match AST mode for ${JSON.stringify(code)}`,
    );
  }

  const bindingNegatives = [
    `function f(${E}){ return; }`,
    `function f([${E}]) {}`,
    `function f({ ${E}: x }) {}`,
    `function f({ ${E} }) {}`,
    `function f({ ${E} = 1 }) {}`,
    `function f({ a: ${E} = 1 }) {}`,
    `function f({ a: [${E} = 1] }) {}`,
    `function f({ a: { ${E}: y } }) {}`,
    `function f([{ ${E} }]) {}`,
    `function g(...${E}) {}`,
    `const f = ([${E}]) => {};`,
    `const f = ({ ${E} }) => {};`,
    `const f = (...${E}) => {};`,
    `const f = (${E}) => {};`,
    `try {} catch (${E}) {}`,
    `try {} catch ([${E}]) {}`,
    `try {} catch ({ ${E} }) {}`,
    `try {} catch ({ ${E}: x }) {}`,
    `function f(${E} = 1) {}`,
  ];

  for (const code of bindingNegatives) {
    const astViolations = scanSourceText(code, 'valid.mjs');
    assert.deepEqual(astViolations, [], `binding identifier in ${JSON.stringify(code)} must stay clean in AST mode, got ${JSON.stringify(astViolations)}`);
    const detailed = scanSourceDetailed(brokenFragment(code), 'broken.js');
    assert.equal(detailed.meta.parseFallback, true, `fixture must exercise tokenizer fallback: ${JSON.stringify(code)}`);
    assert.deepEqual(
      normalizeRulePositions(detailed.violations, -1),
      normalizeRulePositions(astViolations, 0),
      `binding identifier in ${JSON.stringify(code)} must stay clean in fallback, got ${JSON.stringify(detailed.violations)}`,
    );
  }

  const usageAfterBinding = `function f(${E}){ return ${E}; }`;
  const usageAst = scanSourceText(usageAfterBinding, 'valid.mjs');
  const usageFallback = scanSourceDetailed(brokenFragment(usageAfterBinding), 'broken.js');
  assert.deepEqual(
    normalizeRulePositions(usageFallback.violations, -1),
    normalizeRulePositions(usageAst, 0),
    'a binding parameter named eval must not hide the body reference',
  );
  assert.equal(usageFallback.violations.length, 1, `body reference must be reported exactly once: ${JSON.stringify(usageFallback.violations)}`);
  assert.equal(usageFallback.violations[0].col, usageAfterBinding.lastIndexOf(E) + 1, 'reported column must point at the body reference');
});
