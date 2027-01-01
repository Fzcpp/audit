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
      if (/^(?:\s*#\s*)?paths:\s*$/.test(line)) inPaths = true;
      continue;
    }
    if (line.trim() === '' || line.trim() === '#') continue;
    const entry = line.match(/^(?:\s*#\s*)?\s*-\s+'([^']+)'\s*$/);
    if (!entry) break;
    paths.push(entry[1]);
  }
  return paths;
}

function topLevelTriggerBlock(yamlText) {
  const lines = yamlText.replace(/\r\n?/g, '\n').split('\n');
  const start = lines.findIndex((line) => line === 'on:');
  assert.ok(start >= 0, 'workflow 应含顶层 on: 触发块');
  const block = [];
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\S/.test(lines[i])) break;
    block.push(lines[i]);
  }
  return block.join('\n');
}

const workflowText = readFileSync(workflowPath, 'utf8');
const triggerPaths = parseTriggerPaths(workflowText);

test('路径白名单齐全：workflow 注释保留原 paths 条目（现行仅 workflow_dispatch 手动触发，paths 过滤不生效；恢复自动触发时须保持既有目录与根文档 README.md/AGENTS.md 齐全，防 PR #76 复盘）【代码实证】', () => {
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

test('已删除的顶层 kernel/ 目录不再列入路径白名单（M150：仓库根无 kernel/ 目录，白名单不得含 kernel/**）【代码实证】', () => {
  assert.equal(existsSync(join(auditRoot, 'kernel')), false, '仓库根不应存在已删除的 kernel/ 目录');
  assert.equal(triggerPaths.includes('kernel/**'), false, `paths 不应含 kernel/**，实际：${triggerPaths.join(', ')}`);
});

test('顶层触发条件：仅保留 workflow_dispatch 手动触发，已移除 pull_request 与 push 自动触发（用户长期规则：所有 gate 不在 GitHub Actions 自动跑）【代码实证】', () => {
  const triggers = topLevelTriggerBlock(workflowText);
  assert.match(triggers, /^ {2}workflow_dispatch:\s*$/m);
  assert.doesNotMatch(triggers, /^ {2}pull_request:\s*$/m, '不得保留 pull_request 自动触发');
  assert.doesNotMatch(triggers, /^ {2}push:\s*$/m, '不得保留 push 自动触发');
  assert.doesNotMatch(triggers, /^ {2}(schedule|workflow_run|release):\s*$/m, '不得引入其他自动触发');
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
  for (const expected of ['/src/', '/tools/', '/test/', '/crates/', '/.github/']) {
    assert.ok(
      activeLines.some((line) => line.startsWith(expected)),
      `CODEOWNERS 应含 ${expected} 行，实际生效行：${activeLines.join(' | ')}`,
    );
  }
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

test('统一核心门注释与校验口径一致：ABI 5 / caps 0x7ffffffe，不得回潮 ABI 1 / caps=0x7e / 112 导出旧口径【代码实证】', () => {
  const text = workflowText;
  assert.doesNotMatch(text, /caps=0(?!x)/, 'workflow 注释不得写 caps=0');
  assert.match(text, /caps=0x7ffffffe|caps 0x7ffffffe/, 'workflow 应注记 caps 0x7ffffffe');
  assert.doesNotMatch(text, /caps=0x7e\b/, 'workflow 不得再写 caps=0x7e');
  assert.doesNotMatch(text, /112 导出/, 'workflow 不得再写 112 导出旧期望');
});

test('三 job 齐全：scope-guard、directed-tests、kernel-gate 均在且旧两 job 的必需配置未弱化（Node 20 + --test-concurrency=1 由脚本透传）【代码实证】', () => {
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

test('事件隔离：读取 github.event.pull_request.* 的步骤均显式 gated 到 pull_request，push 步骤不读 pull_request 字段【代码实证】', () => {
  for (const jobName of ['scope-guard', 'directed-tests', 'kernel-gate']) {
    const lines = jobBlock(workflowText, jobName).split('\n');
    let currentStep = [];
    const steps = [];
    for (const line of lines) {
      if (/^      - /.test(line)) {
        if (currentStep.length) steps.push(currentStep.join('\n'));
        currentStep = [line];
      } else {
        currentStep.push(line);
      }
    }
    if (currentStep.length) steps.push(currentStep.join('\n'));
    for (const step of steps) {
      if (step.includes('github.event.pull_request')) {
        assert.ok(
          step.includes("if: github.event_name == 'pull_request'"),
          `${jobName} 中读取 pull_request 事件的步骤必须有 if: github.event_name == 'pull_request'：\n${step}`,
        );
      }
      if (step.includes("if: github.event_name == 'push'")) {
        assert.doesNotMatch(step, /github\.event\.pull_request/, `${jobName} push 步骤不得读取 pull_request 字段`);
      }
    }
  }
  const kernelGate = jobBlock(workflowText, 'kernel-gate');
  assert.doesNotMatch(kernelGate, /github\.event\.pull_request/, 'kernel-gate 不得在事件字段上依赖 pull_request');
  assert.doesNotMatch(kernelGate, /if:\s*github\.event_name\s*==\s*'pull_request'/, 'kernel-gate 必须在 push/workflow_dispatch 上也运行');
});

test('kernel-gate 配置：ubuntu + 15 分钟超时 + needs directed-tests + rustup stable + layout 与 core（默认统一核心，无 --features）cargo test，不再依赖独立 layout dist【代码实证】', () => {
  const kernelGate = jobBlock(workflowText, 'kernel-gate');
  assert.match(kernelGate, /runs-on:\s*ubuntu-latest/);
  assert.match(kernelGate, /timeout-minutes:\s*15/);
  assert.match(kernelGate, /needs:\s*directed-tests/);
  assert.match(kernelGate, /node-version:\s*'20'/);
  assert.match(kernelGate, /rustup toolchain install stable --profile minimal --target wasm32-unknown-unknown/);
  assert.match(kernelGate, /rustup run stable cargo test --offline --locked --manifest-path crates\/audit-layout-kernel\/Cargo\.toml/);
  assert.match(kernelGate, /rustup run stable cargo test --offline --locked --manifest-path crates\/audit-core\/Cargo\.toml/);
  assert.doesNotMatch(kernelGate, /--features abi-v5/, 'audit-core 统一核心不再有 abi-v5 meta-feature，kernel-gate 不得再传 --features abi-v5');
  assert.doesNotMatch(kernelGate, /crates\/audit-layout-kernel\/dist/, '不得再依赖独立 layout dist');
  assert.doesNotMatch(kernelGate, /crates\/audit-layout-kernel\/target/, '不得再依赖独立 layout release target wasm 路径');
  assert.doesNotMatch(kernelGate, /build-wasm\.mjs/, 'CI 不得再跑 build-wasm.mjs 改写 dist 而不重打包 .br');
  assert.doesNotMatch(kernelGate, /(sha256|md5)\s*[-=]/i);
});

test('air-core-gate 与 verify-wasm 直接校验 committed dist：--abi 5 + --br-required + 内嵌 layout 冒烟（abi=5 / caps=0x7ffffffe / layout abi=2），拒绝已退役 dist-vN 旧路径【代码实证】', () => {
  const kernelGate = jobBlock(workflowText, 'kernel-gate');
  assert.match(
    kernelGate,
    /node crates\/audit-core\/scripts\/verify-wasm\.mjs crates\/audit-core\/dist\/audit_core\.wasm --abi 5/,
  );
  assert.match(
    kernelGate,
    /node tools\/air-core-gate\/check-core\.mjs crates\/audit-core\/dist\/audit_core\.wasm --abi 5 --br-required/,
  );
  assert.match(kernelGate, /crates\/audit-core\/dist\/audit_core\.wasm/);
  assert.match(kernelGate, /instance\.exports\.air_core_abi_version\(\)/);
  assert.match(kernelGate, /coreAbi !== 5/);
  assert.match(kernelGate, /caps !== 0x7ffffffe/);
  assert.match(kernelGate, /instance\.exports\.air_layout_abi_version\(\)/);
  assert.match(kernelGate, /layoutAbi !== 2/);
  assert.match(kernelGate, /air_layout_session_new/);
  assert.match(kernelGate, /air_layout_session_free/);
  assert.match(kernelGate, /air_layout_output_stride/);
  assert.match(kernelGate, /air_layout_output_count/);
  assert.ok(kernelGate.includes("startsWith(\"air_layout_\")"), 'kernel-gate 冒烟须断言非零 air_layout_* 导出存在');
  assert.doesNotMatch(kernelGate, /crates\/audit-core\/dist-v\d+\//, '不得引用已退役版本化 crates/audit-core/dist-vN/ 路径');
  assert.doesNotMatch(workflowText, /crates\/audit-core\/dist-v\d+\//, '整个 workflow 不得出现已退役版本化 crates/audit-core/dist-vN/ 路径');
  assert.doesNotMatch(kernelGate, /integrated_rc/);
  assert.doesNotMatch(kernelGate, /--expect-file/);
  assert.doesNotMatch(kernelGate, /bootstrap/);
  assert.doesNotMatch(kernelGate, /158 B/);
  assert.doesNotMatch(kernelGate, /--probe-abi/, '新口径用 --abi 5 --br-required，不混用旧 112 导出探针口径');
});

test('根文档-only 改动走 directed-tests smoke 兜底：README.md 与 AGENTS.md 均无映射、fallback=true 且上报 unmapped【代码实证】', () => {
  for (const rootDoc of ['README.md', 'AGENTS.md']) {
    const result = resolveDirectedTests({ changedFiles: [rootDoc] });
    assert.equal(result.fallback, true, rootDoc);
    assert.deepEqual(result.unmapped, [rootDoc]);
    assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'smoke.test.mjs'))), rootDoc);
  }
});
