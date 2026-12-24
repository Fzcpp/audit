import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const auditRoot = path.resolve(here, '..', '..');
const casesRoot = path.join(auditRoot, 'cases', 'baseline-divergences');

export const EXPECTED_CASES = [
  '01-dataset-delete-property',
  '02-filter-drop-shadow',
  '03-attribute-value-dedup',
  '04-events-w3c-semantics',
  '05-innerhtml-parser',
  '06-font-cache-generation',
  '07-shadow-margin-metrics',
  '08-template-cache-wiring',
];

function extractScripts(html) {
  const scripts = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    assert.ok(!/\bsrc\s*=/i.test(m[1]), `script 不允许带 src 外链: ${m[0].slice(0, 80)}`);
    scripts.push(m[2]);
  }
  return scripts;
}

test('8 个 baseline-divergences 夹具目录与 README 齐全', () => {
  assert.ok(fs.existsSync(path.join(casesRoot, 'README.md')), '缺少 README.md');
  for (const id of EXPECTED_CASES) {
    const dir = path.join(casesRoot, id);
    assert.ok(fs.existsSync(dir) && fs.statSync(dir).isDirectory(), `缺少目录 ${id}`);
    assert.ok(fs.existsSync(path.join(dir, 'index.html')), `${id} 缺少 index.html`);
  }
});

test('每个 index.html 结构完整、零外链 http(s) 资源（xmlns 除外）、无 eval/new Function', () => {
  for (const id of EXPECTED_CASES) {
    const html = fs.readFileSync(path.join(casesRoot, id, 'index.html'), 'utf8');
    assert.match(html, /<!doctype html>/i, `${id} 缺 doctype`);
    assert.match(html, /<html\b[^>]*>/i, `${id} 缺 html`);
    assert.match(html, /<head\b[^>]*>/i, `${id} 缺 head`);
    assert.match(html, /<meta charset="utf-8">/i, `${id} 缺 meta charset`);
    assert.match(html, /<style\b[^>]*>[\s\S]+?<\/style>/i, `${id} 缺内联 style`);
    assert.match(html, /<body\b[^>]*>/i, `${id} 缺 body`);
    assert.match(html, /<pre\b[^>]*id="out"[^>]*>/i, `${id} 缺 <pre id="out">`);

    const scripts = extractScripts(html);
    assert.ok(scripts.length >= 1 && scripts.some((s) => s.trim().length > 200), `${id} 缺少内联执行脚本`);
    for (const code of scripts) {
      assert.doesNotThrow(() => new vm.Script(code, { filename: `${id}/inline.js` }), `${id} 内联脚本语法错误`);
      assert.ok(!/\beval\s*\(/.test(code), `${id} 含 eval(`);
      assert.ok(!/\bnew\s+Function\b/.test(code), `${id} 含 new Function`);
      assert.ok(!/\bimport\s*\(/.test(code), `${id} 含动态 import(`);
    }

    const noSvgNs = html.replace(/http:\/\/www\.w3\.org\/2000\/svg/g, '');
    assert.ok(!/\bhttps?:\/\//i.test(noSvgNs.replace(/http:\/\/127\.0\.0\.1\/(?=['"`])/g, '')), `${id} 含非 xmlns 的 http(s) 字面 URL`);
    assert.ok(!/<link\b[^>]*\brel\s*=\s*["']?stylesheet/i.test(html), `${id} 含外部 stylesheet link`);
    assert.ok(!/@import\s+['"]?https?:/i.test(html), `${id} 含 CSS @import http`);
    assert.ok(!/url\(\s*['"]?https?:/i.test(html), `${id} 含 CSS url(http...)`);
    assert.ok(!/<img\b[^>]*\bsrc\s*=\s*["']?https?:/i.test(html), `${id} 含外链 img src`);
    assert.ok(!/<font-face\b/i.test(html), `${id} 不应含外链字体标签`);

    assert.match(html, /window\.__divergenceResult\s*=\s*(result|fallback)/, `${id} 缺 window.__divergenceResult 赋值`);
    assert.match(html, /caseId:\s*CASE_ID/, `${id} 缺 caseId: CASE_ID`);
    assert.match(html, /document\.title\s*=\s*'DONE:'\s*\+\s*CASE_ID\s*\+\s*':'/, `${id} 缺 document.title = 'DONE:' + CASE_ID + ':' 前缀赋值`);
    assert.match(html, /mode:\s*'chrome-native'/, `${id} 缺默认 mode: 'chrome-native'`);
    assert.match(html, /title:/, `${id} 结果对象缺 title 字段`);

    const caseIdMatch = html.match(/\bCASE_ID\s*=\s*'([^']+)'/);
    assert.ok(caseIdMatch, `${id} 缺 CASE_ID 常量`);
    assert.equal(caseIdMatch[1], id, `${id} 的 CASE_ID 与目录名不一致`);
  }
});

test('8 个 caseId 与文档标题中的 DONE 前缀约定一致，README 记录全部 8 案与 A1–A8 锚点', () => {
  const readme = fs.readFileSync(path.join(casesRoot, 'README.md'), 'utf8');
  const seen = new Set();
  for (const id of EXPECTED_CASES) {
    assert.ok(!seen.has(id), `重复 caseId ${id}`);
    seen.add(id);
    assert.ok(readme.includes(id), `README 未提及 ${id}`);
    const html = fs.readFileSync(path.join(casesRoot, id, 'index.html'), 'utf8');
    assert.ok(html.includes(`<title>${id}</title>`), `${id} 初始 <title> 应等于 caseId`);
  }
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    assert.ok(new RegExp(`A${n}(?:\\D|$)`).test(readme), `README 缺少 A${n} 条目说明`);
  }
  assert.ok(readme.includes('08-BASELINE-DIVERGENCES.md'), 'README 应引用 docs/08 文件名');
  assert.ok(readme.includes('chromePass'), 'README 应说明 chromePass / typoPass divergence 判据');
});
