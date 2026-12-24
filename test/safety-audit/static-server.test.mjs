import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  mapSafetyRequestPath,
  resolveStaticRequest,
  mimeTypeFor,
  startSafetyStaticServer,
  buildGameEntryUrl,
} from '../../tools/safety-audit/run-safety-audit.mjs';

function makeTempGameRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'safety-static-root-'));
  const siteDir = path.join(root, 'games', 'boxhead', 'site');
  fs.mkdirSync(path.join(siteDir, 'ui'), { recursive: true });
  fs.mkdirSync(path.join(siteDir, 'assets', 'models'), { recursive: true });
  fs.writeFileSync(path.join(siteDir, 'index.html'), '<!doctype html><html><body>boxhead-index-ok</body></html>', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'game.html'), '<!doctype html><html><body>boxhead-game-ok</body></html>', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'ui', 'core.js'), 'window.__testLoaded = true;\n', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'ui', 'game.css'), 'body { color: rgb(1, 2, 3); }\n', 'utf8');
  fs.writeFileSync(path.join(siteDir, 'assets', 'models', 'm.glb'), Buffer.from([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0]));
  fs.mkdirSync(path.join(root, 'secret-outside-site'), { recursive: true });
  fs.writeFileSync(path.join(root, 'secret-outside-site', 'token.txt'), 'DO-NOT-LEAK', 'utf8');
  return { root, siteDir };
}

function httpRawGet(port, rawPath, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      path: rawPath,
      method,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: Buffer.concat(chunks),
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

test('mapSafetyRequestPath: 正常文件映射到指定 game 的 site 目录（规范化路径与 MIME）', () => {
  const siteRoot = path.resolve('/virtual/site-root');
  const res = mapSafetyRequestPath('/ui/core.js?v=8#frag', { siteRoot });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.filePath, path.join(siteRoot, 'ui', 'core.js'));
  assert.equal(res.rel, 'ui/core.js');
  assert.match(res.contentType, /^text\/javascript/);

  const glb = mapSafetyRequestPath('assets/models/m.glb', { siteRoot });
  assert.equal(glb.ok, true);
  assert.equal(glb.contentType, 'model/gltf-binary');
  assert.equal(glb.filePath, path.join(siteRoot, 'assets', 'models', 'm.glb'));

  const legacy = resolveStaticRequest('/ui/game.css', siteRoot);
  assert.equal(legacy.ok, true);
  assert.equal(legacy.contentType, 'text/css; charset=utf-8');
});

test('mapSafetyRequestPath: 目录默认映射 index.html（/ 与 /ui/）', () => {
  const siteRoot = path.resolve('/virtual/site-root');
  const rootDefault = mapSafetyRequestPath('/', { siteRoot });
  assert.equal(rootDefault.ok, true);
  assert.equal(rootDefault.filePath, path.join(siteRoot, 'index.html'));

  const subDefault = mapSafetyRequestPath('/ui/?v=1', { siteRoot });
  assert.equal(subDefault.ok, true);
  assert.equal(subDefault.filePath, path.join(siteRoot, 'ui', 'index.html'));

  const statMock = mapSafetyRequestPath('/ui', {
    siteRoot,
    getPathType(p) {
      return path.basename(p) === 'ui' ? 'directory' : 'file';
    },
  });
  assert.equal(statMock.ok, true);
  assert.equal(statMock.filePath, path.join(siteRoot, 'ui', 'index.html'));
});

test('mapSafetyRequestPath: ../、%2e%2e%2f、编码点、双重编码、反斜杠、绝对 URL、NUL 与未知 MIME 一律拒绝', () => {
  const siteRoot = path.resolve('/virtual/site-root');
  const attacks = [
    '../secret.txt',
    '/../secret-outside-site/token.txt',
    '/..%2fsecret-outside-site/token.txt',
    '/%2e%2e%2fsecret-outside-site/token.txt',
    '/%2E%2E%5csecret.txt',
    '/%252e%252e%252fsecret.txt',
    '/a/../../outside.txt',
    '/./../outside.txt',
    '/ui\\..\\secret.txt',
    '\\..\\Windows\\win.ini',
    '/%5c..%5csecret.txt',
    '/foo%2f..%2f..%2fsecret.txt',
    '//evil.example.com/index.html',
    'http://evil.example.com/pwn',
    '/index.html%00.js',
    '/%00evil',
    '/%E0%A4%A',
  ];
  for (const url of attacks) {
    const r = mapSafetyRequestPath(url, { siteRoot });
    assert.equal(r.ok, false, `必须拒绝: ${url}，得到 ${JSON.stringify(r)}`);
    assert.ok(r.status === 400 || r.status === 403, `${url} 返回 400/403（收到 ${r.status}）`);
  }

  const unknownExt = mapSafetyRequestPath('/payload.exe', { siteRoot });
  assert.equal(unknownExt.ok, false);
  assert.equal(unknownExt.status, 415);
  assert.equal(mimeTypeFor('x.exe'), null);
});

