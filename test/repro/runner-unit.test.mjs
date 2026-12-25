import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  CASE_IDS,
  DEFAULT_CASES_ROOT,
  DEFAULT_REPO_ROOT,
  parseArgs,
  validateOutDir,
  computeDivergences,
  renderMarkdownReport,
  resolveStaticRequest,
  buildShimFixtureHtml,
  buildShimBootstrapCall,
  buildShimEntrySource,
  buildShimScriptWrapper,
  bundleShimWithEsbuild,
  buildCdpTouchSequence,
  extractInlineStyles,
} from '../../tools/repro/run-divergence-cases.mjs';
import { classifyCheck } from '../../tools/repro/run-live/core.mjs';
import { decodePng, samplePngRegion, makePngRgba } from '../../tools/repro/png-probe.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const auditRoot = path.resolve(here, '..', '..');

test('parseArgs 纯函数解析参数且不进入浏览器分支', () => {
  const def = parseArgs([]);
  assert.equal(def.mode, 'chrome-only');
  assert.equal(def.out, path.join(auditRoot, 'out', 'divergence-repro'));

  const parsed = parseArgs([
    '--mode', 'both',
    '--chrome', '/usr/bin/chromium',
    '--typora-root=/opt/typora',
    '--out', path.join(auditRoot, 'out', 'custom-run'),
    '--typora-runtime', '/tmp/rt.js',
    '--timeout', '12345',
    '--viewport', '800x600',
    '--case', '01-dataset-delete-property,05-innerhtml-parser',
  ]);
  assert.equal(parsed.mode, 'both');
  assert.equal(parsed.chrome, '/usr/bin/chromium');
  assert.equal(parsed.typoraRoot, '/opt/typora');
  assert.equal(parsed.typoRuntime, '/tmp/rt.js');
  assert.equal(parsed.timeoutMs, 12345);
  assert.equal(parsed.viewportWidth, 800);
  assert.equal(parsed.viewportHeight, 600);
  assert.deepEqual(parsed.caseFilter, ['01-dataset-delete-property', '05-innerhtml-parser']);

  assert.equal(parseArgs(['--chrome']).chrome, 'auto');
  assert.equal(parseArgs(['--mode', 'typora']).mode, 'both');
  assert.equal(parseArgs(['--shim-inject']).mode, 'audit-shim');
  assert.equal(parseArgs(['--mode', 'audit-shim']).mode, 'audit-shim');
  assert.equal(parseArgs(['--mode', 'build-game']).mode, 'build-game');

  assert.throws(() => parseArgs(['--mode', 'shim-only']), /未知 --mode/);
  assert.throws(() => parseArgs(['--mode', 'bogus']), /未知 --mode/);
  assert.throws(() => parseArgs(['--out']), /需要一个值/);
  assert.throws(() => parseArgs(['--unknown-flag']), /未知参数/);
  assert.throws(() => parseArgs(['positional']), /未知位置参数/);
});

test('validateOutDir 拒绝仓库外路径、cases 目录、typora 目录及源码目录', () => {
  const opts = {
    repoRoot: DEFAULT_REPO_ROOT,
    casesRoot: DEFAULT_CASES_ROOT,
    typoraRoot: path.join(DEFAULT_REPO_ROOT, 'typora-wt-audit'),
  };
  const good = path.join(auditRoot, 'out', 'divergence-unit-safe');
  assert.equal(validateOutDir(good, opts), path.resolve(good));

  const badPaths = [
    path.resolve(DEFAULT_REPO_ROOT, '..', 'escape-outside-repo'),
    DEFAULT_REPO_ROOT,
    DEFAULT_CASES_ROOT,
    path.join(DEFAULT_CASES_ROOT, '01-dataset-delete-property', 'out'),
    path.join(opts.typoraRoot, 'out', 'fixture'),
    path.join(auditRoot, 'src', 'repro-out'),
    path.join(auditRoot, 'docs', 'repro-out'),
    path.join(DEFAULT_REPO_ROOT, '.git', 'repro-out'),
    path.join(auditRoot, 'out', '..', 'src'),
    '',
  ];
  for (const bad of badPaths) {
    assert.throws(() => validateOutDir(bad, opts), (err) => err && err.code === 'ERR_INVALID_OUT_DIR', `应拒绝路径: ${bad}`);
  }
  assert.throws(() => validateOutDir(path.join(auditRoot, 'cases'), { ...opts, casesRoot: path.join(auditRoot, 'cases') }), (err) => err && err.code === 'ERR_INVALID_OUT_DIR');
  assert.doesNotThrow(() => validateOutDir(path.join(auditRoot, 'out'), opts), 'out 本身作为夹具目录的父级目录是合法隔离目录');
});

