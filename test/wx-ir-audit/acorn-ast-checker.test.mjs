import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { parse as acornParse } from '../../tools/wx-ir-audit/vendor/acorn/acorn.mjs';
import {
  checkWxSources,
  scanSourceDetailed,
  scanSourceText,
  stripCommentsAndStrings,
} from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'check-wx-sources.mjs');
const ACORN_MJS_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'vendor', 'acorn', 'acorn.mjs');
const ACORN_LICENSE_PATH = path.join(AUDIT_DIR, 'tools', 'wx-ir-audit', 'vendor', 'acorn', 'LICENSE');

const EVAL_NAME = 'ev' + 'al';
const EVAL_CALL = EVAL_NAME + '(';
const NEW_FN = 'new ' + 'Function';
const FN_NAME = 'Func' + 'tion';
const TD = 'Text' + 'Decoder';
const TE = 'Text' + 'Encoder';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-acorn-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCliArgs(args) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    timeout: 60000,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function runV8ForbiddenTrace(sourceText) {
  const counts = { evalCalls: 0, FunctionCalls: 0, tdCalls: 0, teCalls: 0, dynamicImport: 0 };
  const sandbox = {
    ok: true,
    s: 'hello',
    userCode: '1 + 1',
    cmd: '1 + 1',
    cond: false,
    payload: '1',
    i: 0,
    [TD]: function FakeTD() { counts.tdCalls += 1; return { decode: () => '' }; },
    [TE]: function FakeTE() { counts.teCalls += 1; return { encode: () => new Uint8Array(0) }; },
    [FN_NAME]: new Proxy(function () { return function noop() {}; }, {
      construct() { counts.FunctionCalls += 1; return function noop() {}; },
      apply() { counts.FunctionCalls += 1; return function noop() {}; },
    }),
    setTimeout: () => {},
  };
  sandbox[EVAL_NAME] = () => { counts.evalCalls += 1; return 0; };
  try {
    const patched = sourceText.replace(new RegExp(`\\bimport\\s*\\(`, 'g'), '__recordDynamicImport(');
    sandbox.__recordDynamicImport = () => { counts.dynamicImport += 1; };
    vm.runInNewContext(patched, sandbox, { timeout: 1000 });
  } catch {
  }
  return counts;
}

function assertRealCliViolation(src, expected, label) {
  assert.doesNotThrow(() => new vm.Script(src), `${label} must be valid JS`);
  return withTempDir((dir) => {
    const file = path.join(dir, 'case.js');
    fs.writeFileSync(file, src, 'utf8');
    const reportJson = path.join(dir, 'out.json');
    const res = runCliArgs([file, '--out', reportJson]);
    assert.equal(res.status, 1, `${label}: expected exit 1, got ${res.status}\n${res.stdout}\n${res.stderr}`);
    const report = JSON.parse(fs.readFileSync(reportJson, 'utf8'));
    for (const exp of expected) {
      const found = report.violations.find((v) => v.rule === exp.rule && v.line === exp.line && (exp.col === undefined || v.col === exp.col));
      assert.ok(found, `${label}: missing expected ${JSON.stringify(exp)} in ${JSON.stringify(report.violations)}`);
    }
    return report;
  });
}

function assertRealCliClean(src, label) {
  assert.doesNotThrow(() => new vm.Script(src), `${label} must be valid JS`);
  return withTempDir((dir) => {
    const file = path.join(dir, 'clean.js');
    fs.writeFileSync(file, src, 'utf8');
    const reportJson = path.join(dir, 'out.json');
    const res = runCliArgs([file, '--out', reportJson]);
    assert.equal(res.status, 0, `${label}: expected exit 0, got ${res.status}\n${res.stdout}\n${res.stderr}`);
    const report = JSON.parse(fs.readFileSync(reportJson, 'utf8'));
    assert.equal(report.violations.length, 0, `${label}: expected 0 violations, got ${JSON.stringify(report.violations)}`);
    assert.equal(report.parseFallbackCount, 0);
    return report;
  });
}

