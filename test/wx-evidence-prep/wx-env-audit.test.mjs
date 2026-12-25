import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  auditWxStubCompleteness,
  enumerateWxApiSurface,
  maskStringsAndComments,
  scanWxApiUsages,
  scanWxStubDefinitions,
  WX_SMOKE_MOCK_APIS,
} from '../../tools/wx-evidence-prep/wx-env-audit.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function makeTempTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wx-evidence-enum-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return root;
}

test('掩码：字符串与注释里的 wx. 提及不计作调用点，模板插值内真实调用可枚举（M128 R1 P2-1）', () => {
  const src = [
    "// wx.createCanvas() in line comment",
    "/* wx.createImage() in block comment */",
    "const a = 'wx.loadFont() in string';",
    'const b = `wx.getSystemInfoSync() in template`;',
    'const c = `prefix ${wx.request({})} suffix wx.createImage() text`;',
    'wx.createCanvas();',
  ].join('\n');
  const masked = maskStringsAndComments(src);
  assert.equal(/\bwx\./.test(masked.replace(/^wx\.createCanvas\(\);$/m, '').replace(/wx\.request/, '')), false, '掩码后除真实调用行与模板插值外不应残留 wx.');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  assert.equal(hits.length, 2, `模板文本中的 wx.* 不计，插值内 ${'${wx.request}'} 与裸调用各计一：${JSON.stringify(hits)}`);
  const apis = [...new Set(hits.map((h) => h.api))].sort();
  assert.deepEqual(apis, ['createCanvas', 'request']);
  assert.ok(hits.find((h) => h.api === 'request')?.line === 5);
  assert.equal(hits.find((h) => h.api === 'createCanvas').line, 6);
});

test('守卫识别：typeof / ?. / || 回退形态标 guarded，裸调用不标', () => {
  const src = [
    "if (typeof wx !== 'undefined' && typeof wx.loadFont === 'function') { wx.loadFont('a.ttf'); }",
    'var WXA = g.WXWebAssembly || (typeof WXWebAssembly !== \'undefined\' ? WXWebAssembly : null);',
    'wx.createCanvas();',
    'wx?.getSystemInfoSync?.();',
  ].join('\n');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  const byApi = new Map();
  for (const h of hits) {
    if (!byApi.has(h.api)) byApi.set(h.api, []);
    byApi.get(h.api).push(h.guarded);
  }
  assert.deepEqual(byApi.get('loadFont'), [true, true]);
  assert.deepEqual(byApi.get('WXWebAssembly'), [true, true, true]);
  assert.deepEqual(byApi.get('createCanvas'), [false]);
  assert.deepEqual(byApi.get('getSystemInfoSync'), [true]);
});

test('动态访问形态（M128 R1 P2-1）：静态括号/插值/别名精确枚举，拼接与持有者括号留痕', () => {
  const src = [
    "wx['getSystemInfoSync']();",
    'wx["createCanvas"]();',
    "wx['get' + 'Sync']();",
    'const w = globalThis.wx;',
    "w.loadFont('a.ttf');",
    "w['getTextLineHeight']();",
    'w[apiName]();',
    "globalThis['wx'].createCanvas();",
    'const t = `${wx.loadFont(\'b.ttf\')}`;',
  ].join('\n');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  const precise = hits.filter((h) => h.kind !== 'wx-dynamic').map((h) => h.api).sort();
  assert.ok(precise.includes('getSystemInfoSync'), `静态括号应精确枚举：${JSON.stringify(hits)}`);
  assert.ok(precise.includes('createCanvas'));
  assert.equal(hits.filter((h) => h.kind === 'wx-alias-call' && h.api === 'loadFont').length, 1);
  assert.equal(hits.filter((h) => h.kind === 'wx-alias-call' && h.api === 'getTextLineHeight').length, 1);
  assert.ok(hits.some((h) => h.api === 'loadFont' && h.line === 9), '模板插值内调用应枚举');
  const dynamic = hits.filter((h) => h.kind === 'wx-dynamic');
  assert.ok(dynamic.length >= 2, `拼接/变量括号与 globalThis['wx'] 须显式留痕：${JSON.stringify(hits)}`);
  assert.ok(dynamic.every((h) => h.api === '(dynamic)' && h.guarded === false));
  assert.ok(dynamic.some((h) => h.line === 3), '拼接形态留痕');
  assert.ok(dynamic.some((h) => h.line === 8), "globalThis['wx'] 留痕");
});