test('computeDivergences 按 chromePass && typo 实测失败判定 confirmed divergence（单侧缺失不计），区分 both-fail / chrome-fail-only', () => {
  const chromeReport = {
    cases: [
      {
        caseId: 'case-a',
        checks: [
          { id: 'c1', claim: 'c1', expected: 1, actual: 1, pass: true },
          { id: 'c2', claim: 'c2', expected: 2, actual: 2, pass: true },
          { id: 'c3', claim: 'c3', expected: 3, actual: 99, pass: false },
          { id: 'c4', claim: 'c4', expected: 4, actual: 4, pass: true },
          { id: 'c5', claim: 'c5', expected: 5, actual: 5, pass: true },
          { id: 'c7', claim: 'c7', expected: 7, actual: 7, pass: true },
        ],
        externalChecks: [
          { id: 'ext1', claim: 'ext1', expected: true, actual: true, pass: true },
        ],
      },
    ],
  };
  const typoReport = {
    cases: [
      {
        caseId: 'case-a',
        checks: [
          { id: 'c1', claim: 'c1', expected: 1, actual: 'wrong', pass: false },
          { id: 'c2', claim: 'c2', expected: 2, actual: 2, pass: true },
          { id: 'c3', claim: 'c3', expected: 3, actual: 88, pass: false },
          { id: 'c4', claim: 'c4', expected: 4, actual: 9, pass: false },
          { id: 'c7', claim: 'c7', expected: 7, actual: 70, pass: false },
          { id: 'c6', claim: 'typo-only', expected: 1, actual: 1, pass: true },
        ],
        externalChecks: [
          { id: 'ext1', claim: 'ext1', expected: true, actual: false, pass: false },
        ],
      },
    ],
  };
  const cmp = computeDivergences(chromeReport, typoReport);
  const byId = new Map(cmp.comparisons.map((r) => [`${r.caseId}:${r.id}`, r]));

  assert.equal(byId.get('case-a:c1').divergence, true);
  assert.equal(byId.get('case-a:c1').status, 'divergence');
  assert.equal(byId.get('case-a:c2').divergence, false);
  assert.equal(byId.get('case-a:c2').bothPass, true);
  assert.equal(byId.get('case-a:c3').divergence, false, 'Chrome 也 fail 的项不算 confirmed divergence');
  assert.equal(byId.get('case-a:c3').bothFail, true);
  assert.equal(byId.get('case-a:c4').divergence, true);
  assert.equal(byId.get('case-a:c4').missingInTypo, false);
  assert.equal(byId.get('case-a:c4').status, 'divergence');
  assert.equal(byId.get('case-a:ext1').divergence, true, 'externalChecks 也按同一公式评估');
  assert.equal(byId.get('case-a:c5').status, 'missing-in-typo');
  assert.equal(byId.get('case-a:c5').divergence, false, 'typo 侧缺失只是未测，不得计为已确认分歧（与 run-live classifyCheck 口径一致）');
  assert.equal(byId.get('case-a:c6').status, 'missing-in-chrome');
  assert.equal(byId.get('case-a:c6').divergence, false, 'chrome 侧缺失同样不得计为已确认分歧');

  assert.equal(cmp.summary.divergenceCount, 4, '仅两侧都实测存在且 Chrome 过、typo 败才计数；c5/c6 缺失不计');
  assert.equal(cmp.summary.missingCount, 2);
  assert.equal(cmp.summary.missingInTypoCount, 1);
  assert.equal(cmp.summary.missingInChromeCount, 1);
  assert.equal(cmp.summary.invalidChromeFailCount, 1, '仅统计 chrome 存在且 fail 的 check（typo-only 的 c6 与缺失项不重复计入）');
  assert.deepEqual(cmp.summary.chromeExpectedPassViolations, ['case-a:c3']);

  const arrayInput = computeDivergences([{ caseId: 'x', checks: [{ id: 'k', pass: true }] }], [{ caseId: 'x', checks: [{ id: 'k', pass: false }] }]);
  assert.equal(arrayInput.summary.divergenceCount, 1);
});