test('R2 repros (a/b) verified against V8 runtime execution and real CLI exit codes/locations', () => {
  const miss1 = `if (ok) {} /[//]/.test(ok); ${EVAL_CALL}userCode);`;
  const m1Trace = runV8ForbiddenTrace(miss1);
  assert.equal(m1Trace.evalCalls, 1, 'V8 really executes eval in miss1');
  const line1Col = miss1.indexOf(EVAL_NAME) + 1;
  assertRealCliViolation(miss1, [{ rule: 'no-eval', line: 1, col: line1Col }], 'R2 miss1');

  const miss2 = [
    'for (let i=0;i<1;i++) { break',
    `/[//]/.test(s); } ${EVAL_CALL}userCode);`,
  ].join('\n');
  assertRealCliViolation(miss2, [{ rule: 'no-eval', line: 2, col: `/[//]/.test(s); } `.length + 1 }], 'R2 miss2 break ASI');

  assertRealCliClean(`if (ok) {} /${TD}/.test(ok);`, 'R2 fp1 block then clean regex TD');
  assertRealCliClean(`function f() {} /${TD}/.test("x");`, 'function decl then clean regex TD');
  assertRealCliClean(`if (s) {} /${EVAL_NAME}\\(/.test('x');`, 'block then clean regex eval');
  assertRealCliClean('<!-- ' + `${TD} and ${EVAL_CALL}userCode)\nconst a = 1;`, 'HTML <!-- comment in script');

  const moreMisses = [
    [`function f() {} /[/*]/.test(""); ${EVAL_CALL}x);`, 'no-eval'],
    [`if (ok) {} /[\'"]/.test(""); const d = new ${TD}();`, 'no-text-decoder'],
    [`class A {} /[//]/.test('x'); const F = ${NEW_FN}('x');`, 'no-new-function'],
    [`try {} catch (e) {} import('./evil.mjs');`, 'no-dynamic-import'],
    [`const o = { a: 1 } / 2; /[//]/.test(o);`, null],
  ];
  for (let i = 0; i < moreMisses.length; i += 1) {
    const [src, expectedRule] = moreMisses[i];
    assert.doesNotThrow(() => new vm.Script(src), `extra case ${i} valid JS`);
    if (expectedRule) {
      assertRealCliViolation(src, [{ rule: expectedRule, line: 1 }], `extra R2 shape ${i}`);
    } else {
      assertRealCliClean(src, `extra R2 division clean ${i}`);
    }
  }
});

test('HTML <!-- and --> comments in script mode never false-positive', () => {
  assertRealCliClean([
    `<!-- <script> evil() ${EVAL_CALL} ${TD}()`,
    'const x = 1;',
    `<!-- ${TD} and ${EVAL_CALL}userCode)`,
    'let y = 2;',
  ].join('\n'), 'multiple HTML comments');
});

test('AST rules exclude member properties, object keys, strings, templates, and regexes while catching indirect identifier refs', () => {
  assertRealCliClean([
    `const obj = { eval: 1, ${TD}: 2, '${NEW_FN}(': 3 };`,
    'const fn = obj.eval;',
    'obj.eval.bind(obj);',
    `const s = '${EVAL_CALL} ${NEW_FN}( ${TD}';`,
    `const re = /${EVAL_NAME}\\(|${FN_NAME}|${TD}/;`,
    `const tpl = \`text ${EVAL_CALL} ${TD} ${'${'}1 + 2}\`;`,
  ].join('\n'), 'object/member/string/template clean');

  assertRealCliClean(`const obj = { eval: 1 }; obj.${EVAL_NAME}(1);\nconst CodecRef = obj.${TD};\nconst k = CodecRef;`, 'member properties not reported');
  assertRealCliClean(`const t = \`template ${'${'}1 + 2} ${EVAL_CALL} ${TD}\`; const v = t;`, 'template text vs expr');

  assertRealCliClean([
    `Function.prototype.toString.call(function sample() {});`,
    `const srcOf = Function.prototype.toString; srcOf.call(sampleFn);`,
    `Function['prototype'].toString.call(sampleFn);`,
    `const proto = Function.prototype;`,
  ].join('\n'), 'Function.prototype.toString source read is not the Function constructor');

  assertRealCliViolation(`Function.prototype.toString.call(sampleFn); const F = ${NEW_FN}('x');`, [{ rule: 'no-new-function', line: 1 }], 'constructor use after prototype read still caught');
  assertRealCliViolation(`Function['call'](null, 'x');`, [{ rule: 'no-new-function', line: 1 }], 'computed Function.call apply still caught');
  assertRealCliViolation(`const FRef = ${FN_NAME};`, [{ rule: 'no-new-function', line: 1 }], 'bare indirect Function reference still caught');
  assertRealCliViolation(`Function.call(null, 'x');`, [{ rule: 'no-new-function', line: 1 }], 'Function.call apply still caught');

  assertRealCliViolation(`const Codec = ${TD}; new Codec();`, [{ rule: 'no-text-decoder', line: 1, col: 15 }], 'indirect native decoder identifier reference caught');
  assertRealCliViolation('import("./x.mjs");', [{ rule: 'no-dynamic-import', line: 1, col: 1 }], 'dynamic import reported');
});