test('桩完整性审计：动态访问恒记缺口一例且不宣称完整（M128 R1 P2-1）', () => {
  const root = makeTempTree({
    'src/game.mjs': "wx['get' + 'Sync']();\nwx['createCanvas']();\nglobalThis['wx'].createImage();\n",
  });
  try {
    const en = enumerateWxApiSurface([{ label: 'audit/src-fixture', dir: path.join(root, 'src') }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok((en.dynamicAccessSiteCount ?? 0) >= 2, JSON.stringify(en.dynamicAccessSites));
    assert.ok(comp.dynamicAccessApis.includes('(dynamic)'));
    assert.ok(comp.missing.some((m2) => m2.api === '(dynamic)'));
    assert.equal(comp.complete, false);
    const dynEntry = en.apis.find((a) => a.api === '(dynamic)');
    assert.equal(dynEntry.classification, 'dynamic');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('守卫判定（M128 R1 P2-2）：同行两语句与守卫在后不标 guarded，内嵌与前置守卫仍标 guarded', () => {
  const leak = scanWxApiUsages("if (typeof wx !== 'undefined') {} ; wx.createCanvas();", 'f.mjs');
  assert.equal(leak.length, 1);
  assert.equal(leak[0].guarded, false, `前序语句守卫不得泄漏到同行裸调用：${JSON.stringify(leak)}`);

  const after = scanWxApiUsages("wx.createCanvas(); if (typeof wx !== 'undefined') {}", 'f.mjs');
  assert.equal(after[0].guarded, false, '守卫在调用之后不得计为守卫');

  const nested = scanWxApiUsages('wx?.getSystemInfoSync?.();', 'f.mjs');
  assert.equal(nested[0].guarded, true, '内嵌 ?. 守卫仍应识别');

  const front = scanWxApiUsages("if (typeof wx !== 'undefined') { wx.loadFont('a.ttf'); }", 'f.mjs');
  assert.ok(front.some((h) => h.api === 'loadFont' && h.guarded), '守卫在前且同一花括号内应识别');
});

test('成员访问误报排除：obj.wx.foo 不计，globalThis.wx.foo 计，g.WXWebAssembly 与裸 WXWebAssembly 计', () => {
  const src = [
    'obj.wx.foo();',
    'globalThis.wx.getSystemInfoSync();',
    'var A = g.WXWebAssembly;',
    'var B = WXWebAssembly.instantiate("x.wasm", {});',
    'other.WXWebAssembly;',
  ].join('\n');
  const hits = scanWxApiUsages(src, 'fixture.mjs');
  const apis = [...new Set(hits.map((h) => h.api))].sort();
  assert.deepEqual(apis, ['WXWebAssembly', 'getSystemInfoSync']);
  // g.WXWebAssembly（别名成员）+ 裸 WXWebAssembly 各 1 次；other.WXWebAssembly 不计
  assert.equal(hits.filter((h) => h.api === 'WXWebAssembly').length, 2);
});

test('枚举确定性：同一输入两次枚举结果逐字节一致，apis 按字典序、callSites 按 (api,file,line,col) 排序', () => {
  const root = makeTempTree({
    'src/b.mjs': "wx.request({ url: 'x' });\nwx.createCanvas();\n",
    'src/a.mjs': "wx.createImage();\nwx.createCanvas();\nif (typeof WXWebAssembly !== 'undefined') { WXWebAssembly.instantiate('k.wasm', {}); }\n",
  });
  try {
    const roots = [{ label: 'audit/src-fixture', dir: path.join(root, 'src') }];
    const first = enumerateWxApiSurface(roots);
    const second = enumerateWxApiSurface(roots);
    assert.equal(JSON.stringify(first), JSON.stringify(second));
    const apiNames = first.apis.map((a) => a.api);
    assert.deepEqual(apiNames, [...apiNames].sort());
    for (const entry of first.apis) {
      const sites = entry.callSites;
      const sorted = [...sites].sort((x, y) =>
        x.file < y.file ? -1 : x.file > y.file ? 1 : x.line - y.line || x.column - y.column);
      assert.deepEqual(sites, sorted, `callSites of ${entry.api} must be stably sorted`);
    }
    assert.equal(first.scannedFileCount, 2);
    assert.deepEqual(first.apis.find((a) => a.api === 'createCanvas').classification, 'mock-only');
    assert.deepEqual(first.apis.find((a) => a.api === 'WXWebAssembly').classification, 'guarded-ref');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('桩定义扫描：assignment 式真 stub 命中，方法名仅在 wx 对象字面量上下文才计', () => {
  const stubSrc = [
    'globalThis.wx = {',
    "  createCanvas() { return {}; },",
    "  getSystemInfoSync() { return { windowWidth: 1 }; },",
    '};',
  ].join('\n');
  const defs = scanWxStubDefinitions(stubSrc, 'shim.mjs');
  assert.ok(defs.some((d) => d.kind === 'assignment'));
  assert.deepEqual(defs.filter((d) => d.kind === 'object-method').map((d) => d.api).sort(), ['createCanvas', 'getSystemInfoSync']);

  const plainSrc = 'const util = { createCanvas() { return 1; } };\nwx.request({});';
  const plainDefs = scanWxStubDefinitions(plainSrc, 'plain.mjs');
  assert.equal(plainDefs.filter((d) => d.kind === 'object-method').length, 0, '普通对象同名方法不应误判为 wx stub');
});

test('桩完整性审计：未 stub API 报告非空，分类与原因齐全', () => {
  const root = makeTempTree({
    'src/game.mjs': [
      'wx.createCanvas();',
      'wx.customUnstubbedApi();',
      "if (typeof wx.loadFont === 'function') { wx.loadFont('a.ttf'); }",
      'WXWebAssembly.instantiate("kernel.wasm", {});',
    ].join('\n'),
  });
  try {
    const en = enumerateWxApiSurface([{ label: 'audit/src-fixture', dir: path.join(root, 'src') }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok(comp.missingCount >= 3, `expected >=3 missing entries, got ${comp.missingCount}`);
    assert.ok(comp.unstubbedApis.includes('customUnstubbedApi'));
    assert.ok(comp.mockOnlyApis.includes('createCanvas'));
    assert.ok(comp.guardedRefApis.includes('loadFont'));
    assert.ok(comp.unstubbedApis.includes('WXWebAssembly'), '裸用 WXWebAssembly 而 audit 无 stub 应归 unstubbed（mock 无此全局）');
    assert.ok(!comp.mockOnlyApis.includes('WXWebAssembly'), 'mock 未定义 WXWebAssembly，不得归入 mock-only');
    assert.equal(comp.hasAnyStubAssignment, false);
    assert.equal(comp.complete, false);
    for (const m of comp.missing) {
      assert.ok(m.reason && m.reason.length > 10, `missing entry ${m.api} must carry a reason`);
      assert.ok(/L[134]/.test(m.evidenceLayer), `missing entry ${m.api} must carry an evidence layer`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('桩完整性审计：有真 stub 时相关 API 归 stubbed 且完整审计不再误报该 API', () => {
  const root = makeTempTree({
    'src/shim.mjs': 'globalThis.wx = { createCanvas() { return {}; } };\n',
    'src/game.mjs': 'wx.createCanvas();\n',
  });
  try {
    const en = enumerateWxApiSurface([{ label: 'audit/src-fixture', dir: path.join(root, 'src') }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok(comp.stubbedApis.includes('createCanvas'));
    assert.equal(comp.hasAnyStubAssignment, true);
    assert.equal(comp.missing.some((m) => m.api === 'createCanvas'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('WX_SMOKE_MOCK_APIS 名单与 wx-smoke mock 抄录一致（17 个真实方法，mock 字面量无 wx 键）', () => {
  assert.equal(WX_SMOKE_MOCK_APIS.length, 17);
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('wx'));
  assert.ok(WX_SMOKE_MOCK_APIS.includes('createCanvas'));
  assert.ok(WX_SMOKE_MOCK_APIS.includes('getSystemInfoSync'));
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('loadFont'), 'mock 无 wx.loadFont（docs/07:449）');
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('WXWebAssembly'), 'mock 无 WXWebAssembly 全局');
  assert.ok(!WX_SMOKE_MOCK_APIS.includes('loadSubpackage'), 'mock 无 wx.loadSubpackage');
});
