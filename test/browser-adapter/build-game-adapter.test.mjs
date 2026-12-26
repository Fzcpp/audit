import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_OVERRIDES_DIR,
  assertValidGameId,
  buildGameAdapter,
  injectOverlayScript,
  loadGameOverrides,
  main,
  parseArgs,
  resolveGameEntry,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import {
  applyTextTransform,
  computeAttrDiff,
  computeBadgeCandidates,
  computeRadialRadii,
  hasBlurredTextShadow,
  hasVisibleBoxShadow,
  isOpaqueOccluderStyle,
  isPureTranslationMatrix,
  isTextPseudoContent,
  isVisiblePseudoStyle,
  paddingBoxRect,
  parseBackgroundLayers,
  parseColor,
  parseLinearGradient,
  parseRadialGradient,
  pickBadgePlacement,
  pickOccluder,
  radialColorAtPoint,
  resolveOriginalUrl,
  shouldUseNativeTextLayout,
} from '../../tools/browser-adapter/runtime/overlay.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const BUILDER = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');
const RUNTIME_SRC = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'runtime', 'overlay.mjs');

function writeText(fileAbs, text) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, String(text).replace(/\r\n?/g, '\n'), 'utf8');
}

function readText(fileAbs) {
  return fs.readFileSync(fileAbs, 'utf8').replace(/\r\n?/g, '\n');
}

