import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import {
  getMimeType,
  isPathInside,
  extractRawPathname,
  parseRawQuery,
  validateGameId,
  resolveGameSiteDir,
  resolveSamplePath,
  resolveGameEntryPath,
  startSampleServer,
} from '../../tools/air-sample-runner/serve-sample.mjs';
import { renderRunnerPage } from '../../tools/air-sample-runner/runner-page.mjs';
import { makeGameDirFiles } from './fixtures.mjs';

function rawHttpGetStatus(port, rawPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => {
      socket.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
    });
    let data = '';
    socket.on('data', (chunk) => { data += chunk.toString('latin1'); });
    socket.on('error', reject);
    socket.on('end', () => {
      const m = /^HTTP\/1\.[01]\s+(\d{3})/.exec(data);
      if (!m) reject(new Error(`malformed HTTP response: ${data.slice(0, 80)}`));
      else resolve(Number(m[1]));
    });
  });
}

function tryCreateDirLink(target, linkPath) {
  for (const type of ['junction', 'dir']) {
    try {
      fs.symlinkSync(target, linkPath, type);
      return true;
    } catch {
      // Try the next link type; some filesystems forbid symlinks.
    }
  }
  return false;
}

function writeGameSite(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
}

const GAME_DIR_OPT = { gameId: 'brick-breaker', gameDir: 'C:/fake/games/brick-breaker/site' };

function withTempGameDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-serve-'));
  for (const [name, content] of Object.entries(makeGameDirFiles())) {
    fs.writeFileSync(path.join(dir, name), content, 'utf8');
  }
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
}