test('mapSafetyRequestPath: 任何 .. 段（含中途 a/../b）一律拒绝；单点 . 段安全保留', () => {
  const siteRoot = path.resolve('/virtual/site-root');
  const r = mapSafetyRequestPath('/ui/../game.html', { siteRoot });
  assert.equal(r.ok, false, '只要含 .. 段就严格拒绝（403），不依赖规范化猜路径');
  assert.equal(r.status, 403);

  const r2 = mapSafetyRequestPath('/./game.html', { siteRoot });
  assert.equal(r2.ok, true);
  assert.equal(r2.filePath, path.join(siteRoot, 'game.html'));
});

test('内置 startSafetyStaticServer 真实 HTTP 服务（纯 Node http 客户端，不启浏览器）：正常访问 200、目录默认、恶意路径拒绝、跨游戏根不可达', async (t) => {
  const { root, siteDir } = makeTempGameRoot();
  const secondGameDir = path.join(root, 'games', 'metro-dash', 'site');
  fs.mkdirSync(secondGameDir, { recursive: true });
  fs.writeFileSync(path.join(secondGameDir, 'index.html'), '<html><body>metro-index</body></html>', 'utf8');

  const server = await startSafetyStaticServer({ root, games: ['boxhead'], port: 0 });
  t.after(async () => {
    await server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  assert.equal(server.port > 0, true);
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+$/);

  const idx = await httpRawGet(server.port, '/boxhead/');
  assert.equal(idx.status, 200);
  assert.match(idx.headers['content-type'], /text\/html/);
  assert.ok(idx.text.includes('boxhead-index-ok'));

  const directEntry = await httpRawGet(server.port, '/boxhead/index.html');
  assert.equal(directEntry.status, 200);

  const js = await httpRawGet(server.port, '/boxhead/ui/core.js?v=8');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /javascript/);

  const glb = await httpRawGet(server.port, '/boxhead/assets/models/m.glb');
  assert.equal(glb.status, 200);
  assert.equal(glb.headers['content-type'], 'model/gltf-binary');
  assert.equal(glb.body[0], 0x67);

  const traversalAttempts = [
    '/boxhead/../secret-outside-site/token.txt',
    '/boxhead/%2e%2e/secret-outside-site/token.txt',
    '/boxhead/%2e%2e%2fsecret-outside-site/token.txt',
    '/boxhead/..%2fsecret-outside-site/token.txt',
    '/boxhead/ui/..%5c..%5csecret-outside-site%5ctoken.txt',
    '/boxhead/%5c..%5csecret-outside-site%5ctoken.txt',
  ];
  for (const rawPath of traversalAttempts) {
    const r = await httpRawGet(server.port, rawPath);
    assert.ok(r.status === 400 || r.status === 403 || r.status === 404, `${rawPath} 不能泄露文件（状态码 ${r.status}）`);
    assert.equal(r.text.includes('DO-NOT-LEAK'), false, `${rawPath} 泄露了站点根之外的内容！`);
  }

  const otherGameRoot = await httpRawGet(server.port, '/metro-dash/index.html');
  assert.equal(otherGameRoot.status, 403, '未纳入本次巡检的 game 根不开放');

  const faviconMissing = await httpRawGet(server.port, '/boxhead/favicon.ico');
  assert.equal(faviconMissing.status, 404, '缺失 favicon.ico 返回 404 供真实 favicon console error 场景');

  const postAttempt = await httpRawGet(server.port, '/boxhead/index.html', 'POST');
  assert.equal(postAttempt.status, 405);

  assert.ok(fs.existsSync(path.join(siteDir, 'index.html')), '静态服务器只读未修改游戏目录');
});

test('buildGameEntryUrl: 支持 entryPath 在 site/ 下的解析（index.html / game.html）与 urlBase 归一化', () => {
  assert.equal(
    buildGameEntryUrl({ gameId: 'boxhead', entryPath: 'site/index.html', serverOrigin: 'http://127.0.0.1:50000' }),
    'http://127.0.0.1:50000/boxhead/index.html',
  );
  assert.equal(
    buildGameEntryUrl({ gameId: 'crossy-road', entryPath: 'site/game.html', serverOrigin: 'http://127.0.0.1:50000' }),
    'http://127.0.0.1:50000/crossy-road/game.html',
  );
  assert.equal(
    buildGameEntryUrl({ gameId: 'boxhead', entryPath: 'site/index.html', urlBase: 'http://127.0.0.1:8765/' }),
    'http://127.0.0.1:8765/games/boxhead/index.html',
  );
  assert.equal(
    buildGameEntryUrl({ gameId: 'crossy-road', entryPath: 'site/game.html', urlBase: 'http://127.0.0.1:8765' }),
    'http://127.0.0.1:8765/games/crossy-road/game.html',
  );
  assert.equal(
    buildGameEntryUrl({ gameId: 'boxhead', entryPath: 'site/index.html', urlBase: 'http://127.0.0.1:8765/site' }),
    'http://127.0.0.1:8765/site/games/boxhead/index.html',
  );
});
