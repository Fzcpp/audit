import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  REMOTE_ROOT,
  assertSafeJobId,
  makeJobId,
  remoteJobDir,
  assertSafeRelPath,
  collectTestFiles,
  splitShards,
  filterFilesByPatterns,
  collectPackFiles,
} from '../../tools/air-farm/pack.mjs';
import { parseTapSummary } from '../../tools/air-farm/tap.mjs';
import { stripCommentsAndStrings, auditCoreSource, NO_DOM_GLOBALS } from '../../tools/air-farm/static-rules.mjs';
import { shellQuote, assertUnderRemoteRoot, createSshRunner } from '../../tools/air-farm/ssh-runner.mjs';

const withTempDir = async (fn) => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'air-farm-unit-'));
  try {
    return await fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
};

test('REMOTE_ROOT 固定为 /tmp/air1-farm', () => {
  assert.equal(REMOTE_ROOT, '/tmp/air1-farm');
});

test('assertSafeJobId 拒绝路径穿越、斜杠、空格、大写、空串、前导连字符与超长', () => {
  for (const bad of ['../', '..', '../etc', 'a/b', 'a b', 'Ab', 'A1', '', '-lead', 'a_b', 'a.b', 'a\nb', 'a'.repeat(48), null, undefined, 123]) {
    assert.throws(() => assertSafeJobId(bad), /unsafe job id/, `should reject ${JSON.stringify(bad)}`);
  }
});

test('assertSafeJobId 接受合法 id（1 到 47 位小写字母数字连字符）', () => {
  assert.equal(assertSafeJobId('a'), 'a');
  assert.equal(assertSafeJobId('t123abc-s0'), 't123abc-s0');
  const maxId = `a${'b-'.repeat(23)}`;
  assert.equal(maxId.length, 47);
  assert.equal(assertSafeJobId(maxId), maxId);
});

test('makeJobId 输出安全字符且长度 <= 47，确定性一致', () => {
  const a = makeJobId('T!!', 1766000000000);
  const b = makeJobId('T!!', 1766000000000);
  assert.equal(a, b);
  assert.match(a, /^[a-z0-9][a-z0-9-]{0,46}$/);
  assert.ok(makeJobId('very-long-prefix-'.repeat(10), 1766000000000).length <= 47);
  assert.throws(() => makeJobId('t', -5), /invalid nowMs/);
});

test('remoteJobDir 精确映射到 /tmp/air1-farm/jobs/<id> 并拒绝非法 id', () => {
  assert.equal(remoteJobDir('tabc-s0'), '/tmp/air1-farm/jobs/tabc-s0');
  assert.throws(() => remoteJobDir('../escape'));
  assert.throws(() => remoteJobDir('a/b'));
});

test('assertSafeRelPath 拒绝绝对路径、..、反斜杠、前导横线', () => {
  assert.equal(assertSafeRelPath('test/a.test.mjs'), 'test/a.test.mjs');
  for (const bad of ['/etc/passwd', '../x', 'a/../b', 'a\\b', '-rf', 'a//b', 'C:/x', '']) {
    assert.throws(() => assertSafeRelPath(bad), /unsafe relative path/);
  }
});

