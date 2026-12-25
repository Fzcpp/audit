import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  CAPSULE_AVOIDANCE_ASSUMED,
  auditGameCapsuleOverlap,
  evaluateCapsuleOverlap,
  parseCssRules,
  rulePositionFacts,
} from '../../tools/wx-evidence-prep/capsule-audit.mjs';
import {
  WX_SMOKE_MOCK_APIS,
  auditWxStubCompleteness,
  enumerateWxApiSurface,
  maskStringsAndComments,
  scanWxApiUsages,
  scanWxStubDefinitions,
} from '../../tools/wx-evidence-prep/wx-env-audit.mjs';
import {
  buildEvidenceChecklist,
  buildEvidenceGapChecklist,
  formatEvidenceChecklistMarkdown,
  summarizeEvidenceGaps,
} from '../../tools/wx-evidence-prep/evidence-report.mjs';
import * as checkWxEvidenceModule from '../../tools/wx-evidence-prep/check-wx-evidence.mjs';

const { buildReport, parseCheckWxEvidenceArgs } = checkWxEvidenceModule;
const pickGamesRoot = (...args) => checkWxEvidenceModule.pickGamesRoot(...args);

const MiB = 1024 * 1024;

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
}

function makeTree(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'm215-ev-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
  return root;
}

test('M215 CSS 声明解析不被 data URI 分号或字符串冒号/花括号切碎', () => {
  const css = [
    '.hud-right {',
    '  position: absolute;',
    '  background: url("data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvc3ZnPg==") no-repeat;',
    '  content: "a;b:c { d }";',
    '  top: 10px;',
    '  right: 12px;',
    '}',
  ].join('\n');
  const rules = parseCssRules(css);
  assert.equal(rules.length, 1);
  const facts = rulePositionFacts(rules[0].declarations);
  assert.equal(facts.position, 'absolute');
  assert.equal(facts.topPx, 10);
  assert.equal(facts.rightPx, 12);
});

test('M215 胶囊硬拒绝门方向修正：负 top/right 更贴近右上角必须算候选而非区外拒绝；小数边界精确', () => {
  const verdictOf = (decl) => evaluateCapsuleOverlap([{
    path: 's.css', kind: 'css', text: `.hud-right { position: absolute; ${decl} }`,
  }]).findings.find((f) => f.selector === '.hud-right')?.verdict;

  assert.equal(verdictOf('top: -10px; right: 10px;'), 'candidate-overlap', 'top:-10px 仍压在 0..64 顶部区域');
  assert.equal(verdictOf('top: 10px; right: -5px;'), 'candidate-overlap', 'right:-5px 仍贴近右侧胶囊区');
  assert.equal(verdictOf(`top: ${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx + 0.5}px; right: 10px;`), 'no-candidate');
  assert.equal(verdictOf(`top: 10px; right: ${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx + 0.5}px;`), 'no-candidate');
  assert.equal(verdictOf(`top: ${CAPSULE_AVOIDANCE_ASSUMED.topMaxPx}px; right: ${CAPSULE_AVOIDANCE_ASSUMED.rightMaxPx}px;`), 'candidate-overlap');

  // 内联 style 与 CSS 规则口径一致（负值、单引号、不同元素不互相去重吞掉）
  const html = [
    "<div id='a' style='position: fixed; top: -4px; right: -2px;'></div>",
    '<div id="b" style="position: fixed; top: 6px; right: 9px;"></div>',
    '<div id="c" style="position: fixed; top: 200px; right: 200px;"></div>',
  ].join('');
  const r = evaluateCapsuleOverlap([{ path: 'index.html', kind: 'html', text: html }]);
  assert.equal(r.candidateCount, 2, `两个不同内联候选应各计一条且区外不计：${JSON.stringify(r.findings)}`);
  for (const f of r.findings) assert.equal(f.evidenceLayer, 'pending-real-device-verify');
});

test('M215 discoverSiteEntrypoints / auditGameCapsuleOverlap 不把同名目录当 HTML；无实际可读 HTML 标 pending', () => {
  withTempDir('m215-cap-dir-html-', (root) => {
    const site = path.join(root, 'game', 'site');
    fs.mkdirSync(path.join(site, 'game.html'), { recursive: true });
    fs.writeFileSync(path.join(site, 'style.css'), '.hud-right { position: absolute; top: 4px; right: 4px; }', 'utf8');
    const audit = auditGameCapsuleOverlap('game', site);
    assert.equal(audit.htmlFiles.includes('game.html'), false, '目录 game.html 不得计为 HTML 文件');
    assert.equal(audit.status, 'pending');
  });
});

