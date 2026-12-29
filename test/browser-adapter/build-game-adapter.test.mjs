import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ADAPTER_RUNTIME_REL,
  DEFAULT_ENGINE_ROOT,
  ENGINE_ASSET_FILES,
  ENGINE_BASE,
  ENGINE_DIR_NAME,
  GAME_BASE,
  SCENE_MODE,
  SCENE_SCHEMA,
  assertValidGameId,
  buildGameAdapter,
  buildSceneMetadata,
  copyEngineAssets,
  main,
  parseArgs,
  renderGameIndexHtml,
  renderSceneText,
  resolveGameEntry,
  toPosix,
} from '../../tools/browser-adapter/build-game-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const BUILDER = path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'build-game-adapter.mjs');

function writeText(fileAbs, text) {
  fs.mkdirSync(path.dirname(fileAbs), { recursive: true });
  fs.writeFileSync(fileAbs, String(text).replace(/\r\n?/g, '\n'), 'utf8');
}

function readText(fileAbs) {
  return fs.readFileSync(fileAbs, 'utf8').replace(/\r\n?/g, '\n');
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

function snapshotDir(root) {
  const map = new Map();
  for (const rel of collectRelFiles(root)) {
    map.set(rel, fs.readFileSync(path.join(root, ...rel.split('/'))));
  }
  return map;
}

function assertNoRuntimeMarker(text, label) {
  assert.equal(/20\d\d-\d\d-\d\dT/.test(text), false, `${label} 不得含运行期时间戳`);
  assert.equal(/generatedAt/i.test(text), false, `${label} 不得含 generatedAt`);
}

function assertNoMachineAbsPath(text, label) {
  assert.equal(/[A-Za-z]:\\/.test(text), false, `${label} 不得含 Windows 机器绝对路径`);
  assert.equal(/[A-Za-z]:\//.test(text), false, `${label} 不得含盘符绝对路径`);
  assert.equal(/file:\/\//i.test(text), false, `${label} 不得含 file://`);
  assert.equal(/\/Users\//.test(text), false, `${label} 不得含机器绝对路径`);
  assert.equal(/\/home\//.test(text), false, `${label} 不得含机器绝对路径`);
}

function assertNoAbsoluteSrc(text, label) {
  assert.equal(/(?:src|href)\s*=\s*["']\/src\//i.test(text), false, `${label} 不得引用绝对 /src`);
  assert.equal(/from\s+["']\/src\//i.test(text), false, `${label} 不得 import 绝对 /src`);
  assert.equal(/["']\/__engine\//.test(text), false, `${label} 不得引用绝对 /__engine`);
}

function assertNoOldOverlay(text, label) {
  for (const marker of [
    '__audit/overlay.mjs',
    'overlay.mjs',
    'overrides.json',
    'data-au-b',
    'data-au-t',
    'audit-webgl2-ui-overlay-project',
    'lowpoly:exit',
    '已回退原 DOM',
    'injectOverlayScript',
  ]) {
    assert.equal(text.includes(marker), false, `${label} 不得残留旧 overlay 标记 ${marker}`);
  }
}

function makeEngineFixture(tmp) {
  const engineRoot = path.join(tmp, 'engine');
  writeText(path.join(engineRoot, 'src', 'air-web-boot', 'index.mjs'), 'export const FAKE_BOOT = 1;\n');
  writeText(path.join(engineRoot, 'src', 'air-platform', 'browser-host.mjs'), 'export const FAKE_HOST = 1;\n');
  writeText(path.join(engineRoot, 'src', 'air-platform', 'browser-font-metrics.mjs'), 'export const FAKE_METRICS = 1;\n');
  writeText(path.join(engineRoot, 'tools', 'air-sample-runner', 'browser-boot.mjs'), 'export const FAKE_BROWSER_BOOT = 1;\n');
  writeText(path.join(engineRoot, 'tools', 'air-sample-runner', 'step-clock.mjs'), 'export const FAKE_STEP_CLOCK = 1;\n');
  writeText(
    path.join(engineRoot, ...ADAPTER_RUNTIME_REL.split('/')),
    'export async function bootAirAdapter() { return null; }\n',
  );
  writeText(path.join(engineRoot, 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm'), 'FAKE-LAYOUT-WASM');
  writeText(path.join(engineRoot, 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm'), 'FAKE-SHAPER-WASM');
  return engineRoot;
}

function makeGameWithSite(gamesRoot, id, title, entry) {
  const gameDir = path.join(gamesRoot, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title, entry }, null, 2)}\n`);
  const site = path.join(gameDir, 'site');
  const body = '<div id="app"></div><canvas id="stage"></canvas>';
  writeText(path.join(site, 'index.html'), `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="./ui/style.css"></head><body>${body}<script src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'game.html'), `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1><script src="./src/main.js"></script></body></html>\n`);
  writeText(path.join(site, 'ui', 'style.css'), `.card{background:rgba(10,20,40,.8)}\n`);
  writeText(path.join(site, 'src', 'main.js'), `window.__gameBooted = true;\n`);
  writeText(path.join(site, 'src', 'main.js.map'), `{"mappings":""}\n`);
  writeText(path.join(site, 'assets', 'tex.bin'), 'FAKE-TEX');
  // 旧 overlay 方案遗留物：新构建必须忽略，不写进 game/ 副本。
  writeText(path.join(site, '__audit', 'overlay.mjs'), '// OLD-OVERLAY\n');
  writeText(path.join(site, '__audit', 'overrides.json'), '{}\n');
  return gameDir;
}

function makeEnv(t, options = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-air1-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  makeGameWithSite(gamesRoot, 'alpha-game', '阿尔法游戏', 'game.html');
  makeGameWithSite(gamesRoot, 'beta-game', '贝塔游戏', 'index.html');
  const engineRoot = options.realEngine ? AUDIT_ROOT : makeEngineFixture(tmp);
  return {
    tmp,
    gamesRoot,
    engineRoot,
    outRoot: path.join(tmp, 'site', 'audit'),
  };
}

test('构建两款假游戏：AIR1 宿主页、game 副本、scene 元数据与确定性', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const alpha = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  const beta = buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  assert.equal(alpha.ok, true);
  assert.equal(beta.ok, true);
  assert.deepEqual(alpha.scene, {
    schema: SCENE_SCHEMA,
    gameId: 'alpha-game',
    title: '阿尔法游戏',
    entry: 'game.html',
    engineBase: ENGINE_BASE,
    gameBase: GAME_BASE,
    mode: SCENE_MODE,
  });

  for (const [id, entry] of [['alpha-game', 'game.html'], ['beta-game', 'index.html']]) {
    const gameOut = path.join(outRoot, id);
    const files = collectRelFiles(gameOut);
    assert.equal(files.includes('index.html'), true, `${id} 应有宿主 index.html`);
    assert.equal(files.includes('scene.json'), true, `${id} 应有 scene.json`);
    assert.equal(files.includes(`game/${entry}`), true, `${id} 应保留原入口文件 game/${entry}`);
    assert.equal(files.includes('game/src/main.js'), true, `${id} 应复制 game/src/main.js`);
    assert.equal(files.includes('game/ui/style.css'), true, `${id} 应复制 game/ui/style.css`);
    assert.equal(files.includes('game/assets/tex.bin'), true, `${id} 应复制 game/assets/tex.bin`);
    assert.equal(files.includes('game/src/main.js.map'), false, `${id} 不应复制 .map`);
    assert.equal(files.some((f) => f.startsWith('game/__audit')), false, `${id} 不应复制旧 __audit`);
    assert.equal(files.some((f) => f.includes('overlay.mjs') || f.includes('overrides.json')), false, `${id} 产物不得含旧 overlay/overrides`);
    assert.equal(fs.existsSync(path.join(gameOut, '__audit')), false, `${id} 不得生成 __audit`);

    const sceneRaw = readText(path.join(gameOut, 'scene.json'));
    const scene = JSON.parse(sceneRaw);
    assert.deepEqual(Object.keys(scene), [
      'schema', 'gameId', 'title', 'entry', 'engineBase', 'gameBase', 'mode',
    ]);
    assert.equal(scene.schema, 'audit-air1-project/2');
    assert.equal(scene.gameId, id);
    assert.equal(scene.entry, entry);
    assert.equal(scene.engineBase, '../__engine/');
    assert.equal(scene.gameBase, './game/');
    assert.equal(scene.mode, 'air1-webgl2');
    assertNoRuntimeMarker(sceneRaw, `${id} scene.json`);
    assertNoMachineAbsPath(sceneRaw, `${id} scene.json`);

    const indexText = readText(path.join(gameOut, 'index.html'));
    assert.equal(indexText.includes(`../__engine/${ADAPTER_RUNTIME_REL}`), true, `${id} 宿主页应导入共享 AIR1 适配运行时`);
    assert.equal(indexText.includes('window.__auditAdapter = { schema: "audit-air1-adapter/1", kind: "air1-webgl2", ready: false, renderedText: [], error: null };'), true, `${id} 宿主页应初始化 __auditAdapter 契约`);
    assert.equal(indexText.includes('bootAirAdapter('), true, `${id} 宿主页应启动 bootAirAdapter`);
    assert.equal(indexText.includes('"schema":"audit-air1-project/2"'), true, `${id} 宿主页应内嵌 scene 配置`);
    assert.equal(indexText.includes('"engineBase":"../__engine/"'), true, `${id} 宿主页 engineBase 应相对`);
    assert.equal(indexText.includes('"gameBase":"./game/"'), true, `${id} 宿主页 gameBase 应相对`);
    assert.equal(indexText.includes('<div id="app">'), false, `${id} 宿主页不得包含原游戏 DOM UI`);
    assert.equal(indexText.includes('<canvas'), false, `${id} 宿主页不由静态 HTML 创建 canvas（由引擎创建 #air-canvas）`);
    assert.equal(/<base[\s>]/i.test(indexText), false, `${id} 不得写 base 标签`);
    assertNoAbsoluteSrc(indexText, `${id} index.html`);
    assertNoOldOverlay(indexText, `${id} index.html`);
    assertNoRuntimeMarker(indexText, `${id} index.html`);
    assertNoMachineAbsPath(indexText, `${id} index.html`);

    // 原 game 副本逐字节保留。
    const origMain = readText(path.join(gamesRoot, id, 'site', 'src', 'main.js'));
    assert.equal(readText(path.join(gameOut, 'game', 'src', 'main.js')), origMain);
    const origEntry = readText(path.join(gamesRoot, id, 'site', entry));
    assert.equal(readText(path.join(gameOut, 'game', entry)), origEntry, `${id} 原入口在 game/ 中应原样保留`);
  }

  // 共享 __engine 结构。
  const engineOut = path.join(outRoot, ENGINE_DIR_NAME);
  const engineFiles = collectRelFiles(engineOut);
  for (const required of [
    'src/air-web-boot/index.mjs',
    'src/air-platform/browser-host.mjs',
    'src/air-platform/browser-font-metrics.mjs',
    'tools/air-sample-runner/browser-boot.mjs',
    'tools/air-sample-runner/step-clock.mjs',
    ADAPTER_RUNTIME_REL,
    'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
  ]) {
    assert.equal(engineFiles.includes(required), true, `__engine 缺少 ${required}`);
  }
  assert.equal(
    readText(path.join(engineOut, 'tools', 'air-sample-runner', 'step-clock.mjs')),
    'export const FAKE_STEP_CLOCK = 1;\n',
  );

  // 两次构建逐字节一致（含共享 __engine）。
  const before = snapshotDir(outRoot);
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  const after = snapshotDir(outRoot);
  assert.deepEqual(Array.from(after.keys()).sort(), Array.from(before.keys()).sort(), '重建文件集应一致');
  for (const [rel, buf] of before) {
    assert.equal(Buffer.compare(buf, after.get(rel)), 0, `${rel} 两次构建应逐字节一致`);
  }
});

test('共享 __engine 幂等重生成且不删除其它游戏目录', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  const otherGameKeep = path.join(outRoot, 'other-game', 'keep.txt');
  writeText(otherGameKeep, 'keep-me\n');
  const engineOut = path.join(outRoot, ENGINE_DIR_NAME);
  fs.rmSync(path.join(engineOut, 'src'), { recursive: true, force: true });
  writeText(path.join(engineOut, 'stale.txt'), 'stale');

  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot });
  assert.equal(readText(otherGameKeep), 'keep-me\n', '其它游戏目录不得被删除');
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game', 'index.html')), true, '先前游戏产物应保留');
  assert.equal(fs.existsSync(path.join(engineOut, 'stale.txt')), false, '__engine 应整目录重生成，清除陈旧文件');
  assert.equal(fs.existsSync(path.join(engineOut, 'src', 'air-web-boot', 'index.mjs')), true, '__engine 应恢复完整资产');
});

test('旧 overlay 运行时与 overrides 已从构建链清除', () => {
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'runtime', 'overlay.mjs')), false);
  assert.equal(fs.existsSync(path.join(AUDIT_ROOT, 'tools', 'browser-adapter', 'overrides')), false);
  const adapterSrc = readText(path.join(AUDIT_ROOT, ...ADAPTER_RUNTIME_REL.split('/')));
  assert.equal(/from\s+['"]node:/.test(adapterSrc), false, 'air-adapter 不得导入 node: 模块');
  assert.equal(adapterSrc.includes('overlay.mjs'), false, 'air-adapter 不得引用旧 overlay');
  assert.equal(adapterSrc.includes('createAirGameBoot'), true, 'air-adapter 应使用 createAirGameBoot');
  assert.equal(adapterSrc.includes('createBrowserMetricsProvider'), true, 'air-adapter 应使用浏览器字体度量');
  assert.equal(adapterSrc.includes('window.__auditAdapter'), true, 'air-adapter 应发布 __auditAdapter');
  assert.equal(adapterSrc.includes('auditAdapterState'), true, 'air-adapter 应设置 dataset 状态');
});

test('真实引擎根构建：共享 __engine 复制双 wasm 与运行时最小集合', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t, { realEngine: true });
  const result = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot });
  assert.equal(result.ok, true);
  const engineOut = path.join(outRoot, ENGINE_DIR_NAME);
  const copied = [
    'src/air-web-boot/boot.mjs',
    'src/air-web-boot/index.mjs',
    'src/air-platform/browser-host.mjs',
    'src/air-platform/browser-font-metrics.mjs',
    'tools/air-sample-runner/browser-boot.mjs',
    'tools/air-sample-runner/step-clock.mjs',
    ADAPTER_RUNTIME_REL,
  ];
  for (const rel of copied) {
    const srcAbs = path.join(engineRoot, ...rel.split('/'));
    const dstAbs = path.join(engineOut, ...rel.split('/'));
    assert.equal(fs.existsSync(dstAbs), true, `__engine 缺少 ${rel}`);
    assert.equal(Buffer.compare(fs.readFileSync(srcAbs), fs.readFileSync(dstAbs)), 0, `${rel} 应与引擎源逐字节一致`);
  }
  for (const wasmRel of [
    'crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    'crates/audit-font-shaper/dist/audit_font_shaper.wasm',
  ]) {
    const srcBuf = fs.readFileSync(path.join(engineRoot, ...wasmRel.split('/')));
    const dstBuf = fs.readFileSync(path.join(engineOut, ...wasmRel.split('/')));
    assert.ok(srcBuf.length > 1024, `${wasmRel} 源 wasm 应非空`);
    assert.equal(Buffer.compare(srcBuf, dstBuf), 0, `${wasmRel} 应逐字节复制`);
  }
  // 真实 README 里的绝对 /src 路径与旧 overlay 都不应出现在产物中。
  const indexText = readText(path.join(outRoot, 'alpha-game', 'index.html'));
  assertNoAbsoluteSrc(indexText, 'alpha index.html');
  assertNoOldOverlay(indexText, 'alpha index.html');
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game', 'game', '__audit')), false);
});

test('entry 读取顺序：--entry 优先级高于 lowpoly.json', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot }).entry, 'game.html');
  assert.equal(resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: 'index.html' }).entry, 'index.html');
  const res = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot, entryArg: 'index.html' });
  assert.equal(res.scene.entry, 'index.html');
  const scene = JSON.parse(readText(path.join(outRoot, 'alpha-game', 'scene.json')));
  assert.equal(scene.entry, 'index.html');
  const indexText = readText(path.join(outRoot, 'alpha-game', 'index.html'));
  assert.equal(indexText.includes('"entry":"index.html"'), true);
});