test('computeDivergences 与 run-live classifyCheck 缺失口径一致：缺失只算未测、永不算确认分歧', () => {
  const mk = (pass) => ({ id: 'k', claim: 'k', expected: 1, actual: pass ? 1 : 0, pass });
  const scenarios = [
    ['chrome-pass/typo-fail', mk(true), mk(false)],
    ['chrome-pass/typo-pass', mk(true), mk(true)],
    ['chrome-fail/typo-fail', mk(false), mk(false)],
    ['chrome-fail/typo-pass', mk(false), mk(true)],
    ['chrome-pass/typo-missing', mk(true), null],
    ['chrome-missing/typo-pass', null, mk(true)],
    ['chrome-missing/typo-fail', null, mk(false)],
  ];
  for (const [name, c, t] of scenarios) {
    const offline = computeDivergences(
      { cases: [{ caseId: 's', checks: c ? [c] : [] }] },
      { cases: [{ caseId: 's', checks: t ? [t] : [] }] },
    );
    const row = offline.comparisons.find((r) => r.id === 'k');
    const live = classifyCheck(c, t);
    assert.equal(row.divergence, live.divergenceConfirmed, `${name}：离线 divergence 必须与 run-live divergenceConfirmed 一致`);
    if (!c || !t) assert.equal(row.divergence, false, `${name}：单侧缺失不得确认分歧`);
  }
});

test('renderMarkdownReport 输出每案对比表与 divergence 列', () => {
  const cmpInputChrome = { cases: [{ caseId: CASE_IDS[0], checks: [{ id: 'd1', claim: 'delete works | ok', expected: null, actual: null, pass: true }] }] };
  const cmpInputTypo = { cases: [{ caseId: CASE_IDS[0], checks: [{ id: 'd1', claim: 'delete works | ok', expected: null, actual: '1', pass: false }] }] };
  const report = { mode: 'both', generatedAt: '2026-12-24T00:00:00.000Z', chrome: cmpInputChrome, typo: cmpInputTypo };
  const md = renderMarkdownReport(report);
  assert.ok(md.includes('# Baseline divergences report'));
  assert.ok(md.includes(CASE_IDS[0]));
  assert.ok(md.includes('| check id | origin | claim | chromePass | typoPass | divergence |'));
  assert.ok(md.includes('| true | false | **true** | divergence |'));
  assert.ok(!md.includes('claim | delete works | ok'), '竖线需转义');
});

test('resolveStaticRequest 映射挂载目录并拒绝目录穿越', () => {
  const mounts = [
    { prefix: '/__cases__', root: DEFAULT_CASES_ROOT },
    { prefix: '/__typora__', root: path.join(DEFAULT_REPO_ROOT, 'typora-wt-audit') },
  ];
  const ok = resolveStaticRequest('/__cases__/01-dataset-delete-property/index.html', mounts);
  assert.ok(ok && ok.filePath.endsWith(path.join('01-dataset-delete-property', 'index.html')));
  const dirIndex = resolveStaticRequest('/__cases__/02-filter-drop-shadow/', mounts);
  assert.ok(dirIndex && dirIndex.filePath.endsWith('index.html'));
  assert.equal(resolveStaticRequest('/__cases__/../../package.json', mounts), null);
  assert.equal(resolveStaticRequest('/__cases__/%2e%2e%2f%2e%2e%2fpackage.json', mounts), null);
  assert.equal(resolveStaticRequest('/outside/anything.html', mounts), null);
});

