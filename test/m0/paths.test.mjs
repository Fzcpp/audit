import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  AUDIT_DIR,
  DEFAULT_GAMES,
  resolveGamesRoot,
  readGameSourceManifest,
} from '../../tools/m0/paths.mjs';

function writeFileEnsured(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function makeGameDir(gamesRoot, id, extra = {}) {
  const dir = path.join(gamesRoot, id);
  writeFileEnsured(path.join(dir, 'lowpoly.json'), JSON.stringify({ id, entry: extra.entry || 'game.html' }));
  writeFileEnsured(path.join(dir, 'package.json'), JSON.stringify({
    name: id,
    scripts: { build: extra.build || 'esbuild src/main.ts --bundle --outfile=demo/game.js' },
  }));
  const htmlRel = extra.entry || 'game.html';
  writeFileEnsured(path.join(dir, htmlRel), extra.html || '<!doctype html><link rel="stylesheet" href="styles.css"><script type="module" src="game.js"></script>');
  writeFileEnsured(path.join(dir, 'styles.css'), '.card { color: red; }');
  writeFileEnsured(path.join(dir, 'src', 'main.ts'), 'console.log("ok");');
  return dir;
}

function hasAllGameLowpolyMarkers(gamesRoot) {
  for (const id of DEFAULT_GAMES) {
    const marker = path.join(gamesRoot, id, 'lowpoly.json');
    try {
      if (!fs.statSync(marker).isFile()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function resolveOuterGitGamesFallback() {
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: path.dirname(AUDIT_DIR),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!commonDir) return null;
    return path.resolve(path.dirname(commonDir), 'games');
  } catch {
    return null;
  }
}

test('resolveGamesRoot 优先级：CLI > AUDIT_GAMES_ROOT > auditDir/../games（标记目录非空）', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm0a-paths-'));
  try {
    const fakeAuditDir = path.join(tmp, 'audit');
    const siblingGames = path.join(tmp, 'games');
    const envRoot = path.join(tmp, 'env-games');
    const cliRoot = path.join(tmp, 'cli-games');
    for (const base of [siblingGames, envRoot, cliRoot]) {
      for (const id of DEFAULT_GAMES) makeGameDir(base, id);
    }

    assert.equal(resolveGamesRoot(cliRoot, { auditDir: fakeAuditDir, env: { AUDIT_GAMES_ROOT: envRoot } }), path.resolve(cliRoot));
    assert.equal(resolveGamesRoot(null, { auditDir: fakeAuditDir, env: { AUDIT_GAMES_ROOT: envRoot } }), path.resolve(envRoot));
    assert.equal(resolveGamesRoot('', { auditDir: fakeAuditDir, env: {} }), path.resolve(siblingGames));

    fs.rmSync(path.join(siblingGames, 'clash-royale'), { recursive: true, force: true });
    fs.mkdirSync(path.join(siblingGames, 'clash-royale'), { recursive: true });
    assert.throws(
      () => resolveGamesRoot(null, { auditDir: fakeAuditDir, env: {} }),
      (err) => err.message.includes('clash-royale') && err.message.includes(siblingGames),
      'clash-royale 空目录不满足标记非空，且临时目录不在 git 仓内时应列出候选缺失并抛错',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('resolveGamesRoot 真实外部 games：sibling 优先，否则经 dirname(AUDIT_DIR) git-common-dir 回退', (t) => {
  const siblingGames = path.resolve(AUDIT_DIR, '..', 'games');
  const outerFallback = resolveOuterGitGamesFallback();
  const siblingValid = hasAllGameLowpolyMarkers(siblingGames);
  const outerValid = outerFallback !== null && hasAllGameLowpolyMarkers(outerFallback);

  if (!siblingValid && !outerValid) {
    t.skip('external games sibling/outer repo not present in this checkout');
    return;
  }

  const resolved = path.resolve(resolveGamesRoot(null, { env: {} }));
  if (siblingValid) {
    assert.equal(resolved, siblingGames);
  } else {
    assert.equal(resolved, outerFallback);
  }
  for (const id of DEFAULT_GAMES) {
    assert.ok(fs.readdirSync(path.join(resolved, id)).length > 0, `${id} 目录非空`);
  }
});

test('resolveGamesRoot 对显式 CLI 无效路径抛错并在消息中列出缺失游戏', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm0a-missing-'));
  try {
    for (const id of DEFAULT_GAMES.filter((x) => x !== 'brick-breaker')) makeGameDir(tmp, id);
    assert.throws(
      () => resolveGamesRoot(tmp, { env: {} }),
      (err) => err.message.split('\n').some((line) => line.startsWith('- ') && line.includes('missing=brick-breaker')),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('readGameSourceManifest 排除 node_modules/site/dist/build/out/顶层 demo，保留 src 与生产 CSS 与 git commit', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm0a-manifest-'));
  try {
    const gameDir = makeGameDir(tmp, 'fake-game', {
      html: '<link rel="stylesheet" href="styles.css?v=1"><script src="ui/core.js?v=2"></script><script type="module" src="demo/game.js"></script>',
    });
    writeFileEnsured(path.join(gameDir, 'ui', 'core.js'), 'el.innerHTML = "<b>x</b>";');
    writeFileEnsured(path.join(gameDir, 'ui', 'ui.css'), '.u{}');
    writeFileEnsured(path.join(gameDir, 'src', 'extra.css'), '.e{}');
    writeFileEnsured(path.join(gameDir, 'src', 'demo', 'helper.ts'), 'export const x = 1;');
    for (const badDir of ['node_modules', 'site', 'dist', 'build', 'out', 'demo']) {
      writeFileEnsured(path.join(gameDir, badDir, 'bad.ts'), 'el.innerHTML = "<i>bad</i>";');
    }
    writeFileEnsured(path.join(gameDir, 'demo', 'game.js'), 'bundle');

    const m = readGameSourceManifest(gameDir);
    assert.equal(m.gitCommit, null, '临时非 git 目录 gitCommit 返回 null 而不抛错');
    assert.equal(m.entry, 'game.html');
    assert.ok(m.sourceDirs.includes('src') && m.sourceDirs.includes('ui'));
    for (const badPrefix of ['node_modules/', 'site/', 'dist/', 'build/', 'out/', 'demo/']) {
      assert.ok(!m.candidateFiles.some((f) => f.startsWith(badPrefix)), `不应包含 ${badPrefix}`);
    }
    assert.ok(m.candidateFiles.includes('src/main.ts'));
    assert.ok(m.candidateFiles.includes('src/demo/helper.ts'), 'src/demo 子目录属于 src 生产源码');
    assert.ok(m.candidateFiles.includes('ui/core.js'));
    assert.ok(m.cssFiles.includes('styles.css') && m.cssFiles.includes('ui/ui.css') && m.cssFiles.includes('src/extra.css'));
    assert.throws(() => readGameSourceManifest(path.join(tmp, 'does-not-exist')), /does not exist|empty/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('真实 4 款游戏 manifest 入口与 commit 符合生产构建事实', (t) => {
  let root;
  try {
    root = resolveGamesRoot();
  } catch {
    t.skip('external games sibling/outer repo not present in this checkout');
    return;
  }
  const cr = readGameSourceManifest(path.join(root, 'clash-royale'));
  assert.equal(cr.entry, 'game.html');
  assert.equal(cr.primaryBuildEntry, 'src/main.ts');
  assert.match(cr.gitCommit, /^[0-9a-f]{40}$/);
  assert.ok(cr.cssFiles.includes('ui/game.css'));

  const bh = readGameSourceManifest(path.join(root, 'boxhead'));
  assert.equal(bh.primaryBuildEntry, 'src/demo/gameDemo.ts');
  assert.ok(bh.candidateFiles.includes('src/demo/gameDemo.ts'));
  assert.ok(bh.candidateFiles.includes('ui/core.js') && bh.candidateFiles.includes('ui/menu.js'));
  assert.ok(!bh.candidateFiles.includes('demo/game-demo.js'), 'demo/game-demo.js 是打包产物不纳入');
  assert.match(bh.notes.join('\n'), /demo\/.*打包输出|src\/demo/);

  const bb = readGameSourceManifest(path.join(root, 'brick-breaker'));
  assert.equal(bb.entry, 'index.html');
  assert.equal(bb.primaryBuildEntry, 'src/main.ts');
  assert.ok(bb.cssFiles.includes('styles.css'));

  const sh = readGameSourceManifest(path.join(root, 'sheep-sheep'));
  assert.equal(sh.entry, 'game.html');
  assert.equal(sh.primaryBuildEntry, 'src/main.ts');
  assert.ok(sh.cssFiles.includes('styles.css'));
  assert.match(sh.gitCommit, /^[0-9a-f]{40}$/);
});