test('collectTestFiles 递归收集排序 .test.mjs 并忽略 node_modules/out/.git', () => {
  return withTempDir((tmp) => {
    mkdirSync(path.join(tmp, 'b'), { recursive: true });
    mkdirSync(path.join(tmp, 'a'), { recursive: true });
    mkdirSync(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
    mkdirSync(path.join(tmp, 'out'), { recursive: true });
    mkdirSync(path.join(tmp, '.git'), { recursive: true });
    writeFileSync(path.join(tmp, 'b', 'z.test.mjs'), '');
    writeFileSync(path.join(tmp, 'a', 'm.test.mjs'), '');
    writeFileSync(path.join(tmp, 'a', 'helper.mjs'), '');
    writeFileSync(path.join(tmp, 'node_modules', 'pkg', 'x.test.mjs'), '');
    writeFileSync(path.join(tmp, 'out', 'y.test.mjs'), '');
    writeFileSync(path.join(tmp, '.git', 'g.test.mjs'), '');
    assert.deepEqual(collectTestFiles(tmp), ['a/m.test.mjs', 'b/z.test.mjs']);
    assert.deepEqual(collectTestFiles(path.join(tmp, 'missing')), []);
  });
});

test('splitShards 确定性、分 n 片、并集等于原集且无重复、片间差 <= 1', () => {
  const files = Array.from({ length: 23 }, (_, i) => `test/t${i}.test.mjs`);
  const s1 = splitShards(files, 4);
  const s2 = splitShards(files, 4);
  assert.deepEqual(s1, s2);
  assert.equal(s1.length, 4);
  const flat = s1.flat();
  assert.equal(flat.length, files.length);
  assert.equal(new Set(flat).size, files.length);
  assert.deepEqual([...flat].sort(), [...files].sort());
  const sizes = s1.map((s) => s.length);
  assert.ok(Math.max(...sizes) - Math.min(...sizes) <= 1);
  assert.deepEqual(splitShards([], 3), [[], [], []]);
  assert.throws(() => splitShards(files, 0), /positive integer/);
  assert.throws(() => splitShards(files, -2), /positive integer/);
  assert.throws(() => splitShards(files, 1.5), /positive integer/);
  assert.throws(() => splitShards('nope', 2), /must be an array/);
});

test('filterFilesByPatterns 支持目录前缀、子目录前缀与 glob', () => {
  const files = ['test/a/x.test.mjs', 'test/b/y.test.mjs', 'test/c.test.mjs'];
  assert.deepEqual(filterFilesByPatterns(files, 'a'), ['test/a/x.test.mjs']);
  assert.deepEqual(filterFilesByPatterns(files, 'b,c.test.mjs'), ['test/b/y.test.mjs', 'test/c.test.mjs']);
  assert.deepEqual(filterFilesByPatterns(files, 'a/*'), ['test/a/x.test.mjs']);
  assert.deepEqual(filterFilesByPatterns(files, 'test/a/*.test.mjs'), ['test/a/x.test.mjs']);
  assert.deepEqual(filterFilesByPatterns(files, ''), files);
});

test('collectPackFiles 只打包白名单后缀并排除 node_modules/out/reports/target', () => {
  return withTempDir((tmp) => {
    mkdirSync(path.join(tmp, 'src'), { recursive: true });
    mkdirSync(path.join(tmp, 'src', 'node_modules'), { recursive: true });
    mkdirSync(path.join(tmp, 'reports'), { recursive: true });
    writeFileSync(path.join(tmp, 'package.json'), '{}');
    writeFileSync(path.join(tmp, 'src', 'ok.mjs'), 'export const x = 1;\n');
    writeFileSync(path.join(tmp, 'src', 'skip.png'), 'PNG');
    writeFileSync(path.join(tmp, 'src', 'node_modules', 'bad.mjs'), 'bad');
    writeFileSync(path.join(tmp, 'reports', 'r.json'), '{}');
    const files = collectPackFiles(tmp, ['src', 'package.json']);
    assert.deepEqual(files, ['package.json', 'src/ok.mjs']);
    assert.throws(() => collectPackFiles(tmp, ['..']), /unsafe relative path/);
  });
});

test('parseTapSummary 解析 # 前缀 TAP 汇总与 skipped', () => {
  const text = 'TAP version 13\n# Subtest: a\nok 1 - a\n1..1\n# tests 5\n# suites 0\n# pass 4\n# fail 1\n# skipped 1\n';
  assert.deepEqual(parseTapSummary(text), { ok: true, tests: 5, pass: 4, fail: 1, skipped: 1 });
});

test('parseTapSummary 兼容 ℹ 前缀、缩进及混合格式并取末尾汇总', () => {
  const text = '  ℹ tests 12\n  ℹ pass 11\n\t# fail 1\n  ℹ skipped 0\nlater\n# tests 12\n# pass 11\n# fail 1\n# skipped 0\n';
  assert.deepEqual(parseTapSummary(text), { ok: true, tests: 12, pass: 11, fail: 1, skipped: 0 });
});

test('parseTapSummary 缺少 tests/pass/fail 任一字段时 fail-closed 且缺失值保持 null', () => {
  const cases = [
    { text: '', missing: ['tests', 'pass', 'fail'] },
    { text: '# pass 3\n# fail 0\n', missing: ['tests'] },
    { text: '# tests 3\n# fail 0\n', missing: ['pass'] },
    { text: '# tests 3\n# pass 3\n', missing: ['fail'] },
  ];
  for (const c of cases) {
    const r = parseTapSummary(c.text);
    assert.equal(r.ok, false);
    assert.ok(typeof r.reason === 'string' && r.reason.length > 0);
    for (const k of c.missing) assert.equal(r[k], null, `${k} must stay null`);
  }
  const noSkip = parseTapSummary('# tests 2\n# pass 2\n# fail 0\n');
  assert.equal(noSkip.ok, true);
  assert.equal(noSkip.skipped, 0);
});

test('shellQuote 正确处理单引号嵌套、空格、shell 特殊字符', () => {
  assert.equal(shellQuote('abc'), "'abc'");
  assert.equal(shellQuote(''), "''");
  assert.equal(shellQuote("a'b"), "'a'\\''b'");
  assert.equal(shellQuote("it's a 'test'"), "'it'\\''s a '\\''test'\\'''");
  assert.equal(shellQuote('a; rm -rf / $(whoami) `id`'), "'a; rm -rf / $(whoami) `id`'");
  assert.throws(() => shellQuote('a\0b'), /NUL/);
});

test('assertUnderRemoteRoot 拒绝 /tmp/air1-farm 根本身、穿越段和其他目录', () => {
  assert.equal(assertUnderRemoteRoot('/tmp/air1-farm/jobs/t1-s0/a.tap'), '/tmp/air1-farm/jobs/t1-s0/a.tap');
  for (const bad of ['/tmp/air1-farm', '/tmp/air1-farm/', '/tmp/air1-farm/../etc', '/tmp/air1-farm/a/./b', '/etc/passwd', '/tmp/other']) {
    assert.throws(() => assertUnderRemoteRoot(bad), /remote path/);
  }
});

test('createSshRunner uploadDir/removeRemoteJob/downloadText 走白名单路径与 tar stdin 上传', () => {
  const calls = [];
  const tarBuf = Buffer.from('fake-tar-payload');
  const spawnSyncImpl = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    if (cmd === 'tar') return { status: 0, stdout: tarBuf, stderr: '' };
    return { status: 0, stdout: 'FILE_CONTENT', stderr: '' };
  };
  const runner = createSshRunner({ host: 'audit-tencent', spawnSyncImpl });
  runner.uploadDir('/local/audit', '/tmp/air1-farm/jobs/tabc-s0', ['package.json', 'test/a.test.mjs']);
  assert.equal(calls[0].cmd, 'tar');
  assert.ok(calls[0].opts.input.includes('test/a.test.mjs'));
  assert.equal(calls[1].cmd, 'ssh');
  assert.deepEqual(calls[1].args.slice(0, 5), ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', 'audit-tencent']);
  assert.ok(calls[1].args.at(-1).includes("tar -xf - -C '/tmp/air1-farm/jobs/tabc-s0'"));
  assert.equal(calls[1].opts.input, tarBuf);

  assert.equal(runner.downloadText('/tmp/air1-farm/jobs/tabc-s0/shard0.tap'), 'FILE_CONTENT');
  runner.removeRemoteJob('tabc-s0');
  const rmCall = calls.at(-1);
  const rmScript = typeof rmCall.opts.input === 'string' ? rmCall.opts.input : rmCall.args.at(-1);
  assert.equal(rmScript.trim(), "rm -rf -- '/tmp/air1-farm/jobs/tabc-s0'");

  assert.throws(() => runner.uploadDir('/local/audit', '/tmp/elsewhere', ['package.json']), /remote path/);
  assert.throws(() => runner.removeRemoteJob('../bad'), /unsafe job id/);
  assert.throws(() => runner.downloadText('/etc/passwd'), /remote path/);
});

test('createSshRunner 透传非零退出码与 stderr', () => {
  const runner = createSshRunner({
    host: 'audit-tencent',
    spawnSyncImpl: () => ({ status: 42, stdout: 'out', stderr: 'boom' }),
  });
  const r = runner.runRemoteScript('false');
  assert.equal(r.status, 42);
  assert.equal(r.stderr, 'boom');
});

test('stripCommentsAndStrings 去除注释与字符串但保留代码结构与换行对齐', () => {
  const src = [
    '// import x from "node:fs" and document',
    '/* window HTMLElement */',
    'const s = "document"; // trailing eval',
    'const t = `hello ${document.title} world`;',
    'import fs from "node:fs";',
  ].join('\n');
  const stripped = stripCommentsAndStrings(src);
  assert.equal(stripped.split('\n').length, src.split('\n').length);
  assert.equal(stripped.length, src.length);
  assert.doesNotMatch(stripped, /window|HTMLElement|trailing/);
  assert.ok(stripped.includes('import fs from'));
  assert.ok(stripped.includes('${document.title}'));
});

test('stripCommentsAndStrings keepStrings=true 保留字符串内容供参数规则使用', () => {
  const s = stripCommentsAndStrings('canvas.getContext("webgl1") // "webgl1"\n', { keepStrings: true });
  assert.ok(s.includes('"webgl1"'));
  assert.equal(s.includes('// "webgl1"'), false);
});

test('auditCoreSource 抓真实 node: import/require/动态 import，忽略注释与字符串', () => {
  const src = [
    '// import a from "node:fs"',
    '/* const b = require("node:path") */',
    'const fake = "node:os";',
    'import fs from "node:fs";',
    'import { readFile } from "node:fs/promises";',
    'const p = require("node:path");',
    'const os = await import("node:os");',
    'import "node:crypto";',
  ].join('\n');
  const hits = auditCoreSource('core.mjs', src, { mode: 'air-core' });
  const nodeHits = hits.filter((h) => h.rule === 'no-node-import');
  assert.deepEqual(nodeHits.map((h) => h.line), [4, 5, 6, 7, 8]);
  for (const h of nodeHits) assert.equal(h.file, 'core.mjs');
});

test('auditCoreSource no-dom-globals 给准确行号且排除注释/字符串里的禁词', () => {
  const src = [
    '"document";',
    '// window',
    '/* HTMLElement */',
    'const a = 1;',
    'document.getElementById("x");',
    'const s = "x"; window.innerWidth;',
    'new MutationObserver(() => {});',
  ].join('\n');
  const hits = auditCoreSource('dom.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-dom-globals');
  assert.deepEqual(hits.map((h) => [h.line, h.excerpt]), [
    [5, 'document.getElementById("x");'],
    [6, 'const s = "x"; window.innerWidth;'],
    [7, 'new MutationObserver(() => {});'],
  ]);
});

test('auditCoreSource 抓模板字符串 ${...} 表达式里的禁用全局', () => {
  const src = 'const t = `title=${document.title}`;\n';
  const hits = auditCoreSource('tpl.mjs', src);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].rule, 'no-dom-globals');
  assert.equal(hits[0].line, 1);
});

