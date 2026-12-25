import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDirectedTests } from '../../tools/pr-gate/directed-tests.mjs';

const auditRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('正常映射：tools/pr-gate 改动映射到 test/pr-gate 全部测试文件', () => {
  const result = resolveDirectedTests({
    changedFiles: ['tools/pr-gate/scope-check.mjs', 'tools/pr-gate/directed-tests.mjs'],
  });
  assert.deepEqual(result.mapped, ['pr-gate']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.ok(result.testFiles.length >= 2);
  assert.ok(result.testFiles.every((f) => existsSync(f)));
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'pr-gate', 'scope-check.test.mjs'))));
});

test('正常映射：test/pr-gate 自身改动同样映射到 pr-gate 测试集（去重合并）', () => {
  const result = resolveDirectedTests({
    changedFiles: ['test/pr-gate/scope-check.test.mjs', 'tools/pr-gate/scope-check.mjs'],
  });
  assert.deepEqual(result.mapped, ['pr-gate']);
  assert.equal(new Set(result.testFiles).size, result.testFiles.length);
});

test('映射缺失用例：无同名 test 子目录的路径走 smoke 兜底且上报 unmapped（不静默跳过）', () => {
  const result = resolveDirectedTests({
    changedFiles: ['src/totally-missing-module-xyz/deep.mjs'],
  });
  assert.equal(result.fallback, true);
  assert.deepEqual(result.mapped, []);
  assert.deepEqual(result.unmapped, ['src/totally-missing-module-xyz/deep.mjs']);
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'smoke.test.mjs'))));
});

test('映射缺失用例：根级单文件与未知顶层目录同样走兜底而非空转假绿', () => {
  const result = resolveDirectedTests({ changedFiles: ['README.md'] });
  assert.equal(result.fallback, true);
  assert.deepEqual(result.unmapped, ['README.md']);
  assert.ok(result.testFiles.length >= 1);
});

test('双形态归一化：audit/ 前缀清单与根相对清单得到同一映射', () => {
  const a = resolveDirectedTests({ changedFiles: ['audit/tools/pr-gate/scope-check.mjs'] });
  const b = resolveDirectedTests({ changedFiles: ['tools/pr-gate/scope-check.mjs'] });
  assert.deepEqual(a.mapped, b.mapped);
  assert.deepEqual(a.testFiles, b.testFiles);
  assert.equal(a.fallback, false);
});

test('多模块映射：多个子目录改动合并排序后一次定向执行', () => {
  const result = resolveDirectedTests({
    changedFiles: ['tools/pr-gate/scope-check.mjs', 'src/ir/bytes.mjs'],
  });
  assert.ok(result.mapped.includes('pr-gate'));
  assert.ok(result.mapped.includes('ir'));
  assert.equal(result.fallback, false);
  const sorted = [...result.mapped].sort();
  assert.deepEqual(result.mapped, sorted);
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('兜底文件存在性前提：仓库 smoke 测试文件真实落盘（兜底不是空承诺）', () => {
  assert.equal(existsSync(join(auditRoot, 'test', 'smoke.test.mjs')), true);
});
