import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
    'kernel/**',
    'docs/**',
    'reports/**',
    'README.md',
    'AGENTS.md',
  ]) {
    assert.ok(triggerPaths.includes(expected), `paths 应含 ${expected}，实际：${triggerPaths.join(', ')}`);
  }
});

const workflowText = readFileSync(workflowPath, 'utf8');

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

test('根文档-only 改动走 directed-tests smoke 兜底：README.md 与 AGENTS.md 均无映射、fallback=true 且上报 unmapped【代码实证】', () => {
  for (const rootDoc of ['README.md', 'AGENTS.md']) {
    const result = resolveDirectedTests({ changedFiles: [rootDoc] });
    assert.equal(result.fallback, true, rootDoc);
    assert.deepEqual(result.unmapped, [rootDoc]);
    assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'smoke.test.mjs'))), rootDoc);
  }
});
