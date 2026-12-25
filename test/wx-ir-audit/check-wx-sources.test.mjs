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
  parseCheckWxSourcesArgs,
  runCli,
  scanSourceText,
  stripCommentsAndStrings,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');

const EVAL_TOKEN = 'ev' + 'al';
const EVAL_CALL = EVAL_TOKEN + '(';
const NEW_FN = 'new ' + 'Function';
const TD = 'Text' + 'Decoder';
const TE = 'Text' + 'Encoder';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-audit-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runCliProcess(args, cwd = AUDIT_DIR) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

test('RULE_INFO severities follow wx hard constraints (native codecs and dynamic code execution are error; streaming wasm defaults warn)', () => {
  const byRule = Object.fromEntries(RULE_INFO.map((r) => [r.rule, r.severity]));
  assert.equal(byRule['no-eval'], 'error');
  assert.equal(byRule['no-new-function'], 'error');
  assert.equal(byRule['no-text-decoder'], 'error');
  assert.equal(byRule['no-text-encoder'], 'error');
  assert.equal(byRule['no-dynamic-import'], 'error');
  assert.equal(byRule['no-runtime-inflate'], 'error');
  assert.equal(byRule['no-wasm-streaming'], 'warn');
});

test('clean source tree with comments, strings, template literals, escapes, regex literals, and static imports passes with exit 0', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'a.mjs': [
        "export const value = 42;",
        "export function readPool(u16, i) { return u16[i] ?? value; }",
        "",
      ].join('\n'),
      'clean.mjs': [
        "import { value, readPool } from './a.mjs';",
        "import * as ns from './a.mjs';",
        "export { value as v } from './a.mjs';",
        `// 中文注释：不要 ${EVAL_CALL}userCode)，也不要 ${NEW_FN}('x') 或 new ${TD}()`,
        `/* 块注释里提到 ${EVAL_CALL}x) 、${NEW_FN}('x')、${TD}、${TE}、import('./x.mjs') 和 inflateSync(buf) */`,
        `const s1 = '${EVAL_CALL}x)' + ' (${NEW_FN}(\\'y\\')) ${TD} ${TE}';`,
        `const s2 = "don't ${EVAL_CALL}(z) \\${TD}";`,
        "const s3 = 'escaped quote \\' " + EVAL_CALL + "a)' + \"double \\\" " + EVAL_CALL + "b)\\\"\";",
        `const t1 = \`模板字符串纯文本里出现 ${EVAL_CALL}foo) 和 ${NEW_FN}('bar') 以及 ${TD} import('./evil.mjs') 不算违规\`;`,
        `const re1 = /${EVAL_TOKEN}\\(x\\)/g;`,
        `const re2 = /${TD}|${TE}/;`,
        "const ratio = value / 2 / 3;",
        "const check = re1.test(s1) && !re2.test(s2) ? readPool(new Uint16Array(4), 0) : ratio;",
        `export const out = [s1, s2, s3, t1, ns.value, check];`,
        "",
      ].join('\n'),
      'notes.json': JSON.stringify({ note: `${EVAL_CALL}x) ${TD}` }),
      'data.bin': Buffer.from([0, 1, 2, 3]),
    });

    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.pass, true, JSON.stringify(report.violations, null, 2));
    assert.equal(report.errorCount, 0);
    assert.equal(report.violations.length, 0);
    assert.equal(report.filesScanned, 2, 'only .mjs/.js scanned in directory traversal');

    const cli = runCliProcess([dir], dir);
    assert.equal(cli.status, 0, `stdout=${cli.stdout}\nstderr=${cli.stderr}`);
    assert.match(cli.stdout, /PASS: filesScanned=2/);
  });
});