test('serve-sample: getMimeType covers js/mjs/css/json/wasm/html with default octet-stream', () => {
  assert.equal(getMimeType('game.js'), 'text/javascript; charset=utf-8');
  assert.equal(getMimeType('boot.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(getMimeType('styles.css'), 'text/css; charset=utf-8');
  assert.equal(getMimeType('data.json'), 'application/json; charset=utf-8');
  assert.equal(getMimeType('audit_font_shaper.wasm'), 'application/wasm');
  assert.equal(getMimeType('index.html'), 'text/html; charset=utf-8');
  assert.equal(getMimeType('UPPER.CSS'), 'text/css; charset=utf-8');
  assert.equal(getMimeType('unknown.bin'), 'application/octet-stream');
});

test('serve-sample: isPathInside handles child, exact root, sibling-prefix trap, case folding', () => {
  assert.equal(isPathInside('C:/base', 'C:/base/child/file.txt', 'win32'), true);
  assert.equal(isPathInside('C:/base', 'C:/base', 'win32'), true);
  assert.equal(isPathInside('C:/base', 'C:/base-evil/file.txt', 'win32'), false);
  assert.equal(isPathInside('C:/Base', 'c:/base/file.txt', 'win32'), true);
  assert.equal(isPathInside('/base', '/base/file.txt', 'posix'), true);
  assert.equal(isPathInside('/base', '/Base/file.txt', 'posix'), false);
  assert.equal(isPathInside('C:/base', 'C:/other/file.txt', 'win32'), false);
});

test('serve-sample: extractRawPathname strips scheme, query, hash without normalizing ..', () => {
  assert.equal(extractRawPathname('/game/brick-breaker/../secret.txt'), '/game/brick-breaker/../secret.txt');
  assert.equal(extractRawPathname('http://127.0.0.1:9/game/x.js?v=30#frag'), '/game/x.js');
  assert.equal(extractRawPathname('/a/b.css?v=30'), '/a/b.css');
  assert.equal(extractRawPathname(''), null);
  assert.equal(extractRawPathname(null), null);
});

test('serve-sample: parseRawQuery decodes values and tolerates malformed escapes', () => {
  assert.deepEqual(parseRawQuery('/runner?game=brick-breaker&v=30'), { game: 'brick-breaker', v: '30' });
  assert.deepEqual(parseRawQuery('/runner'), {});
  assert.deepEqual(parseRawQuery('/runner?bad=%zz'), { bad: '%zz' });
});

test('serve-sample: validateGameId and resolveGameSiteDir enforce the single-segment contract', () => {
  assert.equal(validateGameId('brick-breaker'), 'brick-breaker');
  assert.throws(() => validateGameId('../evil'), /gameId/);
  assert.throws(() => validateGameId('a/b'), /gameId/);
  assert.throws(() => validateGameId(''), /gameId/);
  assert.equal(resolveGameSiteDir('brick-breaker', { gameDir: '/explicit/site' }), path.resolve('/explicit/site'));
  const resolved = resolveGameSiteDir('brick-breaker', { gamesRoot: '/games' });
  assert.ok(resolved.endsWith(path.join('brick-breaker', 'site')));
});

test('serve-sample: resolveSamplePath maps runner, game, src, crates, tools mounts', () => {
  const runner = resolveSamplePath('/runner', GAME_DIR_OPT);
  assert.equal(runner.ok, true);
  assert.equal(runner.virtualRunner, true);
  assert.equal(runner.mount, 'runner');

  const root = resolveSamplePath('/', GAME_DIR_OPT);
  assert.equal(root.virtualRunner, true);

  const gameIndex = resolveSamplePath('/game/brick-breaker/', GAME_DIR_OPT);
  assert.equal(gameIndex.ok, true);
  assert.equal(gameIndex.mount, 'game');
  assert.ok(gameIndex.filePath.endsWith('index.html'));

  const gameJs = resolveSamplePath('/game/brick-breaker/game.js?v=30', GAME_DIR_OPT);
  assert.equal(gameJs.ok, true);
  assert.equal(gameJs.cacheBust, '30');
  assert.ok(gameJs.filePath.endsWith('game.js'));

  const src = resolveSamplePath('/src/air-web-boot/index.mjs', GAME_DIR_OPT);
  assert.equal(src.ok, true);
  assert.equal(src.mount, 'src');

  const crates = resolveSamplePath('/crates/audit-font-shaper/dist/audit_font_shaper.wasm', GAME_DIR_OPT);
  assert.equal(crates.ok, true);
  assert.equal(crates.mount, 'crates');

  const tools = resolveSamplePath('/tools/air-sample-runner/browser-boot.mjs', GAME_DIR_OPT);
  assert.equal(tools.ok, true);
  assert.equal(tools.mount, 'tools');

  // Any valid game id maps to <gamesRoot>/<id>/site; invalid ids and unknown mounts are refused.
  const otherGame = resolveSamplePath('/game/fruit-ninja/index.html', {
    ...GAME_DIR_OPT,
    gamesRoot: 'C:/fake/games',
  });
  assert.equal(otherGame.ok, true);
  assert.equal(otherGame.mount, 'game');
  assert.equal(otherGame.requestedGameId, 'fruit-ninja');
  assert.equal(path.resolve(otherGame.filePath), path.resolve('C:/fake/games/fruit-ninja/site/index.html'));
  const mountedGame = resolveSamplePath('/game/brick-breaker/index.html', { ...GAME_DIR_OPT, gamesRoot: 'C:/fake/games' });
  assert.equal(mountedGame.requestedGameId, 'brick-breaker');
  assert.equal(path.resolve(mountedGame.filePath), path.resolve('C:/fake/games/brick-breaker/site/index.html'));
  assert.equal(resolveSamplePath('/game/bad!id/index.html', GAME_DIR_OPT).status, 403);
  assert.equal(resolveSamplePath('/game/', GAME_DIR_OPT).status, 404);
  assert.equal(resolveSamplePath('/unknown/path', GAME_DIR_OPT).status, 404);
});

test('serve-sample: resolveSamplePath refuses traversal (plain, encoded, mixed) with 403', () => {
  const attacks = [
    '/game/brick-breaker/../secret.txt',
    '/game/brick-breaker/%2e%2e/secret.txt',
    '/game/brick-breaker/%2E%2E/secret.txt',
    '/game/brick-breaker/..%2fsecret.txt',
    '/game/brick-breaker/%2e%2e%2fsecret.txt',
    '/src/../tools/air-sample-runner/browser-boot.mjs',
    '/game/brick-breaker/subdir/../../secret.txt',
  ];
  for (const attack of attacks) {
    const r = resolveSamplePath(attack, GAME_DIR_OPT);
    assert.equal(r.ok, false, attack);
    assert.equal(r.status, 403, attack);
  }
});

test('serve-sample: resolveSamplePath refuses NUL, backslash, double-slash, malformed escapes', () => {
  assert.equal(resolveSamplePath('/game/brick-breaker/%00.txt', GAME_DIR_OPT).status, 400);
  assert.equal(resolveSamplePath('/game\\brick-breaker\\secret.txt', GAME_DIR_OPT).ok, false);
  assert.equal(resolveSamplePath('//game/brick-breaker/index.html', GAME_DIR_OPT).status, 403);
  assert.equal(resolveSamplePath('/game/brick-breaker/%zz.txt', GAME_DIR_OPT).status, 400);
});

test('serve-sample: HTTP serves runner page, game files, src/crates/tools with no-store', async () => {
  await withTempGameDir(async (gameDir) => {
    const srv = await startSampleServer({ gameDir, gameId: 'brick-breaker', port: 0, host: '127.0.0.1' });
    try {
      const runnerRes = await fetch(`${srv.url}/runner`);
      assert.equal(runnerRes.status, 200);
      assert.equal(runnerRes.headers.get('cache-control'), 'no-store');
      const runnerHtml = await runnerRes.text();
      assert.ok(runnerHtml.includes('/tools/air-sample-runner/browser-boot.mjs'));
      assert.ok(runnerHtml.includes('/game/brick-breaker/'));

      const gameRes = await fetch(`${srv.url}/game/brick-breaker/game.js?v=30`);
      assert.equal(gameRes.status, 200);
      assert.match(gameRes.headers.get('content-type') || '', /javascript/);
      assert.ok((await gameRes.text()).includes('__gameBooted'));

      const indexRes = await fetch(`${srv.url}/game/brick-breaker/`);
      assert.equal(indexRes.status, 200);

      const srcRes = await fetch(`${srv.url}/src/air-web-boot/index.mjs`);
      assert.equal(srcRes.status, 200);

      const wasmRes = await fetch(`${srv.url}/crates/audit-font-shaper/dist/audit_font_shaper.wasm`);
      assert.equal(wasmRes.status, 200);
      assert.equal(wasmRes.headers.get('content-type'), 'application/wasm');

      const bootRes = await fetch(`${srv.url}/tools/air-sample-runner/browser-boot.mjs`);
      assert.equal(bootRes.status, 200);
    } finally {
      await srv.close();
    }
  });
});

test('serve-sample: HTTP refuses raw traversal with 403 and unknown mounts over the wire', async () => {
  await withTempGameDir(async (gameDir) => {
    const srv = await startSampleServer({
      gameDir,
      gameId: 'brick-breaker',
      gamesRoot: path.join(gameDir, '..', 'no-games'),
      port: 0,
      host: '127.0.0.1',
    });
    try {
      // Raw sockets preserve the un-normalized path (fetch/http.get collapse `..` client-side).
      assert.equal(await rawHttpGetStatus(srv.port, '/game/brick-breaker/../secret.txt'), 403);
      assert.equal(await rawHttpGetStatus(srv.port, '/game/brick-breaker/%2e%2e/secret.txt'), 403);
      assert.equal(await rawHttpGetStatus(srv.port, '/src/../tools/air-sample-runner/browser-boot.mjs'), 403);
      assert.equal(await rawHttpGetStatus(srv.port, '/game/brick-breaker/%zz.txt'), 400);

      const otherGame = await fetch(`${srv.url}/game/other/index.html`);
      assert.equal(otherGame.status, 404);
      const unknown = await fetch(`${srv.url}/nope`);
      assert.equal(unknown.status, 404);
      const favicon = await fetch(`${srv.url}/favicon.ico`);
      assert.equal(favicon.status, 204);
    } finally {
      await srv.close();
    }
  });
});

test('serve-sample: HTTP serves any valid ?game=<id> from the configured games root', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-multi-'));
  const gamesRoot = path.join(root, 'games');
  writeGameSite(path.join(gamesRoot, 'brick-breaker', 'site'), {
    ...makeGameDirFiles(),
    'game.js': 'globalThis.__whichGame = "brick-breaker";',
  });
  writeGameSite(path.join(gamesRoot, 'fruit-ninja', 'site'), {
    'index.html': '<!doctype html><html><body><canvas id="fruit"></canvas></body></html>',
    'game.js': 'globalThis.__whichGame = "fruit-ninja";',
  });
  const srv = await startSampleServer({
    gameId: 'brick-breaker',
    gameDir: path.join(gamesRoot, 'brick-breaker', 'site'),
    gamesRoot,
    port: 0,
    host: '127.0.0.1',
  });
  try {
    const runnerRes = await fetch(`${srv.url}/runner?game=fruit-ninja`);
    assert.equal(runnerRes.status, 200);
    const html = await runnerRes.text();
    assert.ok(html.includes('/game/fruit-ninja/'));

    const fruitJs = await fetch(`${srv.url}/game/fruit-ninja/game.js?v=30`);
    assert.equal(fruitJs.status, 200);
    assert.ok((await fruitJs.text()).includes('fruit-ninja'));

    const brickJs = await fetch(`${srv.url}/game/brick-breaker/game.js`);
    assert.equal(brickJs.status, 200);
    assert.ok((await brickJs.text()).includes('brick-breaker'));

    const ghost = await fetch(`${srv.url}/game/ghost/game.js`);
    assert.equal(ghost.status, 404);
    assert.equal(await rawHttpGetStatus(srv.port, '/game/bad!id/index.html'), 403);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('serve-sample: HTTP allows GET/HEAD only and HEAD carries headers without a body', async () => {
  await withTempGameDir(async (gameDir) => {
    const srv = await startSampleServer({
      gameDir,
      gamesRoot: path.join(gameDir, '..', 'no-games'),
      gameId: 'brick-breaker',
      port: 0,
      host: '127.0.0.1',
    });
    try {
      const post = await fetch(`${srv.url}/game/brick-breaker/game.js`, { method: 'POST' });
      assert.equal(post.status, 405);
      assert.equal(post.headers.get('allow'), 'GET, HEAD');

      const head = await fetch(`${srv.url}/game/brick-breaker/game.js`, { method: 'HEAD' });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get('cache-control'), 'no-store');
      assert.ok(Number(head.headers.get('content-length')) > 0);
      assert.equal((await head.arrayBuffer()).byteLength, 0);
    } finally {
      await srv.close();
    }
  });
});

test('serve-sample: HTTP refuses symlink/junction escapes through realpath guard', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-link-'));
  try {
    const gameDir = path.join(root, 'site');
    const outside = path.join(root, 'outside');
    writeGameSite(gameDir, makeGameDirFiles());
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret', 'utf8');
    if (!tryCreateDirLink(outside, path.join(gameDir, 'escape'))) {
      t.skip('directory symlinks/junctions are unavailable on this filesystem');
      return;
    }
    const srv = await startSampleServer({
      gameDir,
      gamesRoot: path.join(root, 'no-games'),
      gameId: 'brick-breaker',
      port: 0,
      host: '127.0.0.1',
    });
    try {
      const res = await fetch(`${srv.url}/game/brick-breaker/escape/secret.txt`);
      assert.equal(res.status, 403);
    } finally {
      await srv.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('serve-sample: startSampleServer honors a configured port and custom runner renderer', async () => {
  await withTempGameDir(async (gameDir) => {
    const srv = await startSampleServer({
      gameDir,
      gameId: 'brick-breaker',
      port: 0,
      host: '127.0.0.1',
      renderRunnerPage: (ctx) => renderRunnerPage({ ...ctx, query: { ...(ctx.query || {}), game: ctx.gameId } }),
    });
    try {
      assert.ok(Number.isInteger(srv.port) && srv.port > 0);
      assert.equal(srv.gameId, 'brick-breaker');
      const res = await fetch(`${srv.url}/`);
      assert.equal(res.status, 200);
      await res.text();
    } finally {
      await srv.close();
    }
  });
});

test('serve-sample: invalid ?game= query returns 400 without crashing the server', async () => {
  await withTempGameDir(async (gameDir) => {
    const srv = await startSampleServer({
      gameDir,
      gameId: 'brick-breaker',
      gamesRoot: path.join(gameDir, '..', 'no-games'),
      port: 0,
      host: '127.0.0.1',
    });
    try {
      for (const rawPath of ['/runner?game=bad!id', '/runner?game=..%2f..', '/runner?game=a%2Fb']) {
        const bad = await fetch(`${srv.url}${rawPath}`);
        assert.equal(bad.status, 400, rawPath);
        const text = await bad.text();
        assert.match(text, /runner page render failed|game id/);
      }
      // The same server process keeps serving subsequent requests.
      const runner = await fetch(`${srv.url}/runner?game=brick-breaker`);
      assert.equal(runner.status, 200);
      assert.ok((await runner.text()).includes('/game/brick-breaker/'));
      const js = await fetch(`${srv.url}/game/brick-breaker/game.js`);
      assert.equal(js.status, 200);
      assert.ok((await js.text()).includes('__gameBooted'));
      const head = await fetch(`${srv.url}/runner`);
      assert.equal(head.status, 200);
      await head.text();
    } finally {
      await srv.close();
    }
  });
});

test('serve-sample: synchronous runner renderer throws become 4xx/5xx responses, not process crashes', async () => {
  await withTempGameDir(async (gameDir) => {
    const srv = await startSampleServer({
      gameDir,
      gameId: 'brick-breaker',
      port: 0,
      host: '127.0.0.1',
      renderRunnerPage: (ctx) => {
        if (ctx.query && ctx.query.fail === 'type') throw new TypeError('bad runner query');
        if (ctx.query && ctx.query.fail === 'boom') throw new Error('renderer exploded');
        return '<!doctype html><html><body>ok</body></html>';
      },
    });
    try {
      const typeFail = await fetch(`${srv.url}/runner?fail=type`);
      assert.equal(typeFail.status, 400);
      assert.match(await typeFail.text(), /bad runner query/);
      const boom = await fetch(`${srv.url}/runner?fail=boom`);
      assert.equal(boom.status, 500);
      assert.match(await boom.text(), /renderer exploded/);
      const ok = await fetch(`${srv.url}/runner`);
      assert.equal(ok.status, 200);
      assert.match(await ok.text(), /<body>ok<\/body>/);
    } finally {
      await srv.close();
    }
  });
});

test('serve-sample: resolveGameEntryPath falls back from index.html to game.html / lowpoly entry for directory requests', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-entry-'));
  try {
    const site = path.join(root, 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, 'game.html'), '<html><body>game entry</body></html>', 'utf8');
    fs.writeFileSync(path.join(root, 'lowpoly.json'), JSON.stringify({ entry: 'game.html' }), 'utf8');
    const baseResolved = {
      ok: true,
      mount: 'game',
      rootDir: site,
      filePath: path.join(site, 'index.html'),
      relativePath: 'index.html',
      directoryRequest: true,
    };
    const fallback = resolveGameEntryPath(baseResolved);
    assert.equal(fallback.filePath, path.join(site, 'game.html'));
    assert.equal(fallback.relativePath, 'game.html');
    assert.equal(fallback.entryFallback, 'game.html');

    // Explicit file requests are never rewritten.
    const explicit = resolveGameEntryPath({ ...baseResolved, directoryRequest: false });
    assert.equal(explicit.filePath, path.join(site, 'index.html'));

    // Declared lowpoly entry wins over game.html when index.html is absent.
    fs.writeFileSync(path.join(site, 'alt.html'), '<html><body>alt</body></html>', 'utf8');
    fs.writeFileSync(path.join(root, 'lowpoly.json'), JSON.stringify({ entry: 'alt.html' }), 'utf8');
    const declared = resolveGameEntryPath(baseResolved);
    assert.equal(declared.filePath, path.join(site, 'alt.html'));

    // Traversal-shaped lowpoly entry values are ignored.
    fs.writeFileSync(path.join(root, 'lowpoly.json'), JSON.stringify({ entry: '../escape.html' }), 'utf8');
    const ignored = resolveGameEntryPath(baseResolved);
    assert.equal(ignored.filePath, path.join(site, 'game.html'));

    // index.html present always wins.
    fs.writeFileSync(path.join(site, 'index.html'), '<html><body>index</body></html>', 'utf8');
    const index = resolveGameEntryPath(baseResolved);
    assert.equal(index.filePath, path.join(site, 'index.html'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('serve-sample: HTTP serves game.html-only games at the /game/<id>/ baseUrl used by the runner', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'air-sample-htmlfallback-'));
  const gamesRoot = path.join(root, 'games');
  writeGameSite(path.join(gamesRoot, 'brick-breaker', 'site'), makeGameDirFiles());
  writeGameSite(path.join(gamesRoot, 'crossy-road', 'site'), {
    'game.html': '<!doctype html><html><body><canvas id="crossy"></canvas><script src="game.js"></script></body></html>',
    'game.js': 'globalThis.__whichGame = "crossy-road";',
  });
  fs.writeFileSync(path.join(gamesRoot, 'crossy-road', 'lowpoly.json'), JSON.stringify({ entry: 'game.html' }), 'utf8');
  writeGameSite(path.join(gamesRoot, 'sheep-sheep', 'site'), {
    'alt.html': '<!doctype html><html><body>ALT_ENTRY</body></html>',
    'game.html': '<!doctype html><html><body>GAME_FALLBACK</body></html>',
  });
  fs.writeFileSync(path.join(gamesRoot, 'sheep-sheep', 'lowpoly.json'), JSON.stringify({ entry: 'alt.html' }), 'utf8');
  const srv = await startSampleServer({
    gameId: 'brick-breaker',
    gameDir: path.join(gamesRoot, 'brick-breaker', 'site'),
    gamesRoot,
    port: 0,
    host: '127.0.0.1',
  });
  try {
    const runner = await fetch(`${srv.url}/runner?game=crossy-road`);
    assert.equal(runner.status, 200);
    const html = await runner.text();
    assert.ok(html.includes('/game/crossy-road/'));
    const baseMatch = /http:\/\/127\.0\.0\.1:\d+\/game\/crossy-road\//.exec(html);
    assert.ok(baseMatch, 'runner page must carry the crossy-road baseUrl');

    // This is the exact URL createAirGameBoot fetches for the game HTML.
    const baseRes = await fetch(baseMatch[0]);
    assert.equal(baseRes.status, 200);
    assert.match(await baseRes.text(), /id="crossy"/);
    assert.match(baseRes.headers.get('content-type') || '', /text\/html/);

    const bare = await fetch(`${srv.url}/game/crossy-road`);
    assert.equal(bare.status, 200);
    assert.match(await bare.text(), /crossy/);
    const head = await fetch(`${srv.url}/game/crossy-road/`, { method: 'HEAD' });
    assert.equal(head.status, 200);
    assert.equal((await head.arrayBuffer()).byteLength, 0);
    const explicitMissing = await fetch(`${srv.url}/game/crossy-road/index.html`);
    assert.equal(explicitMissing.status, 404);

    // Declared lowpoly entry takes precedence over the generic game.html fallback.
    const sheep = await fetch(`${srv.url}/game/sheep-sheep/`);
    assert.equal(sheep.status, 200);
    assert.match(await sheep.text(), /ALT_ENTRY/);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
