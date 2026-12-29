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
    changedFiles: ['tools/pr-gate/scope-check.mjs', 'src/air-runtime/runtime.mjs'],
  });
  assert.ok(result.mapped.includes('pr-gate'));
  assert.ok(result.mapped.includes('air-runtime'));
  assert.equal(result.fallback, false);
  const sorted = [...result.mapped].sort();
  assert.deepEqual(result.mapped, sorted);
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('已退役 kernel/** 目录走 smoke 兜底且上报 unmapped（不静默假绿）', () => {
  const result = resolveDirectedTests({ changedFiles: ['kernel/session.mjs'] });
  assert.deepEqual(result.mapped, []);
  assert.equal(result.fallback, true);
  assert.deepEqual(result.unmapped, ['kernel/session.mjs']);
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'smoke.test.mjs'))));
});

test('crate 映射：crates/audit-layout-kernel/** 映射到 test/kernel + test/air-layout（Rust 改动不再只跑 smoke）【代码实证】', () => {
  const result = resolveDirectedTests({
    changedFiles: ['crates/audit-layout-kernel/src/layout/flex.rs'],
  });
  assert.deepEqual(result.mapped, ['air-layout', 'kernel']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'kernel', 'v2-abi-exports.test.mjs'))));
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-layout', 'flex.test.mjs'))));
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('crate 映射：crates/audit-font-shaper/** 映射到 test/air-font【代码实证】', () => {
  const result = resolveDirectedTests({
    changedFiles: ['crates/audit-font-shaper/src/shaper.rs'],
  });
  assert.deepEqual(result.mapped, ['air-font']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.ok(result.testFiles.length > 0);
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('crate 双形态归一化：audit/ 前缀的 crates 路径与根相对写法得到同一映射【代码实证】', () => {
  const a = resolveDirectedTests({ changedFiles: ['audit/crates/audit-layout-kernel/src/lib.rs'] });
  const b = resolveDirectedTests({ changedFiles: ['crates/audit-layout-kernel/src/lib.rs'] });
  assert.deepEqual(a.mapped, b.mapped);
  assert.deepEqual(a.testFiles, b.testFiles);
  assert.equal(a.fallback, false);
});

test('工具映射纯 Node 安全前提：tools/air-gate 与 tools/air-sample-runner 映射到同名测试集（fake CDP，不启动真实 Chrome）【代码实证】', () => {
  const gate = resolveDirectedTests({ changedFiles: ['tools/air-gate/index.mjs'] });
  assert.deepEqual(gate.mapped, ['air-gate']);
  assert.equal(gate.fallback, false);
  const runner = resolveDirectedTests({ changedFiles: ['tools/air-sample-runner/run-sample.mjs'] });
  assert.deepEqual(runner.mapped, ['air-sample-runner']);
  assert.equal(runner.fallback, false);
});

test('crate 逐项映射（M150）：style/render/font-metrics 分别落到各自测试目录，不再一律 kernel+air-layout【代码实证】', () => {
  const style = resolveDirectedTests({ changedFiles: ['crates/audit-style-kernel/src/lib.rs'] });
  assert.deepEqual(style.mapped, ['air-style-kernel']);
  assert.equal(style.fallback, false);
  assert.ok(style.testFiles.some((f) => f.endsWith(join('test', 'air-style-kernel', 'parity.test.mjs'))));
  const render = resolveDirectedTests({ changedFiles: ['crates/audit-render-plan-kernel/src/lib.rs'] });
  assert.deepEqual(render.mapped, ['air-render-plan-kernel']);
  assert.equal(render.fallback, false);
  const metrics = resolveDirectedTests({ changedFiles: ['crates/audit-font-metrics/src/lib.rs'] });
  assert.deepEqual(metrics.mapped, ['air-font']);
  assert.equal(metrics.fallback, false);
});

test('crate 映射：crates/audit-core/** 统一核心连带 air-kernel-core + air-core-gate + style/render 两域【代码实证】', () => {
  const result = resolveDirectedTests({ changedFiles: ['crates/audit-core/src/lib.rs'] });
  assert.deepEqual(result.mapped, ['air-core-gate', 'air-kernel-core', 'air-render-plan-kernel', 'air-style-kernel']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-kernel-core', 'abi-matrix.test.mjs'))));
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-core-gate', 'core-gate.test.mjs'))));
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('兜底文件存在性前提：仓库 smoke 测试文件真实落盘（兜底不是空承诺）', () => {
  assert.equal(existsSync(join(auditRoot, 'test', 'smoke.test.mjs')), true);
});