test('png-probe 编解码往返与 ROI 采样正确（纯 Node zlib）', () => {
  for (const filterType of [0, 1, 2, 3, 4]) {
    const buf = makePngRgba(8, 6, (x, y) => {
      if (x >= 4 && y >= 2) return [20, 30, 40, 255];
      return [255, 255, 255, 255];
    }, filterType);
    const decoded = decodePng(buf);
    assert.equal(decoded.width, 8);
    assert.equal(decoded.height, 6);
    assert.equal(decoded.pixels.length, 8 * 6 * 4);
    for (let y = 0; y < 6; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const idx = (y * 8 + x) * 4;
        const expectedR = x >= 4 && y >= 2 ? 20 : 255;
        assert.equal(decoded.pixels[idx], expectedR, `filterType=${filterType} 像素 (${x},${y})`);
      }
    }
    const stat = samplePngRegion(decoded, { x: 4, y: 2, width: 4, height: 4 });
    assert.equal(stat.pixelCount, 16);
    assert.equal(stat.darkPixelCount, 16);
    assert.deepEqual(stat.meanRgb, [20, 30, 40]);
    const whiteStat = samplePngRegion(decoded, { x: 0, y: 0, width: 4, height: 2 });
    assert.equal(whiteStat.darkPixelCount, 0);
    assert.equal(whiteStat.nonWhitePixelCount, 0);
  }
});

test('run-divergence-cases.mjs 直接 import 不执行浏览器主流程（CLI 守卫有效）', () => {
  const script = path.join(auditRoot, 'tools', 'repro', 'run-divergence-cases.mjs');
  const url = pathToFileURL(script).href;
  const probe = [
    `import(${JSON.stringify(url)}).then((m) => {`,
    '  const out = m.computeDivergences([], []);',
    '  process.stdout.write(JSON.stringify({ imported: true, divergenceCount: out.summary.divergenceCount }));',
    '}).catch((e) => { process.stderr.write(String(e)); process.exit(1); });',
  ].join('\n');
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 0, `子进程 import 失败: ${r.stderr}`);
  const parsed = JSON.parse(r.stdout.trim());
  assert.equal(parsed.imported, true);
  assert.equal(parsed.divergenceCount, 0);
});

test('外部只读基线核对（存在 typora-wt-audit 时校验关键行号锚点，不存在则 skip）', (t) => {
  let mainRoot = DEFAULT_REPO_ROOT;
  try {
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', timeout: 5000 });
    if (r.status === 0 && r.stdout.trim()) mainRoot = path.dirname(path.resolve(r.stdout.trim()));
  } catch { /* ignore */ }
  const candidates = [process.env.AUDIT_TYPORA_ROOT, path.join(mainRoot, 'typora-wt-audit'), path.join(DEFAULT_REPO_ROOT, 'typora-wt-audit')].filter(Boolean);
  const root = candidates.find((dir) => fs.existsSync(path.join(dir, 'compat', 'src', 'ui', 'tree.js')));
  if (!root) {
    t.skip('typora-wt-audit 基线目录不存在，跳过只读行号核对');
    return;
  }
  const tree = fs.readFileSync(path.join(root, 'compat', 'src', 'ui', 'tree.js'), 'utf8');
  const scene = fs.readFileSync(path.join(root, 'src', 'page', 'scene.js'), 'utf8');
  const boot = fs.readFileSync(path.join(root, 'src', 'page', 'boot.js'), 'utf8');
  const rustBackend = fs.readFileSync(path.join(root, 'src', 'layout', 'rust-backend.js'), 'utf8');

  const datasetIdx = tree.indexOf('  get dataset() {');
  assert.ok(datasetIdx > 0, '基线 tree.js 有 dataset getter');
  const datasetBlock = tree.slice(datasetIdx, datasetIdx + 1200);
  assert.ok(!datasetBlock.includes('deleteProperty'), '基线 dataset Proxy 确无 deleteProperty trap');

  const shadowIdx = scene.indexOf('shadow.match(/-?\\d+');
  assert.ok(shadowIdx > 0, '基线 scene.js buildRun 用数字正则抽 boxShadow margin');

  assert.ok(boot.includes('let v2TemplateWarmController = null;'), '基线 boot.js 有恒 null 的 v2TemplateWarmController');
  const styleKeysIdx = rustBackend.indexOf('const STYLE_KEYS = [');
  const styleKeysBlock = rustBackend.slice(styleKeysIdx, rustBackend.indexOf('];', styleKeysIdx));
  assert.ok(!styleKeysBlock.includes("'wordSpacing'"), '基线 STYLE_KEYS 确实不含 wordSpacing');
  assert.ok(!styleKeysBlock.includes("'fontStretch'"), '基线 STYLE_KEYS 确实不含 fontStretch');

  void os;
});