test('Acorn tokenizer fallback handles incomplete fragments, TS-like snippets, and errors mid-file without crashing', () => {
  const incomplete = [
    'interface Props { text: string }',
    'function render(p: Props): string {',
    '  const d = new ' + TD + '();',
    '  return `${d.decode(p.data)}`;',
  ].join('\n');
  const detailed = scanSourceDetailed(incomplete, 'partial.ts');
  assert.equal(detailed.meta.parseFallback, true);
  assert.equal(detailed.violations.filter((v) => v.rule === 'no-text-decoder').length, 1);
  assert.equal(detailed.violations.find((v) => v.rule === 'no-text-decoder').line, 3);

  const afterError = [
    "const s = 'unclosed string",
    `const b = ${EVAL_CALL}x);`,
    'const c = `template ${1}`;',
    `${EVAL_CALL}second);`,
  ].join('\n');
  const det2 = scanSourceDetailed(afterError, 'broken.mjs');
  assert.equal(det2.meta.parseFallback, true);
  const evalLines = det2.violations.filter((v) => v.rule === 'no-eval').map((v) => v.line);
  assert.ok(evalLines.includes(2) && evalLines.includes(4), `fallback recovers after bad token lines: ${JSON.stringify(det2.violations)}`);

  return withTempDir((dir) => {
    fs.writeFileSync(path.join(dir, 'fragment.mjs'), incomplete, 'utf8');
    const res = runCliArgs([dir, '--out', path.join(dir, 'out.json')]);
    assert.equal(res.status, 1, 'fallback still catches real no-text-decoder and exits 1');
    const report = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8'));
    assert.equal(report.parseFallbackCount, 1);
    assert.equal(report.parseFallbackFiles.length, 1);

    fs.writeFileSync(path.join(dir, 'fragment-clean.mjs'), 'interface Props { evalText: string }\ntype X = { CodecLike: number };\n', 'utf8');
    const cleanRes = runCliArgs([path.join(dir, 'fragment-clean.mjs')]);
    assert.equal(cleanRes.status, 0, `non-blocking parse fallback alone does not fail clean fragment: ${cleanRes.stdout}`);
  });
});

function makePrng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TRICKY_REGEXES = [
  '/[//]/',
  '/[/*]/',
  '/[/]/',
  '/"/',
  `/'/`,
  `/[\'"]/g`,
  `/${EVAL_NAME}\\(/`,
  `/${TD}/`,
  `/${NEW_FN}\\(/`,
  '/a\\/b/gi',
  '/\\/\\*comment\\*\\//',
  '/<!--/g',
];

const BLOCK_OPENERS = [
  (body) => `if (ok) { ${body} }`,
  (body) => `if (ok) { ${body} } else { let e = 1; }`,
  (body) => `function blockFn_${Math.floor(1e6)}(a) { ${body} return a; }`,
  (body) => `const arrowFn = (x) => { ${body} return x; };`,
  (body) => `class BlockCls { m() { ${body} } static s() {} }`,
  (body) => `try { ${body} } catch (err) { let e = 1; } finally { let f = 2; }`,
  (body) => `for (let i = 0; i < 1; i++) { if (i > 0) break\n ${body} }`,
  (body) => `labelBlock: { ${body} break labelBlock; }`,
  (body) => `switch (ok) { case true: { ${body} break; } default: break; }`,
];

const PAYLOADS = [
  { code: (arg) => `${EVAL_CALL}${arg});`, rule: 'no-eval' },
  { code: (arg) => `new ${FN_NAME}('return ${arg}');`, rule: 'no-new-function' },
  { code: () => `new ${TD}('utf-8');`, rule: 'no-text-decoder' },
  { code: () => `new ${TE}();`, rule: 'no-text-encoder' },
];

const DIVISION_VALUES = [
  'abc / 2',
  '"abc" / 2',
  '`abc` / 2',
  '/x/ / 2',
  '"x" /* c */ / 2',
  '(abc) / 2',
  '12 / 3 / 2',
  '({ a: 1 }).a / 2',
  '({ a: 1 }) / 2',
];