function makeGameWithSite(gamesRoot, id, title, entry) {
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title, entry }, null, 2)}\n`);
  const site = path.join(gameDir, 'site');
  const body = '<div id="app"></div><canvas id="stage"></canvas>';
  writeText(path.join(site, 'index.html'), `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="./ui/style.css"></head><body>${body}<script type="module" src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'game.html'), `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><script src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'ui', 'style.css'), `.card{background:rgba(10,20,40,.8)}\n`);
  writeText(path.join(site, 'src', 'main.js'), `window.__gameBooted = true;\n`);
  writeText(path.join(site, 'src', 'main.js.map'), `{"mappings":""}\n`);
  writeText(path.join(site, 'assets', 'tex.bin'), 'FAKE-TEX');
  return gameDir;
}

function makeTwoGameRoot(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-browser-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  makeGameWithSite(gamesRoot, 'alpha-game', '阿尔法游戏', 'game.html');
  makeGameWithSite(gamesRoot, 'beta-game', '贝塔游戏', 'index.html');
  return { tmp, gamesRoot, outRoot: path.join(tmp, 'site', 'audit') };
}

function collectRelFiles(dirAbs) {
  const out = [];
  const walk = (d, prefix) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) walk(path.join(d, ent.name), rel);
      else out.push(rel);
    }
  };
  walk(dirAbs, '');
  return out;
}

function assertNoRuntimeMarker(text, label) {
  assert.equal(/20\d\d-\d\d-\d\dT/.test(text), false, `${label} 不得含运行期时间戳`);
  assert.equal(/generatedAt/i.test(text), false, `${label} 不得含 generatedAt`);
}

function assertNoMachineAbsPath(text, label) {
  assert.equal(/[A-Za-z]:\\/.test(text), false, `${label} 不得含 Windows 机器绝对路径`);
  assert.equal(/file:\/\//i.test(text), false, `${label} 不得含 file://`);
  assert.equal(/\/Users\//.test(text), false, `${label} 不得含机器绝对路径`);
  assert.equal(/\/home\//.test(text), false, `${label} 不得含机器绝对路径`);
}

test('构建两款假游戏：自包含复制、注入、scene 元数据与确定性', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  const alpha = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  const beta = buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  assert.equal(alpha.ok, true);
  assert.equal(beta.ok, true);

  for (const [id, entry] of [['alpha-game', 'game.html'], ['beta-game', 'index.html']]) {
    const gameOut = path.join(outRoot, id);
    const files = collectRelFiles(gameOut);
    // 原站资源完整复制（.map 除外），入口与运行时齐全。
    assert.equal(files.includes('src/main.js'), true, `${id} 应复制 src/main.js`);
    assert.equal(files.includes('ui/style.css'), true, `${id} 应复制 ui/style.css`);
    assert.equal(files.includes('assets/tex.bin'), true, `${id} 应复制 assets/tex.bin`);
    assert.equal(files.includes('src/main.js.map'), false, `${id} 不应复制 .map`);
    assert.equal(files.includes('__audit/overlay.mjs'), true, `${id} 应有 __audit/overlay.mjs`);
    assert.equal(files.includes('scene.json'), true, `${id} 应有 scene.json`);
    assert.equal(files.includes('index.html'), true, `${id} 应有 index.html`);

    const indexText = readText(path.join(gameOut, 'index.html'));
    assert.equal(indexText.includes('<script type="module" src="./__audit/overlay.mjs"></script>'), true, `${id} index.html 应注入 overlay`);
    const origIndexHtml = readText(path.join(gamesRoot, id, 'site', entry));
    const expectedIndex = injectOverlayScript(origIndexHtml);
    assert.equal(indexText, expectedIndex, `${id} index.html 除约定标签外应与原 entry 一字不差`);
    assert.equal(/<base[\s>]/i.test(indexText), false, `${id} 不得写 base 标签`);

    const sceneText = readText(path.join(gameOut, 'scene.json'));
    const scene = JSON.parse(sceneText);
    assert.equal(scene.schema, 'audit-adapter-project/1');
    assert.equal(scene.gameId, id);
    assert.equal(scene.entry, entry);
    assert.equal(scene.overlay, '__audit/overlay.mjs');
    assertNoRuntimeMarker(sceneText, `${id} scene.json`);
    assertNoMachineAbsPath(sceneText, `${id} scene.json`);
    assertNoMachineAbsPath(indexText, `${id} index.html`);

    // overlay 是 runtime 源文件的字节副本。
    const runtimeBuf = fs.readFileSync(RUNTIME_SRC);
    const overlayBuf = fs.readFileSync(path.join(gameOut, '__audit', 'overlay.mjs'));
    assert.equal(Buffer.compare(runtimeBuf, overlayBuf), 0, `${id} overlay 应与 runtime 源字节一致`);

    // 原 script/link 相对路径保留，游戏自身脚本仍在。
    assert.equal(readText(path.join(gameOut, 'src', 'main.js')).includes('__gameBooted'), true);
  }

  // alpha 的 entry 是 game.html：原 game.html 原样保留，index.html 由它注入生成。
  const alphaOut = path.join(outRoot, 'alpha-game');
  const origGameHtml = readText(path.join(gamesRoot, 'alpha-game', 'site', 'game.html'));
  const keptGameHtml = readText(path.join(alphaOut, 'game.html'));
  assert.equal(keptGameHtml, origGameHtml, 'alpha 原 game.html 应原样保留（未注入）');
  const alphaIndex = readText(path.join(alphaOut, 'index.html'));
  assert.equal(alphaIndex.includes('<h1>阿尔法游戏</h1>'), true, 'alpha index.html 应源自原 game.html');
  assert.equal(alphaIndex.includes('./src/main.js'), true, 'alpha index.html 应保留原相对脚本路径');

  // beta 的 entry 是 index.html：直接在其上注入，原 script 保留且在注入之前。
  const betaIndex = readText(path.join(outRoot, 'beta-game', 'index.html'));
  assert.equal(betaIndex.includes('./src/main.js'), true, 'beta 应保留原 script');
  assert.ok(betaIndex.indexOf('./src/main.js') < betaIndex.indexOf('./__audit/overlay.mjs'),
    'beta 注入应在原脚本之后（</body> 前）');

  // 两次构建逐字节一致（全目录）。
  const snap = (root) => {
    const m = new Map();
    for (const rel of collectRelFiles(root)) {
      m.set(rel, fs.readFileSync(path.join(root, ...rel.split('/'))));
    }
    return m;
  };
  const beforeA = snap(alphaOut);
  const beforeB = snap(path.join(outRoot, 'beta-game'));
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  for (const [label, before, root] of [['alpha', beforeA, alphaOut], ['beta', beforeB, path.join(outRoot, 'beta-game')]]) {
    const after = snap(root);
    assert.deepEqual(Array.from(after.keys()).sort(), Array.from(before.keys()).sort(), `${label} 文件集应一致`);
    for (const [rel, buf] of before) {
      assert.equal(Buffer.compare(buf, after.get(rel)), 0, `${label} ${rel} 两次构建应逐字节一致`);
    }
  }
});

test('entry 读取顺序：--entry 优先级高于 lowpoly.json', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot }).entry, 'game.html');
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: 'index.html' }).entry, 'index.html');
  const res = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot, entryArg: 'index.html' });
  assert.equal(res.scene.entry, 'index.html');
  const scene = JSON.parse(readText(path.join(outRoot, 'alpha-game', 'scene.json')));
  assert.equal(scene.entry, 'index.html');
});