test('validateOutDir 用 realpath 解析已有 junction/symlink 防止指向仓库外', () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'm29-out-repo-'));
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'm29-out-outside-'));
  const outsideDir = path.join(outsideRoot, 'target');
  fs.mkdirSync(outsideDir, { recursive: true });
  const linkInTmpRepo = path.join(tmpBase, 'repo-junction');
  const opts = { repoRoot: tmpBase, casesRoot: path.join(tmpBase, 'cases'), typoraRoot: path.join(tmpBase, 'typora') };
  const links = [];
  try {
    fs.symlinkSync(outsideDir, linkInTmpRepo, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(linkInTmpRepo);
    assert.throws(
      () => validateOutDir(linkInTmpRepo, opts),
      (err) => err && err.code === 'ERR_INVALID_OUT_DIR',
      '指向 repoRoot 之外的 junction 即使词法路径在 repoRoot 内也必须拒绝'
    );
    const insideTarget = path.join(tmpBase, 'ok-target');
    fs.mkdirSync(insideTarget, { recursive: true });
    const okLink = path.join(tmpBase, 'ok-link');
    fs.symlinkSync(insideTarget, okLink, process.platform === 'win32' ? 'junction' : 'dir');
    links.push(okLink);
    assert.doesNotThrow(() => validateOutDir(okLink, opts));
  } finally {
    for (const l of links) {
      try { if (fs.existsSync(l)) fs.unlinkSync(l); } catch { /* ignore */ }
    }
    fs.rmSync(tmpBase, { recursive: true, force: true });
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
});

test('buildShimFixtureHtml：shim 安装与引导在原内联脚本之前按普通 <script> 顺序执行，零 eval/Function', () => {
  const caseHtml = fs.readFileSync(path.join(DEFAULT_CASES_ROOT, '03-attribute-value-dedup', 'index.html'), 'utf8');
  const fakeBundle = 'globalThis.__shimBundleLoaded = true; globalThis.__installAuditShim = function(){ return true; };';
  const patched = buildShimFixtureHtml(caseHtml, fakeBundle);

  assert.ok(patched.includes('globalThis.__shimBundleLoaded = true'));
  const bundlePos = patched.indexOf('__shimBundleLoaded = true');
  const bootstrapPos = patched.indexOf('globalThis.__installAuditShim({ cssText:');
  const fixtureMarker = patched.indexOf('03-attribute-value-dedup');
  const fixtureScriptMarker = patched.indexOf("var CASE_ID = '03-attribute-value-dedup'");
  assert.ok(bundlePos >= 0 && bootstrapPos > bundlePos, 'shim bundle 先执行，再执行 installAuditShim');
  assert.ok(fixtureScriptMarker > bootstrapPos, '原夹具脚本在 shim 全局安装之后才执行');
  assert.ok(fixtureMarker > 0);

  const scriptTags = [...patched.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  assert.equal(scriptTags.length, 3, 'shim bundle、bootstrap 与原脚本各自在 3 个独立普通 <script> 标签内按序执行');
  for (const sm of scriptTags) {
    assert.doesNotThrow(() => new (vm.Script)(sm[1]));
    assert.ok(!/\beval\s*\(/.test(sm[1]) && !/new\s+Function\b/.test(sm[1]));
  }
  assert.ok(extractInlineStyles(caseHtml).join('\n').includes('.pl-ammo.empty'));
  const bootstrapCode = buildShimBootstrapCall(caseHtml);
  assert.ok(bootstrapCode.startsWith('globalThis.__installAuditShim({ cssText: '));
  assert.ok(JSON.parse(bootstrapCode.match(/cssText: (".*") \}\);$/s)[1]).includes('rgb(220, 38, 38)'));
});