function generateComplexCorpus(targetCount) {
  const rand = makePrng(0x2026a97);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];
  const samples = [];
  let attempts = 0;

  while (samples.length < targetCount && attempts < targetCount * 40) {
    attempts += 1;
    const parts = [];
    const blocks = 1 + Math.floor(rand() * 4);
    for (let b = 0; b < blocks; b += 1) {
      const wrap = BLOCK_OPENERS[(b + attempts) % BLOCK_OPENERS.length];
      const body = `const v_${b} = ${pick(['1', '2', '3'])};`;
      parts.push(wrap(body));
      parts.push(`${pick(TRICKY_REGEXES)}.test("s");`);
      if (rand() < 0.5) {
        parts.push(`const d_${b} = ${pick(DIVISION_VALUES)};`);
      }
      if (rand() < 0.35) {
        const tplText = `\`literal ${EVAL_CALL} ${TD} ${FN_NAME} ${'${'} ${b} + 1 } tail\`;`;
        parts.push(`const t_${b} = ${tplText};`);
      }
      if (rand() < 0.25) {
        parts.push(`<!-- html comment ${EVAL_CALL} ${TD}${rand() < 0.5 ? '\n' : '\r\n'}`);
      }
    }
    const src = parts.join(rand() < 0.5 ? '\n' : ' ');
    try {
      new vm.Script(src);
      if (!src.includes('__p_')) samples.push(src);
    } catch {
      continue;
    }
  }
  return samples;
}

test('R2+R3 fuzz: >=1000 vm.Script-valid tricky regex/block/division programs -> 0 false positives and 0 missed injections via real CLI', () => {
  const target = 1000;
  const cleanCorpus = generateComplexCorpus(target);
  assert.equal(cleanCorpus.length, target, `generated ${cleanCorpus.length} valid clean programs`);

  const injectors = [
    (payload) => `${EVAL_CALL}${payload})`,
    (payload) => `new ${FN_NAME}(${JSON.stringify(payload)})`,
    () => `new ${TD}('utf-8')`,
    () => `new ${TE}()`,
    (payload) => `import('./lazy-${payload}.mjs')`,
  ];
  const expectedByInjector = ['no-eval', 'no-new-function', 'no-text-decoder', 'no-text-encoder', 'no-dynamic-import'];

  const injections = [];
  for (let i = 0; i < cleanCorpus.length; i += 1) {
    const base = cleanCorpus[i];
    const injIdx = i % injectors.length;
    const code = injectors[injIdx](`arg_${i}`);
    const exprCode = code.replace(/;\s*$/, '');
    const mode = i % 4;
    let injected;
    if (mode === 0) {
      injected = `${base}\nconst holder_${i} = \`prefix ${'${'} ( ${exprCode} , 1 ) } suffix\`;`;
    } else if (mode === 1) {
      injected = `${base}\n${exprCode}; const afterDiv_${i} = x / y;`;
    } else if (mode === 2) {
      injected = `${base}\nif (ok) { ${exprCode}; } /[//]/.test(ok);`;
    } else {
      injected = `${base}\n${exprCode};\nconst afterDiv_${i} = "z" / 2;`;
    }
    assert.doesNotThrow(() => new vm.Script(injected), `injected ${i} mode ${mode} must be valid JS:\n${injected}`);
    injections.push({ source: injected, expectedRule: expectedByInjector[injIdx], lineOffset: base.split('\n').length, mode });
  }

  return withTempDir((dir) => {
    const cleanDir = path.join(dir, 'clean');
    const injDir = path.join(dir, 'injected');
    fs.mkdirSync(cleanDir);
    fs.mkdirSync(injDir);

    for (let i = 0; i < target; i += 1) {
      fs.writeFileSync(path.join(cleanDir, `clean-${i}.js`), cleanCorpus[i], 'utf8');
      fs.writeFileSync(path.join(injDir, `inj-${i}.js`), injections[i].source, 'utf8');
    }

    const libFalsePos = [];
    for (let i = 0; i < target; i += 1) {
      const v = scanSourceText(cleanCorpus[i], `clean-${i}.js`);
      if (v.length > 0) libFalsePos.push({ index: i, violations: v });
    }
    assert.equal(libFalsePos.length, 0, `library false positives: ${JSON.stringify(libFalsePos.slice(0, 5))}`);

    const BATCHES = 10;
    const perBatch = target / BATCHES;
    let cliCleanFalsePosFiles = 0;
    for (let b = 0; b < BATCHES; b += 1) {
      const batchDir = path.join(dir, `clean-batch-${b}`);
      fs.mkdirSync(batchDir);
      for (let k = 0; k < perBatch; k += 1) {
        const idx = b * perBatch + k;
        fs.writeFileSync(path.join(batchDir, `clean-${idx}.js`), cleanCorpus[idx], 'utf8');
      }
      const res = runCliArgs([batchDir]);
      if (res.status !== 0) {
        cliCleanFalsePosFiles += 1;
        assert.fail(`clean batch ${b} had CLI false positives: ${res.stdout}`);
      }
    }
    assert.equal(cliCleanFalsePosFiles, 0);

    let cliMissedFiles = 0;
    let libMissed = 0;
    for (let i = 0; i < target; i += 1) {
      const inj = injections[i];
      const libV = scanSourceText(inj.source, `inj-${i}.js`);
      if (!libV.some((v) => v.rule === inj.expectedRule)) libMissed += 1;
    }
    assert.equal(libMissed, 0, `library missed ${libMissed}/${target} injected programs`);

    for (let b = 0; b < BATCHES; b += 1) {
      const batchDir = path.join(dir, `inj-batch-${b}`);
      fs.mkdirSync(batchDir);
      for (let k = 0; k < perBatch; k += 1) {
        const idx = b * perBatch + k;
        fs.writeFileSync(path.join(batchDir, `inj-${idx}.js`), injections[idx].source, 'utf8');
      }
      const outJson = path.join(dir, `inj-report-${b}.json`);
      const res = runCliArgs([batchDir, '--out', outJson]);
      assert.equal(res.status, 1, `injected batch ${b} must exit 1: ${res.stdout}`);
      const report = JSON.parse(fs.readFileSync(outJson, 'utf8'));
      const byFile = new Map();
      for (const v of report.violations) {
        const baseName = path.basename(v.file);
        if (!byFile.has(baseName)) byFile.set(baseName, new Set());
        byFile.get(baseName).add(v.rule);
      }
      for (let k = 0; k < perBatch; k += 1) {
        const idx = b * perBatch + k;
        const fname = `inj-${idx}.js`;
        const rules = byFile.get(fname);
        if (!rules || !rules.has(injections[idx].expectedRule)) cliMissedFiles += 1;
      }
    }
    assert.equal(cliMissedFiles, 0, `CLI missed ${cliMissedFiles}/${target} injected programs`);
  });
});

