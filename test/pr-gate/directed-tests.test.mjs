import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CRATE_TEST_MAP,
  PATH_TEST_MAP,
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

test('路径规范化：仅统一分隔符与 ./ 前缀，audit/ 作为字面顶层目录不剥离（走 unmapped 兜底而非命中 tools）', () => {
  const plain = resolveDirectedTests({ changedFiles: ['tools\\pr-gate\\scope-check.mjs'] });
  const clean = resolveDirectedTests({ changedFiles: ['tools/pr-gate/scope-check.mjs'] });
  assert.deepEqual(plain.mapped, clean.mapped);
  assert.deepEqual(plain.testFiles, clean.testFiles);
  assert.deepEqual(plain.unmapped, []);

  const literalAudit = resolveDirectedTests({ changedFiles: ['audit/tools/pr-gate/scope-check.mjs'] });
  assert.deepEqual(literalAudit.mapped, []);
  assert.equal(literalAudit.fallback, true);
  assert.deepEqual(literalAudit.unmapped, ['audit/tools/pr-gate/scope-check.mjs']);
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

test('crate 路径规范化：根相对 crates 路径映射到对应 crate，带 audit/ 字面目录的路径不冒充 crates/ 目录【代码实证】', () => {
  const b = resolveDirectedTests({ changedFiles: ['crates/audit-layout-kernel/src/lib.rs'] });
  assert.deepEqual(b.mapped, ['air-layout', 'kernel']);
  assert.equal(b.fallback, false);

  const literalAudit = resolveDirectedTests({ changedFiles: ['audit/crates/audit-layout-kernel/src/lib.rs'] });
  assert.deepEqual(literalAudit.mapped, []);
  assert.equal(literalAudit.fallback, true);
  assert.deepEqual(literalAudit.unmapped, ['audit/crates/audit-layout-kernel/src/lib.rs']);
  assert.deepEqual(resolveCargoTests({ changedFiles: ['audit/crates/audit-layout-kernel/src/lib.rs'] }), []);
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
  assert.ok(style.testFiles.some((f) => f.endsWith(join('test', 'air-style-kernel', 'rev1.test.mjs'))));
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
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-kernel-core', 'core-loader.test.mjs'))));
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
  assert.deepEqual(
    CRATE_TEST_MAP['audit-core'].cargoTestArgs,
    ['test', '--offline', '--locked', '--manifest-path', 'crates/audit-core/Cargo.toml'],
    'audit-core cargoTestArgs 不得带 --features（统一核心由 [dependencies] features 直接构建）',
  );
  assert.equal(CRATE_TEST_MAP['audit-core'].cargoTestArgs.includes('--features'), false);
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
    ['audit-hit-kernel', ['air-hit-kernel'], join('test', 'air-hit-kernel', 'hit-kernel-abi.test.mjs')],
    ['audit-anim-kernel', ['air-anim-kernel'], join('test', 'air-anim-kernel', 'parity.test.mjs')],
    ['audit-ust1', ['air-ust1'], join('test', 'air-ust1', 'ust1-rust-js-parity.test.mjs')],
    ['audit-render-plan-kernel', ['air-render-plan-kernel'], join('test', 'air-render-plan-kernel', 'abi.test.mjs')],
    ['audit-style-kernel', ['air-style-kernel'], join('test', 'air-style-kernel', 'rev1.test.mjs')],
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

test('crates/audit-core/dist-v5/** 归入统一核心映射：覆盖 core-v5-dist-pin 与 ABI 5 core-abi5-no-legacy-aliases 测试且 cargo 参数不带 --features【代码实证】', () => {
  const result = resolveDirectedTests({
    changedFiles: ['crates/audit-core/dist-v5/audit_core.wasm', 'crates/audit-core/dist-v5/audit_core.wasm.br'],
  });
  assert.deepEqual(result.mapped, ['air-core-gate', 'air-kernel-core', 'air-render-plan-kernel', 'air-style-kernel']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.deepEqual(result.crates, ['audit-core']);
  assert.deepEqual(result.cargoTests.map((t) => t.crate), ['audit-core']);
  assert.equal(result.cargoTests[0].args.includes('--features'), false);
  assert.equal(result.cargoTests[0].args.join(' ').includes('abi-v5'), false);
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-core-gate', 'core-v5-dist-pin.test.mjs'))));
  assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-kernel-core', 'core-abi5-no-legacy-aliases.test.mjs'))));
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
    changedFiles: ['crates/audit-svg-kernel/src/lib.rs', 'crates/audit-svg-kernel/tests/svg_kernel.rs'],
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

test('PATH_TEST_MAP 完整性（M282）：key 与目标全部指向仓库真实路径，无死路径/重复/越界目标【代码实证】', () => {
  const keys = Object.keys(PATH_TEST_MAP);
  assert.ok(keys.length > 0, 'PATH_TEST_MAP 不应为空');
  for (const key of keys) {
    const targets = PATH_TEST_MAP[key];
    assert.ok(Array.isArray(targets) && targets.length > 0, `${key} 应有测试目标`);
    assert.equal(new Set(targets).size, targets.length, `${key} 目标不得重复`);
    if (key.endsWith('/**')) {
      const dir = join(auditRoot, key.slice(0, -3));
      assert.ok(existsSync(dir) && statSync(dir).isDirectory(), `${key} 的目录前缀不存在（死路径）`);
    } else {
      const source = join(auditRoot, key);
      assert.ok(existsSync(source) && statSync(source).isFile(), `${key} 的源文件不存在（死路径）`);
    }
    for (const target of targets) {
      assert.equal(typeof target, 'string', `${key} 目标应为字符串`);
      assert.equal(target.startsWith('/'), false, `${key} 目标不得为绝对路径：${target}`);
      assert.equal(target.split('/').includes('..'), false, `${key} 目标不得越出 test/ 根：${target}`);
      if (target.endsWith('.test.mjs')) {
        const full = join(auditRoot, 'test', target);
        assert.ok(existsSync(full) && statSync(full).isFile(), `${key} 目标测试文件不存在（死路径）：test/${target}`);
      } else {
        const dir = join(auditRoot, 'test', target);
        assert.ok(existsSync(dir) && statSync(dir).isDirectory(), `${key} 目标测试目录不存在（死路径）：test/${target}`);
        assert.ok(listTestFilesIn(target).length > 0, `${key} 目标测试目录无 *.test.mjs：test/${target}`);
      }
    }
  }
});

test('跨模块映射（M282）：src/air-kernel-core/handoff-segments.mjs 默认跑 air-kernel-core 并追加 bridge/layout handoff 消费测试【代码实证】', () => {
  const result = resolveDirectedTests({ changedFiles: ['src/air-kernel-core/handoff-segments.mjs'] });
  assert.deepEqual(result.mapped, ['air-kernel-core']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.deepEqual(result.pathMapped, ['src/air-kernel-core/handoff-segments.mjs']);
  assert.deepEqual(result.extraTestFiles, [
    join(auditRoot, 'test', 'air-kernel-bridge', 'handoff-segments.test.mjs'),
    join(auditRoot, 'test', 'air-layout', 'handoff-segments.test.mjs'),
  ]);
  for (const expected of [
    join('test', 'air-kernel-core', 'handoff-segments.test.mjs'),
    join('test', 'air-kernel-bridge', 'handoff-segments.test.mjs'),
    join('test', 'air-layout', 'handoff-segments.test.mjs'),
  ]) {
    assert.ok(result.testFiles.some((f) => f.endsWith(expected)), `应覆盖 ${expected}`);
  }
  assert.equal(new Set(result.testFiles).size, result.testFiles.length);
  assert.ok(result.testFiles.every((f) => existsSync(f)));

  // audit/ 是字面顶层目录而非前缀：带 audit/ 的路径不命中 src/... 的 PATH_TEST_MAP 条目。
  const literalAudit = resolveDirectedTests({ changedFiles: ['audit/src/air-kernel-core/handoff-segments.mjs'] });
  assert.deepEqual(literalAudit.pathMapped, []);
  assert.equal(literalAudit.fallback, true);
  assert.deepEqual(literalAudit.unmapped, ['audit/src/air-kernel-core/handoff-segments.mjs']);

  // 同一测试文件既来自目录映射又来自 PATH_TEST_MAP 文件目标时去重。
  const overlap = resolveDirectedTests({
    changedFiles: ['src/air-kernel-core/handoff-segments.mjs', 'test/air-kernel-bridge/handoff-segments.test.mjs'],
  });
  assert.ok(overlap.mapped.includes('air-kernel-bridge'));
  assert.ok(overlap.mapped.includes('air-kernel-core'));
  assert.equal(new Set(overlap.testFiles).size, overlap.testFiles.length);
  assert.ok(overlap.testFiles.every((f) => existsSync(f)));
});

test('跨模块映射（M282）：render-plan-core 覆盖 air-runtime render-plan-core-* 测试与 assembly M266 消费方；anim-kernel-adapter 覆盖 air-anim-kernel/adapter【代码实证】', () => {
  const core = resolveDirectedTests({ changedFiles: ['src/air-runtime/render-plan-core.mjs'] });
  assert.deepEqual(core.mapped, ['air-runtime']);
  assert.equal(core.fallback, false);
  assert.deepEqual(core.unmapped, []);
  assert.deepEqual(core.pathMapped, ['src/air-runtime/render-plan-core.mjs']);
  for (const expected of [
    join('test', 'air-runtime', 'render-plan-core-runtime.test.mjs'),
    join('test', 'air-assembly', 'm266-render-plan-mode.test.mjs'),
  ]) {
    assert.ok(core.testFiles.some((f) => f.endsWith(expected)), `render-plan-core 应覆盖 ${expected}`);
  }
  assert.ok(core.testFiles.every((f) => existsSync(f)));

  const adapter = resolveDirectedTests({ changedFiles: ['src/air-runtime/anim-kernel-adapter.mjs'] });
  assert.deepEqual(adapter.mapped, ['air-runtime']);
  assert.equal(adapter.fallback, false);
  assert.deepEqual(adapter.unmapped, []);
  assert.ok(adapter.testFiles.some((f) => f.endsWith(join('test', 'air-anim-kernel', 'adapter.test.mjs'))));
  assert.ok(adapter.testFiles.some((f) => f.endsWith(join('test', 'air-runtime', 'anim-kernel-adapter-anim-v2.test.mjs'))));
  assert.ok(adapter.testFiles.every((f) => existsSync(f)));
});

test('跨模块映射（M282）：统一核心命名空间适配器（hit/svg/style-core）追加各自 *-kernel 测试目录的适配器/输入 staging 测试【代码实证】', () => {
  const cases = [
    ['src/air-input/hit-core-adapter.mjs', 'air-input', join('test', 'air-kernel-core', 's5-7b-adapters-abi5.test.mjs')],
    ['src/air-svg/svg-core-adapter.mjs', 'air-svg', join('test', 'air-svg-kernel', 'parity.test.mjs')],
    ['src/air-style/style-core-adapter.mjs', 'air-style', join('test', 'air-style-kernel', 'input-staging.test.mjs')],
  ];
  for (const [file, dir, expected] of cases) {
    const result = resolveDirectedTests({ changedFiles: [file] });
    assert.deepEqual(result.mapped, [dir], file);
    assert.equal(result.fallback, false, file);
    assert.deepEqual(result.unmapped, [], file);
    assert.ok(result.testFiles.some((f) => f.endsWith(expected)), `${file} 应覆盖 ${expected}`);
    assert.ok(result.testFiles.every((f) => existsSync(f)), file);
  }
});

test('跨模块映射（M282）：air-style/kernel-*.mjs 默认跑 test/air-style（kernel-*.test.mjs），并追加 assembly M260 与 air-kernel-core 消费测试【代码实证】', () => {
  for (const [file, expectedExtra] of [
    ['src/air-style/kernel-common.mjs', join('test', 'air-assembly', 'm260-style-kernel-mode.test.mjs')],
    ['src/air-style/kernel-resolver.mjs', join('test', 'air-assembly', 'm260-style-kernel-mode.test.mjs')],
    ['src/air-style/kernel-tree-encode.mjs', join('test', 'air-kernel-core', 'm545-core-ext-exports.test.mjs')],
  ]) {
    const result = resolveDirectedTests({ changedFiles: [file] });
    assert.deepEqual(result.mapped, ['air-style'], file);
    assert.equal(result.fallback, false, file);
    assert.deepEqual(result.unmapped, [], file);
    assert.ok(result.testFiles.some((f) => f.endsWith(expectedExtra)), `${file} 应覆盖 ${expectedExtra}`);
    for (const own of ['kernel-resolver.test.mjs', 'kernel-rules.test.mjs', 'kernel-tree-encode.test.mjs']) {
      assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'air-style', own))), `${file} 应覆盖 air-style/${own}`);
    }
    assert.ok(result.testFiles.every((f) => existsSync(f)), file);
  }
});

test('缺口补齐（M282）：tools/wx-build（无 test/wx-build 目录）与 src/platform/wx/** 映射到 test/platform-wx，不再落 smoke 兜底【代码实证】', () => {
  const build = resolveDirectedTests({ changedFiles: ['tools/wx-build/build-wx.mjs'] });
  assert.deepEqual(build.mapped, ['platform-wx']);
  assert.equal(build.fallback, false);
  assert.deepEqual(build.unmapped, []);
  assert.deepEqual(build.pathMapped, ['tools/wx-build/**']);
  assert.ok(build.testFiles.some((f) => f.endsWith(join('test', 'platform-wx', 'wx-build.test.mjs'))));
  assert.ok(build.testFiles.every((f) => existsSync(f)));

  const host = resolveDirectedTests({ changedFiles: ['src/platform/wx/wx-wasm-loader.mjs'] });
  assert.deepEqual(host.mapped, ['platform', 'platform-wx']);
  assert.equal(host.fallback, false);
  assert.deepEqual(host.unmapped, []);
  assert.deepEqual(host.pathMapped, ['src/platform/wx/**']);
  assert.ok(host.testFiles.some((f) => f.endsWith(join('test', 'platform-wx', 'wx-wasm-loader.test.mjs'))));
  assert.ok(host.testFiles.some((f) => f.endsWith(join('test', 'platform', 'audit-wx-env-invariant-1.test.mjs'))));
  assert.ok(host.testFiles.every((f) => existsSync(f)));
});

test('缺口补齐（M282）：tools/mountir（无 test/mountir 目录）映射到 formal-gate 消费测试（额外 test 文件，不走 smoke）【代码实证】', () => {
  const result = resolveDirectedTests({ changedFiles: ['tools/mountir/boot-prewarm-manifest.mjs'] });
  assert.deepEqual(result.mapped, []);
  assert.deepEqual(result.pathMapped, ['tools/mountir/**']);
  assert.equal(result.fallback, false);
  assert.deepEqual(result.unmapped, []);
  assert.deepEqual(result.extraTestFiles, [
    join(auditRoot, 'test', 'm1-gate', 'm373-formal-window-drivers.test.mjs'),
    join(auditRoot, 'test', 'm1-gate', 'm470-boot-prewarm-bundle.test.mjs'),
    join(auditRoot, 'test', 'm2', 'm361-remote-worker-pageerror.test.mjs'),
  ]);
  assert.equal(result.testFiles.length, 3);
  assert.ok(result.testFiles.every((f) => existsSync(f)));
});

test('crates/audit-core dist-v5 与 scripts 映射：覆盖 core-v5-dist-pin + abi5-tooling + kernel-core ABI 5 acceptance 与 handoff 测试，无需新增 crate 条目【代码实证】', () => {
  for (const file of ['crates/audit-core/dist-v5/audit_core.wasm', 'crates/audit-core/scripts/verify-wasm.mjs']) {
    const result = resolveDirectedTests({ changedFiles: [file] });
    assert.deepEqual(result.mapped, ['air-core-gate', 'air-kernel-core', 'air-render-plan-kernel', 'air-style-kernel'], file);
    assert.equal(result.fallback, false, file);
    assert.deepEqual(result.unmapped, [], file);
    assert.deepEqual(result.crates, ['audit-core'], file);
    assert.deepEqual(result.pathMapped, [], file);
    assert.equal(result.cargoTests[0].args.includes('--features'), false);
    assert.equal(result.cargoTests[0].args.join(' ').includes('abi-v5'), false);
    for (const expected of [
      join('test', 'air-core-gate', 'core-v5-dist-pin.test.mjs'),
      join('test', 'air-core-gate', 'abi5-tooling.test.mjs'),
      join('test', 'air-kernel-core', 'core-abi-v5-acceptance.test.mjs'),
      join('test', 'air-kernel-core', 'handoff-segments.test.mjs'),
    ]) {
      assert.ok(result.testFiles.some((f) => f.endsWith(expected)), `${file} 应覆盖 ${expected}`);
    }
    assert.ok(result.testFiles.every((f) => existsSync(f)), file);
  }
});

test('新测试归属（M282 复核）：style-kernel src、layout-kernel、render-plan-kernel、air-style kernel-* 均落到各自 crate/目录映射【代码实证】', () => {
  const style = resolveDirectedTests({ changedFiles: ['crates/audit-style-kernel/src/lib.rs'] });
  assert.deepEqual(style.mapped, ['air-style-kernel']);
  assert.equal(style.fallback, false);
  assert.ok(style.testFiles.some((f) => f.endsWith(join('test', 'air-style-kernel', 'abi-v3-handoff.test.mjs'))));

  const layout = resolveDirectedTests({ changedFiles: ['crates/audit-layout-kernel/Cargo.toml'] });
  assert.deepEqual(layout.mapped, ['air-layout', 'kernel']);
  assert.equal(layout.fallback, false);
  for (const expected of [
    join('test', 'kernel', 'abi-v3-handoff-consumer.test.mjs'),
    join('test', 'kernel', 'abi-v3-handoff-producer.test.mjs'),
    join('test', 'air-layout', 'handoff-segments.test.mjs'),
  ]) {
    assert.ok(layout.testFiles.some((f) => f.endsWith(expected)), `audit-layout-kernel 应覆盖 ${expected}`);
  }

  const render = resolveDirectedTests({ changedFiles: ['crates/audit-render-plan-kernel/src/lib.rs'] });
  assert.deepEqual(render.mapped, ['air-render-plan-kernel']);
  assert.equal(render.fallback, false);
  assert.ok(render.testFiles.some((f) => f.endsWith(join('test', 'air-render-plan-kernel', 'pseudo.test.mjs'))));

  const styleJs = resolveDirectedTests({ changedFiles: ['src/air-style/kernel-resolver.mjs'] });
  assert.deepEqual(styleJs.mapped, ['air-style']);
  for (const own of ['kernel-resolver.test.mjs', 'kernel-resolver-content.test.mjs', 'kernel-resolver-view.test.mjs', 'kernel-resolver-negative.test.mjs']) {
    assert.ok(styleJs.testFiles.some((f) => f.endsWith(join('test', 'air-style', own))), `应覆盖 air-style/${own}`);
  }
});

test('PATH_TEST_MAP 死路径 fail-closed：目标测试在 testRoot 中缺失时 resolveDirectedTests 直接抛错，不静默跳过【代码实证】', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pr-gate-pathmap-'));
  try {
    mkdirSync(join(tempRoot, 'air-kernel-core'), { recursive: true });
    writeFileSync(join(tempRoot, 'air-kernel-core', 'handoff-segments.test.mjs'), '// stub\n');
    assert.throws(
      () => resolveDirectedTests({ changedFiles: ['src/air-kernel-core/handoff-segments.mjs'], testRoot: tempRoot }),
      (err) => /PATH_TEST_MAP/.test(err.message) && /air-kernel-bridge\/handoff-segments\.test\.mjs/.test(err.message),
    );
    mkdirSync(join(tempRoot, 'air-kernel-bridge'), { recursive: true });
    mkdirSync(join(tempRoot, 'air-layout'), { recursive: true });
    writeFileSync(join(tempRoot, 'air-kernel-bridge', 'handoff-segments.test.mjs'), '// stub\n');
    writeFileSync(join(tempRoot, 'air-layout', 'handoff-segments.test.mjs'), '// stub\n');
    const ok = resolveDirectedTests({ changedFiles: ['src/air-kernel-core/handoff-segments.mjs'], testRoot: tempRoot });
    assert.equal(ok.fallback, false);
    assert.equal(ok.unmapped.length, 0);
    assert.equal(ok.testFiles.length, 3);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

const firstModuleFile = (dir) => {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isFile() && entry.name.endsWith('.mjs')) return full;
    if (entry.isDirectory()) {
      const nested = firstModuleFile(full);
      if (nested) return nested;
    }
  }
  return null;
};

test('目录覆盖审计（M282）：src/<name> 与 tools/<name> 每个顶层模块目录的代表源文件都解析到真实测试文件（默认同名目录或 PATH_TEST_MAP 显式补充），不静默落 smoke【代码实证】', () => {
  const auditRootPosix = auditRoot.split('\\').join('/');
  const sourceRoots = ['src', 'tools'].flatMap((top) =>
    readdirSync(join(auditRoot, top))
      .filter((name) => statSync(join(auditRoot, top, name)).isDirectory())
      .sort()
      .map((name) => `${top}/${name}`));
  assert.ok(sourceRoots.length >= 50, `应覆盖 src/ 与 tools/ 全部模块目录，实际 ${sourceRoots.length}`);
  for (const topDir of sourceRoots) {
    const representative = firstModuleFile(join(auditRoot, topDir));
    assert.ok(representative, `${topDir} 应有代表 .mjs 源文件`);
    const fullPosix = representative.split('\\').join('/');
    assert.ok(fullPosix.startsWith(`${auditRootPosix}/`), representative);
    const rel = fullPosix.slice(auditRootPosix.length + 1);
    const result = resolveDirectedTests({ changedFiles: [rel] });
    assert.equal(result.fallback, false, `${rel} 不得静默落入 smoke 兜底`);
    assert.deepEqual(result.unmapped, [], rel);
    assert.ok(result.testFiles.length > 0, rel);
    assert.ok(result.testFiles.every((f) => existsSync(f)), rel);
    assert.ok(result.mapped.length > 0 || result.extraTestFiles.length > 0, rel);
  }
});