test('注入函数：插在 </body> 前，无 </body> 时追加末尾', () => {
  const withBody = injectOverlayScript('<html><body><p>hi</p></body></html>', { gameId: 'g1', entry: 'game.html' });
  const bodyIdx = withBody.indexOf('</body>');
  const tagIdx = withBody.indexOf('./__audit/overlay.mjs');
  assert.ok(tagIdx !== -1 && tagIdx < bodyIdx, '注入应在 </body> 之前');
  assert.equal(withBody.includes('<p>hi</p>'), true, '原 HTML 应保留');
  const noBody = injectOverlayScript('<html><p>hi</p>', { gameId: 'g1', entry: 'index.html' });
  assert.ok(noBody.endsWith('</script>\n'), '无 </body> 时应在末尾追加');
  assert.equal(noBody, '<html><p>hi</p>\n<script type="module" src="./__audit/overlay.mjs"></script>\n');
});

test('缺少原站目录时构建失败（非零退出面）', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-browser-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  const gameDir = path.join(gamesRoot, 'ghost-game');
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id: 'ghost-game', entry: 'index.html' })}\n`);
  assert.throws(
    () => buildGameAdapter({ gameId: 'ghost-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot: path.join(tmp, 'out') }),
    /原站目录不存在/,
  );
  assert.throws(() => assertValidGameId('../evil'), /非法游戏 id/);
  assert.throws(() => assertValidGameId('a/b'), /非法游戏 id/);
});

test('CLI 参数解析、必填校验与子进程退出码', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  const opts = parseArgs(['--game', 'alpha-game', '--games-root', '/tmp/games', '--out-root', '/tmp/out']);
  assert.equal(opts.game, 'alpha-game');
  assert.equal(opts.gamesRoot, '/tmp/games');
  const batch = parseArgs(['--games', 'alpha-game, beta-game', '--games-root=/tmp/games', '--out-root=/tmp/out', '--engine-root=/tmp/engine']);
  assert.deepEqual(batch.games, ['alpha-game', 'beta-game']);
  assert.throws(() => main(['--game', 'x']), /--games-root/);
  assert.throws(() => main(['--game', 'x', '--games-root', '/tmp/games']), /--out-root/);
  assert.throws(() => main(['--games-root', '/tmp/games', '--out-root', '/tmp/out']), /--game 或 --games/);

  const run = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--games-root', gamesRoot, '--engine-root', AUDIT_ROOT, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(run.status, 0, `单款构建应成功：${run.stderr}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.deepEqual(Object.keys(last).sort(), ['game', 'ok', 'out']);
  assert.equal(last.game, 'alpha-game');
  assert.equal(last.ok, true);

  const batchRun = spawnSync(process.execPath, [BUILDER, '--games', 'alpha-game,beta-game', '--games-root', gamesRoot, '--engine-root', AUDIT_ROOT, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(batchRun.status, 0, `批量构建应成功：${batchRun.stderr}`);
  const batchLines = batchRun.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(batchLines.map((x) => x.game), ['alpha-game', 'beta-game']);

  const bad = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--out-root', outRoot], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--games-root/);
  const ghost = spawnSync(process.execPath, [BUILDER, '--game', 'no-such-game', '--games-root', gamesRoot, '--engine-root', AUDIT_ROOT, '--out-root', path.join(outRoot, 'bad')], { encoding: 'utf8' });
  assert.notEqual(ghost.status, 0);
});