test('src/ scan is fast, 0 errors and 0 warnings under the pre-ES2019 rule set; vendored acorn.mjs scans cleanly without false positives from its strings', () => {
  const legacyOnly = { ruleSeverities: { 'no-es2019-builtins': 'off' } };
  const t0 = performance.now();
  const report = checkWxSources({ inputs: [path.join(AUDIT_DIR, 'src')], cwd: AUDIT_DIR, ...legacyOnly });
  const elapsed = performance.now() - t0;
  assert.equal(report.pass, true);
  const expectedSrcFiles = (function countJs(dir) {
    let n = 0;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) n += countJs(p);
      else if (/.(mjs|js)$/.test(e.name)) n += 1;
    }
    return n;
  })(path.join(AUDIT_DIR, "src"));
  assert.ok(expectedSrcFiles > 0);
  assert.equal(report.filesScanned, expectedSrcFiles);
  assert.equal(report.errorCount, 0);
  assert.equal(report.warnCount, 0);
  assert.equal(report.parseFallbackCount, 0, 'all audit/src files parse cleanly with Acorn');
  assert.ok(elapsed < 10000, `src scan took ${elapsed.toFixed(0)}ms (< 10000ms)`);

  const vendorReport = checkWxSources({ inputs: [ACORN_MJS_PATH], cwd: AUDIT_DIR, ...legacyOnly });
  assert.equal(vendorReport.pass, true, JSON.stringify(vendorReport.violations.slice(0, 5)));
  assert.equal(vendorReport.violations.length, 0);
});

test('vendored Acorn integrity: official acorn@8.19.2 dist/acorn.mjs unmodified size/exports and MIT LICENSE preserved verbatim', () => {
  const bytes = fs.readFileSync(ACORN_MJS_PATH);
  assert.equal(bytes.byteLength, 236458, 'official acorn@8.19.2 dist/acorn.mjs byte size');
  const text = bytes.toString('utf8');
  assert.equal(text.includes('node:'), false, 'acorn.mjs is pure ESM with zero node: imports');
  assert.ok(text.includes('8.19.2'), 'acorn.mjs version string 8.19.2');

  const lic = fs.readFileSync(ACORN_LICENSE_PATH, 'utf8');
  assert.ok(lic.startsWith('MIT License\n'));
  assert.ok(lic.includes('Copyright (C) 2012-2022 by various contributors'));
  assert.ok(lic.includes('Permission is hereby granted, free of charge'));
});
