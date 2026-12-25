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

test('根文档-only 改动走 directed-tests smoke 兜底：README.md 与 AGENTS.md 均无映射、fallback=true 且上报 unmapped【代码实证】', () => {
  for (const rootDoc of ['README.md', 'AGENTS.md']) {
    const result = resolveDirectedTests({ changedFiles: [rootDoc] });
    assert.equal(result.fallback, true, rootDoc);
    assert.deepEqual(result.unmapped, [rootDoc]);
    assert.ok(result.testFiles.some((f) => f.endsWith(join('test', 'smoke.test.mjs'))), rootDoc);
  }
});