test('template ${...} expressions ARE code and get scanned while template text does not, with exact line and column', () => {
  withTempDir((dir) => {
    const line1 = `const tpl = \`说明：不要 ${EVAL_CALL}user) 在第1行字符串文本里，长度=\${new ${TD}().decode(bytes).length}\`;`;
    const line2 = `const ok = \`\${1 + 2} 普通插值 + \${ \`嵌套文本 ${EVAL_CALL}inner) 仍不算代码\` + ${EVAL_CALL}outer)} \`;`;
    const line3 = `const cleanTpl = \`\${'${EVAL_CALL}in-string)'} 只是字符串文本\`;`;
    fs.writeFileSync(path.join(dir, 'tpl.mjs'), `${line1}\n${line2}\n${line3}\n`, 'utf8');

    const report = checkWxSources({ inputs: ['tpl.mjs'], cwd: dir });
    assert.equal(report.pass, false);
    assert.equal(report.violations.length, 2);
    const rules = report.violations.map((v) => `${v.line}:${v.rule}`).sort();
    assert.deepEqual(rules, ['1:no-text-decoder', '2:no-eval'].sort());

    const line1Col = line1.indexOf(TD) + 1;
    const line2Col = line2.lastIndexOf(EVAL_CALL) + 1;
    const line1Violation = report.violations.find((v) => v.rule === 'no-text-decoder');
    const line2Violation = report.violations.find((v) => v.rule === 'no-eval');
    assert.equal(line1Violation.line, 1);
    assert.equal(line1Violation.col, line1Col);
    assert.equal(line1Violation.severity, 'error');
    assert.equal(line2Violation.line, 2);
    assert.equal(line2Violation.col, line2Col);

    const cli = runCliProcess([dir, '--out', 'out/report.json'], dir);
    assert.equal(cli.status, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'out', 'report.json'), 'utf8'));
    assert.equal(saved.pass, false);
    assert.equal(saved.violations.length, 2);
    assert.equal(saved.summaryByRule['no-text-decoder'], 1);
    assert.equal(saved.summaryByRule['no-eval'], 1);
  });
});

test('dynamic code execution calls, escapes, and whitespace variants fail with exact line numbers and exit 1', () => {
  withTempDir((dir) => {
    const escapedEval = 'ev\\u0061l';
    const lines = [
      'const safeName = "evaluate";',
      `  ${EVAL_TOKEN}(userCode);`,
      `const fn = ${NEW_FN}('x');`,
      `const fn2 = ${NEW_FN}  ('return 1');`,
      `${escapedEval}  (payload);`,
      `globalThis.${EVAL_TOKEN}(code);`,
      `obj.${EVAL_TOKEN}(notGlobalEval);`,
    ];
    fs.writeFileSync(path.join(dir, 'bad.js'), `${lines.join('\n')}\n`, 'utf8');

    const report = checkWxSources({ inputs: [path.join(dir, 'bad.js')], cwd: dir });
    assert.equal(report.pass, false);
    assert.equal(report.filesScanned, 1);
    const evalViolations = report.violations.filter((v) => v.rule === 'no-eval');
    const fnViolations = report.violations.filter((v) => v.rule === 'no-new-function');
    assert.deepEqual(evalViolations.map((v) => v.line), [2, 5, 6]);
    assert.deepEqual(evalViolations.map((v) => v.col), [3, 1, 12]);
    assert.deepEqual(fnViolations.map((v) => v.line), [3, 4]);
    assert.ok(report.violations.every((v) => v.severity === 'error' && typeof v.snippet === 'string'));

    const cli = runCliProcess([path.join(dir, 'bad.js')], dir);
    assert.equal(cli.status, 1);
    assert.match(cli.stdout, /bad\.js:2:3 ERROR \[no-eval\]/);
    assert.match(cli.stdout, /bad\.js:3:\d+ ERROR \[no-new-function\]/);

    let runCliExit = -1;
    let output = '';
    runCli([path.join(dir, 'bad.js')], {
      cwd: dir,
      stdout: { write: (s) => { output += s; } },
      stderr: { write: (s) => { output += s; } },
    });
    runCliExit = runCli([path.join(dir, 'bad.js')], { cwd: dir, stdout: { write() {} }, stderr: { write() {} } });
    assert.equal(runCliExit, 1);
    assert.ok(output.includes('[no-eval]'));
  });
});

test('native UTF-8 codec globals are error-level by default and exit 1', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'codec.mjs': [
        `const dec = new ${TD}('utf-8');`,
        `const enc = new ${TE}();`,
        `const cached = window.${TD};`,
      ].join('\n') + '\n',
    });
    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.pass, false);
    assert.equal(report.summaryByRule['no-text-decoder'], 2);
    assert.equal(report.summaryByRule['no-text-encoder'], 1);
    assert.ok(report.violations.filter((v) => v.rule.startsWith('no-text-')).every((v) => v.severity === 'error'));
    const cli = runCliProcess([dir], dir);
    assert.equal(cli.status, 1);
  });
});