test('auditCoreSource no-eval 抓 eval 调用与动态 Function 构造，忽略字符串和注释', () => {
  const evalCall = 'ev' + 'al("1+1")';
  const fnCall = 'new ' + 'Function("return 1")';
  const src = [
    '// ' + evalCall,
    'const str = "' + evalCall + '";',
    evalCall,
    fnCall,
  ].join('\n');
  const hits = auditCoreSource('eval.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-eval');
  assert.deepEqual(hits.map((h) => h.line), [3, 4]);
});

test('auditCoreSource no-webgl1 只在 strict-webgl2 模式拦截 webgl1/experimental-webgl', () => {
  const src = [
    'const a = canvas.getContext("webgl");',
    'const b = canvas.getContext("webgl2");',
    'const c = canvas.getContext("experimental-webgl");',
    'const d = canvas.getContext("webgl1");',
  ].join('\n');
  assert.equal(auditCoreSource('gl.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-webgl1').length, 0);
  const strictHits = auditCoreSource('gl.mjs', src, { mode: 'strict-webgl2' }).filter((h) => h.rule === 'no-webgl1');
  assert.deepEqual(strictHits.map((h) => h.line), [3, 4]);
});

test('NO_DOM_GLOBALS 导出包含必需禁用标识符', () => {
  for (const name of ['document', 'window', 'HTMLElement', 'getComputedStyle', 'elementFromPoint']) {
    assert.ok(NO_DOM_GLOBALS.includes(name));
  }
});

