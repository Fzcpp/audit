import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildRulePolicies,
  checkWxSources,
  parseCheckWxSourcesArgs,
  runCli,
  scanSourceText,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');

const E = 'ev' + 'al';
const EC = E + '(';
const FN = 'Func' + 'tion';
const TD = 'Text' + 'Decoder';
const TE = 'Text' + 'Encoder';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-audit-adversarial-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function fakeIo() {
  const io = { out: '', err: '' };
  io.stdout = { write: (s) => { io.out += s; } };
  io.stderr = { write: (s) => { io.err += s; } };
  return io;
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

test('tokenizer fallback flags global-holder members with the same rules as AST mode', () => {
  const broken = (code) => `const s = 'unclosed\n${code}\n`;
  for (const holder of ['window', 'self', 'global', 'globalThis']) {
    const cases = [
      [`${holder}.${E}(x);`, 'no-eval'],
      [`${holder}.${FN}('x');`, 'no-new-function'],
      [`new ${holder}.${FN}('x');`, 'no-new-function'],
      [`new ${holder}.${TD}();`, 'no-text-decoder'],
      [`new ${holder}.${TE}();`, 'no-text-encoder'],
      [`${holder}.inflateSync(x);`, 'no-runtime-inflate'],
    ];
    for (const [code, rule] of cases) {
      const fallbackHits = scanSourceText(broken(code), 'broken.js').filter((v) => v.rule === rule);
      assert.equal(fallbackHits.length, 1, `${code} in tokenizer fallback must flag ${rule}`);
      const astHits = scanSourceText(code, 'valid.js').filter((v) => v.rule === rule);
      assert.equal(astHits.length, 1, `${code} in AST mode must flag ${rule}`);
    }
    const clean = scanSourceText(broken(`obj.${E}(x);`), 'broken.js');
    assert.equal(clean.length, 0, 'non-global member calls stay clean in tokenizer fallback');
  }
});

test('invalid rule severities are rejected instead of silently keeping the previous policy', () => {
  assert.throws(
    () => buildRulePolicies({ ruleSeverities: { 'no-eval': 'errr' } }),
    /invalid severity/i,
  );
  assert.throws(
    () => buildRulePolicies({ ruleSeverities: { 'no-wasm-streaming': 'ERROR' } }),
    /invalid severity/i,
  );
  assert.throws(() => parseCheckWxSourcesArgs(['--rules', 'no-eval:errr', 'x.js']), /Invalid severity/);
  assert.throws(() => parseCheckWxSourcesArgs(['--rules', 'no-such-rule:off', 'x.js']), /Unknown rule/);

  const upper = parseCheckWxSourcesArgs(['--rules', 'no-eval:ERROR', 'x.js']);
  assert.equal(upper.ruleSeverities['no-eval'], 'error');
  const warnOnlyStyle = parseCheckWxSourcesArgs(['--rules', 'no-eval', 'x.js']);
  assert.equal(warnOnlyStyle.ruleSeverities['no-eval'], 'off');

  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a.js'), EC + 'x);\n', 'utf8');
    const bad = runCliProcess([path.join(dir, 'a.js'), '--rules', 'no-eval:errr'], dir);
    assert.equal(bad.status, 2, `invalid --rules severity must exit 2: ${bad.stdout}${bad.stderr}`);
    const unknown = runCliProcess([path.join(dir, 'a.js'), '--rules', 'no-such-rule:off'], dir);
    assert.equal(unknown.status, 2, `unknown --rules rule must exit 2: ${unknown.stdout}${unknown.stderr}`);
  });
});

test('custom policies honour off and reject malformed policy containers honestly', () => {
  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', 'off']]) }).length, 0);
  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: { 'no-eval': 'off' } }).length, 0);
  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: { 'no-eval': 'warn' } })[0].severity, 'warn');
  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', false]]) }).length, 0);
  assert.throws(() => scanSourceText(EC + 'x);', 'f.js', { policies: 42 }), /policies must be/);
  assert.throws(() => scanSourceText(EC + 'x);', 'f.js', { policies: 'no-eval' }), /policies must be/);
  assert.throws(() => buildRulePolicies(null), /options must be an object/);
  assert.throws(() => buildRulePolicies({ ruleSeverities: [] }), /ruleSeverities must be/);
});

