import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CRATE_TEST_MAP,
  resolveCargoTests,
  resolveDirectedTests,
  runCargoTests,
} from '../../tools/pr-gate/directed-tests.mjs';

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

const crateDirs = readdirSync(join(auditRoot, 'crates'))
  .filter((name) => statSync(join(auditRoot, 'crates', name)).isDirectory())
  .sort();

const listTestFilesIn = (dirName) =>
  readdirSync(join(auditRoot, 'test', dirName)).filter((name) => /\.test\.mjs$/.test(name)).sort();

test('crate 映射表完整覆盖仓库 crates/ 目录：每个 crate 都有显式映射、真实 Cargo.toml、cargo test 命令与真实 test 目录【代码实证】', () => {
  assert.ok(crateDirs.length >= 11, `crates/ 应至少 11 个 crate，实际 ${crateDirs.length}`);
  assert.deepEqual(Object.keys(CRATE_TEST_MAP).sort(), crateDirs, 'CRATE_TEST_MAP 必须与 crates/ 目录逐项一致');
  for (const crate of crateDirs) {
    const entry = CRATE_TEST_MAP[crate];
    assert.ok(entry.testDirs.length > 0, `${crate} 应有 testDirs`);
    for (const dirName of entry.testDirs) {
      const dir = join(auditRoot, 'test', dirName);
      assert.ok(existsSync(dir), `${crate} 映射的 test/${dirName} 不存在（死路径）`);
      assert.ok(listTestFilesIn(dirName).length > 0, `${crate} 映射的 test/${dirName} 无 *.test.mjs`);
    }
    assert.equal(entry.cargoTestArgs[0], 'test', `${crate} cargo 命令应为 cargo test`);
    assert.ok(entry.cargoTestArgs.includes('--locked'), `${crate} cargo test 应带 --locked`);
    const manifestIdx = entry.cargoTestArgs.indexOf('--manifest-path');
    assert.ok(manifestIdx >= 0, `${crate} cargo test 应带 --manifest-path`);
    const manifest = entry.cargoTestArgs[manifestIdx + 1];
    assert.equal(manifest, `crates/${crate}/Cargo.toml`);
    assert.ok(existsSync(join(auditRoot, manifest)), `${crate} Cargo.toml 不存在（死路径）`);
  }
});

test('crate 逐项映射无死路径：改动任一 crates/<crate>/** 都解析到真实存在的 testFiles 并附带该 crate cargo test 命令【代码实证】', () => {
  for (const crate of crateDirs) {
    const result = resolveDirectedTests({ changedFiles: [`crates/${crate}/src/lib.rs`] });
    assert.equal(result.fallback, false, crate);
    assert.deepEqual(result.unmapped, [], crate);
    assert.deepEqual(result.unknownCrates, [], crate);
    assert.deepEqual(result.mapped, [...CRATE_TEST_MAP[crate].testDirs].sort(), crate);
    assert.ok(result.testFiles.length > 0, crate);
    for (const file of result.testFiles) {
      assert.ok(existsSync(file), `${crate} 映射到不存在的测试文件：${file}`);
    }
    assert.deepEqual(result.crates, [crate]);
    assert.deepEqual(result.cargoTests.map((t) => t.crate), [crate]);
    assert.deepEqual(result.cargoTests[0].args, [...CRATE_TEST_MAP[crate].cargoTestArgs]);
    assert.equal(result.cargoTests[0].command, `cargo ${CRATE_TEST_MAP[crate].cargoTestArgs.join(' ')}`);
  }
});

test('新增 crate 映射（M217）：svg/hit/anim/ust1/arena/render-plan/style/font-metrics 落到各自真实测试目录并覆盖 parity 测试【代码实证】', () => {
  const cases = [
    ['audit-svg-kernel', ['air-svg-kernel'], join('test', 'air-svg-kernel', 'parity.test.mjs')],
    ['audit-hit-kernel', ['air-hit-kernel'], join('test', 'air-hit-kernel', 'parity.test.mjs')],
    ['audit-anim-kernel', ['air-anim-kernel'], join('test', 'air-anim-kernel', 'parity.test.mjs')],
    ['audit-ust1', ['air-ust1'], join('test', 'air-ust1', 'ust1-rust-js-parity.test.mjs')],
    ['audit-render-plan-kernel', ['air-render-plan-kernel'], join('test', 'air-render-plan-kernel', 'parity.test.mjs')],
    ['audit-style-kernel', ['air-style-kernel'], join('test', 'air-style-kernel', 'parity.test.mjs')],
    ['audit-font-metrics', ['air-font'], join('test', 'air-font', 'm855-font-metrics.test.mjs')],
    [
      'audit-arena',
      ['air-font', 'air-kernel-core', 'air-layout', 'air-render-plan-kernel', 'air-style-kernel', 'kernel'],
      join('test', 'air-kernel-core', 'core-arena-layout.test.mjs'),
    ],
  ];
  for (const [crate, expectedMapped, expectedFile] of cases) {
    const result = resolveDirectedTests({ changedFiles: [`crates/${crate}/src/lib.rs`] });
    assert.deepEqual(result.mapped, expectedMapped, crate);
    assert.equal(result.fallback, false, crate);
    assert.deepEqual(result.unmapped, [], crate);
    assert.ok(result.testFiles.some((f) => f.endsWith(expectedFile)), `${crate} 应覆盖 ${expectedFile}`);
    assert.ok(result.testFiles.every((f) => existsSync(f)), crate);
  }
  // audit-arena 无独立 test/air-arena 目录：映射覆盖所有 staging 消费方与 core Arena 参考模型测试。
  const arena = resolveDirectedTests({ changedFiles: ['crates/audit-arena/src/lib.rs'] });
  for (const expectedFile of [
    join('test', 'kernel', 'input-arena.test.mjs'),
    join('test', 'air-layout', 'input-arena-capacity.test.mjs'),
    join('test', 'air-style-kernel', 'input-staging.test.mjs'),
    join('test', 'air-font', 'font-input-arena.test.mjs'),
    join('test', 'air-kernel-core', 'core-arena-layout.test.mjs'),
  ]) {
    assert.ok(arena.testFiles.some((f) => f.endsWith(expectedFile)), `audit-arena 应覆盖 ${expectedFile}`);
  }
});

