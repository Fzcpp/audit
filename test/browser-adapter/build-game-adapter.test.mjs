import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  assertValidGameId,
  buildGameAdapter,
  collectEngineClosure,
  copyEngineRuntime,
  extractStaticSpecifiers,
  main,
  parseArgs,
  parseCssColor,
  renderIndexHtml,
  resolveGameEntry,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { normalizeBundle, NODE_KINDS } from '../../prototypes/mountir/template-compiler.mjs';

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

function makeFixtureGame(root, id, title, entry, sourceTail) {
  const gameDir = path.join(root, id);
  writeText(path.join(gameDir, 'lowpoly.json'), `${JSON.stringify({ id, title, entry }, null, 2)}\n`);
  writeText(path.join(gameDir, 'index.html'), `<!doctype html><html><head><title>${title}</title><link rel="stylesheet" href="./ui/style.css"></head><body><div id="app"></div><script type="module" src="./src/main.ts"></script></body></html>\n`);
  writeText(path.join(gameDir, 'game.html'), `<!doctype html><html><body><h1>${title}</h1></body></html>\n`);
  writeText(path.join(gameDir, 'ui', 'style.css'), `.card { background: linear-gradient(180deg, #224466, #0a1626); color: #ffffff; }\n.btn { border: 2px solid #35e0ff; }\n.bar { background: #35e0ff; }\n`);
  writeText(path.join(gameDir, 'src', 'main.ts'), `
export function renderCard(card: { name: string; level: number }) {
  const el = document.getElementById('app') as HTMLElement;
  el.innerHTML = \`<div class="card"><div class="card-art"><img src="\${card.icon}" alt=""></div><h3>\${card.name}</h3><div class="card-meta"><span>等级 \${card.level}</span><button class="btn">加入卡组</button></div></div>\`;
}
export function renderHud(state: { hp: number; score: number }) {
  const hud = document.createElement('div');
  hud.innerHTML = '<div class="hud"><div class="bar" style="width:80%"></div><span class="hp">生命</span><b>' + state.hp + '</b><button class="btn">开始</button></div>';
  document.body.appendChild(hud);
}
export function renderPanel(panel: { title: string }) {
  const wrap = document.createElement('section');
  wrap.innerHTML = \`<section class="panel"><header><h2>\${panel.title}</h2></header><p>说明文字</p><ul><li>第一项</li><li>第二项</li></ul></section>\`;
  document.body.appendChild(wrap);
}
${sourceTail || ''}
`);
  return gameDir;
}

function makeTwoGameRoot(t) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-browser-adapter-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const gamesRoot = path.join(tmp, 'games');
  makeFixtureGame(gamesRoot, 'alpha-game', '阿尔法游戏', 'game.html', `
export function renderExtra() {
  const el = document.createElement('div');
  el.innerHTML = '<div class="extra"><span>额外条目</span><progress value="1"></progress></div>';
}
`);
  makeFixtureGame(gamesRoot, 'beta-game', '贝塔游戏', 'index.html', `
export function renderList() {
  const el = document.createElement('div');
  el.innerHTML = \`<ul class="list"><li>条目甲</li><li>条目乙</li></ul>\`;
}
`);
  return { tmp, gamesRoot, outRoot: path.join(tmp, 'site', 'audit') };
}

function collectFiles(dirAbs) {
  const out = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else out.push(p);
    }
  };
  walk(dirAbs);
  return out;
}