test('Map-form policies get the same severity and rule-name validation as plain objects', () => {
  assert.throws(
    () => scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', 'errr']]) }),
    /invalid severity.*no-eval/,
  );
  assert.throws(
    () => scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', 'ERROR']]) }),
    /invalid severity.*no-eval/,
  );
  assert.throws(
    () => scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', undefined]]) }),
    /invalid severity.*no-eval/,
  );
  assert.throws(
    () => scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-such-rule', 'error']]) }),
    /unknown rule.*no-such-rule/,
  );
  assert.throws(
    () => scanSourceText(EC + 'x);', 'f.js', { policies: { 'no-such-rule': 'off' } }),
    /unknown rule.*no-such-rule/,
  );
  assert.throws(
    () => buildRulePolicies({ ruleSeverities: { 'no-such-rule': 'error' } }),
    /unknown rule.*no-such-rule/,
  );
  assert.equal(buildRulePolicies({ ruleSeverities: { 'no-eval': null } }).get('no-eval'), null);

  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', 'warn']]) })[0].severity, 'warn');
  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: new Map([['no-eval', null]]) }).length, 0);

  const roundTripped = buildRulePolicies({ ruleSeverities: { 'no-eval': 'off' } });
  assert.equal(scanSourceText(EC + 'x);', 'f.js', { policies: roundTripped }).length, 0);
});

test('zero-file scans never report PASS in library or CLI', () => {
  withTempDir((dir) => {
    const report = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(report.filesScanned, 0);
    assert.equal(report.scannedNothing, true);
    assert.equal(report.pass, false);

    const io = fakeIo();
    const code = runCli([dir], { cwd: dir, stdout: io.stdout, stderr: io.stderr });
    assert.equal(code, 1);
    assert.match(io.out, /FAIL: no files scanned/);

    fs.writeFileSync(path.join(dir, 'note.txt'), EC + 'x);\n', 'utf8');
    const txtOnly = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(txtOnly.filesScanned, 0);
    assert.equal(txtOnly.pass, false, 'a directory whose only file is outside the scanned extensions is an empty scan');

    const explicit = checkWxSources({ inputs: [path.join(dir, 'note.txt')], cwd: dir });
    assert.equal(explicit.filesScanned, 1, 'an explicitly named file is scanned regardless of extension');
    assert.equal(explicit.pass, false);
    assert.equal(explicit.scannedNothing, false);
  });
});

test('relative allow entries containing a slash no longer collapse to basename matching', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'a'));
    fs.mkdirSync(path.join(dir, 'b'));
    fs.writeFileSync(path.join(dir, 'a', 'shim.js'), EC + 'x);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'b', 'shim.js'), EC + 'y);\n', 'utf8');

    const pathScoped = checkWxSources({ inputs: [dir], cwd: dir, allowFiles: ['b/shim.js'] });
    assert.equal(pathScoped.filesScanned, 1);
    assert.equal(pathScoped.skippedFiles, 1);
    assert.equal(pathScoped.pass, false, 'a/shim.js must remain scanned when only b/shim.js is allowed');

    const basenameScoped = checkWxSources({ inputs: [dir], cwd: dir, allowFiles: ['shim.js'] });
    assert.equal(basenameScoped.filesScanned, 0);
    assert.equal(basenameScoped.skippedFiles, 2);
    assert.equal(basenameScoped.scannedNothing, true);

    const leadingSlash = checkWxSources({ inputs: [dir], cwd: dir, allowFiles: ['/b/shim.js'] });
    assert.equal(leadingSlash.filesScanned, 1, 'a single leading slash is normalised away, not turned into a basename rule');
  });
});

test('malformed library options fail with honest TypeErrors instead of internal property errors', () => {
  assert.throws(() => checkWxSources(null), /checkWxSources: options must be an object/);
  assert.throws(() => checkWxSources({ inputs: ['x.js'], cwd: 42 }), /cwd must be a string/);
  assert.throws(() => checkWxSources({ inputs: ['x.js'], extensions: 123 }), /extensions must be/);
  assert.throws(() => checkWxSources({ inputs: ['x.js'], extensions: [42] }), /each extension must be/);

  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a.js'), EC + 'x);\n', 'utf8');
    const asString = checkWxSources({ inputs: [dir], cwd: dir, extensions: '.js' });
    assert.equal(asString.filesScanned, 1);
    assert.equal(asString.pass, false);
    const asNull = checkWxSources({ inputs: [dir], cwd: dir, extensions: null });
    assert.equal(asNull.filesScanned, 1, 'extensions:null keeps the default extension set');
  });
});

test('repeated scans are deterministic and mutating a returned report does not poison later scans', () => {
  withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'a.js'), `${EC}x);\nconst d = new ${TD}();\n`, 'utf8');
    const first = checkWxSources({ inputs: [dir], cwd: dir });
    const snapshot = JSON.stringify(first);
    first.violations[0].severity = 'off';
    first.pass = true;
    first.summaryByRule['no-eval'] = 999;
    const second = checkWxSources({ inputs: [dir], cwd: dir });
    assert.equal(JSON.stringify(second), snapshot);
    assert.equal(second.pass, false);
    assert.equal(second.errorCount, 2);
  });
});
