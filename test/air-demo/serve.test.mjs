import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import {
  getMimeType,
  isPathInside,
  resolveRequestPath,
  listAvailableFonts,
  startStaticServer,
  DEFAULT_DEMO_ROOT,
  AUDIT_ROOT,
} from '../../tools/air-demo/serve.mjs';

test('serve: getMimeType covers mjs, wasm, html, css, json, png case-insensitively', () => {
  assert.equal(getMimeType('boot.mjs'), 'text/javascript; charset=utf-8');
  assert.equal(getMimeType('a/b/ASSEMBLY.MJS'), 'text/javascript; charset=utf-8');
  assert.equal(getMimeType('audit_core.wasm'), 'application/wasm');
  assert.equal(getMimeType('index.html'), 'text/html; charset=utf-8');
  assert.equal(getMimeType('styles.css'), 'text/css; charset=utf-8');
  assert.equal(getMimeType('data.json'), 'application/json; charset=utf-8');
  assert.equal(getMimeType('shot.png'), 'image/png');
  assert.equal(getMimeType('font.ttf'), 'font/ttf');
  assert.equal(getMimeType('unknown.bin'), 'application/octet-stream');
});

test('serve: isPathInside handles child, exact root, sibling prefix trap, and case folding', () => {
  assert.equal(isPathInside('/a/b', '/a/b/c.mjs', 'linux'), true);
  assert.equal(isPathInside('/a/b', '/a/b', 'linux'), true);
  assert.equal(isPathInside('/a/b', '/a/bc/file.mjs', 'linux'), false);
  assert.equal(isPathInside('/a/b', '/a/b/../secret', 'linux'), false);
  assert.equal(isPathInside('C:\\Audit\\Src', 'c:\\audit\\src\\air-style\\token-fixture.mjs', 'win32'), true);
  assert.equal(isPathInside('C:\\Audit\\Src', 'c:\\AUDIT\\SECRET\\x.mjs', 'win32'), false);
});