function assertNoRuntimeMarker(text, label) {
  assert.equal(/20\d\d-\d\d-\d\dT/.test(text), false, `${label} 不得含运行期时间戳`);
  assert.equal(/generatedAt/i.test(text), false, `${label} 不得含 generatedAt`);
  assert.equal(/Date\.now|new Date\(/.test(text), false, `${label} 不得含运行期日期调用`);
}

function assertNoMachineAbsPath(text, label) {
  assert.equal(/[A-Za-z]:\\/.test(text), false, `${label} 不得含 Windows 机器绝对路径`);
  assert.equal(/file:\/\//i.test(text), false, `${label} 不得含 file://`);
  assert.equal(/\/Users\//.test(text), false, `${label} 不得含机器绝对路径`);
  assert.equal(/\/home\//.test(text), false, `${label} 不得含机器绝对路径`);
}

test('parseCssColor 与静态 specifier 提取', () => {
  assert.deepEqual(parseCssColor('#35e0ff'), [53 / 255, 224 / 255, 1, 1]);
  assert.deepEqual(parseCssColor('#fff'), [1, 1, 1, 1]);
  assert.deepEqual(parseCssColor('rgb(255, 0, 0)'), [1, 0, 0, 1]);
  assert.equal(parseCssColor('not-a-color'), null);
  const specs = extractStaticSpecifiers("import a from './a.mjs';\nexport * from '../b.mjs';\nimport('./c.mjs');\nimport fs from 'node:fs';");
  assert.deepEqual(specs, ['./a.mjs', '../b.mjs', './c.mjs', 'node:fs']);
  assert.throws(() => assertValidGameId('../evil'), /非法游戏 id/);
  assert.throws(() => assertValidGameId('a/b'), /非法游戏 id/);
  assert.throws(() => assertValidGameId(''), /非法游戏 id/);
});

test('CLI 参数解析与必填校验', () => {
  const opts = parseArgs(['--game', 'alpha-game', '--games-root', '/tmp/games', '--out-root', '/tmp/out']);
  assert.equal(opts.game, 'alpha-game');
  assert.equal(opts.gamesRoot, '/tmp/games');
  assert.equal(opts.outRoot, '/tmp/out');
  const batch = parseArgs(['--games', 'alpha-game, beta-game', '--games-root=/tmp/games', '--out-root=/tmp/out', '--engine-root=/tmp/engine']);
  assert.deepEqual(batch.games, ['alpha-game', 'beta-game']);
  assert.throws(() => main(['--game', 'x']), /--games-root/);
  assert.throws(() => main(['--game', 'x', '--games-root', '/tmp/games']), /--out-root/);
  assert.throws(() => main(['--games-root', '/tmp/games', '--out-root', '/tmp/out']), /--game 或 --games/);
  assert.throws(() => parseArgs(['--game', 'x', '--games', 'y', '--games-root', '/tmp/g', '--out-root', '/tmp/o']) && main(['--game', 'x', '--games', 'y', '--games-root', '/tmp/g', '--out-root', '/tmp/o']), /不能同时/);
});

test('构建两款合成游戏：产物、bundle 校验、相对路径闭包、确定性', (t) => {
  const { tmp, gamesRoot, outRoot } = makeTwoGameRoot(t);
  const engineRoot = AUDIT_ROOT;

  const first = buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot, engineCopied: copyEngineRuntime(engineRoot, outRoot) });
  assert.equal(first.ok, true);
  const second = buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot, engineCopied: null });

  for (const [id, entry] of [['alpha-game', 'game.html'], ['beta-game', 'index.html']]) {
    const gameOut = path.join(outRoot, id);
    const htmlAbs = path.join(gameOut, 'index.html');
    const sceneAbs = path.join(gameOut, 'scene.json');
    assert.equal(fs.existsSync(htmlAbs), true, `${id} index.html 应存在`);
    assert.equal(fs.existsSync(sceneAbs), true, `${id} scene.json 应存在`);
    const html = readText(htmlAbs);
    const sceneText = readText(sceneAbs);
    const scene = JSON.parse(sceneText);

    assert.equal(scene.schema, 'audit-adapter-scene/1');
    assert.equal(scene.gameId, id);
    assert.equal(scene.entry, entry);
    assert.equal(scene.bundle.format, 'mountir-bundle/1');
    assert.ok(scene.bundle.templates.length >= 1, `${id} 至少一个模板`);
    assert.ok(scene.instances.length >= 1);
    const normalized = normalizeBundle(structuredClone(scene.bundle));
    assert.equal(normalized.order.length, scene.bundle.templates.length);
    for (const tpl of scene.bundle.templates) {
      assert.ok(tpl.nodes.length >= 1);
      for (const node of tpl.nodes) {
        assert.ok(NODE_KINDS.includes(node.kind), `${id} 节点 kind 合法：${node.kind}`);
        assert.ok(Array.isArray(node.box) && node.box.length === 4);
      }
    }
    for (const inst of scene.instances) {
      assert.ok(scene.bundle.templates.some((tpl) => tpl.name === inst.template), `${id} 实例模板应存在：${inst.template}`);
    }

    assertNoRuntimeMarker(html, `${id} index.html`);
    assertNoRuntimeMarker(sceneText, `${id} scene.json`);
    assertNoMachineAbsPath(html, `${id} index.html`);
    assertNoMachineAbsPath(sceneText, `${id} scene.json`);
    assert.equal(html.includes('href="../../games/' + id + '/' + entry + '"'), true, `${id} 切回原版 href 应为 ../../games/${id}/${entry}`);
    assert.equal(html.includes('../engine/prototypes/mountir/mountir.mjs'), true);
    assert.equal(html.includes('../engine/prototypes/mountir/font-metrics-provider.mjs'), true);
    assert.equal(html.includes('../engine/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm'), true);
    assert.equal(html.includes("fetch('./scene.json'"), true);
    assert.equal(html.includes('window.__auditAdapter'), true);
    assert.equal(html.includes('window.__auditReady'), true);
    assert.equal(html.includes("postMessage({ type: 'lowpoly:exit' }"), true);
    assert.equal(/href="\//.test(html), false, `${id} 不得有绝对根路径 href`);
    assert.equal(/src="\//.test(html), false, `${id} 不得有绝对根路径 src`);
  }

  const alphaScene = JSON.parse(readText(path.join(outRoot, 'alpha-game', 'scene.json')));
  const betaScene = JSON.parse(readText(path.join(outRoot, 'beta-game', 'scene.json')));
  assert.notEqual(JSON.stringify(alphaScene.bundle), JSON.stringify(betaScene.bundle), '不同游戏 scene 应不同');

  // HTML 内相对 import/fetch 目标在磁盘存在
  const html = readText(path.join(outRoot, 'alpha-game', 'index.html'));
  const relatives = [
    '../engine/prototypes/mountir/mountir.mjs',
    '../engine/prototypes/mountir/font-metrics-provider.mjs',
    '../engine/crates/audit-layout-kernel/dist/audit_layout_kernel.wasm',
    './scene.json',
  ];
  for (const rel of relatives) {
    assert.equal(html.includes(rel), true, `页面应引用 ${rel}`);
    const target = path.resolve(path.join(outRoot, 'alpha-game'), rel);
    assert.equal(fs.existsSync(target), true, `相对目标应存在：${rel}`);
  }

  // engine 内所有 .mjs 的相对 import 闭包全部存在
  const closure = collectEngineClosure(engineRoot);
  assert.equal(closure.nonRelative.length, 0, `闭包不应有非相对说明符：${JSON.stringify(closure.nonRelative)}`);
  assert.ok(closure.files.has('prototypes/mountir/mountir.mjs'));
  assert.ok(closure.files.has('prototypes/mountir/font-metrics-provider.mjs'));
  const engineFiles = collectFiles(path.join(outRoot, 'engine')).filter((p) => p.endsWith('.mjs'));
  assert.ok(engineFiles.length >= 10);
  for (const fileAbs of engineFiles) {
    const text = readText(fileAbs);
    for (const spec of extractStaticSpecifiers(text)) {
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const target = path.resolve(path.dirname(fileAbs), spec);
        assert.equal(fs.existsSync(target), true, `${path.relative(outRoot, fileAbs)} 的导入 ${spec} 应存在`);
      } else {
        assert.fail(`${path.relative(outRoot, fileAbs)} 出现非相对说明符 ${spec}`);
      }
    }
  }
  assert.equal(fs.existsSync(path.join(outRoot, 'engine', 'crates', 'audit-layout-kernel', 'dist', 'audit_layout_kernel.wasm')), true);
  assert.equal(fs.existsSync(path.join(outRoot, 'engine', 'crates', 'audit-font-shaper', 'dist', 'audit_font_shaper.wasm')), true);

  // 两次构建逐字节一致（即使中间改动不涉及时间字段）
  const before = new Map();
  for (const rel of ['alpha-game/index.html', 'alpha-game/scene.json', 'beta-game/index.html', 'beta-game/scene.json']) {
    before.set(rel, fs.readFileSync(path.join(outRoot, ...rel.split('/'))));
  }
  buildGameAdapter({ gameId: 'alpha-game', gamesRoot, engineRoot, outRoot, engineCopied: copyEngineRuntime(engineRoot, outRoot) });
  buildGameAdapter({ gameId: 'beta-game', gamesRoot, engineRoot, outRoot, engineCopied: null });
  for (const [rel, buf] of before) {
    const after = fs.readFileSync(path.join(outRoot, ...rel.split('/')));
    assert.equal(Buffer.compare(buf, after), 0, `${rel} 两次构建应逐字节一致`);
  }
  void tmp;
});

test('entry 缺省从 lowpoly.json 读取，显式 --entry 覆盖', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  const resolved = resolveGameEntry({ gameId: 'alpha-game', gamesRoot });
  assert.equal(resolved.entry, 'game.html');
  assert.equal(resolved.title, '阿尔法游戏');
  const overridden = resolveGameEntry({ gameId: 'alpha-game', gamesRoot, entryArg: 'index.html' });
  assert.equal(overridden.entry, 'index.html');
  const html = renderIndexHtml({ gameId: 'alpha-game', title: '阿尔法游戏', entry: overridden.entry });
  assert.equal(html.includes('href="../../games/alpha-game/index.html"'), true);
  const missingLowpoly = resolveGameEntry({ gameId: 'beta-game', gamesRoot });
  assert.equal(missingLowpoly.entry, 'index.html');
});

