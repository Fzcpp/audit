import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveDirectedTests } from '../../tools/pr-gate/directed-tests.mjs';

const auditRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const workflowPath = join(auditRoot, '.github', 'workflows', 'pr-gate.yml');

function parseTriggerPaths(yamlText) {
  const lines = yamlText.replace(/\r\n?/g, '\n').split('\n');
  const paths = [];
  let inPaths = false;
  for (const line of lines) {
    if (!inPaths) {
      if (/^\s+paths:\s*$/.test(line)) inPaths = true;
      continue;
    }
    if (line.trim() === '') continue;
    const entry = line.match(/^\s+-\s+'([^']+)'\s*$/);
    if (!entry) break;
    paths.push(entry[1]);
  }
  return paths;
}

const triggerPaths = parseTriggerPaths(readFileSync(workflowPath, 'utf8'));

test('必需触发路径齐全：既有目录条目保留，根文档 README.md 与 AGENTS.md 在 paths 内（根文档-only PR 须触发必需检查，防 PR #76 复盘）【代码实证】', () => {
  for (const expected of [
    'src/**',
    'tools/**',
    'test/**',
    '.github/**',
    'crates/**',
    'docs/**',
    'reports/**',
    'README.md',
    'AGENTS.md',
  ]) {
    assert.ok(triggerPaths.includes(expected), `paths 应含 ${expected}，实际：${triggerPaths.join(', ')}`);
  }
});

test('已删除的顶层 kernel/ 目录不再列入触发路径（M150：仓库根无 kernel/ 目录，paths 不得含 kernel/**）【代码实证】', () => {
  assert.equal(existsSync(join(auditRoot, 'kernel')), false, '仓库根不应存在已删除的 kernel/ 目录');
  assert.equal(triggerPaths.includes('kernel/**'), false, `paths 不应含 kernel/**，实际：${triggerPaths.join(', ')}`);
});

test('CODEOWNERS 不再单列已删除的顶层 kernel/ 目录（M150-r1：已删 /kernel/ 行，与 README 描述一致）【代码实证】', () => {
  const codeownersText = readFileSync(join(auditRoot, '.github', 'CODEOWNERS'), 'utf8');
  const activeLines = codeownersText
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  assert.equal(
    activeLines.some((line) => /^\/kernel\//.test(line)),
    false,
    `CODEOWNERS 不应再含 /kernel/ 行（目录已删除），实际生效行：${activeLines.join(' | ')}`,
  );
  // 现行路径分工行须保留，避免误删整表：src/tools/test/crates/.github 均在。
  for (const expected of ['/src/', '/tools/', '/test/', '/crates/', '/.github/']) {
    assert.ok(
      activeLines.some((line) => line.startsWith(expected)),
      `CODEOWNERS 应含 ${expected} 行，实际生效行：${activeLines.join(' | ')}`,
    );
  }
});

const workflowText = readFileSync(workflowPath, 'utf8');

test('deterministic-build 步骤注释口径与全量门一致：verify-wasm 校验 caps=0x7e（不得回潮 caps=0）【代码实证】', () => {
  assert.doesNotMatch(workflowText, /caps=0(?!x)/, 'workflow 注释不得再写 caps=0（现行 caps=0x7e=126）');
  assert.match(workflowText, /caps=0x7e/, 'workflow 应注记 caps=0x7e');
});

function jobBlock(yamlText, jobName) {
  const lines = yamlText.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => new RegExp(`^  ${jobName}:\\s*$`).test(line));
  assert.ok(start >= 0, `workflow 应含 job ${jobName}`);
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^  \S/.test(lines[i])) break;
    block.push(lines[i]);
  }
  return block.join('\n');
}

