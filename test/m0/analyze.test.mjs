import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

import { AUDIT_DIR } from '../../tools/m0/paths.mjs';
import {
  runAnalysis,
  writeReports,
  buildMarkdownReport,
  parseArgs,
  verdictForCoverage,
  localDateStamp,
  analyzeGameInternal,
} from '../../tools/m0/analyze.mjs';

const TOOLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'tools', 'm0');
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ANALYZE_CLI = path.join(TOOLS_DIR, 'analyze.mjs');

function writeFileEnsured(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function makeTempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  assert.ok(!path.resolve(dir).startsWith(path.resolve(AUDIT_DIR)), '临时目录必须在系统 tmp 下，绝不在仓库 audit 内');
  return dir;
}

function makeFakeGame(gamesRoot, id, opts = {}) {
  const dir = path.join(gamesRoot, id);
  const htmlName = opts.htmlName || 'game.html';
  writeFileEnsured(path.join(dir, 'lowpoly.json'), JSON.stringify({ id, entry: htmlName, typora: true }));
  writeFileEnsured(path.join(dir, 'package.json'), JSON.stringify({
    name: id,
    type: 'module',
    scripts: { build: opts.build || `esbuild src/main.ts --bundle --format=esm --outfile=${opts.outfile || 'demo/game.js'}` },
  }));
  writeFileEnsured(path.join(dir, htmlName), opts.html || [
    '<!doctype html><html><head><link rel="stylesheet" href="ui/game.css"></head><body>',
    '<div id="app"></div>',
    '<script type="module" src="game.js"></script>',
    '</body></html>',
  ].join('\n'));
  writeFileEnsured(path.join(dir, 'ui', 'game.css'), opts.css || [
    '.card { color: var(--ink); }',
    '.card::before { content: ""; }',
    '.card:nth-child(2) { opacity: .8; }',
    'body.dark .card { filter: brightness(.9); }',
  ].join('\n'));
  writeFileEnsured(path.join(dir, 'src', 'main.ts'), opts.source || [
    'const ITEMS = [{ name: "a" }, { name: "b" }, { name: "c" }];',
    'export function mount(box: HTMLElement, items: string[]) {',
    '  box.innerHTML = "";',
    '  for (const it of ITEMS) {',
    '    box.innerHTML = `<div class="card" title="${it.name}"><span>${it.name}</span></div>`;',
    '  }',
    '  const s = `<ul>${items.map(x => `<li>${x}</li>`).join("")}</ul>`;',
    '  box.innerHTML = s;',
    '}',
  ].join('\n'));

  writeFileEnsured(path.join(dir, opts.outfile || 'demo/game.js'), 'box.innerHTML = "<div class=\\"bundle-decoy\\"></div>";');
  writeFileEnsured(path.join(dir, 'node_modules', 'dep', 'index.js'), 'x.innerHTML = "<span>decoy</span>";');
  writeFileEnsured(path.join(dir, 'site', 'game.js'), 'x.innerHTML = "<p>decoy</p>";');
  writeFileEnsured(path.join(dir, 'dist', 'game.js'), 'x.innerHTML = "<b>decoy</b>";');
  return dir;
}