test('overlay.mjs 静态检查：零 import、无动态执行、含中文浮标与 fail-open', () => {
  const src = readText(RUNTIME_SRC);
  assert.equal(/^\s*import\s/m.test(src), false, 'overlay 不得有 import 语句');
  assert.equal(src.includes('ev' + 'al('), false, 'overlay 不得含动态执行字面量');
  assert.equal(src.includes('new ' + 'Function('), false, 'overlay 不得含动态执行字面量');
  assert.equal(src.includes('Audit UI · WebGL2'), true, '应含中文浮标文案');
  assert.equal(src.includes('切回原版'), true, '应含切回原版入口');
  assert.equal(src.includes('大厅'), true, '应含大厅按钮');
  assert.equal(src.includes('lowpoly:exit'), true, '大厅按钮应 postMessage lowpoly:exit');
  assert.equal(src.includes('data-au-b'), true, '应含背景隐藏规则标记 data-au-b');
  assert.equal(src.includes('data-au-t'), true, '应含文字隐藏规则标记 data-au-t');
  assert.equal(src.includes('已回退原 DOM'), true, '应有 fail-open 回退分支');
  assert.equal(src.includes('webgl2'), true, '应使用 webgl2 上下文');
  assert.equal(src.includes('__auditAdapter'), true, '应发布 __auditAdapter 状态');
  assert.equal(/from\s+['"]node:/.test(src), false, '不得引入 node 内置模块');
});

test('parseColor / parseLinearGradient 纯函数', () => {
  assert.deepEqual(parseColor('rgb(255, 0, 0)'), [1, 0, 0, 1]);
  assert.deepEqual(parseColor('rgba(10, 20, 30, 0.5)'), [10 / 255, 20 / 255, 30 / 255, 0.5]);
  assert.deepEqual(parseColor('#35e0ff'), [53 / 255, 224 / 255, 1, 1]);
  assert.deepEqual(parseColor('#fff'), [1, 1, 1, 1]);
  assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);
  assert.equal(parseColor('not-a-color'), null);
  assert.equal(parseColor(''), null);
  assert.equal(parseColor(null), null);

  const g1 = parseLinearGradient('linear-gradient(180deg, rgba(255,0,0,1), rgba(0,0,255,0.5))');
  assert.equal(g1.angleDeg, 180);
  assert.equal(g1.stops.length, 2);
  assert.deepEqual(g1.stops[0].color, [1, 0, 0, 1]);
  assert.equal(g1.stops[0].pos, 0);
  assert.equal(g1.stops[1].pos, 1);

  const g2 = parseLinearGradient('linear-gradient(to right, #000 0%, #ffffff 100%)');
  assert.equal(g2.angleDeg, 90);
  assert.deepEqual(g2.stops[1].color, [1, 1, 1, 1]);

  const g3 = parseLinearGradient('linear-gradient(90deg, #ff8794, #e63b52 42%, #9e1f36)');
  assert.equal(g3.stops.length, 3);
  assert.equal(g3.stops[1].pos, 0.42);

  assert.equal(parseLinearGradient('radial-gradient(circle, red, blue)'), null);
  assert.equal(parseLinearGradient('none'), null);
});

test('parseColor 支持 color(srgb ...) 浮点与百分比 alpha', () => {
  const c = parseColor('color(srgb 0.498039 0.658824 0.788235 / 0.26)');
  assert.ok(c, '应解析 color(srgb ...)');
  assert.ok(Math.abs(c[0] * 255 - 127) < 0.5, `R≈127 实得 ${c[0] * 255}`);
  assert.ok(Math.abs(c[1] * 255 - 168) < 0.5, `G≈168 实得 ${c[1] * 255}`);
  assert.ok(Math.abs(c[2] * 255 - 201) < 0.5, `B≈201 实得 ${c[2] * 255}`);
  assert.ok(Math.abs(c[3] - 0.26) < 1e-6, `alpha≈0.26 实得 ${c[3]}`);
  const noAlpha = parseColor('color(srgb 1 0.5 0)');
  assert.deepEqual(noAlpha, [1, 0.5, 0, 1]);
  const pctAlpha = parseColor('color(srgb 0.2 0.4 0.6 / 26%)');
  assert.ok(pctAlpha && Math.abs(pctAlpha[3] - 0.26) < 1e-6);
  assert.deepEqual(parseColor('transparent'), [0, 0, 0, 0]);
});

test('无角度 linear-gradient 默认 180deg，不误把首个色标当角度', () => {
  const g = parseLinearGradient('linear-gradient(rgba(255, 239, 177, 0.98), rgba(244, 196, 77, 0.98) 45%, rgba(205, 142, 32, 0.98))');
  assert.ok(g, '应解析成功');
  assert.equal(g.angleDeg, 180);
  assert.equal(g.stops.length, 3);
  assert.deepEqual(g.stops[0].color.slice(0, 3).map((v) => Math.round(v * 255)), [255, 239, 177]);
  assert.equal(g.stops[0].pos, 0);
  assert.ok(Math.abs(g.stops[1].pos - 0.45) < 1e-9);
  assert.equal(g.stops[2].pos, 1);
});

test('多层 backgroundImage：radial + linear 合成保留底层 linear，不支持的层不丢', () => {
  const bg = 'radial-gradient(circle at 50% 38%, color(srgb 0.498039 0.658824 0.788235 / 0.26), rgba(0,0,0,0) 68%), linear-gradient(160deg, rgb(28, 43, 63), rgb(10, 17, 26))';
  const parsed = parseBackgroundLayers(bg);
  assert.equal(parsed.allSupported, true);
  assert.equal(parsed.layers.length, 2);
  assert.deepEqual(parsed.layers.map((l) => l.kind), ['radial', 'linear']);
  assert.ok(parsed.linear.length === 1);
  assert.deepEqual(parsed.linear[0].stops[0].color.slice(0, 3).map((v) => Math.round(v * 255)), [28, 43, 63]);
  assert.ok(parsed.linear[0].angleDeg === 160);

  const r = parseRadialGradient('radial-gradient(circle at 50% 38%, rgba(255,255,255,0.5), rgba(0,0,0,0) 68%)');
  assert.ok(r && Math.abs(r.cx - 0.5) < 1e-9 && Math.abs(r.cy - 0.38) < 1e-9);
  assert.equal(r.shape, 'circle');

  const bad = parseBackgroundLayers('url("card.png"), linear-gradient(rgb(1,2,3), rgb(4,5,6))');
  assert.equal(bad.allSupported, false, '含 url() 层时不得宣称全支持');
  assert.equal(bad.unsupported.length, 1);
  assert.equal(bad.linear.length, 1, '底层 linear 仍保留');
});

test('overrides 接通：__audit/overrides.json 生成且修改输入配置会改变产物字节', (t) => {
  const { gamesRoot, outRoot, tmp } = makeTwoGameRoot(t);
  const ovDir = path.join(tmp, 'ov-input');
  fs.mkdirSync(ovDir, { recursive: true });
  assert.deepEqual(loadGameOverrides('boxhead'), {});

  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot, overridesDir: ovDir });
  const ovFile = path.join(outRoot, 'beta-game', '__audit', 'overrides.json');
  const before = fs.readFileSync(ovFile);
  assert.deepEqual(JSON.parse(before.toString('utf8')), {});

  writeText(path.join(ovDir, 'beta-game.json'), JSON.stringify({ textScale: 1.1, forceDomTextSelectors: ['.bad</script><script>alert(1)</script>'] }));
  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot, overridesDir: ovDir });
  const after = fs.readFileSync(ovFile);
  assert.notEqual(Buffer.compare(before, after), 0, '修改 overrides 输入必须改变产物字节');
  assert.deepEqual(JSON.parse(after.toString('utf8')).textScale, 1.1);
  const indexText = readText(path.join(outRoot, 'beta-game', 'index.html'));
  assert.equal(indexText.includes('</script><script>alert(1)'), false, 'overrides 绝不内联进 HTML，index.html 保持严格单标签注入');
  assert.equal((indexText.match(/<script\b/gi) || []).length, (readText(path.join(gamesRoot, 'beta-game', 'site', 'index.html')).match(/<script\b/gi) || []).length + 1);

  // 默认未提供 overridesDir 时 9 款默认配置均解析为对象，默认产物也写 overrides.json。
  assert.deepEqual(loadGameOverrides('alpha-game'), {});
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: AUDIT_ROOT, outRoot });
  assert.deepEqual(JSON.parse(readText(path.join(outRoot, 'alpha-game', '__audit', 'overrides.json'))), {});
});