test('serve: isPathInside resolves with explicit platform semantics, independent of host OS (M549)', () => {
  // win32: forward/backslash separators both split, case-insensitive fold.
  assert.equal(isPathInside('C:\\Audit\\Src', 'c:/audit/src/air-style/token-fixture.mjs', 'win32'), true);
  assert.equal(isPathInside('C:\\Audit\\Src', 'C:\\AUDIT\\SRC', 'win32'), true);
  assert.equal(isPathInside('C:\\Audit\\Src', 'C:\\Audit\\Src2\\x.mjs', 'win32'), false);
  assert.equal(isPathInside('C:\\Audit\\Src', 'C:\\Audit\\Src\\..\\Secret\\x.mjs', 'win32'), false);
  assert.equal(isPathInside('C:\\Audit\\Src', 'C:\\Audit\\Src\\sub\\..\\file.mjs', 'win32'), true);
  assert.equal(isPathInside('C:\\', 'C:\\a\\b.mjs', 'win32'), true);
  assert.equal(isPathInside('D:\\Audit\\Src', 'C:\\Audit\\Src\\x.mjs', 'win32'), false);
  // win32 UNC roots fold case-insensitively too.
  assert.equal(isPathInside('\\\\Server\\Share\\Audit', '\\\\SERVER\\share\\audit\\x.mjs', 'win32'), true);
  assert.equal(isPathInside('\\\\Server\\Share\\Audit', '\\\\Server\\Share\\Audit2\\x.mjs', 'win32'), false);
  // win32 relative pairs anchor consistently on any host.
  assert.equal(isPathInside('Audit\\Src', 'audit\\src\\x.mjs', 'win32'), true);
  assert.equal(isPathInside('Audit\\Src', 'Audit\\Src\\..\\Secret', 'win32'), false);

  // posix (linux/darwin/unknown): case-sensitive, slash separator only.
  assert.equal(isPathInside('/a/b', '/a/b/c.mjs', 'darwin'), true);
  assert.equal(isPathInside('/a/b', '/A/b/c.mjs', 'linux'), false);
  assert.equal(isPathInside('/A/B', '/a/b/c.mjs', 'darwin'), false);
  assert.equal(isPathInside('/a/b', '/a/b/sub/../c.mjs', 'linux'), true);
  assert.equal(isPathInside('/', '/a/b/c.mjs', 'linux'), true);
  assert.equal(isPathInside('a/b', 'a/b/c.mjs', 'linux'), true);
  assert.equal(isPathInside('a/b', 'a/b/../secret', 'linux'), false);
  assert.equal(isPathInside('/a/b', '/a/b/c.mjs', 'freebsd'), true);

  // Default platform (host) keeps working for native host paths.
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'air-pathinside-'));
  try {
    assert.equal(isPathInside(tmpRoot, path.join(tmpRoot, 'child.mjs')), true);
    assert.equal(isPathInside(tmpRoot, tmpRoot), true);
    assert.equal(isPathInside(tmpRoot, path.resolve(tmpRoot, '..', 'outside.mjs')), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('serve: isPathInside keeps relative dir working with absolute candidates (M549 r1)', async (t) => {
  const prevCwd = process.cwd();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'air-relcwd-'));
  t.after(() => {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(tmp, 'assets'));
  fs.writeFileSync(path.join(tmp, 'assets', 'hello.txt'), 'hello');
  fs.mkdirSync(path.join(tmp, 'myfonts'));
  fs.writeFileSync(path.join(tmp, 'myfonts', 'arial.ttf'), 'fake');
  process.chdir(tmp);

  // Relative baseDir + absolute candidate from host path.resolve must contain.
  assert.equal(isPathInside('assets', path.resolve('assets', 'hello.txt')), true);
  assert.equal(isPathInside('assets', path.resolve('assets', '..', 'outside.txt')), false);

  const mounted = resolveRequestPath('/m/hello.txt', { mounts: [{ prefix: '/m', dir: 'assets' }] });
  assert.equal(mounted.ok, true);
  assert.equal(mounted.filePath, path.resolve(tmp, 'assets', 'hello.txt'));

  const fonts = listAvailableFonts(['myfonts']);
  assert.equal(fonts.length, 1);
  assert.equal(fonts[0].name, 'arial.ttf');

  // Win32 root-relative inputs anchor deterministically at C:\, never cwd drive.
  assert.equal(isPathInside('\\foo', 'C:\\foo\\bar', 'win32'), true);
  assert.equal(isPathInside('/foo', 'C:\\foo\\bar\\x.mjs', 'win32'), true);
  assert.equal(isPathInside('\\foo', 'D:\\foo\\bar', 'win32'), false);
  process.chdir(os.tmpdir());
  assert.equal(isPathInside('\\foo', 'C:\\foo\\bar', 'win32'), true);
  assert.equal(isPathInside('\\foo', 'D:\\foo\\bar', 'win32'), false);

  process.chdir(prevCwd);
});

test('serve: resolveRequestPath maps root, demo, src and crates to correct roots', () => {
  const rootRes = resolveRequestPath('/');
  assert.equal(rootRes.ok, true);
  assert.equal(rootRes.filePath, path.join(DEFAULT_DEMO_ROOT, 'index.html'));

  const boot = resolveRequestPath('/boot.mjs?cache=1');
  assert.equal(boot.ok, true);
  assert.equal(boot.filePath, path.join(DEFAULT_DEMO_ROOT, 'boot.mjs'));

  const asm = resolveRequestPath('/src/air-assembly/assembly.mjs');
  assert.equal(asm.ok, true);
  assert.equal(asm.filePath, path.join(AUDIT_ROOT, 'src', 'air-assembly', 'assembly.mjs'));
  assert.ok(fs.existsSync(asm.filePath));

  const wasm = resolveRequestPath('/crates/audit-core/dist/audit_core.wasm');
  assert.equal(wasm.ok, true);
  assert.equal(wasm.filePath, path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  assert.ok(fs.existsSync(wasm.filePath));

  const deep = resolveRequestPath('/demo/air1-static/styles.css');
  assert.equal(deep.ok, true);
  assert.equal(deep.filePath, path.join(DEFAULT_DEMO_ROOT, 'styles.css'));
});

test('serve: path traversal and malformed URL attempts are rejected fail-closed', () => {
  const badUrls = [
    '/../package.json',
    '/../../AGENTS.md',
    '/src/../../package.json',
    '/src/%2e%2e/%2e%2e/package.json',
    '/src/%2E%2E%2Fpackage.json',
    '/src/..%2f..%2fpackage.json',
    '/..\\package.json',
    '/src\\..\\package.json',
    '//etc/passwd',
    '/%00boot.mjs',
    '/%E0%A4%A',
  ];
  for (const url of badUrls) {
    const r = resolveRequestPath(url);
    assert.equal(r.ok, false, `expected rejection for ${url}`);
    assert.ok(r.status === 400 || r.status === 403, `unexpected status ${r.status} for ${url}`);
  }
});

test('serve: /__fonts/manifest.json lists only present fonts and traversal font names rejected', () => {
  const manifest = resolveRequestPath('/__fonts/manifest.json', { fontDirs: [] });
  assert.equal(manifest.ok, true);
  assert.deepEqual(manifest.virtualJson, { fonts: [] });

  const badFont = resolveRequestPath('/__fonts/..%2f..%2fsecret.ttf', { fontDirs: [] });
  assert.equal(badFont.ok, false);

  const weirdFont = resolveRequestPath('/__fonts/sub/dir.ttf', { fontDirs: [] });
  assert.equal(weirdFont.ok, false);

  const found = listAvailableFonts([path.join(os.tmpdir(), 'definitely-not-a-font-dir-m535')]);
  assert.deepEqual(found, []);
});

test('serve: HTTP server on ephemeral port serves HTML/MJS/WASM with correct MIME and guards', async (t) => {
  const srv = await startStaticServer({ port: 0, host: '127.0.0.1' });
  t.after(async () => { await srv.close(); });
  assert.match(srv.url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.ok(srv.port > 0);

  const html = await fetch(`${srv.url}/`);
  assert.equal(html.status, 200);
  assert.match(html.headers.get('content-type'), /text\/html/);
  const htmlText = await html.text();
  assert.match(htmlText, /boot\.mjs/);

  const mjs = await fetch(`${srv.url}/boot.mjs`);
  assert.equal(mjs.status, 200);
  assert.match(mjs.headers.get('content-type'), /javascript/);
  await mjs.text();

  const css = await fetch(`${srv.url}/styles.css`);
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type'), /text\/css/);

  const wasm = await fetch(`${srv.url}/crates/audit-core/dist/audit_core.wasm`);
  assert.equal(wasm.status, 200);
  assert.equal(wasm.headers.get('content-type'), 'application/wasm');
  const wasmBytes = new Uint8Array(await wasm.arrayBuffer());
  assert.deepEqual(Array.from(wasmBytes.subarray(0, 4)), [0x00, 0x61, 0x73, 0x6d]);

  const favicon = await fetch(`${srv.url}/favicon.ico`);
  assert.equal(favicon.status, 204);

  const missing = await fetch(`${srv.url}/nope-does-not-exist.mjs`);
  assert.equal(missing.status, 404);

  const rawStatus = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: srv.port, path: '/src/%2e%2e/%2e%2e/package.json' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  assert.equal(rawStatus, 403);

  const post = await fetch(`${srv.url}/`, { method: 'POST' });
  assert.equal(post.status, 405);
});

test('serve: custom demoRoot serves fixture files and enforces containment', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'air-serve-fixture-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.writeFileSync(path.join(tmp, 'index.html'), '<!doctype html><canvas id="air-canvas"></canvas>');
  fs.writeFileSync(path.join(tmp, 'secret.txt'), 'secret');

  const srv = await startStaticServer({ port: 0, demoRoot: tmp, auditRoot: path.join(tmp, 'src-root'), fontDirs: [] });
  t.after(async () => { await srv.close(); });

  const r = await fetch(`${srv.url}/`);
  assert.equal(r.status, 200);
  assert.match(await r.text(), /air-canvas/);

  const rawTraversalStatus = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: srv.port, path: '/src/../secret.txt' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  assert.equal(rawTraversalStatus, 403);

  const encodedTraversalStatus = await new Promise((resolve, reject) => {
    const req = http.get({ hostname: '127.0.0.1', port: srv.port, path: '/src/%2e%2e/secret.txt' }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
  });
  assert.equal(encodedTraversalStatus, 403);

  await srv.close();
  // Idempotent close.
  await srv.close();
});