test('dynamic import( is flagged while static import/export-from and non-literal mentions are not', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'good.mjs': [
        "import x from './dep.mjs';",
        "import { y } from './dep.mjs';",
        "import * as z from './dep.mjs';",
        "import './side-effect.mjs';",
        "export { x } from './dep.mjs';",
        "const importantThing = import.meta.url;",
        "const msg = 'dynamic import(\\'./lazy.mjs\\')';",
        "export const all = [x, y, z, importantThing, msg];",
      ].join('\n') + '\n',
      'lazy.mjs': "export const p = import('./other.mjs');\nconst q = import  ( urlVar );\n",
    });
    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.pass, false);
    assert.equal(report.summaryByRule['no-dynamic-import'], 2);
    const lines = report.violations.filter((v) => v.file === 'lazy.mjs').map((v) => v.line);
    assert.deepEqual(lines, [1, 2]);
    assert.equal(report.violations.filter((v) => v.file === 'good.mjs').length, 0);
    assert.equal(runCliProcess([path.join(dir, 'good.mjs')], dir).status, 0);
    assert.equal(runCliProcess([path.join(dir, 'lazy.mjs')], dir).status, 1);
  });
});

test('wasm streaming APIs default to warn (exit 0) and promote to error under --strict (exit 1)', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'wasm.mjs': [
        'export async function loadWasm(url, imports) {',
        '  const mod = await WebAssembly.compileStreaming(fetch(url));',
        '  const inst = await WebAssembly.instantiateStreaming(fetch(url), imports);',
        '  return [mod, inst];',
        '}',
      ].join('\n') + '\n',
    });

    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.pass, true);
    assert.equal(report.warnCount, 2);
    assert.equal(report.errorCount, 0);
    assert.equal(report.summaryByRule['no-wasm-streaming'], 2);
    assert.ok(report.violations.every((v) => v.severity === 'warn'));
    assert.equal(runCliProcess([dir], dir).status, 0);

    const strictReport = checkWxSources({ inputs: [dir], cwd: dir, strict: true });
    assert.equal(strictReport.pass, false);
    assert.equal(strictReport.errorCount, 2);
    assert.ok(strictReport.violations.every((v) => v.severity === 'error'));
    assert.equal(runCliProcess([dir, '--strict'], dir).status, 1);

    assert.equal(runCliProcess([dir, '--rules', 'no-wasm-streaming:off'], dir).status, 0);
  });
});

test('runtime inflate/pako markers are error-level while prose in comments is ignored', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'clean.mjs': "// 不在主线程跑 inflate 或 pako，也不 inflateGzip(bytes)\nexport const ok = 1;\n",
      'inflate.mjs': [
        "import { inflateSync } from 'node:zlib';",
        "import pako from 'pako';",
        "const a = inflateSync(raw);",
        "const b = pako.inflate(raw);",
        "const c = inflateGzip(raw);",
      ].join('\n') + '\n',
    });
    const cleanOnly = checkWxSources({ inputs: [path.join(dir, 'clean.mjs')], cwd: dir });
    assert.equal(cleanOnly.pass, true);
    assert.equal(cleanOnly.violations.length, 0);

    const report = checkWxSources({ inputs: [path.join(dir, 'inflate.mjs')], cwd: dir });
    assert.equal(report.pass, false);
    assert.equal(report.summaryByRule['no-runtime-inflate'], 5);
    assert.equal(runCliProcess([path.join(dir, 'inflate.mjs')], dir).status, 1);
  });
});