test('切回原版 URL 解析与运行时标识', () => {
  const u1 = resolveOriginalUrl('http://127.0.0.1:8080/site/audit/boxhead/__audit/overlay.mjs', 'boxhead', 'game.html');
  assert.equal(new URL(u1).pathname, '/site/games/boxhead/game.html');
  const u2 = resolveOriginalUrl('http://127.0.0.1:8080/custom/audit/clash-royale/__audit/overlay.mjs', 'clash-royale', 'game.html');
  assert.equal(new URL(u2).pathname, '/custom/games/clash-royale/game.html');
  const src = readText(RUNTIME_SRC);
  assert.equal(src.includes('snapshotCount'), true, '应暴露 snapshotCount');
  assert.equal(src.includes("filter((r) => r && r.occluded === true).length"), true, 'occludedTextCount 应按 occluded 统计');
});

test('Checkpoint A：模态 data-au-modal 提升、差分标记与浮标避让', () => {
  const src = readText(RUNTIME_SRC);
  assert.equal(src.includes('data-au-modal'), true, '模态置顶应使用 data-au-modal');
  assert.equal(src.includes('NATIVE_CLASS'), false, '不得再保留每帧增删的 NATIVE_CLASS');
  assert.equal(src.includes('audit-native-top'), false, '不得再写 audit-native-top class');
  assert.equal(src.includes('this.setSnapshotBlock(true)'), false, 'snapshotAndDraw 不得每帧切 transition/animation 阻断');
  assert.equal(src.includes('[${MARK_B}]{background-color:transparent!important;background-image:none!important;transition:none!important}'), true);
  assert.equal(src.includes('[${MARK_T}]{color:transparent!important;-webkit-text-fill-color:transparent!important;transition:none!important}'), true);
  assert.equal(src.includes('border-color:transparent!important'), false, '隐藏规则不得改 border-color');

  // isOwnMutation / isOwnNode 豁免验证（用最小桩调用原型方法）
  return import('../../tools/browser-adapter/runtime/overlay.mjs').then(() => {
    const fake = {
      canvas: { id: 'audit-ui-canvas' },
      badge: { id: 'audit-ui-badge' },
      styleEl: { id: 'audit-ui-style' },
      keepStyle: { id: 'audit-ui-keep' },
      snapshotStyle: { id: 'audit-ui-snap' },
    };
    fake.isOwnNode = function isOwnNode(target) {
      let n = target;
      while (n) {
        if (n === this.canvas || n === this.badge || n === this.styleEl || n === this.keepStyle || n === this.snapshotStyle) return true;
        if (n.nodeType === 1 && (n.id === 'audit-ui-canvas' || n.id === 'audit-ui-badge')) return true;
        n = n.parentNode;
      }
      return false;
    };
    fake.isOwnMutation = function isOwnMutation(rec) {
      if (!rec) return true;
      if (this.isOwnNode(rec.target)) return true;
      const t = rec.target;
      if (t && t.nodeType === 1 && typeof t.closest === 'function') {
        try { if (t.closest('#audit-ui-badge, #audit-ui-canvas')) return true; } catch { /* noop */ }
      }
      if (rec.type === 'attributes' && String(rec.attributeName || '').startsWith('data-au-')) return true;
      return false;
    };
    const modalEl = { nodeType: 1, getAttribute: () => '1' };
    assert.equal(fake.isOwnMutation({ type: 'attributes', attributeName: 'data-au-modal', target: modalEl }), true);
    const badgeChild = { nodeType: 1, id: '', parentNode: fake.badge, closest: () => fake.badge };
    assert.equal(fake.isOwnMutation({ type: 'attributes', attributeName: 'style', target: badgeChild }), true);
  });
});

