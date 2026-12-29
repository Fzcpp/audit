import test from 'node:test';
import assert from 'node:assert/strict';

import {
  checkScope,
  globToRegExp,
  isPollutionFile,
  matchGlob,
  parseDeclaredScope,
  stripAuditPrefix,
} from '../../tools/pr-gate/scope-check.mjs';

test('stripAuditPrefix：外层 audit/ 前缀归一化，内层根相对不变（【代码实证】双调用形态）', () => {
  assert.equal(stripAuditPrefix('audit/src/air-runtime/runtime.mjs'), 'src/air-runtime/runtime.mjs');
  assert.equal(stripAuditPrefix('src/air-runtime/runtime.mjs'), 'src/air-runtime/runtime.mjs');
  assert.equal(stripAuditPrefix('tools\\pr-gate\\scope-check.mjs'), 'tools/pr-gate/scope-check.mjs');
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

test('正常用例：audit/ 前缀两种写法等价命中同一声明', () => {
  const result = checkScope({
    changedFiles: ['audit/src/air-runtime/runtime.mjs'],
    declaredScope: ['src/**'],
  });
  assert.equal(result.ok, true);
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
    '- `test/pr-gate/**` 与 `audit/src/**`',
    '',
    '## 变更说明',
    '- `src/runtime/dirty.mjs` 不在 Scope 段，不计入声明',
  ].join('\n');
  assert.deepEqual(parseDeclaredScope(body), ['tools/pr-gate/**', 'test/pr-gate/**', 'audit/src/**']);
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
