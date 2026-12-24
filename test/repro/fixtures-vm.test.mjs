import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createMiniDomForHtml } from './helpers-mini-dom.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const auditRoot = path.resolve(here, '..', '..');
const casesRoot = path.join(auditRoot, 'cases', 'baseline-divergences');

const CASE_IDS = [
  '01-dataset-delete-property',
  '02-filter-drop-shadow',
  '03-attribute-value-dedup',
  '04-events-w3c-semantics',
  '05-innerhtml-parser',
  '06-font-cache-generation',
  '07-shadow-margin-metrics',
  '08-template-cache-wiring',
];

function extractInlineScripts(html) {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)].map((m) => m[1]).filter((s) => s.trim());
}

async function runInMiniDom(caseId) {
  const html = fs.readFileSync(path.join(casesRoot, caseId, 'index.html'), 'utf8');
  const { sandbox, doc } = createMiniDomForHtml(html, caseId);
  const code = extractInlineScripts(html).join('\n;\n');
  vm.runInContext(code, sandbox, { filename: `${caseId}/index.html`, timeout: 5000 });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const result = sandbox.__divergenceResult || (sandbox.window && sandbox.window.__divergenceResult);
    if (result) return { result, doc, sandbox };
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`${caseId} 在 5s 内未写出 __divergenceResult`);
}

test('node:vm 最小 DOM shim 下 8 案全部产出 __divergenceResult 且 schema / DONE 标题一致', async (t) => {
  const results = await Promise.all(CASE_IDS.map((id) => runInMiniDom(id)));
  for (let i = 0; i < CASE_IDS.length; i += 1) {
    const caseId = CASE_IDS[i];
    const { result, doc } = results[i];
    assert.equal(result.caseId, caseId, `${caseId} result.caseId 不一致`);
    assert.equal(typeof result.title, 'string');
    assert.ok(result.title.length > 0, `${caseId} title 非空`);
    assert.equal(result.mode, 'chrome-native', `${caseId} 默认 mode 应为 chrome-native`);
    assert.ok(Array.isArray(result.checks) && result.checks.length >= 4, `${caseId} checks 数组非空且 >=4`);
    assert.ok(result.evidence && typeof result.evidence === 'object', `${caseId} evidence 为对象`);
    assert.ok(result.expectedEvidence && typeof result.expectedEvidence === 'object', `${caseId} expectedEvidence 为对象`);
    assert.ok(Array.isArray(result.externalProbes), `${caseId} externalProbes 为数组`);

    const fatal = result.checks.filter((c) => c.id === 'harness-uncaught-error');
    assert.equal(fatal.length, 0, `${caseId} 触发了顶层 catch 兜底（脚本存在未捕获异常）: ${JSON.stringify(fatal)}`);

    const failingIds = result.checks.filter((c) => c.pass !== true).map((c) => `${c.id} (actual=${JSON.stringify(c.actual)} expected=${JSON.stringify(c.expected)})`);
    assert.deepEqual([...failingIds], [], `${caseId} 在最小规范 DOM 下全部 check 应 pass（防止 Chrome 预期值写错）`);

    const seenIds = new Set();
    for (const check of result.checks) {
      assert.equal(typeof check.id, 'string');
      assert.ok(check.id.length > 0);
      assert.ok(!seenIds.has(check.id), `${caseId} 内 check id 重复: ${check.id}`);
      seenIds.add(check.id);
      assert.equal(typeof check.claim, 'string', `${caseId}:${check.id} claim 须为字符串`);
      assert.ok(check.claim.length > 0, `${caseId}:${check.id} claim 非空`);
      assert.ok('expected' in check, `${caseId}:${check.id} 必须有 expected 字段（不能是 undefined 导致序列化丢键）`);
      assert.ok('actual' in check, `${caseId}:${check.id} 必须有 actual 字段`);
      assert.notEqual(check.expected, undefined, `${caseId}:${check.id} expected 不能为 undefined（JSON 序列化会丢字段）`);
      assert.notEqual(check.actual, undefined, `${caseId}:${check.id} actual 不能为 undefined（JSON 序列化会丢字段）`);
      assert.equal(typeof check.pass, 'boolean', `${caseId}:${check.id} pass 必须为 boolean`);
      assert.ok('detail' in check, `${caseId}:${check.id} 必须有 detail 字段`);
      assert.doesNotThrow(() => JSON.stringify(check), `${caseId}:${check.id} check 必须可 JSON 序列化`);
    }

    const expectedPass = result.checks.filter((c) => c.pass).length;
    assert.equal(result.summary.passCount, expectedPass, `${caseId} summary.passCount 与实际 pass 数一致`);
    assert.equal(result.summary.total, result.checks.length, `${caseId} summary.total 与 checks.length 一致`);
    const expectedTitle = `DONE:${caseId}:${expectedPass}/${result.checks.length}`;
    assert.equal(doc.title, expectedTitle, `${caseId} document.title 符合 DONE:<caseId>:<pass>/<total> 约定`);

    const outEl = doc.getElementById('out');
    assert.ok(outEl, `${caseId} 存在 #out`);
    const parsed = JSON.parse(outEl.textContent);
    assert.equal(parsed.caseId, caseId, `${caseId} <pre id="out"> 中的 JSON caseId 正确`);
    assert.equal(parsed.checks.length, result.checks.length, `${caseId} <pre id="out"> checks 数与 window.__divergenceResult 一致`);

    const serialized = JSON.parse(JSON.stringify(result));
    assert.equal(serialized.caseId, caseId);
    for (const c of serialized.checks) {
      assert.ok('expected' in c && 'actual' in c && 'pass' in c && 'id' in c && 'claim' in c && 'detail' in c);
    }
    void t;
  }
  const caseIds = results.map((r) => r.result.caseId);
  assert.equal(new Set(caseIds).size, 8, '8 个 caseId 全局唯一');
});