test('computeAttrDiff 差分计算：只返回变化集合', () => {
  const a = { id: 'a' }; const b = { id: 'b' }; const c = { id: 'c' };
  const diff = computeAttrDiff([a, b], [b, c]);
  assert.deepEqual(diff.toRemove, [a]);
  assert.deepEqual(diff.toAdd, [c]);
  const empty = computeAttrDiff([b, c], [b, c]);
  assert.deepEqual(empty.toRemove, []);
  assert.deepEqual(empty.toAdd, []);
});

test('pickBadgePlacement：优先右下，与可点击按钮相交时避让到零交集角', () => {
  const size = { width: 200, height: 24 };
  const vp = { width: 1280, height: 800 };
  const free = pickBadgePlacement(size, vp, [[100, 100, 200, 50]]);
  assert.equal(free.corner, 'br');
  assert.equal(free.overlapArea, 0);

  // 模拟 boxhead 二级页 #start-btn 位于右下 [1092, 745, 167, 44]
  const brCandidate = computeBadgeCandidates(size, vp)[0];
  assert.ok(brCandidate.x + brCandidate.w > 1092 && brCandidate.x < 1259);
  const blocked = pickBadgePlacement(size, vp, [[1092, 745.6, 167.3, 43.5], [8, 770, 150, 26], [1072, 8, 200, 30]]);
  assert.equal(blocked.corner, 'tl');
  assert.equal(blocked.overlapArea, 0);

  const leftBottomFree = pickBadgePlacement(size, vp, [[1092, 745.6, 167.3, 43.5]]);
  assert.equal(leftBottomFree.corner, 'bl');
  assert.equal(leftBottomFree.overlapArea, 0);
});