test('crates/audit-core/dist-v2/** 归入统一核心映射：覆盖 v2 产物测试（core-v2-dist-pin / core-abi-v2-artifact）【代码实证】', () => {
  const result = resolveDirectedTests({
    changedFiles: ['crates/audit-core/dist-v2/audit_core.wasm', 'crates/audit-core/dist-v2/audit_core.wasm.br'],
  });
  assert.deepEqual(result.mapped, ['air-core-gate', 'air-kernel-core', 'air-render-plan-kernel', 'air-style-kernel']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.deepEqual(result.crates, ['audit-core']);
  assert.deepEqual(result.cargoTests.map((t) => t.crate), ['audit-core']);
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-core-gate', 'core-v2-dist-pin.test.mjs'))));
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-kernel-core', 'core-abi-v2-artifact.test.mjs'))));
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('未知/新增 crate 显式失败：resolveDirectedTests 与 resolveCargoTests 抛错列出未登记 crate，绝不静默回落 smoke【代码实证】', () => {
  assert.throws(
    () => resolveDirectedTests({ changedFiles: ['crates/audit-brand-new-kernel/src/lib.rs'] }),
    (err) => /audit-brand-new-kernel/.test(err.message) && /CRATE_TEST_MAP/.test(err.message),
  );
  assert.throws(
    () => resolveCargoTests({ changedFiles: ['crates/audit-brand-new-kernel/Cargo.toml'] }),
    /audit-brand-new-kernel/,
  );
  // 与已知路径混合时同样失败，不因存在其他映射而放过未知 crate。
  assert.throws(
    () => resolveDirectedTests({ changedFiles: ['tools/pr-gate/scope-check.mjs', 'crates/audit-brand-new-kernel/src/lib.rs'] }),
    /audit-brand-new-kernel/,
  );
});

test('未知 crate CLI 行为：非零退出并输出明确错误，不执行 smoke 测试假绿【代码实证】', () => {
  const cli = join(auditRoot, 'tools', 'pr-gate', 'directed-tests.mjs');
  const result = spawnSync(process.execPath, [cli, '--files', 'crates/audit-brand-new-kernel/src/lib.rs'], {
    encoding: 'utf8',
  });
  assert.equal(result.status, 1);
  const output = `${result.stdout || ''}\n${result.stderr || ''}`;
  assert.match(output, /audit-brand-new-kernel/);
  assert.match(output, /FAIL/);
  assert.doesNotMatch(output, /testFiles=/);
});

test('cargo test 命令建模（M217）：逐 crate 解析出带真实 manifest 的 cargo test 命令，改动路径去重排序【代码实证】', () => {
  const single = resolveCargoTests({
    changedFiles: ['crates/audit-svg-kernel/src/lib.rs', 'audit/crates/audit-svg-kernel/tests/svg_kernel.rs'],
  });
  assert.deepEqual(single.map((t) => t.crate), ['audit-svg-kernel']);
  assert.deepEqual(single[0].args, [...CRATE_TEST_MAP['audit-svg-kernel'].cargoTestArgs]);
  assert.equal(single[0].command, `cargo ${CRATE_TEST_MAP['audit-svg-kernel'].cargoTestArgs.join(' ')}`);
  const many = resolveCargoTests({
    changedFiles: ['crates/audit-ust1/src/lib.rs', 'crates/audit-anim-kernel/src/lib.rs', 'tools/pr-gate/scope-check.mjs'],
  });
  assert.deepEqual(many.map((t) => t.crate), ['audit-anim-kernel', 'audit-ust1']);
});

test('runCargoTests：注入 spawn 按 crate 顺序执行并透传退出码，首个失败即停【代码实证】', () => {
  const calls = [];
  const ok = runCargoTests({
    cargoTests: resolveCargoTests({ changedFiles: ['crates/audit-ust1/src/lib.rs', 'crates/audit-arena/src/lib.rs'] }),
    cargoBin: 'cargo-fake',
    cwd: '/repo',
    log: () => {},
    spawn: (bin, args, options) => {
      calls.push({ bin, args, options });
      return { status: 0 };
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 0);
  assert.equal(ok.failedCrate, null);
  assert.deepEqual(calls.map((c) => c.bin), ['cargo-fake', 'cargo-fake']);
  assert.deepEqual(calls[0].args, [...CRATE_TEST_MAP['audit-arena'].cargoTestArgs]);
  assert.deepEqual(calls[1].args, [...CRATE_TEST_MAP['audit-ust1'].cargoTestArgs]);
  assert.equal(calls[0].options.cwd, '/repo');

  const failedCalls = [];
  const failed = runCargoTests({
    cargoTests: resolveCargoTests({ changedFiles: ['crates/audit-ust1/src/lib.rs', 'crates/audit-arena/src/lib.rs'] }),
    log: () => {},
    spawn: (bin, args) => {
      failedCalls.push(args);
      return { status: 7 };
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 7);
  assert.equal(failed.failedCrate, 'audit-arena');
  assert.equal(failedCalls.length, 1);
});
