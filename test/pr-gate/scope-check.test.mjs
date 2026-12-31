import test from 'node:test';
import assert from 'node:assert/strict';

import * as scopeCheckNs from '../../tools/pr-gate/scope-check.mjs';
import {
  checkScope,
  globToRegExp,
  isPollutionFile,
  matchGlob,
  normalizePath,
  parseDeclaredScope,
} from '../../tools/pr-gate/scope-check.mjs';

test('路径规范化：仓根即 audit 根，src/... 原样保留，audit/ 作为字面目录名不剥离（仅统一分隔符）【代码实证】', () => {
  assert.equal('stripAuditPrefix' in scopeCheckNs, false);
  assert.equal(normalizePath('audit/src/air-runtime/runtime.mjs'), 'audit/src/air-runtime/runtime.mjs');
  assert.equal(normalizePath('src/air-runtime/runtime.mjs'), 'src/air-runtime/runtime.mjs');
  assert.equal(normalizePath('tools\\pr-gate\\scope-check.mjs'), 'tools/pr-gate/scope-check.mjs');
  assert.equal(normalizePath('./src//a.mjs'), 'src/a.mjs');
});

test('正常用例：改动全部落在声明 scope 内时 ok', () => {
  const result = checkScope({
    changedFiles: ['tools/pr-gate/scope-check.mjs', 'test/pr-gate/scope-check.test.mjs'],
    declaredScope: ['tools/pr-gate/**', 'test/pr-gate/**'],
  });
  assert.equal(result.ok, true);
  assert.deepEqual(result.unmatched, []);
  assert.deepEqual(result.pollution, []);
});

test('字面路径用例：带 audit/ 的文件只命中显式含 audit/ 的声明，绝不命中 src/**（不剥离前缀）', () => {
  const literalDir = checkScope({
    changedFiles: ['audit/src/air-runtime/runtime.mjs'],
    declaredScope: ['audit/src/**'],
  });
  assert.equal(literalDir.ok, true);
  assert.deepEqual(literalDir.unmatched, []);

  const stripped = checkScope({
    changedFiles: ['audit/src/air-runtime/runtime.mjs'],
    declaredScope: ['src/**'],
  });
  assert.equal(stripped.ok, false);
  assert.deepEqual(stripped.unmatched, ['audit/src/air-runtime/runtime.mjs']);
});

test('路径安全守卫：含 .. 路径段或绝对路径的文件与声明一律拒绝（fail-closed）', () => {
  for (const bad of ['../outside.mjs', 'src/../../outside.mjs', '/etc/passwd', 'C:/Windows/win.ini', 'C:\\outside\\a.mjs']) {
    const fileResult = checkScope({ changedFiles: [bad], declaredScope: ['**'] });
    assert.equal(fileResult.ok, false, bad);
    assert.ok(fileResult.violations.some((v) => v.includes('非法路径')), bad);

    const scopeResult = checkScope({ changedFiles: ['src/a.mjs'], declaredScope: [bad] });
    assert.equal(scopeResult.ok, false, bad);
    assert.ok(scopeResult.violations.some((v) => v.includes('非法声明路径')), bad);
  }
});

test('超 scope 用例：diff 含声明外路径直接失败并上报 unmatched', () => {
  const result = checkScope({
    changedFiles: ['tools/pr-gate/scope-check.mjs', 'src/runtime/dirty.mjs'],
    declaredScope: ['tools/pr-gate/**'],
  });
  assert.equal(result.ok, false);
  assert.deepEqual(result.unmatched, ['src/runtime/dirty.mjs']);
});

test('超 scope 用例：声明为空或清单为空均失败（防取数失败假绿）', () => {
  assert.equal(checkScope({ changedFiles: ['src/a.mjs'], declaredScope: [] }).ok, false);
  assert.equal(checkScope({ changedFiles: [], declaredScope: ['src/**'] }).ok, false);
});

test('污染类用例：out/、verify-output/、target/、.tower/、*.log 即使在声明内也失败', () => {
  for (const pollutionPath of [
    'out/pr-files.txt',
    'audit/out/pr-files.txt',
    'verify-output/results.json',
    'crates/x/target/debug/build.o',
    '.tower/comms/state.json',
    'run.log',
  ]) {
    const result = checkScope({
      changedFiles: [pollutionPath],
      declaredScope: ['**'],
    });
    assert.equal(result.ok, false, pollutionPath);
    assert.equal(result.pollution.length, 1, pollutionPath);
  }
  assert.equal(isPollutionFile('src/air-runtime/runtime.mjs'), false);
});

test('parseDeclaredScope：只取 Scope 段内反引号路径，段外不计入', () => {
  const body = [
    '## Mission',
    '- Mission 编号：M188（`tools/not-scope/**` 不应计入）',
    '',
    '## Scope',
    '- `tools/pr-gate/**`',
    '- `test/pr-gate/**` 与 `src/air-runtime/**`',
    '',
    '## 变更说明',
    '- `src/runtime/dirty.mjs` 不在 Scope 段，不计入声明',
  ].join('\n');
  assert.deepEqual(parseDeclaredScope(body), ['tools/pr-gate/**', 'test/pr-gate/**', 'src/air-runtime/**']);
});

test('parseDeclaredScope：无 Scope 段返回空数组（调用方须失败而非放行）', () => {
  assert.deepEqual(parseDeclaredScope('## 变更说明\n- `src/**`'), []);
  assert.deepEqual(parseDeclaredScope(''), []);
});

test('glob：** 跨目录、* 单层匹配、字面量转义', () => {
  assert.equal(matchGlob('tools/pr-gate/**', 'tools/pr-gate/a/b.mjs'), true);
  assert.equal(matchGlob('tools/pr-gate/**', 'tools/pr-gate2/a.mjs'), false);
  assert.equal(matchGlob('src/*.mjs', 'src/a/b.mjs'), false);
  assert.equal(matchGlob('src/*.mjs', 'src/a.mjs'), true);
  assert.equal(globToRegExp('a+b.c').source.includes('a\\+b\\.c'), true);
});