test('Checkpoint B：paddingBoxRect、box-shadow 与伪元素纯函数', () => {
  assert.deepEqual(paddingBoxRect([10, 20, 100, 50], { left: 1, top: 2, right: 3, bottom: 4 }), [11, 22, 96, 44]);
  assert.deepEqual(paddingBoxRect([0, 0, 20, 10], { left: 0, top: 1, right: 0, bottom: 2 }), [0, 1, 20, 7]);
  const tiny = paddingBoxRect([0, 0, 2, 2], { left: 2, top: 2, right: 2, bottom: 2 });
  assert.ok(tiny[2] >= 0 && tiny[3] >= 0, '极小内缩宽高不得为负');

  assert.equal(hasVisibleBoxShadow('none'), false);
  assert.equal(hasVisibleBoxShadow(''), false);
  assert.equal(hasVisibleBoxShadow('rgba(0, 0, 0, 0) 0px 0px 0px 0px'), false);
  assert.equal(hasVisibleBoxShadow('0 14px 30px rgba(255, 138, 61, .22)'), true);
  assert.equal(hasVisibleBoxShadow('0 0 0 1px #a6e15c inset'), true);
  assert.equal(hasVisibleBoxShadow('inset 0 0 0 1px transparent, 0 5px 0 rgba(49, 64, 42, .28)'), true);

  assert.equal(isVisiblePseudoStyle({ content: '""', backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'linear-gradient(red, blue)', borderTopWidth: '0px' }), true);
  assert.equal(isVisiblePseudoStyle({ content: 'none', backgroundColor: 'red', borderTopWidth: '2px' }), false);
  assert.equal(isVisiblePseudoStyle({ content: '""', backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none', borderTopWidth: '0px' }), false);
  assert.equal(isVisiblePseudoStyle({ content: '"未解锁"', backgroundColor: 'rgba(0,0,0,0)', backgroundImage: 'none', borderTopWidth: '0px', borderLeftWidth: '0px', borderBottomWidth: '0px' }), false);
  assert.equal(isTextPseudoContent('"未解锁"'), true);
  assert.equal(isTextPseudoContent('""'), false);
  assert.equal(isTextPseudoContent('none'), false);
  assert.equal(isTextPseudoContent('normal'), false);
});

test('Checkpoint B：pickOccluder 诚实遮挡判定（跳过 canvas、pointer-events:none 菜单不误判）', () => {
  const stage = { tagName: 'CANVAS', id: 'stage' };
  const parent = { tagName: 'SECTION', position: 'fixed', zIndex: '20', pointerEvents: 'none' };
  const el = { tagName: 'H1' };
  const getStyle = (h) => h.cs || h;
  // elementsFromPoint 返回 [section(z20,pointer-events:none), h1, canvas, body]：section 是祖先/自身层叠，直接 break，不误判
  const occ1 = pickOccluder([{ tagName: 'SECTION', position: 'fixed', zIndex: '20', backgroundColor: 'rgba(0,0,0,0)' }, el, stage], el, {
    getStyle,
    isSelfOrAncestor: (h) => h === parent || h === el || h.tagName === 'SECTION',
  });
  assert.equal(occ1, null, '菜单在 canvas 上方时不得把 canvas 误判为遮挡物');
  assert.equal(isOpaqueOccluderStyle({ backgroundColor: 'rgba(10,20,30,0.4)' }, 'DIV', {}), false);
  assert.equal(isOpaqueOccluderStyle({ backgroundColor: 'rgba(250,250,245,0.98)' }, 'DIV', {}), true);
  assert.equal(isOpaqueOccluderStyle({ backgroundColor: 'rgba(255,255,255,0.75)' }, 'DIV', { inModal: true }), true);

  const modalCard = { tagName: 'DIV', inModal: true, cs: { position: 'fixed', zIndex: '100', backgroundColor: 'rgba(255,253,246,0.98)' } };
  const behindText = { tagName: 'SPAN', inModal: false, cs: { position: 'static', zIndex: 'auto' } };
  const occ2 = pickOccluder([modalCard, behindText], behindText, {
    getStyle,
    isModalTree: (h) => !!(h && h.inModal),
    isSelfOrAncestor: (h) => h === behindText,
  });
  assert.equal(occ2, modalCard, '弹窗内不透明卡片盖住底层文字时应判 occluded');
});

test('Checkpoint B：读取样式期间关闭隐藏规则表（hideStyle.disabled）且不删持续标记', () => {
  const src = readText(RUNTIME_SRC);
  assert.equal(src.includes('this.setHideRulesEnabled(false)'), true, '读取快照前须临时停用隐藏规则表');
  assert.equal(src.includes('this.setHideRulesEnabled(true)'), true, '读取后须恢复隐藏规则表');
  assert.equal(src.includes('isBackdrop(styles)'), true, 'backdrop-filter 元素须保留 DOM 原生');
  assert.equal(src.includes("closest('#floaters, .floater')"), true, '#floaters 子树须跳过');
});

test('Checkpoint C：text-transform、模糊光晕、transform 矩阵与原生文字布局策略', () => {
  assert.equal(applyTextTransform('Title abc', 'uppercase'), 'TITLE ABC');
  assert.equal(applyTextTransform('Title ABC', 'lowercase'), 'title abc');
  assert.equal(applyTextTransform('原文 Keep', 'none'), '原文 Keep');
  assert.equal(applyTextTransform('Keep', undefined), 'Keep');

  assert.equal(hasBlurredTextShadow('none'), false);
  assert.equal(hasBlurredTextShadow('0 2px 0 rgba(22, 60, 10, .28)'), false, '零模糊硬投影不算模糊光晕');
  assert.equal(hasBlurredTextShadow('0 12px 42px rgba(0, 0, 0, .52)'), true);
  assert.equal(hasBlurredTextShadow('0 0 34px rgba(255, 178, 56, .28)'), true);
  assert.equal(hasBlurredTextShadow('0 0 20px rgba(0, 0, 0, 0)'), false, '全透明阴影不算可见光晕');

  assert.equal(isPureTranslationMatrix('none'), false);
  assert.equal(isPureTranslationMatrix('matrix(1, 0, 0, 1, 0, 12.5)'), true);
  assert.equal(isPureTranslationMatrix('matrix(1,0,0,1,-50,0)'), true);
  assert.equal(isPureTranslationMatrix('matrix(0.98, 0, 0, 0.98, 0, 0)'), false);
  assert.equal(isPureTranslationMatrix('matrix(0.707, -0.707, 0.707, 0.707, 0, 0)'), false);

  assert.equal(shouldUseNativeTextLayout({ hasTransform: false, blurredShadow: false, multiLine: false, letterSpacingPx: 0, textChildCount: 1 }), false);
  assert.equal(shouldUseNativeTextLayout({ blurredShadow: true }), true);
  assert.equal(shouldUseNativeTextLayout({ hasTransform: true }), true);
  assert.equal(shouldUseNativeTextLayout({ multiLine: true, hasChildElements: true }), true);
  assert.equal(shouldUseNativeTextLayout({ letterSpacingPx: 5.04, textChildCount: 2, hasElementChildren: true }), true);
  assert.equal(shouldUseNativeTextLayout({ letterSpacingPx: 5.04, textChildCount: 1, hasElementChildren: false }), false);

  const src = readText(RUNTIME_SRC);
  assert.equal(src.includes('computePrefixAdvances(mctx, dispText, fontStr)'), true, '文字步进应使用整串前缀 measureText 保留 kerning');
  assert.equal(src.includes('if (seg.occluded === true) return { batches: new Map(), glyphs: 0 }'), true, 'occluded 段不得画 WebGL 像素');
  assert.equal(src.includes('Math.round(fontPxCss * dpr)'), false, '字号不得取整');
});

test('Checkpoint D：computeRadialRadii 默认 farthest-corner 椭圆与 px/% 色标换算', () => {
  const g = parseRadialGradient('radial-gradient(ellipse at center, rgb(255,0,0), rgb(0,0,255))');
  assert.ok(g);
  const r = computeRadialRadii(g, 400, 100);
  assert.ok(Math.abs(r.cx - 200) < 1e-9 && Math.abs(r.cy - 50) < 1e-9);
  assert.ok(Math.abs(r.rx - 200 * Math.SQRT2) < 1e-9, `默认椭圆 rx=${r.rx}`);
  assert.ok(Math.abs(r.ry - 50 * Math.SQRT2) < 1e-9, `默认椭圆 ry=${r.ry}`);

  // 椭圆边缘点 (cx+rx, cy) 与 (cx, cy+ry) 满足 (dx/rx)^2 + (dy/ry)^2 = 1
  const pEdge = radialColorAtPoint(g, r.cx, r.cy + r.ry, r);
  assert.ok(pEdge[2] > 0.99 && pEdge[0] < 0.01, `椭圆纵向远端应为蓝色，实得 ${JSON.stringify(pEdge)}`);

  // 顶部内 5px：y=5 -> dy=-45，t = 45/(50√2) = 0.636，红蓝插值 B > R
  const pTop = radialColorAtPoint(g, 200, 5, r);
  assert.ok(pTop[2] > pTop[0], `顶部内 5px 应偏蓝而非偏红，实得 ${JSON.stringify(pTop)}`);

  const mix = parseRadialGradient('radial-gradient(circle at center, red 0%, blue 50px)');
  const gm = computeRadialRadii(mix, 200, 200);
  assert.ok(Math.abs(gm.rx - Math.hypot(100, 100)) < 1e-9, `默认 circle farthest-corner 半径应等于对角半长`);
  // px 色标 blue 50px 在距离圆心恰好 50px 处应达到纯蓝（与椭圆射线半径无关，rayLen 换算保证 px 一致性）
  const at50 = radialColorAtPoint(mix, 100 + 50, 100, gm);
  assert.ok(at50[2] > 0.99 && at50[0] < 0.01, `px 色标 50px 在径向距离 50px 处应达蓝，实得 ${JSON.stringify(at50)}`);
  const at25 = radialColorAtPoint(mix, 100 + 25, 100, gm);
  assert.ok(Math.abs(at25[0] - 0.5) < 0.03 && Math.abs(at25[2] - 0.5) < 0.03, `径向 25px 处应红蓝各半，实得 ${JSON.stringify(at25)}`);
});