test('buildShimEntrySource：水合宿主 body 子树、传入编译后的 rules、跳过 script/style/src 并注册布局 host', () => {
  const typoraRoot = process.env.AUDIT_TYPORA_ROOT || path.resolve(auditRoot, '..', 'typora-wt-audit');
  const src = buildShimEntrySource(typoraRoot);
  assert.ok(src.includes('importHostNode'));
  assert.ok(src.includes('hostDoc.body.childNodes'), '从宿主真实 document.body 导入初始节点');
  assert.ok(src.includes('new UINode(tag)'));
  assert.ok(!src.includes('root.innerHTML = hostHtml'), '不直接赋 innerHTML 避免 src 重复加载');
  assert.ok(src.includes('SKIP_TAGS.has(tag)') && src.includes('"script"') && src.includes('"style"'));
  assert.ok(src.includes('compileCSS(fixtureCss'), '使用 compat compileCSS 编译内联 <style>');
  assert.ok(src.includes('rules: compiled.rules'), 'installDomShim options.rules 传入编译规则');
  assert.ok(src.includes('installDomShim(platform, root,'));
  assert.ok(src.includes('installGlobals: true'));
  assert.ok(src.includes('setLayoutHost(') && src.includes('compatLayout(root, viewport)'));
  const scriptBody = src.split('\n').filter((line) => !line.trim().startsWith('import ')).join('\n');
  assert.doesNotThrow(() => new vm.Script(scriptBody));
});