test('CLI 子进程：单款与批量输出末行 JSON，失败非零退出', (t) => {
  const { gamesRoot, outRoot } = makeTwoGameRoot(t);
  const engineRoot = AUDIT_ROOT;
  const singleOut = path.join(outRoot, 'single');
  const run = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', singleOut], { encoding: 'utf8' });
  assert.equal(run.status, 0, `单款构建应成功：${run.stderr}`);
  const lines = run.stdout.trim().split(/\r?\n/).filter(Boolean);
  const last = JSON.parse(lines[lines.length - 1]);
  assert.deepEqual(Object.keys(last).sort(), ['game', 'ok', 'out']);
  assert.equal(last.game, 'alpha-game');
  assert.equal(last.ok, true);
  assert.equal(typeof last.out, 'string');

  const batchOut = path.join(outRoot, 'batch');
  const batch = spawnSync(process.execPath, [BUILDER, '--games', 'alpha-game,beta-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', batchOut], { encoding: 'utf8' });
  assert.equal(batch.status, 0, `批量构建应成功：${batch.stderr}`);
  const batchLines = batch.stdout.trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(batchLines.map((x) => x.game), ['alpha-game', 'beta-game']);
  assert.equal(fs.existsSync(path.join(batchOut, 'alpha-game', 'index.html')), true);
  assert.equal(fs.existsSync(path.join(batchOut, 'beta-game', 'index.html')), true);
  assert.equal(fs.existsSync(path.join(batchOut, 'engine', 'prototypes', 'mountir', 'mountir.mjs')), true);

  const bad = spawnSync(process.execPath, [BUILDER, '--game', 'alpha-game', '--out-root', batchOut], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /--games-root/);
  const badGame = spawnSync(process.execPath, [BUILDER, '--game', 'no-such-game', '--games-root', gamesRoot, '--engine-root', engineRoot, '--out-root', path.join(outRoot, 'bad')], { encoding: 'utf8' });
  assert.notEqual(badGame.status, 0);
  assert.match(badGame.stderr, /游戏目录不存在|no-such-game/);
});

test('生成源码不得含动态代码执行字面量', () => {
  const source = readText(BUILDER);
  assert.equal(source.includes('ev' + 'al('), false);
  assert.equal(source.includes('new ' + 'Function('), false);
});
