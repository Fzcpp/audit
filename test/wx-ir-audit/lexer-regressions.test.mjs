import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scanSourceText, stripCommentsAndStrings } from '../../tools/wx-ir-audit/check-wx-sources.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_DIR = path.resolve(TEST_DIR, '..', '..');
const CLI_REL = path.join('tools', 'wx-ir-audit', 'check-wx-sources.mjs');
const CLI_PATH = path.join(AUDIT_DIR, CLI_REL);

const BS = String.fromCharCode(92);
const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const CRLF = CR + LF;
const EVAL = 'ev' + 'al';
const EVAL_CALL = EVAL + '(';
const NEW_FN = 'new ' + 'Function';
const TD = 'Text' + 'Decoder';
const TE = 'Text' + 'Encoder';
const DYN_IMPORT = 'im' + 'port(';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-ir-lexer-reg-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCliOnPath(targetAbs, extraArgs = []) {
  const res = spawnSync(process.execPath, [CLI_PATH, targetAbs, ...extraArgs], {
    cwd: AUDIT_DIR,
    encoding: 'utf8',
    timeout: 30000,
  });
  if (res.error) throw res.error;
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function assertValidJs(src, label) {
  if (/^\s*(?:import|export)\b/m.test(src)) {
    return withTempDir((dir) => {
      const f = path.join(dir, 'syntax-check.mjs');
      fs.writeFileSync(f, src, 'utf8');
      const res = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' });
      assert.equal(res.status, 0, `fixture must be syntactically valid ESM JS (${label}): ${res.stderr}\n${src}`);
    });
  }
  assert.doesNotThrow(() => new vm.Script(src, { filename: label }), `fixture must be syntactically valid JS: ${label}\n${src}`);
}

function assertCliViolations(src, expected, label) {
  assertValidJs(src, label);
  return withTempDir((dir) => {
    const file = path.join(dir, 'case.mjs');
    fs.writeFileSync(file, src, 'utf8');
    const res = runCliOnPath(file);
    assert.equal(res.status, 1, `${label}: expected CLI exit 1, got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}\nsource=${src}`);

    const jsonPath = path.join(dir, 'report.json');
    const resJson = runCliOnPath(file, ['--out', jsonPath]);
    assert.equal(resJson.status, 1);
    const report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    assert.equal(report.pass, false);

    for (const exp of expected) {
      const match = report.violations.find((v) => v.rule === exp.rule && v.line === exp.line && (exp.col === undefined || v.col === exp.col));
      assert.ok(match, `${label}: expected violation ${JSON.stringify(exp)} in ${JSON.stringify(report.violations)}`);
      assert.equal(match.severity, 'error');
      assert.match(res.stdout, new RegExp(`:${exp.line}:${exp.col === undefined ? '\\d+' : exp.col} ERROR \\[${exp.rule}\\]`));
    }
    return report;
  });
}

function assertCliClean(src, label) {
  assertValidJs(src, label);
  return withTempDir((dir) => {
    const file = path.join(dir, 'clean.mjs');
    fs.writeFileSync(file, src, 'utf8');
    const res = runCliOnPath(file);
    assert.equal(res.status, 0, `${label}: expected CLI exit 0 (no false positive), got ${res.status}\nstdout=${res.stdout}\nstderr=${res.stderr}\nsource=${JSON.stringify(src)}`);
    assert.match(res.stdout, /PASS: filesScanned=1/);
    assert.deepEqual(scanSourceText(src, 'clean.mjs'), []);
  });
}

test('P1-1(a) line continuations (LF and CRLF) keep string state and exact line/col on following eval', () => {
  const lfSrc = [
    `const s = 'line1${BS}`,
    `line2'; ${EVAL_CALL}userCode);`,
  ].join(LF);
  assertCliViolations(lfSrc, [{ rule: 'no-eval', line: 2, col: lfSrc.split(LF)[1].indexOf(EVAL_CALL) + 1 }], 'LF continuation same-line eval');

  const lfNextLine = [
    `const s = 'line1${BS}`,
    `line2';`,
    `${EVAL_CALL}userCode);`,
    `const t = new ${TD}();`,
  ].join(LF);
  assertCliViolations(lfNextLine, [
    { rule: 'no-eval', line: 3, col: 1 },
    { rule: 'no-text-decoder', line: 4, col: lfNextLine.split(LF)[3].indexOf(TD) + 1 },
  ], 'LF continuation next-line eval');

  const crlfSrc = [
    `const s = 'line1${BS}`,
    `line2';`,
    `  ${EVAL_CALL}userCode);`,
  ].join(CRLF);
  assertCliViolations(crlfSrc, [{ rule: 'no-eval', line: 3, col: 3 }], 'CRLF continuation next-line eval');

  const crOnly = [
    `const s = "partA${BS}`,
    `partB"; ${NEW_FN}('return 1');`,
  ].join(CR);
  assertCliViolations(crOnly, [{ rule: 'no-new-function', line: 2, col: 9 }], 'CR-only continuation eval');

  const tplInterpSrc = `const t = \`outer \${ 'inner${BS}${LF}${TD}NotCode' } \${ ${EVAL_CALL}userCode) }\`;`;
  assertCliViolations(tplInterpSrc, [{ rule: 'no-eval', line: 2 }], 'line continuation inside template ${} string');

  const mask = stripCommentsAndStrings(lfNextLine);
  assert.equal(mask.split(LF)[2].trim(), `${EVAL_CALL}userCode);`);
  assert.equal(mask.indexOf(TD), lfNextLine.indexOf(TD), 'masked offset is byte-identical to source offset');
});

test('P1-1(a) string escapes (\\x27, \\u0027, \\u{27}, escaped backslash, escaped quote) never terminate string early', () => {
  const clean = [
    `const a = 'it${BS}x27s ${EVAL_CALL}no) ${TD}';`,
    `const b = "quote ${BS}u0027 ${NEW_FN}('x') still string";`,
    `const c = 'u-brace ${BS}u{27} ${EVAL_CALL}z) ${TE}';`,
    `const d = 'backslash at end ${BS}${BS}' + "double ${BS}" ${EVAL_CALL}q)";`,
    `const ok = 1;`,
  ].join(LF);
  assertCliClean(clean, 'hex/unicode/quote/backslash escapes inside strings');

  const tplClean = `const t = \`str inside \${ 'a${BS}u0027b ${EVAL_CALL}no)' } end\`;`;
  assertCliClean(tplClean, 'escape inside string inside template interpolation');
});

test('P1-1(a) line continuation strings containing native-code or dynamic-code names are clean via real CLI', () => {
  assertCliClean(`const s = 'line1${BS}${LF}${TD}';\nconst ok = 2;`, 'LF continuation clean codec name string');
  assertCliClean(`const s = "line1${BS}${CRLF}${NEW_FN}('x')";\nconst ok = 2;`, 'CRLF continuation clean Function constructor string');
  const tplClean = `const t = \`请不要 ${EVAL_CALL} 或 ${NEW_FN}('x') 或 ${TD}\`;`;
  assertCliClean(tplClean, 'template text forbidden words clean');
});

test('P1-1(b) division after string/template/regex/comment/identifier/paren never hides following forbidden code', () => {
  const payloads = [
    { code: `${EVAL_CALL}userCode);`, rule: 'no-eval', marker: EVAL },
    { code: `const fn = ${NEW_FN}('return 1');`, rule: 'no-new-function', marker: NEW_FN },
    { code: `const d = new ${TD}();`, rule: 'no-text-decoder', marker: TD },
    { code: `import("./evil.mjs");`, rule: 'no-dynamic-import', marker: 'import(' },
  ];

  const prefixes = [
    'const r = "abc" / 2; ',
    'const r = `abc` / 2; ',
    'const a = /x/ / 2; ',
    "const a = 'x' /* comment */ / 2; ",
    'const r = abc / 2; ',
    '(abc) / 2; ',
    'const a = `x` / 2; ',
    'const n = 12 / 3 / 2; ',
    'const obj = { a: 1 } ; obj.a / 2; ',
    'const r = /[/]/g / 2; ',
    'x++ / 2; ',
    'x-- / 2; ',
  ];

  for (const prefix of prefixes) {
    for (const payload of payloads) {
      const twoDivs = 'const q = x / y;';
      const src = `${prefix}${payload.code} ${twoDivs}`;
      const expectedLine = 1;
      const expectedCol = src.indexOf(payload.marker) + 1;
      assertCliViolations(src, [{ rule: payload.rule, line: expectedLine, col: expectedCol }], `division prefix [${prefix}] + [${payload.rule}]`);
    }
  }

  const multiline = [
    'const r = "abc" / 2;',
    `${EVAL_CALL}cmd);`,
    'const q = x / y;',
  ].join(LF);
  assertCliViolations(multiline, [{ rule: 'no-eval', line: 2, col: 1 }], 'division line 1 does not swallow line 2 eval');

  const fallbackGuard = [
    'function f() { return /abc/ / 2; }',
    'const r = typeof x === "number" ? /re/ / 2 : 0;',
    `${EVAL_CALL}nextLine);`,
    'const z = a / b;',
  ].join(LF);
  assertCliViolations(fallbackGuard, [{ rule: 'no-eval', line: 3, col: 1 }], 'division after return/ternary does not cross lines');
});

test('P1-1(b) division inside template ${} interpolations and control-paren regex handling', () => {
  assertCliViolations(`const t = \`${'${'} ( "a" / 2 ) } ${'${'} ${EVAL_CALL}x) }\`;`, [{ rule: 'no-eval', line: 1 }], 'template interpolation division + eval');
  assertCliClean(`const t = \`foo ${'${'} "x" / 2 } bar\`;`, 'template interpolation string division clean');

  assertCliClean([
    'const s = "hello";',
    'if (s) /eval\\(/.test(s);',
    `while (false) /${TD}/.test("");`,
    'const re = /[/]/g;',
  ].join(LF), 'control-paren regex with forbidden words inside body masked');

  assertCliViolations(`if (true) ${EVAL_CALL}x);\nconst q = (a) / b;`, [{ rule: 'no-eval', line: 1, col: 11 }], 'eval after if condition on same line detected');
});

test('clean non-false-positive cases all pass via real CLI with exit 0', () => {
  const cleanCases = [
    ['regex eval', `const r = /${EVAL}\\(/;`],
    ['regex double quote', 'const r = /"/;'],
    ['regex slash class', 'const r = /[\\/]\\//g;'],
    ['comment forbidden tokens', `// ${EVAL_CALL} ${NEW_FN}( ${TD}\nconst a = 1;`],
    ['string eval literal', `const s = '${EVAL_CALL}x)';`],
    ['template text forbidden words', `const t = \`请不要 ${EVAL_CALL} 或 ${TD}()\`;`],
    ['static import', "import x from './a.mjs';\nexport const y = x;\n"],
    ['import.meta', 'export const u = import.meta.url;\n'],
    ['string and identifier division', 'const r = "abc" / 2; const q = x / y;\n'],
    ['hex and binary numbers', 'const n = 0x1f / 2 + 0b101 / 1 + 1_000 / 3 + 1.5e2 / 2;\n'],
    ['regex in return and typeof', 'function f() { return /a/.test("a") ? /b/ / 2 : 1; }\n'],
    ['bracket division', 'const arr = [1, 2]; const v = arr[0] / 2;\n'],
  ];
  for (const [label, src] of cleanCases) {
    assertCliClean(src, label);
  }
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

function buildFuzzCorpus(targetValidCount = 240) {
  const rand = makePrng(0x97f022);
  const pick = (arr) => arr[Math.floor(rand() * arr.length)];

  const cleanAtoms = [
    'x', 'a', 'b', 'y', 'n', '0', '1', '2', '42', '3.5', '0x10', '1e3',
    `"${'abc'}"`, `'xyz'`, `'${EVAL_CALL}'`, `'${NEW_FN}('`, `'${TD}'`, `'a"b'`, `'it${BS}\'s'`,
    `'q${BS}x27z'`, `'u${BS}u0027q'`, `"esc${BS}${'\\"'}end"`,
    `'cont${BS}${LF}more'`, `'contTD${BS}${CRLF}${TD}NotCode'`, `'contEval${BS}${LF}${EVAL_CALL}notCode'`,
    `'backslash\\\\'`,
    '`plain`', `\`${EVAL_CALL} in tpl ${NEW_FN} ${TD}\``, '`a${1}b`',
  ];

  const regexAtoms = [
    '/abc/', '/a\\/b/g', '/[/]/g', '/[\\/]/g', '/"/', `/'/`, `/${EVAL}\\(/`, `/${TD}/`, '/x/gi', '/[a-z\\\\/]+/u',
  ];

  const sepChoices = [
    ' ', '  ', LF, CRLF, ` /* c } " ' ${EVAL_CALL} ${NEW_FN} */ `, ` // line ${EVAL_CALL} ${TD}${LF}`, ' /* multi\n line */ ',
  ];

  function joinTokens(tokens) {
    let out = '';
    for (let i = 0; i < tokens.length; i += 1) {
      if (i > 0) out += rand() < 0.55 ? ' ' : pick(sepChoices);
      out += tokens[i];
    }
    return out;
  }

  function expr(depth) {
    if (depth <= 0 || rand() < 0.32) {
      return rand() < 0.2 ? pick(regexAtoms) : pick(cleanAtoms);
    }
    const kind = Math.floor(rand() * 9);
    if (kind === 0) return `(${expr(depth - 1)})`;
    if (kind === 1) return `!(${expr(depth - 1)})`;
    if (kind === 2) return `(${expr(depth - 1)})`;
    if (kind === 3) return joinTokens([expr(depth - 1), pick(['/', '+', '-', '*', '%', '||', '&&', '??', '===', '<'])]);
    if (kind === 4) return `${joinTokens([expr(depth - 1), '+', expr(depth - 1)])}`;
    if (kind === 5) return `\`pre ${'${'} ${expr(depth - 1)} } mid ${'${'} ${expr(depth - 1)} } ${EVAL_CALL} tplText\``;
    if (kind === 6) return `Math.max(${expr(depth - 1)}, ${expr(depth - 1)})`;
    if (kind === 7) return `[${expr(depth - 1)}, ${expr(depth - 1)}][0]`;
    return `(${expr(depth - 1)} ? ${expr(depth - 1)} : ${expr(depth - 1)})`;
  }

  const wrapTemplates = [
    (e) => `const v = ${e};`,
    (e) => `let v = 0; v = ${e};`,
    (e) => `function f() { return ${e}; }`,
    (e) => `if (${e}) { let z = 1; } else { let z = 2; }`,
    (e) => `const t = \`head ${'${'} ${e} } tail ${EVAL_CALL} literalText\`;`,
    (e) => `const o = { k: ${e}, m: ${'['}1, 2] };`,
  ];

  const corpus = [];
  let attempts = 0;
  while (corpus.length < targetValidCount && attempts < 50000) {
    attempts += 1;
    const parts = [];
    const count = 1 + Math.floor(rand() * 4);
    for (let k = 0; k < count; k += 1) {
      parts.push(pick(wrapTemplates)(expr(2)));
      if (rand() < 0.25) parts.push(`const div = ${pick(['"a"', '`b`', '/x/', 'a', '(a)', '1'])} / ${pick(['2', '3', 'b', '4'])} / ${pick(['2', 'c'])};`);
    }
    const src = parts.join(pick([LF, ' ', CRLF, ` /* between ${EVAL_CALL} */ `]));
    try {
      new vm.Script(src);
      corpus.push(src);
    } catch {
      continue;
    }
  }

  return { corpus, attempts };
}

test('deterministic fuzz over >=240 vm.Script-valid programs: 0 missed eval and 0 false positives via real CLI', () => {
  const target = 240;
  const { corpus, attempts } = buildFuzzCorpus(target);
  assert.ok(corpus.length >= 200, `expected >=200 valid fuzz programs, got ${corpus.length} after ${attempts} attempts (required >=200, target 240)`);
  assert.equal(corpus.length, target, `expected full ${target} valid programs after ${attempts} attempts`);

  return withTempDir((dir) => {
    const cleanDir = path.join(dir, 'clean');
    const injectedDir = path.join(dir, 'injected');
    fs.mkdirSync(cleanDir, { recursive: true });
    fs.mkdirSync(injectedDir, { recursive: true });

    let missedByLib = 0;
    let falsePosByLib = 0;
    for (let i = 0; i < corpus.length; i += 1) {
      const base = corpus[i];
      const cleanSrc = `${base}${LF}`;
      const evalLine = base.split(LF).length + 2;
      const injectedSrc = `${base}${LF}${LF};${EVAL_CALL}payload);${LF}`;

      assertValidJs(cleanSrc, `clean fuzz ${i}`);
      assertValidJs(injectedSrc, `injected fuzz ${i}`);

      const cleanLib = scanSourceText(cleanSrc, `clean/case-${i}.mjs`);
      const injectedLib = scanSourceText(injectedSrc, `injected/case-${i}.mjs`);
      if (cleanLib.length !== 0) falsePosByLib += 1;
      if (!injectedLib.some((v) => v.rule === 'no-eval' && v.line === evalLine)) missedByLib += 1;

      fs.writeFileSync(path.join(cleanDir, `case-${i}.mjs`), cleanSrc, 'utf8');
      fs.writeFileSync(path.join(injectedDir, `case-${i}.mjs`), injectedSrc, 'utf8');
    }

    assert.equal(missedByLib, 0, `library missed no-eval in ${missedByLib}/${corpus.length} injected programs`);
    assert.equal(falsePosByLib, 0, `library reported false positives in ${falsePosByLib}/${corpus.length} clean programs`);

    const cleanReportPath = path.join(dir, 'clean-report.json');
    const cleanCli = runCliOnPath(cleanDir, ['--out', cleanReportPath]);
    assert.equal(cleanCli.status, 0, `CLI clean dir must exit 0 (0 false positives): ${cleanCli.stdout}\n${cleanCli.stderr}`);
    const cleanReport = JSON.parse(fs.readFileSync(cleanReportPath, 'utf8'));
    assert.equal(cleanReport.pass, true);
    assert.equal(cleanReport.filesScanned, corpus.length);
    assert.equal(cleanReport.violations.length, 0, `CLI false positives=${cleanReport.violations.length}`);

    const injectedReportPath = path.join(dir, 'injected-report.json');
    const injectedCli = runCliOnPath(injectedDir, ['--out', injectedReportPath]);
    assert.equal(injectedCli.status, 1, `CLI injected dir must exit 1: ${injectedCli.stdout.slice(0, 500)}`);
    const injectedReport = JSON.parse(fs.readFileSync(injectedReportPath, 'utf8'));
    assert.equal(injectedReport.filesScanned, corpus.length);
    const detectedFiles = new Set(injectedReport.violations.filter((v) => v.rule === 'no-eval').map((v) => v.file));
    assert.equal(detectedFiles.size, corpus.length, `CLI missed no-eval in ${corpus.length - detectedFiles.size}/${corpus.length} injected files (0 expected)`);
  });
});