test('auditCoreSource 正则字面量内含禁词不误报、除法与正则相邻不误伤', () => {
  const src = [
    'const re = /document|window/;',
    'const ratio = total / count / divisor;',
    'return /node:fs/.test(s);',
  ].join('\n');
  const hits = auditCoreSource('regex.mjs', src, { mode: 'air-core' });
  assert.deepEqual(hits, []);
});

test('auditCoreSource 控制头右括号后的正则内含 // 不吞掉同行 document', () => {
  const src = 'if (input) /[//]/.test(input); document.title = 1;\n';
  const hits = auditCoreSource('ctrl-regex.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-dom-globals');
  assert.deepEqual(hits.map((h) => h.line), [1]);
});

test('auditCoreSource 控制头右括号后的正则内含 /* 不吞掉后续多行真实代码', () => {
  const src = [
    'while (input) /[/*/]/.test(input);',
    'const a = document.title;',
    'const b = window.innerWidth;',
    'import fs from "node:fs";',
    '',
  ].join('\n');
  const hits = auditCoreSource('ctrl-regex2.mjs', src, { mode: 'air-core' });
  assert.deepEqual(hits.filter((h) => h.rule === 'no-dom-globals').map((h) => h.line), [2, 3]);
  assert.deepEqual(hits.filter((h) => h.rule === 'no-node-import').map((h) => h.line), [4]);
});