test('--allow-file precisely excludes the specified relative file only (CLI and library)', () => {
  withTempDir((dir) => {
    writeFiles(dir, {
      'shim/wx-globals.js': `const D = new ${TD}();\n`,
      'src/app.mjs': `const s = ${EVAL_CALL}userCode);\n`,
      'src/nested/deep.js': `const s2 = ${EVAL_CALL}other);\n`,
    });

    const baseline = checkWxSources({ inputs: ['.'], cwd: dir });
    assert.equal(baseline.pass, false);
    assert.equal(baseline.filesScanned, 3);
    assert.equal(baseline.violations.length, 3);

    const allowOne = checkWxSources({
      inputs: ['.'],
      cwd: dir,
      allowFile: ['shim/wx-globals.js'],
    });
    assert.equal(allowOne.pass, false);
    assert.equal(allowOne.filesScanned, 2);
    assert.equal(allowOne.skippedFiles, 1);
    assert.equal(allowOne.violations.some((v) => v.file === 'shim/wx-globals.js'), false);

    const sameBasenameInOtherDirNotExcluded = checkWxSources({
      inputs: ['shim/wx-globals.js'],
      cwd: dir,
      allowFile: ['other-dir/wx-globals.js'],
    });
    assert.equal(sameBasenameInOtherDirNotExcluded.pass, false, 'different relative directory must NOT be excluded by path allowlist');
    assert.equal(sameBasenameInOtherDirNotExcluded.filesScanned, 1);

    const cliExcludedShim = runCliProcess(['.', '--allow-file', 'shim/wx-globals.js'], dir);
    assert.equal(cliExcludedShim.status, 1);
    assert.doesNotMatch(cliExcludedShim.stdout, /shim\/wx-globals\.js/);

    const cliExcludedAll = runCliProcess([
      '.',
      '--allow-file', 'shim/wx-globals.js',
      '--allow-file', 'src/app.mjs',
      '--allow-file', 'src/nested/deep.js',
    ], dir);
    assert.equal(cliExcludedAll.status, 1, cliExcludedAll.stdout);
    assert.match(cliExcludedAll.stdout, /FAIL: no files scanned \(filesScanned=0, skipped=3\)/);
  });
});

test('stripCommentsAndStrings pure function masks comments and strings while preserving code and positions', () => {
  const source = [
    `// comment with ${EVAL_CALL}x)`,
    `const a = 'hello \\'world\\' ${EVAL_CALL}y)' // trailing`,
    `/* multi`,
    `line ${NEW_FN} */ const b = ${EVAL_CALL}real); // ${TD}`,
  ].join('\n');
  const masked = stripCommentsAndStrings(source);
  assert.equal(masked.length, source.length, 'same string length preserves offsets');
  assert.equal(masked.split('\n').length, source.split('\n').length, 'line breaks preserved');
  assert.equal(masked.includes(EVAL_CALL + 'x'), false);
  assert.equal(masked.includes('world'), false);
  assert.ok(masked.includes(EVAL_CALL + 'real'), 'real call remains visible');
  assert.equal(masked.indexOf(EVAL_CALL + 'real'), source.indexOf(EVAL_CALL + 'real'));
  const violations = scanSourceText(source, 'x.mjs');
  assert.equal(violations.length, 1);
  assert.equal(violations[0].line, 4);
});

test('CLI rejects invalid arguments and missing paths with exit code 2, and supports --help', () => {
  assert.equal(runCliProcess([], AUDIT_DIR).status, 2);
  assert.equal(runCliProcess(['/nonexistent/path/that/does/not/exist-12345'], AUDIT_DIR).status, 2);
  assert.equal(runCliProcess(['--unknown-flag', 'src/ir-wx'], AUDIT_DIR).status, 2);
  assert.equal(runCliProcess(['--help'], AUDIT_DIR).status, 0);
  assert.throws(() => parseCheckWxSourcesArgs(['--out']), /requires a value/);
});

test('LF hygiene and zero dynamic-code or native-codec literals in src/ir-wx, tools/wx-ir-audit, and wx test files', () => {
  const dirs = [
    path.join(AUDIT_DIR, 'src', 'ir-wx'),
    path.join(AUDIT_DIR, 'tools', 'wx-ir-audit'),
    path.join(AUDIT_DIR, 'test', 'ir-wx'),
    path.join(AUDIT_DIR, 'test', 'wx-ir-audit'),
  ];
  const FORBIDDEN = [EVAL_CALL, NEW_FN, TD, TE];
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith('.mjs'))) {
      const raw = fs.readFileSync(path.join(dir, name), 'utf8');
      assert.equal(raw.includes('\r'), false, `${dir}/${name} must be pure LF`);
      for (const token of FORBIDDEN) {
        assert.equal(raw.includes(token), false, `${dir}/${name} must not contain forbidden literal token of length ${token.length}`);
      }
    }
  }
});