test('buildCdpTouchSequence 符合 CDP 协议：touchEnd 恒为空 touchPoints，touchStart/touchMove 非空', () => {
  const seq = buildCdpTouchSequence(300, 500);
  assert.deepEqual(seq.map((s) => s.type), ['touchStart', 'touchStart', 'touchMove', 'touchEnd']);
  assert.equal(seq[0].touchPoints.length, 1);
  assert.equal(seq[1].touchPoints.length, 2);
  assert.equal(seq[1].touchPoints[0].id, seq[0].touchPoints[0].id, '第二指按下时保留第一指 active point');
  assert.notEqual(seq[1].touchPoints[1].id, seq[1].touchPoints[0].id, '两指 id 不同');
  assert.ok(seq[2].touchPoints.length >= 1, 'touchMove 必须包含至少一个 touch point');
  assert.deepEqual(seq[3].touchPoints, [], 'TouchEnd 不能包含任何 touch point');
  for (const step of seq) {
    if (step.type === 'touchEnd' || step.type === 'touchCancel') assert.equal(step.touchPoints.length, 0);
    else assert.ok(step.touchPoints.length >= 1);
  }
  const runnerSrc = fs.readFileSync(path.join(auditRoot, 'tools', 'repro', 'run-divergence-cases.mjs'), 'utf8');
  assert.ok(!/type:\s*'touchEnd',\s*touchPoints:\s*\[\s*\{/.test(runnerSrc), 'runner 源码中不再出现带非空 touchPoints 的 touchEnd');
});

test('runner mode 策略静态契约：audit-shim 与 build-game 均开启原生 Chrome 基线臂', () => {
  const src = fs.readFileSync(path.join(auditRoot, 'tools', 'repro', 'run-divergence-cases.mjs'), 'utf8');
  assert.ok(/const runChrome = mode === 'both' \|\| mode === 'chrome-only' \|\| mode === 'audit-shim' \|\| mode === 'build-game';/.test(src));
  assert.ok(!src.includes('typo-only') && !src.includes('shim-only'), '已移除无 Chrome 基线的 shim-only/typo-only 陷阱模式');
});

test('P1 round-2 回归：buildShimEntrySource 用无 scheme 绝对路径且 esbuild 内存打包成功（不启浏览器）', async (t) => {
  const { createRequire } = await import('node:module');
  const candidates = [
    process.env.AUDIT_TYPORA_ROOT,
    path.resolve(auditRoot, '..', 'typora-wt-audit'),
    path.resolve(auditRoot, '..', '..', 'typora-wt-audit'),
  ].filter(Boolean);
  const typoraRoot = candidates.find((dir) => fs.existsSync(path.join(dir, 'package.json')));
  const rootForResolve = typoraRoot || path.resolve(auditRoot, '..', 'typora-wt-audit');
  let esbuild = null;
  try {
    esbuild = createRequire(path.join(rootForResolve, 'package.json'))('esbuild');
  } catch { /* esbuild not installed */ }
  if (!esbuild) {
    t.skip('esbuild 未安装（AUDIT_TYPORA_ROOT 或 ../typora-wt-audit/node_modules 均不可用），跳过内存打包测试');
    return;
  }
  assert.ok(typoraRoot, '定位到 typoraRoot 目录');
  const src = buildShimEntrySource(typoraRoot);
  assert.ok(!src.includes("import { installDomShim } from \"file://"), 'import specifier 不再带 file:// scheme');
  assert.ok(src.includes(JSON.stringify(typographyAbsPath(typoraRoot, 'compat/src/dom/shim.js'))), 'import 使用正斜杠文件系统绝对路径');
  assert.doesNotThrow(() => {
    const s = src.split('\n').filter((l) => !l.trim().startsWith('import ')).join('\n');
    new vm.Script(s);
  });

  const result = await bundleShimWithEsbuild(typoraRoot, null);
  assert.equal(typeof result, 'string');
  assert.ok(result.length > 100000, `shim bundle 字节数应 > 100000，实际 ${result.length}`);

  const direct = await esbuild.build({
    stdin: { contents: src, resolveDir: typoraRoot, loader: 'js' },
    bundle: true,
    write: false,
    external: ['taffy-layout'],
  });
  assert.ok(direct.outputFiles && direct.outputFiles.length >= 1);
  assert.ok(direct.outputFiles[0].contents.length > 100000, `esbuild outputFiles[0].contents 字节数应 > 100000，实际 ${direct.outputFiles[0].contents.length}`);
});

function typographyAbsPath(root, rel) {
  return path.join(root, rel).split('\\').join('/');
}

test('P2 round-2 回归：shim 模式 overwriteGlobals + 夹具脚本经 shadow 参数作用域执行（getComputedStyle/ResizeObserver/Event 用 shim 版）', () => {
  const typoraRoot = process.env.AUDIT_TYPORA_ROOT || path.resolve(auditRoot, '..', 'typora-wt-audit');
  const entrySrc = buildShimEntrySource(typoraRoot);
  assert.ok(entrySrc.includes('overwriteGlobals: true'), 'installDomShim 传入 overwriteGlobals: true');
  assert.ok(entrySrc.includes('globalThis.__auditShimScope = {'), '暴露 __auditShimScope 供夹具脚本参数遮蔽');
  for (const key of ['window: dom.window', 'document: dom.document', 'getComputedStyle: dom.getComputedStyle', 'ResizeObserver: dom.globals.ResizeObserver', 'Event: dom.globals.Event', 'MouseEvent: dom.globals.MouseEvent', 'CustomEvent: dom.globals.CustomEvent']) {
    assert.ok(entrySrc.includes(key), `__auditShimScope 含 ${key}`);
  }

  const wrapper = buildShimScriptWrapper('window.__probe = typeof getComputedStyle;');
  assert.ok(wrapper.includes('globalThis.__auditShimScope'), 'wrapper 优先从 __auditShimScope 取值');
  for (const param of ['window', 'document', 'getComputedStyle', 'ResizeObserver', 'Event', 'MouseEvent', 'CustomEvent']) {
    assert.ok(wrapper.includes(param), `shadow 参数列表含 ${param}`);
    assert.ok(wrapper.includes(`__scope.${param}`), `调用参数传 __scope.${param}`);
  }
  assert.doesNotThrow(() => new vm.Script(wrapper));

  const caseHtml = fs.readFileSync(path.join(DEFAULT_CASES_ROOT, '03-attribute-value-dedup', 'index.html'), 'utf8');
  const patched = buildShimFixtureHtml(caseHtml, 'globalThis.__installAuditShim = function(){ globalThis.__auditShimScope = { window: globalThis, document: globalThis.document }; return globalThis.__auditShimScope; };');
  assert.ok(patched.includes('__scope.getComputedStyle'), 'buildShimFixtureHtml 注入的夹具脚本使用 shadow 作用域参数');
  const scriptTags = [...patched.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  assert.equal(scriptTags.length, 3, 'shim bundle、bootstrap、原脚本（wrapper 内）仍是 3 个普通 <script> 按序执行');
  for (const sm of scriptTags) {
    assert.ok(!/\beval\s*\(/.test(sm[1]) && !/\bnew\s+Function\b/.test(sm[1]), 'wrapper 内零 eval 零 new Function');
    assert.doesNotThrow(() => new vm.Script(sm[1]));
  }

  const bundleCallIdx = patched.indexOf('globalThis.__installAuditShim = function()');
  const installCallIdx = patched.indexOf('globalThis.__installAuditShim({ cssText:');
  const fixtureCallIdx = patched.indexOf('var CASE_ID = \'03-attribute-value-dedup\'');
  assert.ok(bundleCallIdx >= 0 && installCallIdx > bundleCallIdx && fixtureCallIdx > installCallIdx, '执行顺序为 bundle -> installAuditShim -> 夹具脚本');

  const sentinelGCS = function sentinelGetComputedStyle() { return 'shim-style'; };
  const sentinelRO = function SentinelResizeObserver() {};
  const ctx = {
    document: { id: 'shim-doc' },
    hostWindow: { id: 'host-win' },
    getComputedStyle: () => 'native-style',
    ResizeObserver: function HostRO() {},
    setTimeout,
    clearTimeout,
  };
  ctx.globalThis = ctx;
  ctx.window = ctx.hostWindow;
  vm.createContext(ctx);
  vm.runInContext('globalThis.__auditShimScope = { window: { id: "shim-win" }, document, getComputedStyle: sentinelGcs, ResizeObserver: sentinelRo, Event: function ShimEvent(){}, MouseEvent: function ShimMouse(){}, CustomEvent: function ShimCustom(){}, PointerEvent: function ShimPointer(){}, requestAnimationFrame: function(){}, cancelAnimationFrame: function(){} };', Object.assign(ctx, { sentinelGcs: sentinelGCS, sentinelRo: sentinelRO }));
  vm.runInContext(buildShimScriptWrapper('globalThis.__probeResult = { gcsType: typeof getComputedStyle, isShimGcs: getComputedStyle === __scope.getComputedStyle, isShimRO: ResizeObserver === __scope.ResizeObserver, winId: window.id, docId: document.id };'), ctx);
  assert.deepEqual({ ...ctx.__probeResult }, { gcsType: 'function', isShimGcs: true, isShimRO: true, winId: 'shim-win', docId: 'shim-doc' }, 'shadow 作用域内裸 getComputedStyle/ResizeObserver/window/document 绑定到 shim 版本而非宿主全局');
});