test('缺少原站目录、缺少引擎资产与非法 id/entry 构建失败', (t) => {
  const { tmp, gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const ghostDir = path.join(gamesRoot, 'ghost-game');
  writeText(path.join(ghostDir, 'lowpoly.json'), `${JSON.stringify({ id: 'ghost-game', entry: 'index.html' })}\n`);
  assert.throws(
    () => buildGameAdapter({ gameId: 'ghost-game', gamesRoot, engineRoot, outRoot }),
    /原站目录不存在/,
  );
  assert.throws(() => assertValidGameId('../evil'), /非法游戏 id/);
  assert.throws(() => assertValidGameId('a/b'), /非法游戏 id/);
  assert.throws(() => resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: '../index.html' }), /entry 非法/);
  assert.equal(fs.existsSync(path.join(outRoot, 'ghost-game')), false, '失败时不得留下游戏目录');

  const brokenEngine = path.join(tmp, 'broken-engine');
  fs.mkdirSync(brokenEngine, { recursive: true });
  assert.throws(
    () => buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot: brokenEngine, outRoot }),
    /Audit 引擎资产缺失/,
  );
  assert.equal(fs.existsSync(path.join(outRoot, 'alpha-game')), false, '引擎缺失时不得产出半成品');
});

test('CLI 参数解析、必填校验、子进程输出与批量构建', (t) => {
  const { gamesRoot, engineRoot, outRoot } = makeEnv(t);
  const opts = parseArgs(['--game', 'alpha-game', '--games-root', '/tmp/games', '--out-root', '/tmp/out']);
  assert.equal(opts.game, 'alpha-game');
  assert.equal(opts.gamesRoot, '/tmp/games');
  const batch = parseArgs(['--games', 'alpha-game, beta-game', '--games-root=/tmp/games', '--out-root=/tmp/out', '--engine-root=/tmp/engine']);
  assert.deepEqual(batch.games, ['alpha-game', 'beta-game']);
  assert.throws(() => main(['--game', 'x']), /--games-root/);
  assert.throws(() => main(['--game', 'x', '--games-root', '/tmp/games']), /--out-root/);
  assert.throws(() => main(['--games-root', '/tmp/games', '--out-root', '/tmp/out']), /--game 或 --games/);
  assert.throws(() => main(['--game', 'x', '--games', 'y', '--games-root', '/tmp/games', '--out-root', '/tmp/out']), /不能同时使用/);

  const run = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(run.status, 0, `单款构建应成功：${run.stderr}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(lines.length, 1);
  const last = JSON.parse(lines[0]);
  assert.deepEqual(Object.keys(last).sort(), ['game', 'ok', 'out']);
  assert.equal(last.game, 'alpha-game');
  assert.equal(last.ok, true);
  assert.equal(toPosix(last.out).endsWith('/alpha-game') || last.out === 'alpha-game', true, `out 应为相对路径：${last.out}`);

  const batchRun = spawnSync(process.execPath, [BUILDER, '--games', 'alpha-game,beta-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', outRoot], { encoding: 'utf8' });
  assert.equal(batchRun.status, 0, `批量构建应成功：${batchRun.stderr}`);
  const batchLines = batchRun.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(batchLines.map((x) => x.game), ['alpha-game', 'beta-game']);
  assert.deepEqual(batchLines.map((x) => x.ok), [true, true]);

  const bad = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--out-root', outRoot], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--games-root/);
  const ghost = spawnSync(process.execPath, [BUILDER, '--game', 'no-such-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', path.join(outRoot, 'bad')], { encoding: 'utf8' });
  assert.notEqual(ghost.status, 0);
  assert.match(ghost.stderr, /游戏目录不存在/);
});

test('宿主页渲染纯函数：转义、相对 URL 与配置内嵌', () => {
  const scene = buildSceneMetadata({ gameId: 'g1', title: 'A <script> "x"', entry: 'index.html' });
  const html = renderGameIndexHtml({ title: scene.title, scene });
  assert.equal(html.includes('<title>A &lt;script&gt; &quot;x&quot;</title>'), true);
  assert.equal((html.match(/<script\b/g) || []).length, 2);
  assert.equal((html.match(/<\/script>/g) || []).length, 2);
  assert.equal(html.includes('bootAirAdapter({'), true);
  assert.equal(html.includes('<link rel="icon" href="data:,">'), true);
  assertNoAbsoluteSrc(html, 'rendered host page');
  assert.equal(html.includes('https://'), false, '宿主页不得含绝对 URL');
  const sceneText = renderSceneText(scene);
  assert.equal(sceneText.endsWith('\n'), true);
  assert.equal(sceneText.includes('\r'), false);
  assert.deepEqual(JSON.parse(sceneText), scene);
  assert.equal(ENGINE_ASSET_FILES.some((a) => a.dest === `tools/browser-adapter/runtime/air-adapter.mjs`), true);
  assert.equal(DEFAULT_ENGINE_ROOT, AUDIT_ROOT);
});

test('copyEngineAssets 可直接调用且校验引擎根', (t) => {
  const { tmp, engineRoot, outRoot } = makeEnv(t);
  const res = copyEngineAssets({ engineRoot, outRoot });
  assert.equal(res.copiedFiles >= 8, true);
  assert.equal(fs.existsSync(path.join(outRoot, ENGINE_DIR_NAME, 'src', 'air-web-boot', 'index.mjs')), true);
  assert.throws(() => copyEngineAssets({ engineRoot: path.join(tmp, 'missing'), outRoot }), /引擎根目录不存在/);
});