test('三 job 齐全：scope-guard、directed-tests、kernel-gate 均在且旧两 job 的必需配置未弱化（Node 20 + --test-concurrency=1 保留）【代码实证】', () => {
  for (const jobName of ['scope-guard', 'directed-tests', 'kernel-gate']) {
    assert.ok(jobBlock(workflowText, jobName).length > 0, `job ${jobName} 应非空`);
  }
  const directed = jobBlock(workflowText, 'directed-tests');
  assert.match(directed, /needs:\s*scope-guard/);
  assert.match(directed, /node-version:\s*'20'/);
  assert.match(directed, /tools\/pr-gate\/directed-tests\.mjs/);
  const scopeGuard = jobBlock(workflowText, 'scope-guard');
  assert.match(scopeGuard, /tools\/pr-gate\/scope-check\.mjs/);
});

test('kernel-gate 配置：ubuntu + 15 分钟超时 + needs directed-tests + rustup stable 显式工具链 + cargo test --locked + wasm32 release 构建与双 wasm 导出冒烟（不比字节哈希）【代码实证】', () => {
  const kernelGate = jobBlock(workflowText, 'kernel-gate');
  assert.match(kernelGate, /runs-on:\s*ubuntu-latest/);
  assert.match(kernelGate, /timeout-minutes:\s*15/);
  assert.match(kernelGate, /needs:\s*directed-tests/);
  assert.match(kernelGate, /node-version:\s*'20'/);
  assert.match(kernelGate, /rustup toolchain install stable --profile minimal --target wasm32-unknown-unknown/);
  assert.match(kernelGate, /rustup run stable cargo test --manifest-path crates\/audit-layout-kernel\/Cargo\.toml --locked/);
  assert.match(kernelGate, /rustup run stable cargo build --release --target wasm32-unknown-unknown --manifest-path crates\/audit-layout-kernel\/Cargo\.toml --locked/);
  assert.match(kernelGate, /target\/wasm32-unknown-unknown\/release\/audit_layout_kernel\.wasm/);
  assert.match(kernelGate, /crates\/audit-layout-kernel\/dist\/audit_layout_kernel\.wasm/);
  assert.match(kernelGate, /air_layout_output_stride/);
  assert.match(kernelGate, /air_layout_abi_version/);
  assert.match(kernelGate, /air_layout_session_new/);
  assert.match(kernelGate, /air_layout_session_free/);
  assert.doesNotMatch(kernelGate, /audit_session_new/);
  assert.doesNotMatch(kernelGate, /audit_output_stride/);
  assert.doesNotMatch(kernelGate, /(sha256|md5)\s*[-=]/i);
});

test('air-core-gate 步为全量必过门（M150）：默认 112 导出期望 + --probe-abi 要求 exit 0；158 B bootstrap 期望失败双轨与 --expect-file 5 导出面已移除【代码实证】', () => {
  const kernelGate = jobBlock(workflowText, 'kernel-gate');
  // 全量门本体：committed dist 经 check-core 默认期望（112 导出）+ ABI 探针，任一非零即红。
  assert.match(kernelGate, /node tools\/air-core-gate\/check-core\.mjs crates\/audit-core\/dist\/audit_core\.wasm --probe-abi/);
  assert.match(kernelGate, /verify-wasm\.mjs crates\/audit-core\/dist\/audit_core\.wasm/);
  // 旧 bootstrap 双轨不得回潮：不得再断言 integrated_rc=-ne 1 / 期望失败，也不得再拼 5 导出 expect-file。
  assert.doesNotMatch(kernelGate, /integrated_rc/);
  assert.doesNotMatch(kernelGate, /--expect-file/);
  assert.doesNotMatch(kernelGate, /bootstrap/);
  assert.doesNotMatch(kernelGate, /158 B/);
});

test('根文档-only 改动走 directed-tests smoke 兜底：README.md 与 AGENTS.md 均无映射、fallback=true 且上报 unmapped【代码实证】', () => {
  for (const rootDoc of ['README.md', 'AGENTS.md']) {
    const result = resolveDirectedTests({ changedFiles: [rootDoc] });
    assert.equal(result.fallback, true, rootDoc);
    assert.deepEqual(result.unmapped, [rootDoc]);
    assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'smoke.test.mjs'))), rootDoc);
  }
});