test('M215 WX_SMOKE_MOCK_APIS 与 wx-smoke mock window.wx 字面量真实 17 个方法一一对应（无虚构 wx 键）', () => {
  assert.equal(WX_SMOKE_MOCK_APIS.length, 17);
  assert.equal(WX_SMOKE_MOCK_APIS.includes('wx'), false);
  for (const expected of [
    'canvasToTempFilePath', 'createCanvas', 'createImage', 'createInnerAudioContext',
    'getFileSystemManager', 'getLaunchOptionsSync', 'getStorageSync', 'getSystemInfoSync',
    'onHide', 'onShow', 'onTouchCancel', 'onTouchEnd', 'onTouchMove', 'onTouchStart',
    'removeStorageSync', 'request', 'setStorageSync',
  ]) {
    assert.ok(WX_SMOKE_MOCK_APIS.includes(expected), expected);
  }
});

test('M215 桩扫描不把 wx.foo() 调用点当 stub 定义，且能识别 loadFont 等非 mock 名单 API 与嵌套深度过滤', () => {
  const src = [
    'globalThis.wx = {',
    '  createImage(p) { return { width: 1 }; },',
    '  loadFont(p) { return null; },',
    '  getMenuButtonBoundingClientRect() { return { left: 0, top: 0, width: 87, height: 32 }; },',
    '  getFileSystemManager() { return { readFileSync(f) { return null; } }; },',
    '};',
    'wx.createCanvas();',
    'if (typeof wx !== "undefined") { wx.request({}); }',
  ].join('\n');
  const defs = scanWxStubDefinitions(src, 'shim.mjs');
  const methods = defs.filter((d) => d.kind === 'object-method').map((d) => d.api).sort();
  assert.deepEqual(methods, ['createImage', 'getFileSystemManager', 'getMenuButtonBoundingClientRect', 'loadFont']);

  withTempDir('m215-stub-e2e-', (root) => {
    fs.writeFileSync(path.join(root, 'shim.mjs'), src, 'utf8');
    fs.writeFileSync(path.join(root, 'game.mjs'), 'wx.loadFont("a.ttf");\nwx.getMenuButtonBoundingClientRect();\nwx.createImage("a.png");\n', 'utf8');
    const en = enumerateWxApiSurface([{ label: 'src', dir: root }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok(en.stubbedApiNames.includes('loadFont'));
    assert.equal(en.apis.find((a) => a.api === 'loadFont').classification, 'stubbed');
    assert.equal(comp.missing.some((m) => m.api === 'loadFont'), false);
  });
});

test('M215 桩完整性 complete 与 missing 一致：仅有 mock-only 项（missing 非空）时 complete 必为 false', () => {
  const root = makeTree({ 'src/a.mjs': 'wx.createCanvas();\n' });
  try {
    const en = enumerateWxApiSurface([{ label: 'src', dir: path.join(root, 'src') }]);
    const comp = auditWxStubCompleteness(en);
    assert.ok(comp.missingCount > 0);
    assert.equal(comp.complete, false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M215 WXWebAssembly 分类与 mock 事实一致：mock 无此全局，绝不标 mock-only 或称 mock 有定义', () => {
  const root = makeTree({
    'src/bare.mjs': 'WXWebAssembly.instantiate("k.wasm", {});\n',
    'src/guarded.mjs': 'if (typeof WXWebAssembly !== "undefined") { WXWebAssembly.instantiate("g.wasm", {}); }\n',
  });
  try {
    const en = enumerateWxApiSurface([{ label: 'src', dir: root }]);
    const comp = auditWxStubCompleteness(en);
    const wasmEntry = en.apis.find((a) => a.api === 'WXWebAssembly');
    assert.equal(wasmEntry.inWxSmokeMock, false);
    assert.equal(wasmEntry.missingFromMock, true);
    assert.notEqual(wasmEntry.classification, 'mock-only');
    assert.equal(comp.mockOnlyApis.includes('WXWebAssembly'), false);
    const wasmMissing = comp.missing.find((m) => m.api === 'WXWebAssembly');
    assert.ok(wasmMissing, 'WXWebAssembly 无 audit 真 stub 必须记缺口');
    assert.doesNotMatch(wasmMissing.reason, /wx\.WXWebAssembly/);
    assert.doesNotMatch(wasmMissing.reason, /仅在.*mock.*中有定义/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('M215 守卫判定不跨已闭合 if 块泄漏、不用 wx.a 的 typeof 守卫保护 wx.b', () => {
  const cases = [
    "if (typeof wx !== 'undefined') {}\nwx.loadFont('a.ttf');",
    "if (typeof wx !== 'undefined') {\n  init();\n}\nwx.loadFont('a.ttf');",
    "if (typeof wx.loadFont === 'function') { wx.getMenuButtonBoundingClientRect(); }",
    "if (typeof wx !== 'undefined') {} ; wx.createCanvas();",
  ];
  for (const src of cases) {
    const hits = scanWxApiUsages(src, 'g.mjs');
    const callHit = hits.find((h) => h.kind === 'wx-call' && h.snippet.includes(`${h.api}(`) && !h.snippet.trim().startsWith('if'));
    const target = hits.find((h) => h.api !== 'WXWebAssembly' && (src.includes(`{ wx.getMenuButtonBoundingClientRect()`) ? h.api === 'getMenuButtonBoundingClientRect' : src.includes(`{ wx.createCanvas()`) || src.includes('; wx.createCanvas()') ? h.api === 'createCanvas' : h.api === 'loadFont' && h.column > src.split('\n')[0].length));
    const candidate = target || hits.find((h) => h.api === 'loadFont');
    assert.ok(candidate, `expected call hit in ${src}: ${JSON.stringify(hits)}`);
    assert.equal(candidate.guarded, false, `已闭合守卫不得保护外部裸调用：${src}\n${JSON.stringify(hits)}`);
  }

  const guarded = scanWxApiUsages("if (typeof wx.loadFont === 'function') {\n  wx.loadFont('a.ttf');\n}", 'ok.mjs');
  assert.ok(guarded.some((h) => h.api === 'loadFont' && h.guarded));
});

test('M215 掩码正确处理正则字面量与嵌套模板字符串，不漏扫真实调用也不把模板文本当代码', () => {
  const src = [
    "const re = /['\"]/g; wx.loadFont('a.ttf');",
    'const re2 = /a\\/b[cd]/g; wx.createCanvas();',
    'const div = a / b / c; wx.createImage();',
    'const nested = `outer ${ `inner ${wx.loadFont()} wx.fakeInText()` } tail`;',
  ].join('\n');
  const masked = maskStringsAndComments(src);
  assert.equal(masked.includes('fakeInText'), false, `嵌套模板文本必须掩码：${masked}`);
  const apis = scanWxApiUsages(src, 'm.mjs').map((h) => h.api).sort();
  assert.deepEqual(apis, ['createCanvas', 'createImage', 'loadFont', 'loadFont'].sort());
});

test('M215 证据清单字段契约：四层证据矩阵、包体试算接入、EV-JSVM-01 诚实标 pending、胶囊候选全部 pending-real-device-verify', () => {
  const gaps = buildEvidenceGapChecklist();
  assert.equal(gaps.length, 12);
  for (const g of gaps) {
    assert.ok(Array.isArray(g.pendingLayers), `${g.id} 缺少 pendingLayers 字段`);
    if (g.status === 'covered-by-existing-tool') {
      assert.equal(g.layer, 'L1-mock-verifiable', `${g.id} 非 L1 项不得标 covered-by-existing-tool`);
    }
  }
  const jsvm = gaps.find((g) => g.id === 'EV-JSVM-01');
  assert.equal(jsvm.status, 'pending-real-device-verify', 'EV-JSVM-01 的 L4 真机 JSVM 验证尚未做，不得标 covered');
  const summary = summarizeEvidenceGaps(gaps);
  assert.ok(summary.realDevicePending.includes('EV-JSVM-01'));

  const capFindings = [{
    selector: '.hud-right', verdict: 'candidate-overlap', sourceFile: 'game.css', evidenceLayer: 'pending-real-device-verify',
  }];
  const enumeration = { scannedFileCount: 0, scannedFiles: [], missingRoots: [], apiCount: 0, callSites: [], dynamicAccessSites: [], dynamicAccessSiteCount: 0, apis: [], stubDefinitions: [], stubAssignmentCount: 0, stubbedApiNames: [] };
  const completeness = { missingCount: 0, missing: [], stubbedApis: [], guardedRefApis: [], mockOnlyApis: [], unstubbedApis: [], dynamicAccessApis: [], hasAnyStubAssignment: false, note: 'fixture' };
  const packageGateTrial = {
    evidenceLayer: 'L1-static-web-site-trial',
    realDeviceVerified: false,
    simulatorVerified: false,
    summary: { requested: 9, measured: 9, pass: 9, fail: 0, failingGameIds: [], pendingGameIds: [] },
    extraToolPages: [{ gameId: 'switch-lab', status: 'measured', mainBytes: 5385453, pass: false, verdict: 'FAIL' }],
    games: [],
  };
  const report = buildEvidenceChecklist({
    enumeration,
    completeness,
    capsuleAudits: [{
      gameId: 'demo', status: 'ok', htmlFiles: ['game.html'], cssFiles: ['game.css'],
      findings: capFindings, candidateCount: 1, hasCandidate: true,
      assumedAvoidance: CAPSULE_AVOIDANCE_ASSUMED, evidenceLayer: 'pending-real-device-verify',
    }],
    gamesRootLabel: 'games',
    gamesRootSource: 'fixture',
    packageGateTrial,
    generatedAt: '2026-12-25T00:00:00.000Z',
  });

  assert.equal(report.realDeviceVerified, false);
  assert.equal(report.simulatorVerified, false);
  assert.ok(report.evidenceLayers, '缺少四层证据矩阵字段 evidenceLayers');
  for (const key of ['L1-mock', 'L2-H5-plugin', 'L3-simulator', 'L4-real-device']) {
    assert.ok(report.evidenceLayers[key], `evidenceLayers 缺少 ${key}`);
  }
  assert.equal(report.evidenceLayers['L3-simulator'].executed, false);
  assert.equal(report.evidenceLayers['L4-real-device'].executed, false);
  assert.ok(Array.isArray(report.unverifiedItems) && report.unverifiedItems.length > 0);

  assert.ok(report.packageGateTrial, '报告必须把包体门试算结果落进字段（不能只口头说引用）');
  assert.equal(report.packageGateTrial.extraToolPages[0].pass, false, 'switch-lab FAIL 不得在证据清单里被抹掉');
  assert.equal(report.gamesRootSource, 'fixture');
  assert.equal(report.capsuleSummary.evidenceLayer, 'pending-real-device-verify');
  assert.equal(report.capsuleSummary.candidates.length, 1);
  assert.equal(report.capsuleSummary.candidates[0].evidenceLayer, 'pending-real-device-verify');
  assert.equal(report.capsuleSummary.realDevicePendingCount, 1);

  const md = formatEvidenceChecklistMarkdown(report);
  assert.match(md, /证据层级/);
  assert.match(md, /包体/);
  assert.match(md, /switch-lab/);
  assert.match(md, /未验证项/);
  assert.doesNotMatch(md, /真机已通过|真机 PASS|真机流畅/);
});

test('M215 check-wx-evidence CLI 拒绝重复 flag；pickGamesRoot 仅非显式且 sibling 无产物时回退主检出 games；buildReport 真实跑包体试算', () => {
  assert.throws(() => parseCheckWxEvidenceArgs(['--out', 'a', '--out', 'b']), /重复/);
  assert.throws(() => parseCheckWxEvidenceArgs(['--games-root=a', '--games-root', 'b']), /重复/);

  const explicit = pickGamesRoot({
    explicit: '/explicit/games', envDir: '/env/games', siblingDir: '/sib/games', mainCheckoutDir: '/main/games',
    siblingHasArtifacts: false, mainCheckoutHasArtifacts: true,
  });
  assert.equal(explicit.dir, path.resolve('/explicit/games'));
  assert.equal(explicit.source, 'cli');

  const envPick = pickGamesRoot({
    explicit: null, envDir: '/env/games', siblingDir: '/sib/games', mainCheckoutDir: '/main/games',
    siblingHasArtifacts: false, mainCheckoutHasArtifacts: true,
  });
  assert.equal(envPick.dir, path.resolve('/env/games'));
  assert.equal(envPick.source, 'env AUDIT_GAMES_ROOT');

  const fallback = pickGamesRoot({
    explicit: null, envDir: null, siblingDir: '/sib/games', mainCheckoutDir: '/main/games',
    siblingHasArtifacts: false, mainCheckoutHasArtifacts: true,
  });
  assert.equal(fallback.dir, path.resolve('/main/games'));
  assert.match(fallback.source, /git-common-dir|fallback/);

  const noFallbackNeeded = pickGamesRoot({
    explicit: null, envDir: null, siblingDir: '/sib/games', mainCheckoutDir: '/main/games',
    siblingHasArtifacts: true, mainCheckoutHasArtifacts: true,
  });
  assert.equal(noFallbackNeeded.dir, path.resolve('/sib/games'));
  assert.equal(noFallbackNeeded.source, 'sibling ../games');

  // buildReport 对临时 gamesRoot 真实执行只读 wx-package-gate 试算：超 4MiB site 如实 FAIL，缺失 site 标 pending
  withTempDir('m215-build-report-trial-', (root) => {
    const gamesRoot = path.join(root, 'games');
    const bigSite = path.join(gamesRoot, 'boxhead', 'site');
    fs.mkdirSync(bigSite, { recursive: true });
    fs.writeFileSync(path.join(bigSite, 'game.html'), '<!doctype html><title>b</title>', 'utf8');
    fs.writeFileSync(path.join(bigSite, 'huge.bin'), Buffer.alloc(4 * MiB + 10, 7));

    const report = buildReport({ gamesRoot, gamesRootSource: 'cli', generatedAt: '2026-12-25T00:00:00.000Z' });
    assert.ok(report.packageGateTrial);
    assert.equal(report.packageGateTrial.evidenceLayer, 'L1-static-web-site-trial');
    assert.equal(report.packageGateTrial.realDeviceVerified, false);
    const box = report.packageGateTrial.games.find((g) => g.gameId === 'boxhead');
    assert.equal(box.status, 'measured');
    assert.equal(box.pass, false);
    assert.equal(box.exitCode, 1);
    const sheep = report.packageGateTrial.games.find((g) => g.gameId === 'sheep-sheep');
    assert.equal(sheep.status, 'pending-missing-artifact');
  });
});

test('M215 R2 P1 parseCssRules 在尾随非规则文本/旧式 HTML 注释包裹上必须终止（子进程限时）', () => {
  const moduleUrl = new URL('../../tools/wx-evidence-prep/capsule-audit.mjs', import.meta.url).href;
  const script = `
    import { parseCssRules } from ${JSON.stringify(moduleUrl)};
    const out = {
      garbage: parseCssRules('  garbage without braces').map((r) => r.selector),
      trailing: parseCssRules('a { color: red } trailing').map((r) => r.selector),
      htmlComment: parseCssRules('<!-- .hud-right { top: 1px } -->').map((r) => r.selector),
      afterSemicolon: parseCssRules('@import url("x.css"); .hud-right { top: 1px; }').map((r) => r.selector),
    };
    console.log(JSON.stringify(out));
  `;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 5000,
  });
  assert.equal(res.error ?? null, null, `parseCssRules 子进程不得超时或出错：${res.error?.message ?? ''} stderr=${res.stderr}`);
  assert.equal(res.status, 0, `stderr=${res.stderr}`);
  const out = JSON.parse(res.stdout.trim());
  assert.deepEqual(out.garbage, []);
  assert.deepEqual(out.trailing, ['a']);
  assert.equal(out.htmlComment.length, 1);
  assert.match(out.htmlComment[0], /hud-right/);
  assert.deepEqual(out.afterSemicolon, ['.hud-right'], '前导 @import; 之后的规则仍须解析');
});

test('M215 R2 P2 typeof 守卫方向：反向比较（=== undefined / !== function）不得判 guarded', () => {
  const callGuarded = (src) => {
    const hits = scanWxApiUsages(src, 'g.mjs').filter((h) => h.kind === 'wx-call');
    assert.ok(hits.length > 0, `缺少 wx-call：${src}`);
    return hits.at(-1).guarded;
  };
  assert.equal(callGuarded("if (typeof wx === 'undefined') { wx.createCanvas(); }"), false);
  assert.equal(callGuarded("if (typeof wx !== 'function') { wx.createCanvas(); }"), false);
  assert.equal(callGuarded("if (typeof wx == 'undefined') { wx.createCanvas(); }"), false);
  assert.equal(callGuarded("if (typeof wx === 'function') { wx.createCanvas(); }"), true);
  assert.equal(callGuarded("if (typeof wx !== 'undefined') { wx.createCanvas(); }"), true);
  assert.equal(callGuarded("if (typeof wx != 'undefined') { wx.createCanvas(); }"), true);

  const wasmGuarded = (src) => {
    const hits = scanWxApiUsages(src, 'g.mjs').filter((h) => h.kind === 'wxwebassembly-global');
    assert.ok(hits.length > 0, `缺少 WXWebAssembly 引用：${src}`);
    return hits.at(-1).guarded;
  };
  assert.equal(wasmGuarded("if (typeof WXWebAssembly === 'undefined') { WXWebAssembly.instantiate('a', {}); }"), false);
  assert.equal(wasmGuarded("if (typeof WXWebAssembly !== 'function') { WXWebAssembly.instantiate('a', {}); }"), false);
  assert.equal(wasmGuarded("if (typeof WXWebAssembly !== 'undefined') { WXWebAssembly.instantiate('a', {}); }"), true);
  assert.equal(wasmGuarded("if (typeof WXWebAssembly === 'function') { WXWebAssembly.instantiate('a', {}); }"), true);
});

test('M215 R2 P2 bottom 锚定语义统一：bottom:16px 与 bottom:200px 均判 no-candidate，top 落区内仍为候选', () => {
  const verdictOf = (decl) => evaluateCapsuleOverlap([{
    path: 's.css', kind: 'css', text: `.hud-right { position: fixed; ${decl} }`,
  }]).findings.find((f) => f.selector === '.hud-right')?.verdict;

  assert.equal(verdictOf('bottom: 16px; right: 16px;'), 'no-candidate', '贴底 bottom:16px 不得误报为顶部胶囊候选');
  assert.equal(verdictOf('bottom: 200px; right: 16px;'), 'no-candidate');
  assert.equal(verdictOf('bottom: 0; right: 16px;'), 'no-candidate');
  assert.equal(verdictOf('top: 8px; bottom: 16px; right: 16px;'), 'candidate-overlap', '同时声明 top 落区内时仍压入避让区');

  const unpositioned = evaluateCapsuleOverlap([{
    path: 's.css', kind: 'css',
    text: '.hud { position: fixed; top: 0; right: 0; }\n.hud-right { bottom: 16px; right: 16px; }',
  }]);
  assert.equal(unpositioned.findings.find((f) => f.selector === '.hud-right')?.verdict, 'no-candidate');

  const inline = evaluateCapsuleOverlap([{
    path: 'index.html', kind: 'html',
    text: "<div id='b' style='position: fixed; bottom: 16px; right: 16px;'></div>",
  }]);
  assert.equal(inline.findings.find((f) => f.selector.includes('inline style'))?.verdict, 'no-candidate');
});

test('M215 R2 P2 内联 style 属性边界：data-style / v-bind:style 不得当内联样式扫描，真实 style 仍命中', () => {
  const html = [
    '<div data-style="position:fixed;top:4px;right:4px"></div>',
    '<div v-bind:style="position:fixed;top:4px;right:4px"></div>',
    "<div style='position:fixed;top:4px;right:4px'></div>",
  ].join('');
  const result = evaluateCapsuleOverlap([{ path: 'index.html', kind: 'html', text: html }]);
  const inlineFindings = result.findings.filter((f) => f.selector.includes('inline style'));
  assert.equal(inlineFindings.length, 1, `仅真实 style 属性应产出内联 finding：${JSON.stringify(inlineFindings)}`);
  assert.equal(inlineFindings[0].verdict, 'candidate-overlap');
  assert.equal(inlineFindings[0].topRaw, '4px');
  assert.equal(result.candidateCount, 1);

  const negativeOnly = evaluateCapsuleOverlap([{
    path: 'index.html', kind: 'html',
    text: '<div data-style="position:fixed;top:4px;right:4px"></div>',
  }]);
  assert.equal(negativeOnly.findings.length, 0);
  assert.equal(negativeOnly.candidateCount, 0);
});
