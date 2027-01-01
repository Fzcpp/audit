import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildAllFixtures, FIXTURES_ROOT } from '../../tools/air-stress-core/build-fixtures.mjs';
import { FIXTURE_IDS } from '../../tools/air-stress-core/fixtures/shared-head.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function extractInlineScripts(html) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    out.push({ attrs: m[1], code: m[2] });
  }
  return out;
}

test('6 个确定性夹具 index.html 存在且包含全部探针锚点与低复杂度声明', () => {
  assert.equal(FIXTURE_IDS.length, 6);
  for (const fid of FIXTURE_IDS) {
    const p = path.join(FIXTURES_ROOT, fid, 'index.html');
    assert.ok(fs.existsSync(p), `missing ${p}`);
    const html = fs.readFileSync(p, 'utf8');
    for (const needle of ['stress-hud-seq', 'stress-hud-hash', 'stress-clicks', 'stress-btn', '__stressApi', 'getExpectedTokens', 'getState', 'mulberry32']) {
      assert.ok(html.includes(needle), `${fid} missing ${needle}`);
    }
    assert.ok(html.includes('left: \'12px\'') || html.includes("left: '12px'") || html.includes('left:12px'), `${fid} HUD missing fixed left:12px`);
    assert.ok(html.includes("'96px'") || html.includes('top:96px'), `${fid} button missing fixed top:96px`);
    assert.ok(html.includes('120px'), `${fid} button missing width:120px`);
    assert.ok(html.includes('36px'), `${fid} button missing height:36px`);
    assert.ok(!html.includes('__STRESS_PRELUDE__'), `${fid} prelude not expanded`);
    assert.ok(!html.includes('\r'), `${fid} must use LF only`);

    // Zero external http(s) scripts or stylesheets
    const externalScriptRe = /<script[^>]+\bsrc\s*=\s*["']?https?:/i;
    const externalCssRe = /<link[^>]+rel\s*=\s*["']?stylesheet["']?[^>]*\bhref\s*=\s*["']?https?:/i;
    assert.equal(externalScriptRe.test(html), false, `${fid} has external script`);
    assert.equal(externalCssRe.test(html), false, `${fid} has external css`);
    assert.ok(!/\bhttps?:\/\/(?!www\.w3\.org)/i.test(html.replace(/"http"/g, '')), `${fid} has unexpected http(s) URL`);
  }
});

test('每个内联 <script> 均可通过 node:vm.Script 编译（零语法错误）', () => {
  for (const fid of FIXTURE_IDS) {
    const html = fs.readFileSync(path.join(FIXTURES_ROOT, fid, 'index.html'), 'utf8');
    const scripts = extractInlineScripts(html);
    assert.ok(scripts.length >= 1, `${fid} must contain inline script`);
    for (const s of scripts) {
      assert.ok(!s.attrs.includes('type="module"'), 'inline fixtures must use classic scripts compatible with webhost');
      assert.doesNotThrow(() => new vm.Script(s.code, { filename: `${fid}/inline.js` }), `${fid} inline script syntax error`);
    }
  }
});

test('生成的夹具与模板确定性一致（build-fixtures --check 等价）', () => {
  const res = buildAllFixtures({ check: true });
  assert.equal(res.length, 6);
  for (const r of res) assert.equal(r.ok, true, `${r.fid} index.html is stale; run build-fixtures.mjs`);
});

test('夹具规范特征点：规模、间隔、固定 HUD/按钮位置参数', () => {
  const s1 = fs.readFileSync(path.join(FIXTURES_ROOT, 's1-dense-cards', 'index.html'), 'utf8');
  assert.ok(s1.includes('CARDS = 2000'));
  assert.ok(s1.includes('UPDATE_COUNT = 120'));
  assert.ok(s1.includes('setInterval(update, 120)'));
  assert.ok(s1.includes('::before'));
  assert.ok(s1.includes('linear-gradient'));

  const s2 = fs.readFileSync(path.join(FIXTURES_ROOT, 's2-anim-storm', 'index.html'), 'utf8');
  assert.ok(s2.includes('@keyframes'));
  assert.ok(s2.includes('CSS_COUNT = 220'));
  assert.ok(s2.includes('JS_DRIVEN = 80'));
  assert.ok(s2.includes('backdrop-filter: blur(4px)'));

  const s3 = fs.readFileSync(path.join(FIXTURES_ROOT, 's3-scroll-sticky', 'index.html'), 'utf8');
  assert.ok(s3.includes('TOTAL = 4000'));
  assert.ok(s3.includes('position: sticky'));
  assert.ok(s3.includes('overflow-y: auto'));
  assert.ok(s3.includes('}, 600)'));

  const s4 = fs.readFileSync(path.join(FIXTURES_ROOT, 's4-text-ticker', 'index.html'), 'utf8');
  assert.ok(s4.includes('COUNT = 400'));
  assert.ok(s4.includes('setInterval(tick, 40)'));
  assert.ok(s4.includes("'T-' + seq + '-'"));

  const s5 = fs.readFileSync(path.join(FIXTURES_ROOT, 's5-blur-clips', 'index.html'), 'utf8');
  assert.ok(s5.includes('COUNT = 30'));
  assert.ok(s5.includes('blur(6px)'));

  const s6 = fs.readFileSync(path.join(FIXTURES_ROOT, 's6-mutation-burst', 'index.html'), 'utf8');
  assert.ok(s6.includes('MAX_NODES = 400'));
  assert.ok(s6.includes('setInterval(burst, 50)'));
  assert.ok(s6.includes('replaceChild('));
  assert.ok(s6.includes("setAttribute('style'"));

  const lowpoly = JSON.parse(fs.readFileSync(path.join(FIXTURES_ROOT, 's1-dense-cards', 'lowpoly.json'), 'utf8'));
  assert.equal(lowpoly.entry, 'index.html');
  assert.ok(fs.existsSync(path.join(ROOT, 'tools/browser-adapter/build-game-adapter.mjs')));
});