test('auditCoreSource if 头后正则含转义斜杠不吞掉下一行 document', () => {
  const src = 'if (x) /https?:\\/\\//.test(s);\ndocument.title = 1;\n';
  const hits = auditCoreSource('ctrl-regex3.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-dom-globals');
  assert.deepEqual(hits.map((h) => h.line), [2]);
});

test('auditCoreSource 函数调用与下标后的除法不被误判为正则吞掉 document', () => {
  const src = [
    'const q = foo() / 2; document.x = 1;',
    'const r = arr[0] / 2;',
    'document.y = 2;',
    '',
  ].join('\n');
  const hits = auditCoreSource('div.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-dom-globals');
  assert.deepEqual(hits.map((h) => h.line), [1, 3]);
});

test('auditCoreSource no-node-import 覆盖裸内建名与 export-from 重导出', () => {
  const src = [
    'import fs from "fs";',
    'import { readFileSync } from "fs";',
    'const path = require("path");',
    'const dyn = await import("node:os");',
    'export { readFile } from "node:fs/promises";',
    'export * from "fs";',
    'export * as ns from "path";',
    'import "crypto";',
    'import promises from "fs/promises";',
    '',
  ].join('\n');
  const hits = auditCoreSource('bare-builtin.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-node-import');
  assert.deepEqual(hits.map((h) => h.line), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
});

test('auditCoreSource no-node-import 不误伤本地/三方模块与普通字符串常量', () => {
  const src = [
    'import local from "./local.mjs";',
    'import lodash from "lodash";',
    'const s = "fs";',
    'const t = "node:fs";',
    'export { x } from "./other.mjs";',
    '',
  ].join('\n');
  const hits = auditCoreSource('ok-imports.mjs', src, { mode: 'air-core' }).filter((h) => h.rule === 'no-node-import');
  assert.deepEqual(hits, []);
});

test('auditCoreSource 裸内建名拦截遵守 mode：node-only 不查、strict-webgl2 查', () => {
  const src = 'import fs from "fs";\n';
  assert.deepEqual(
    auditCoreSource('mode.mjs', src, { mode: 'node-only' }).filter((h) => h.rule === 'no-node-import'),
    [],
  );
  assert.equal(
    auditCoreSource('mode.mjs', src, { mode: 'strict-webgl2' }).filter((h) => h.rule === 'no-node-import').length,
    1,
  );
});