test('parseArgs 默认值与 --top/--games/--games-root/--out 参数解析', () => {
  const def = parseArgs([]);
  assert.deepEqual(def.games, ['clash-royale', 'boxhead', 'brick-breaker', 'sheep-sheep']);
  assert.deepEqual(def.topCutoffs, [10, 20, 50]);
  assert.equal(def.topListSize, 30);
  assert.equal(def.out, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../reports/m0a'));

  const custom = parseArgs(['--games', 'a,b', '--games-root=/tmp/gr', '--out', '/tmp/out', '--top', '5,15']);
  assert.deepEqual(custom.games, ['a', 'b']);
  assert.equal(custom.gamesRoot, '/tmp/gr');
  assert.deepEqual(custom.topCutoffs, [5, 10, 15, 20, 50]);
  assert.equal(custom.out, path.resolve('/tmp/out'));
});

test('统一门阈值边界：>=60% 支持组件 IR，<50% 建议收缩，50–60% 灰区', () => {
  assert.equal(verdictForCoverage(0.6).verdict, '静态支持继续组件 IR（待 M0b 运行时验证）');
  assert.equal(verdictForCoverage(0.75).code, 'continue-component-ir');
  assert.equal(verdictForCoverage(0.599999).verdict, '灰区需权衡');
  assert.equal(verdictForCoverage(0.5).verdict, '灰区需权衡');
  assert.equal(verdictForCoverage(0.499999).verdict, '建议收缩为 reconcile+实例合批轻量路线');
  assert.equal(verdictForCoverage(0.2).code, 'shrink-to-reconcile-batching');
});

test('对抗：非法覆盖率与非法日期诚实拒绝（不静默给出灰区/支持结论）', () => {
  for (const bad of [NaN, Infinity, -Infinity, -1, 1.0001, '0.6', null, undefined]) {
    assert.throws(() => verdictForCoverage(bad), RangeError, `coverage=${String(bad)} 应抛 RangeError`);
  }
  assert.throws(() => verdictForCoverage(Number.NaN), /coverage must be a finite number/);
  assert.throws(() => localDateStamp(new Date('bogus')), TypeError);
  assert.throws(() => localDateStamp('2026-01-01'), TypeError);
  assert.equal(localDateStamp(new Date(2026, 0, 5)), '2026-01-05');
});

test('对抗：parseArgs 空值/坏格式/重复 id 诚实拒绝，重复 --games 去重', () => {
  assert.throws(() => parseArgs(['--out=']), /--out must be a non-empty/);
  assert.throws(() => parseArgs(['--games-root=']), /--games-root must be a non-empty/);
  assert.throws(() => parseArgs(['--generated-at', '2026/01/01']), /Invalid --generated-at/);
  assert.throws(() => parseArgs(['--top', '10,bogus']), /Invalid --top/);
  assert.throws(() => parseArgs(['--top', '99999999999999999999']), /Invalid --top/);
  assert.throws(() => parseArgs(['--games', '../escape']), /Invalid game id/);
  assert.deepEqual(parseArgs(['--games', 'alpha,alpha,beta']).games, ['alpha', 'beta']);
});

test('对抗：runAnalysis 重复游戏 id 只计一次（合并池不重复加权）', () => {
  const tmp = makeTempDir('m0a-dup-');
  try {
    const gamesRoot = path.join(tmp, 'games');
    makeFakeGame(gamesRoot, 'alpha', { entry: 'game.html', htmlName: 'game.html' });
    const r = runAnalysis({ games: ['alpha', 'alpha'], gamesRoot, generatedAt: '2026-12-24' });
    assert.deepEqual(r.gamesRequested, ['alpha']);
    assert.equal(r.games.length, 1);
    assert.throws(() => runAnalysis({ games: ['../escape'], gamesRoot, generatedAt: '2026-12-24' }), /Invalid game id/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('假游戏目录端到端：候选过滤、innerHTML 账目恒等、两次分析与 CLI 字节一致、报告内容完整', () => {
  const tmp = makeTempDir('m0a-e2e-');
  try {
    const gamesRoot = path.join(tmp, 'games');
    makeFakeGame(gamesRoot, 'alpha', { entry: 'game.html', htmlName: 'game.html' });
    makeFakeGame(gamesRoot, 'beta', {
      entry: 'index.html',
      htmlName: 'index.html',
      build: 'esbuild src/main.ts --bundle --format=esm --outfile=dist/game.js',
      outfile: 'dist/game.js',
    });
    // beta 的 lowpoly entry 指向 index.html，script src="game.js" 经 basename 映射到 dist/game.js
    const bLowpoly = path.join(gamesRoot, 'beta', 'lowpoly.json');
    fs.writeFileSync(bLowpoly, JSON.stringify({ id: 'beta', entry: 'index.html' }), 'utf8');

    const r1 = runAnalysis({ games: ['alpha', 'beta'], gamesRoot, generatedAt: '2026-12-24' });
    const r2 = runAnalysis({ games: ['alpha', 'beta'], gamesRoot, generatedAt: '2026-12-24' });
    assert.equal(JSON.stringify(r1), JSON.stringify(r2), '同一参数两次分析对象序列化完全一致');
    assert.equal(r1.generatedAt, '2026-12-24');

    const out1 = path.join(tmp, 'out1');
    const out2 = path.join(tmp, 'out2');
    const w1 = writeReports(r1, out1);
    writeReports(r2, out2);
    assert.ok(fs.readFileSync(w1.jsonPath).equals(fs.readFileSync(path.join(out2, 'm0a-results.json'))), 'JSON 两次写入字节一致');
    assert.ok(fs.readFileSync(w1.mdPath).equals(fs.readFileSync(path.join(out2, 'M0A-REPORT.md'))), 'MD 两次写入字节一致');

    for (const g of r1.games) {
      assert.equal(g.gitCommit, null, '非 git 临时游戏目录 gitCommit 为 null');
      assert.equal(g.primaryBuildEntry, 'src/main.ts');
      assert.ok(!g.candidateFiles.some((f) => f.startsWith('demo/') || f.startsWith('node_modules/') || f.startsWith('site/') || f.startsWith('dist/')), '排除打包/产物/依赖目录');

      const s = g.innerHtmlStats;
      assert.equal(s.innerHtmlAssignmentCount, s.innerHtmlEmptyClearCount + s.innerHtmlExtractedCount + s.innerHtmlNonLiteralCount, `${g.id} innerHTML 账目恒等`);
      assert.ok(s.innerHtmlAssignmentCount < 10, `decoy bundle 中的 innerHTML 未被计入（实际 ${s.innerHtmlAssignmentCount}）`);
      assert.ok(g.innerHtmlStats.nonLiteralSites.every((x) => !x.file.startsWith('demo/')));

      assert.ok(g.coverageByKey.templateSourceId && g.coverageByKey.componentShapeKey && g.coverageByKey.tagShapeKey);
      assert.equal(typeof g.coverageByKey.templateSourceId.estimated.coverage['10'], 'number');
      assert.equal(typeof g.coverageByKey.templateSourceId.lowerBound.coverage['50'], 'number');
      assert.ok(g.topTemplates.length > 0 && g.topTemplates.length <= 30);
      for (const t of g.topTemplates) {
        assert.match(t.templateSourceId, /^[^:]+:\d+:\d+$/);
        assert.deepEqual(Object.keys(t.slotCounts).sort(), ['AttrSlot', 'ClassSlot', 'FragmentSlot', 'StyleSlot', 'TextSlot']);
        assert.equal(typeof t.externalDepsCount, 'number');
        assert.equal(typeof t.pseudoElementCount, 'number');
        assert.equal(typeof t.loopBoundSource, 'string');
        assert.equal(t.estimatedNodes, t.skeletonElementCount * t.estimatedInstances);
        assert.equal(t.weightTag, '【估算】');
      }
      assert.equal(g.m0aConclusion.verdict, '静态支持继续组件 IR（待 M0b 运行时验证）');
      assert.ok(g.m0aConclusion.componentShapeKeyComparison);
      assert.ok(g.componentShapes.length > 0);
      assert.ok(g.componentShapes[0].slots && typeof g.componentShapes[0].slots.TextSlot === 'number');
    }

    const md = fs.readFileSync(w1.mdPath, 'utf8');
    for (const needle of ['源码入口', 'commit', 'innerHTML 赋值点', 'Top-10', 'Top 源码模板 ID 清单', '【估算】', '统一门', 'componentShapeKey', '伪元素', 'MutationObserver', '非字面量', '方法局限', '2026-12-24']) {
      assert.ok(md.includes(needle), `报告包含关键章节/关键词：${needle}`);
    }
    assert.equal(buildMarkdownReport(r1), buildMarkdownReport(r2));

    const cliOutA = path.join(tmp, 'cli-a');
    const cliOutB = path.join(tmp, 'cli-b');
    for (const outDir of [cliOutA, cliOutB]) {
      execFileSync(process.execPath, [
        ANALYZE_CLI,
        '--games', 'alpha,beta',
        '--games-root', gamesRoot,
        '--out', outDir,
        '--top', '10,20,50',
        '--generated-at', '2026-12-24',
      ], { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    }
    assert.ok(fs.readFileSync(path.join(cliOutA, 'm0a-results.json')).equals(fs.readFileSync(path.join(cliOutB, 'm0a-results.json'))), 'CLI 两次产出 JSON 字节一致');
    assert.ok(fs.readFileSync(path.join(cliOutA, 'M0A-REPORT.md')).equals(fs.readFileSync(path.join(cliOutB, 'M0A-REPORT.md'))), 'CLI 两次产出 MD 字节一致');
    const cliJson = JSON.parse(fs.readFileSync(path.join(cliOutA, 'm0a-results.json'), 'utf8'));
    assert.deepEqual(cliJson.gamesRequested, ['alpha', 'beta']);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
    assert.equal(fs.existsSync(tmp), false, '测试结束临时目录已清理');
  }
});

test('统一门在组数充足时真实走 <50%、50–60%、>=60% 三个分支', () => {
  const tmp = makeTempDir('m0a-gate-');
  try {
    const cases = [
      { id: 'g-continue', n: 80, expectedCode: 'continue-component-ir' },
      { id: 'g-gray', n: 90, expectedCode: 'gray-zone' },
      { id: 'g-shrink', n: 200, expectedCode: 'shrink-to-reconcile-batching' },
    ];
    for (const c of cases) {
      const gdir = path.join(tmp, c.id);
      const lines = [];
      for (let i = 0; i < c.n; i++) lines.push(`box.innerHTML = \`<div class="item item-${i}">第 ${i} 项</div>\`;`);
      writeFileEnsured(path.join(gdir, 'lowpoly.json'), JSON.stringify({ id: c.id, entry: 'game.html' }));
      writeFileEnsured(path.join(gdir, 'package.json'), JSON.stringify({ scripts: { build: 'esbuild src/main.ts --outfile=dist/game.js' } }));
      writeFileEnsured(path.join(gdir, 'game.html'), '<script src="game.js"></script>');
      writeFileEnsured(path.join(gdir, 'src', 'main.ts'), lines.join('\n'));
      writeFileEnsured(path.join(gdir, 'styles.css'), '.item { color: red; }');

      const { publicResult } = analyzeGameInternal({ gameId: c.id, gameDir: gdir });
      assert.equal(publicResult.m0aConclusion.saturation.templateSourceIdTop50Saturated, false);
      assert.equal(publicResult.m0aConclusion.verdictCode, c.expectedCode, `${c.id} Top-50 期望 ${c.expectedCode}，实际 ${publicResult.m0aConclusion.mostConservativeTop50TemplateSourceId}`);
      assert.equal(publicResult.m0aConclusion.mostConservativeTop50TemplateSourceId, 50 / c.n);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('源码卫生：tools/m0 与 test/m0 全部为 .mjs 且不含禁用的动态代码执行调用', () => {
  const evalNeedle = ['ev', 'al('].join('');
  const fnNeedle = ['new ', 'Function'].join('');
  const files = [];
  for (const dir of [TOOLS_DIR, TEST_DIR]) {
    for (const name of fs.readdirSync(dir).slice().sort()) {
      const p = path.join(dir, name);
      if (!fs.statSync(p).isFile()) continue;
      files.push(p);
      assert.ok(name.endsWith('.mjs'), `所有源码与测试文件均为 .mjs：${name}`);
      const text = fs.readFileSync(p, 'utf8');
      assert.ok(!text.includes(evalNeedle), `${name} 不得包含 ${evalNeedle}`);
      assert.ok(!text.includes(fnNeedle), `${name} 不得包含 ${fnNeedle}`);
    }
  }
  assert.ok(files.length >= 10, '覆盖全部工具与测试文件');
});
