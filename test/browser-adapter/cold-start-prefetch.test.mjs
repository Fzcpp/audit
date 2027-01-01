import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import cp from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  CORE_WASM_REL_PATH,
  renderGameIndexHtml,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { fetchAdapterCoreWasmBytes } from '../../tools/browser-adapter/runtime/air-adapter.mjs';
import {
  DEFAULT_CHROME_PATH,
  acquireBrowserSlot,
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  findMainRepoRoot,
  removeDirWithRetry,
  resolveChromePath,
} from '../../tools/air-demo/run-headless.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const EXPECTED_PREFETCH_PATH = '/audit/__engine/crates/audit-core/dist/audit_core.wasm';
const EXPECTED_PREFETCH_SUFFIX = `/__engine/${CORE_WASM_REL_PATH}`;

function makeWasmArrayBuffer(byteLength = 16, fill = 7) {
  const buf = new ArrayBuffer(byteLength);
  const view = new Uint8Array(buf);
  view.set(WASM_MAGIC, 0);
  for (let i = 4; i < byteLength; i += 1) view[i] = fill & 0xff;
  return buf;
}

function extractScripts(html) {
  const matches = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) matches.push({ attrs: m[1], code: m[2] });
  return matches;
}

function runClassicScriptInSandbox(code, { fetchImpl, href = 'http://example.test/audit/brick-breaker/index.html', baseURI } = {}) {
  const fetchCalls = [];
  const intervals = [];
  const sandbox = {
    window: {},
    document: {
      baseURI: baseURI === undefined ? href : baseURI,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      createElement() { return { setAttribute() {}, parentNode: null }; },
      head: { appendChild() {} },
      getElementById() { return null; },
    },
    location: { href },
    URL,
    Uint8Array,
    Promise,
    setInterval(fn, ms) { intervals.push({ fn, ms }); return 1; },
    clearInterval() {},
    fetch(url, init) {
      fetchCalls.push({ url: String(url), init });
      return fetchImpl(url, init);
    },
  };
  vm.runInNewContext(code, sandbox);
  return { sandbox, fetchCalls };
}

function assertNoForbiddenHtmlContracts(html) {
  assert.equal((html.match(/<script\b/g) || []).length, 2, '宿主页必须恰好 2 个 <script');
  assert.equal((html.match(/<\/script>/g) || []).length, 2, '宿主页必须恰好 2 个 </script>');
  assert.equal(html.includes('https://'), false, '宿主页不得含 https://');
  assert.equal(/["']\/__engine\//.test(html), false, '宿主页不得含引号紧跟 /__engine/');
  assert.equal(/generatedAt/i.test(html), false, '宿主页不得含 generatedAt');
  assert.equal(/20\d\d-\d\d-\d\dT/.test(html), false, '宿主页不得含 ISO 时间戳');
  assert.equal(/[A-Za-z]:\\/.test(html), false, '宿主页不得含盘符路径');
  assert.equal(/[A-Za-z]:\//.test(html), false, '宿主页不得含 D:/ 盘符路径');
  assert.equal(/file:\/\//i.test(html), false, '宿主页不得含 file://');
  assert.equal(html.includes('/Users/'), false);
  assert.equal(html.includes('/home/'), false);
  assert.equal(html.includes('<link rel="icon" href="data:,">'), true);
  for (const forbidden of [
    'data-au-b',
    'data-au-t',
    '__audit/overlay.mjs',
    'overlay.mjs',
    'overrides.json',
    '已回退原 DOM',
    'injectOverlayScript',
  ]) {
    assert.equal(html.includes(forbidden), false, `宿主页不得含 ${forbidden}`);
  }
}

test('宿主页契约：恰好 2 个 script 标签，第一个经典 script 携带 __auditWasmPre 且满足全部字符串红线', () => {
  const scene = {
    schema: 'audit-air1-project/2',
    gameId: 'brick-breaker',
    title: 'Brick Breaker',
    entry: 'index.html',
    engineBase: '../__engine/',
    gameBase: './game/',
    mode: 'air1-webgl2',
  };
  const html = renderGameIndexHtml({ title: scene.title, scene });
  assertNoForbiddenHtmlContracts(html);
  const scripts = extractScripts(html);
  assert.equal(scripts.length, 2);
  assert.equal(scripts[0].attrs.trim(), '', '第一个 script 必须是经典 script');
  assert.equal(scripts[1].attrs.includes('type="module"'), true, '第二个 script 必须是 module');
  assert.equal(scripts[0].code.includes('__auditWasmPre'), true, '第一个经典 script 必须挂载 __auditWasmPre');
  assert.equal(scripts[0].code.includes('../__engine/crates/audit-core/dist/audit_core.wasm'), true);
  assert.equal(/<script\b/i.test(scripts[0].code), false, '第一个 script 源码内部不得出现 <script 子串');
  assert.equal(/<\/script/i.test(scripts[0].code), false, '第一个 script 源码内部不得出现 </script 子串');
  assert.equal(/background:#[0-9a-fA-F]{3,8}\}/.test(scripts[0].code), false, 'JS 不得含 background:#xxxxxx} 样式串');

  const customHtml = renderGameIndexHtml({ title: scene.title, scene, backgroundColor: '#102030' });
  const baseHtml = renderGameIndexHtml({ title: scene.title, scene, backgroundColor: '#05080f' });
  assert.equal(customHtml.replace('background:#102030}', 'background:#05080f}'), baseHtml, '只有 background 颜色可随参数变化');
});

test('第一个经典 script 在 VM 中立即发起 1 次 plain wasm fetch 并 resolve 合法 wasm ArrayBuffer', async () => {
  const scene = { gameId: 'brick-breaker', title: 'Brick Breaker', entry: 'index.html' };
  const html = renderGameIndexHtml({ title: scene.title, scene });
  const { code } = extractScripts(html)[0];
  const wasmBuf = makeWasmArrayBuffer(16, 9);
  const { sandbox, fetchCalls } = runClassicScriptInSandbox(code, {
    fetchImpl: async (url, init) => {
      assert.equal(init && init.credentials, 'same-origin');
      assert.equal(String(url), 'http://example.test/audit/__engine/crates/audit-core/dist/audit_core.wasm');
      return { ok: true, status: 200, arrayBuffer: async () => wasmBuf };
    },
  });

  assert.equal(fetchCalls.length, 1, '经典 script 同步执行期只发起一次 fetch');
  assert.equal(new URL(fetchCalls[0].url).pathname, EXPECTED_PREFETCH_PATH);
  assert.equal(new URL(fetchCalls[0].url).pathname.endsWith(EXPECTED_PREFETCH_SUFFIX), true);
  assert.equal(EXPECTED_PREFETCH_PATH, new URL('../__engine/' + CORE_WASM_REL_PATH, 'http://example.test/audit/brick-breaker/index.html').pathname);

  const pre = sandbox.window.__auditWasmPre;
  assert.ok(pre && typeof pre === 'object', 'window.__auditWasmPre 已挂载');
  assert.equal(pre.url, fetchCalls[0].url);
  assert.equal(pre.consumed, false);
  const resolved = await pre.promise;
  assert.equal(Object.prototype.toString.call(resolved), '[object ArrayBuffer]', 'prefetch promise resolve 为 ArrayBuffer');
  assert.equal(resolved.byteLength, 16);
  assert.deepEqual(Array.from(new Uint8Array(resolved).subarray(0, 4)), WASM_MAGIC);

  // 非 ok 响应（404 等）resolve null 且不抛错
  const notOk = runClassicScriptInSandbox(code, {
    fetchImpl: async () => ({ ok: false, status: 404, arrayBuffer: async () => makeWasmArrayBuffer() }),
  });
  assert.equal(await notOk.sandbox.window.__auditWasmPre.promise, null);

  // fetch reject 时 resolve null 且不产生 unhandledrejection
  const rejected = runClassicScriptInSandbox(code, {
    fetchImpl: async () => { throw new Error('network down'); },
  });
  assert.equal(await rejected.sandbox.window.__auditWasmPre.promise, null);

  // 非 wasm 魔数内容（如 HTML 404 页 200）resolve null
  const badMagic = runClassicScriptInSandbox(code, {
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode('<!doctype html><html></html>').buffer,
    }),
  });
  assert.equal(await badMagic.sandbox.window.__auditWasmPre.promise, null);

  // 缺少 fetch 能力时 fail-open，不抛错也不挂残缺 promise
  const noFetchSandbox = {
    window: {},
    document: {
      baseURI: 'http://example.test/a/index.html',
      documentElement: { setAttribute() {}, removeAttribute() {} },
      createElement() { return { setAttribute() {}, parentNode: null }; },
      head: { appendChild() {} },
      getElementById() { return null; },
    },
    location: { href: 'http://example.test/a/index.html' },
    URL,
    Uint8Array,
    Promise,
    setInterval: () => 1,
    clearInterval: () => {},
  };
  vm.runInNewContext(code, noFetchSandbox);
  assert.equal(noFetchSandbox.window.__auditWasmPre, undefined);
});

test('fetchAdapterCoreWasmBytes 消费同 URL 预取字节：零二次 plain 请求、清理 __auditWasmPre、类型与返回值一致', async (t) => {
  const scene = { gameId: 'brick-breaker', title: 'Brick Breaker', entry: 'index.html' };
  const html = renderGameIndexHtml({ title: scene.title, scene });
  const { code } = extractScripts(html)[0];
  const pageHref = 'https://pages.example.test/lowpoly-game/audit/brick-breaker/index.html';
  const expectedCoreUrl = 'https://pages.example.test/lowpoly-game/audit/__engine/crates/audit-core/dist/audit_core.wasm';

  await t.test('命中预取：env.fetch 对 plain wasm 0 次，返回 plain 字节且 __auditWasmPre 置 null', async () => {
    const preBuf = makeWasmArrayBuffer(32, 0x2a);
    const vmRun = runClassicScriptInSandbox(code, {
      href: pageHref,
      fetchImpl: async (url) => {
        assert.equal(String(url), expectedCoreUrl);
        return { ok: true, status: 200, arrayBuffer: async () => preBuf };
      },
    });
    const holder = vmRun.sandbox.window;
    const pre = holder.__auditWasmPre;
    const prevGlobalPre = globalThis.__auditWasmPre;
    try {
      const envCalls = [];
      const env = {
        fetch: async (url) => {
          envCalls.push(String(url));
          throw new Error(`env.fetch must not run for prefetched plain wasm: ${url}`);
        },
      };
      const out = await fetchAdapterCoreWasmBytes(env, expectedCoreUrl, { window: holder, baseHref: pageHref });
      assert.equal(out.source, 'plain');
      assert.equal(out.url, expectedCoreUrl);
      assert.equal(out.bytes instanceof Uint8Array, true);
      assert.deepEqual(Array.from(out.bytes), Array.from(new Uint8Array(preBuf)));
      assert.equal(out.compressedBytes, preBuf.byteLength);
      assert.equal(out.decompressedBytes, preBuf.byteLength);
      assert.equal(envCalls.filter((u) => u === expectedCoreUrl).length, 0, '不得二次请求 plain wasm');
      assert.equal(holder.__auditWasmPre, null, '消费后挂载处 __auditWasmPre 清空');
      assert.equal(pre.consumed, true);
      assert.equal(prevGlobalPre, undefined);
    } finally {
      if (prevGlobalPre === undefined) delete globalThis.__auditWasmPre;
      else globalThis.__auditWasmPre = prevGlobalPre;
    }
  });

  await t.test('挂载在 globalThis 上同样命中，且消费后 globalThis.__auditWasmPre === null', async () => {
    const preBuf = makeWasmArrayBuffer(16, 0x11);
    const preObj = { url: expectedCoreUrl, promise: Promise.resolve(preBuf), consumed: false };
    const holder = { __auditWasmPre: preObj };
    const prev = globalThis.__auditWasmPre;
    globalThis.__auditWasmPre = preObj;
    try {
      const envCalls = [];
      const out = await fetchAdapterCoreWasmBytes({ fetch: async (u) => { envCalls.push(String(u)); throw new Error('no'); } }, expectedCoreUrl, {
        window: holder,
        baseHref: pageHref,
      });
      assert.equal(out.source, 'plain');
      assert.equal(out.bytes.byteLength, preBuf.byteLength);
      assert.equal(envCalls.length, 0);
      assert.equal(holder.__auditWasmPre, null);
      assert.equal(globalThis.__auditWasmPre, null);
    } finally {
      if (prev === undefined) delete globalThis.__auditWasmPre;
      else globalThis.__auditWasmPre = prev;
    }
  });

  await t.test('URL 不匹配（不同路径或其它资源）不消费预取、不置 null，走正常 env.fetch', async () => {
    const sentinelPromise = Promise.resolve(makeWasmArrayBuffer());
    const holder = { __auditWasmPre: { url: 'https://other.example.test/__engine/crates/audit-core/dist/audit_core.wasm', promise: sentinelPromise, consumed: false } };
    const envCalls = [];
    const normalBytes = makeWasmArrayBuffer(12, 3);
    const env = {
      fetch: async (url) => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => { envCalls.push(String(url)); return normalBytes; },
      }),
    };
    const out = await fetchAdapterCoreWasmBytes(env, expectedCoreUrl, { window: holder, baseHref: pageHref });
    assert.equal(out.source, 'plain');
    assert.deepEqual(envCalls, [expectedCoreUrl]);
    assert.equal(holder.__auditWasmPre.promise, sentinelPromise);
    assert.equal(holder.__auditWasmPre.consumed, false);

    // 非 plain wasm 资源 URL（例如游戏脚本）绝不命中预取
    const outOther = await fetchAdapterCoreWasmBytes(env, 'https://pages.example.test/lowpoly-game/audit/brick-breaker/game/main.js', { window: holder, baseHref: pageHref });
    assert.equal(outOther.source, 'plain');
    assert.equal(envCalls.length, 2);
    assert.equal(holder.__auditWasmPre.consumed, false);
  });

  await t.test('预取 resolve null（预取 404/坏头）时回退正常 env.fetch，不抛错', async () => {
    const holder = { __auditWasmPre: { url: expectedCoreUrl, promise: Promise.resolve(null), consumed: false } };
    const fallbackBytes = makeWasmArrayBuffer(20, 5);
    const envCalls = [];
    const env = {
      fetch: async (url) => {
        envCalls.push(String(url));
        return { ok: true, status: 200, arrayBuffer: async () => fallbackBytes.slice(0) };
      },
    };
    const out = await fetchAdapterCoreWasmBytes(env, expectedCoreUrl, { window: holder, baseHref: pageHref });
    assert.equal(out.source, 'plain');
    assert.deepEqual(envCalls, [expectedCoreUrl], '预取失败回退恰好 1 次 env.fetch');
    assert.deepEqual(Array.from(out.bytes), Array.from(new Uint8Array(fallbackBytes)));
    assert.equal(holder.__auditWasmPre, null);
  });

  await t.test('预取 promise reject 时 fail-open 回退正常 env.fetch', async () => {
    const holder = { __auditWasmPre: { url: expectedCoreUrl, promise: Promise.reject(new Error('abort')), consumed: false } };
    const fallbackBytes = makeWasmArrayBuffer(16, 6);
    const envCalls = [];
    const env = {
      fetch: async (url) => {
        envCalls.push(String(url));
        return { ok: true, status: 200, arrayBuffer: async () => fallbackBytes.slice(0) };
      },
    };
    const out = await fetchAdapterCoreWasmBytes(env, expectedCoreUrl, { window: holder, baseHref: pageHref });
    assert.equal(out.source, 'plain');
    assert.deepEqual(Array.from(out.bytes), Array.from(new Uint8Array(fallbackBytes)));
    assert.equal(envCalls.length, 1, '预取 reject 回退恰好 1 次 env.fetch');
    assert.equal(holder.__auditWasmPre, null);
  });

  await t.test('预取与正常 fetch 均失败时保持原有 plain → .wasm.br → typed error 语义', async () => {
    const holder = { __auditWasmPre: { url: expectedCoreUrl, promise: Promise.resolve(null), consumed: false } };
    const envCalls = [];
    await assert.rejects(
      () => fetchAdapterCoreWasmBytes({ fetch: async (u) => { envCalls.push(String(u)); return { ok: false, status: 404 }; } }, expectedCoreUrl, { window: holder, baseHref: pageHref }),
      (err) => err && err.code === 'ADAPTER_CORE_WASM_FETCH_FAILED',
    );
    assert.deepEqual(envCalls, [expectedCoreUrl]);
    assert.equal(holder.__auditWasmPre, null);
  });
});

// 真实 Chrome 延迟 bundle 服务端到端验证：
// 默认 node --test 绝不启动浏览器；显式 AUDIT_COLD_START_CHROME=1（及可选 AUDIT_COLD_START_OUT=<预构建 outRoot>）时运行。
// 未提供 AUDIT_COLD_START_OUT 时，用 AUDIT_COLD_START_GAMES_ROOT 构建到系统临时目录（前缀 m822-wasmparallel-）。
const RUN_CHROME_E2E = process.env.AUDIT_COLD_START_CHROME === '1';

test('真实 Chrome：t=0 .wasm.br 解压预取与延迟 .mjs.br bundle 并发重叠、各 1 次网络请求且不拉 plain、ready=true 且 __auditWasmPre 释放', { timeout: 180000 }, async (t) => {
  if (!RUN_CHROME_E2E) {
    t.skip('未设置 AUDIT_COLD_START_CHROME=1（浏览器门默认关闭，避免无槽启动 Chrome）');
    return;
  }

  const chromeResolved = resolveChromePath({ chromePath: process.env.CHROME || DEFAULT_CHROME_PATH });
  if (!chromeResolved.ok) {
    t.skip(`Chrome 不可用：${chromeResolved.reason}`);
    return;
  }

  const mainRoot = findMainRepoRoot('D:/Projects2027/lowpoly-game');
  const slot = await acquireBrowserSlot({
    mainRoot,
    cwd: mainRoot,
    maxSlots: 2,
    slotWaitMs: 2000,
    owner: 'm822-wasmparallel',
  });
  assert.equal(slot.ok, true, `获取浏览器槽失败：${slot.reason}`);

  const tmpPrefix = path.join(os.tmpdir(), 'm822-wasmparallel-');
  let profileDir = null;
  let ownedOutRoot = null;
  let child = null;
  let cdp = null;
  let server = null;

  try {
    const gameId = process.env.AUDIT_COLD_START_GAME || 'brick-breaker';
    let outRoot = process.env.AUDIT_COLD_START_OUT ? path.resolve(process.env.AUDIT_COLD_START_OUT) : null;
    if (!outRoot) {
      const gamesRoot = process.env.AUDIT_COLD_START_GAMES_ROOT || 'D:/Projects2027/lowpoly-game/out/smoke-games';
      ownedOutRoot = fs.mkdtempSync(tmpPrefix);
      outRoot = ownedOutRoot;
      const buildArgs = [
        '--max-old-space-size=3072',
        path.join(AUDIT_ROOT, 'tools/browser-adapter/build-game-adapter.mjs'),
        '--game', gameId,
        '--games-root', gamesRoot,
        '--out-root', outRoot,
        '--engine-root', AUDIT_ROOT,
        '--font', 'C:/Windows/Fonts/msyh.ttc',
        '--font-fallback', 'C:/Windows/Fonts/seguisym.ttf',
        '--font-fallback', 'C:/Windows/Fonts/arial.ttf',
      ];
      const built = cp.spawnSync(process.execPath, buildArgs, { cwd: AUDIT_ROOT, encoding: 'utf8', timeout: 120000 });
      assert.equal(built.status, 0, `构建 ${gameId} 适配产物失败：${built.stderr}`);
    }

    const bundleRel = path.join(outRoot, '__engine', 'air-adapter.bundle.mjs');
    const bundleBuf = fs.readFileSync(bundleRel);
    const bundleBrRel = `${bundleRel}.br`;
    const bundleBrBuf = fs.readFileSync(bundleBrRel);
    const BUNDLE_DELAY_MS = 1800;
    const serverEvents = [];
    const mimeTypes = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'text/javascript; charset=utf-8',
      '.mjs': 'text/javascript; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.wasm': 'application/wasm',
      '.br': 'application/octet-stream',
      '.faf1': 'application/octet-stream',
      '.apr1': 'application/octet-stream',
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.gif': 'image/gif',
      '.svg': 'image/svg+xml',
      '.mp3': 'audio/mpeg',
      '.ogg': 'audio/ogg',
      '.wav': 'audio/wav',
      '.ttf': 'font/ttf',
    };

    const resolveFile = (pathname) => {
      let decoded;
      try { decoded = decodeURIComponent(pathname); } catch { return null; }
      if (decoded.includes('\0') || decoded.includes('..')) return null;
      const rel = decoded.replace(/^\/+/, '');
      const candidates = [];
      if (rel.startsWith('__engine/')) candidates.push(path.join(outRoot, rel));
      if (rel.startsWith(`${gameId}/`)) candidates.push(path.join(outRoot, rel));
      if (rel === 'favicon.ico') return null;
      if (!rel.startsWith(`${gameId}/`) && !rel.startsWith('__engine/')) {
        candidates.push(path.join(outRoot, gameId, rel));
        candidates.push(path.join(outRoot, rel));
      }
      for (const abs of candidates) {
        const norm = path.resolve(abs);
        if (!norm.startsWith(path.resolve(outRoot) + path.sep)) continue;
        if (fs.existsSync(norm) && fs.statSync(norm).isFile()) return norm;
      }
      return null;
    };

    server = http.createServer((req, res) => {
      const urlObj = new URL(req.url, 'http://127.0.0.1');
      const fileAbs = resolveFile(urlObj.pathname);
      const t0 = performance.now();
      if (!fileAbs) {
        serverEvents.push({ path: urlObj.pathname, status: 404, startMs: t0, endMs: t0 });
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
        return;
      }
      const isBundle = fileAbs === bundleRel || fileAbs === bundleBrRel;
      const ext = path.extname(fileAbs).toLowerCase();
      const body = fileAbs === bundleBrRel
        ? bundleBrBuf
        : (fileAbs === bundleRel ? bundleBuf : fs.readFileSync(fileAbs));
      serverEvents.push({ path: urlObj.pathname, status: 200, isBundle, startMs: t0 });
      const write = () => {
        res.writeHead(200, {
          'content-type': mimeTypes[ext] || 'application/octet-stream',
          'content-length': body.byteLength,
          'cache-control': 'no-store',
        });
        res.end(body);
        serverEvents[serverEvents.length - 1].endMs = performance.now();
      };
      if (isBundle) setTimeout(write, BUNDLE_DELAY_MS);
      else write();
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    const pageUrl = `http://127.0.0.1:${port}/${gameId}/index.html`;

    profileDir = fs.mkdtempSync(`${tmpPrefix}profile-`);
    const chromeArgs = buildChromeArgs({
      userDataDir: profileDir,
      width: 960,
      height: 640,
      url: 'about:blank',
      extraArgs: ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows'],
    });
    child = cp.spawn(chromeResolved.path, chromeArgs, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderrText = '';
    let exited = false;
    child.once('exit', () => { exited = true; });
    child.stderr.on('data', (d) => { stderrText = (stderrText + String(d)).slice(-65536); });
    child.once('error', (err) => { stderrText += `\nspawn error: ${err.message}`; });

    const wsDeadline = Date.now() + 15000;
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (!wsUrl && !exited) {
        try {
          const content = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
          if (content.length >= 2 && content[0]) wsUrl = `ws://127.0.0.1:${content[0]}${content[1]}`;
        } catch { /* not yet */ }
      }
      if (!wsUrl) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(wsUrl, `Chrome DevTools 端点超时：${stderrText.slice(-500)}`);

    cdp = createCdpClient(wsUrl, { callTimeoutMs: 20000 });
    await cdp.connect();
    const targets = await cdp.send('Target.getTargets');
    const pageTarget = (targets.targetInfos || []).find((x) => x.type === 'page');
    assert.ok(pageTarget, '未找到 page target');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: pageTarget.targetId, flatten: true });

    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);

    // 运行时探测本机 Chrome 是否原生支持 DecompressionStream('brotli')：
    // Chrome 159 稳定版不支持（构造抛 TypeError），此时代码必须先零网络特性检测再回退 plain，
    // .br 请求数必须为 0；支持的未来 Chrome 走 .wasm.br/.mjs.br 单请求路径。
    const probeRes = await cdp.send('Runtime.evaluate', {
      expression: '(function(){if(typeof DecompressionStream!=="function")return false;try{var ds=new DecompressionStream("brotli");try{if(ds&&ds.readable&&typeof ds.readable.cancel==="function")ds.readable.cancel().catch(function(){});}catch(e){}return true;}catch(e){return false;}})()',
      returnByValue: true,
    }, sessionId);
    const supportsBrotliDS = probeRes && probeRes.result && probeRes.result.value === true;

    const pageRequests = new Map();
    const requests = [];
    let navStartMonoMs = null;
    let timeOriginPerf = null;

    cdp.on('Network.requestWillBeSent', (p) => {
      if (sessionId && p.sessionId && p.sessionId !== sessionId) return;
      if (p.type === 'Document' && navStartMonoMs === null) navStartMonoMs = p.timestamp * 1000;
      const nowPerf = timeOriginPerf !== null && navStartMonoMs !== null ? performance.now() - navStartMonoMs : null;
      const rec = {
        requestId: p.requestId,
        url: p.request.url,
        type: p.type || null,
        timestampMonoMs: p.timestamp * 1000,
        relativeMs: navStartMonoMs !== null ? p.timestamp * 1000 - navStartMonoMs : nowPerf,
        wallTimeMs: p.wallTime * 1000,
        finishedMonoMs: null,
      };
      requests.push(rec);
      pageRequests.set(p.requestId, rec);
    });
    cdp.on('Network.loadingFinished', (p) => {
      const rec = pageRequests.get(p.requestId);
      if (rec) rec.finishedMonoMs = p.timestamp * 1000;
    });

    const tNavNode = performance.now();
    await cdp.send('Page.navigate', { url: pageUrl }, sessionId);

    // 等 Navigation Timing 可用后同步 timeOrigin 与 CDP monotonic 时钟
    const originDeadline = Date.now() + 5000;
    while (timeOriginPerf === null && Date.now() < originDeadline) {
      const r = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ timeOrigin: performance.timeOrigin, now: performance.now() })',
        returnByValue: true,
      }, sessionId);
      const val = r && r.result && typeof r.result.value === 'string' ? JSON.parse(r.result.value) : null;
      if (val && typeof val.timeOrigin === 'number' && val.timeOrigin > 0) timeOriginPerf = val.timeOrigin;
      else await new Promise((res2) => setTimeout(res2, 20));
    }

    // 等 ready 或 error（超时 60s）
    const readyDeadline = Date.now() + 60000;
    let state = null;
    while (Date.now() < readyDeadline) {
      const r = await cdp.send('Runtime.evaluate', {
        expression: 'JSON.stringify({ ready: !!(window.__auditAdapter && window.__auditAdapter.ready), error: (window.__auditAdapter && window.__auditAdapter.error) || null, preType: typeof globalThis.__auditWasmPre })',
        returnByValue: true,
      }, sessionId);
      if (r && r.result && typeof r.result.value === 'string') {
        state = JSON.parse(r.result.value);
        if (state.ready || state.error) break;
      }
      await new Promise((res2) => setTimeout(res2, 100));
    }

    assert.ok(state && state.ready === true, `60s 内 __auditAdapter.ready 未变 true：${JSON.stringify(state)}`);
    assert.equal(state.error, null, `__auditAdapter.error 必须为 null：${JSON.stringify(state.error)}`);
    assert.equal(state.preType, 'object', 'ready 后 globalThis.__auditWasmPre 应为 null（typeof null === "object"）或 undefined');

    // 再核 undefined/null 值本身
    const preValRes = await cdp.send('Runtime.evaluate', {
      expression: 'globalThis.__auditWasmPre === null || globalThis.__auditWasmPre === undefined',
      returnByValue: true,
    }, sessionId);
    assert.equal(preValRes.result.value, true, 'ready 后 globalThis.__auditWasmPre 必须为 null 或 undefined');

    const pagePerf = await cdp.send('Runtime.evaluate', {
      expression: 'JSON.stringify(performance.getEntriesByType("resource").filter(e => e.name.indexOf("audit_core.wasm") !== -1 || e.name.indexOf("air-adapter.bundle.mjs") !== -1).map(e => ({ name: e.name, startTime: e.startTime, responseEnd: e.responseEnd })))',
      returnByValue: true,
    }, sessionId);
    const perfResources = JSON.parse(pagePerf.result.value || '[]');

    const wasmBrReqs = requests.filter((r) => r.url.endsWith('audit_core.wasm.br'));
    const wasmReqs = requests.filter((r) => r.url.includes('audit_core.wasm') && !r.url.endsWith('.br'));
    const bundleBrReqs = requests.filter((r) => r.url.endsWith('air-adapter.bundle.mjs.br'));
    const bundleReqs = requests.filter((r) => r.url.endsWith('air-adapter.bundle.mjs'));
    if (supportsBrotliDS) {
      assert.equal(bundleBrReqs.length, 1, 'brotli bundle 应只请求 1 次');
      assert.equal(bundleReqs.length, 0, 'brotli 成功路径不得再请求 plain bundle');
      assert.equal(wasmBrReqs.length, 1, 'brotli wasm 预取应只请求 1 次');
      assert.equal(wasmReqs.length, 0, 'brotli 成功路径不得再请求 plain wasm');
    } else {
      // Chrome 159 等不支持 DS('brotli')：特性检测先于任何 .br 请求，0 次 .br 浪费，plain 各恰好 1 次；
      // 线上 GitHub Pages 由 CDN 做 HTTP gzip 传输压缩（不宣称本地 Chrome 159 降低线传字节）。
      assert.equal(bundleBrReqs.length, 0, `不支持 DS('brotli') 时不得发出 .mjs.br 请求，实测 ${bundleBrReqs.length}`);
      assert.equal(bundleReqs.length, 1, `不支持 DS('brotli') 时 plain bundle.mjs 恰好 1 次，实测 ${bundleReqs.length}`);
      assert.equal(wasmBrReqs.length, 0, `不支持 DS('brotli') 时不得发出 .wasm.br 请求，实测 ${wasmBrReqs.length}`);
      assert.equal(wasmReqs.length, 1, `不支持 DS('brotli') 时 plain audit_core.wasm 恰好 1 次（消费端零二次重拉），实测 ${wasmReqs.length}`);
    }

    const bundleServerEv = serverEvents.find((e) => e.isBundle && e.endMs !== undefined);
    assert.ok(bundleServerEv, 'server 应完成 bundle 响应写出');
    const serverBundleStartMono = bundleServerEv.startMs;
    const serverBundleEndMono = bundleServerEv.endMs;
    // server performance.now() 与 Chrome monotonic clock 同基于系统启动单调时钟（Windows QPC），
    // 但 CDP Network timestamp 是 Chrome process monotonic seconds，用 bundle 请求 timestamp 对齐相对关系：
    const bundleReq = supportsBrotliDS ? bundleBrReqs[0] : bundleReqs[0];
    const bundleFinishedRec = requests.find((r) => r.requestId === bundleReq.requestId);
    assert.ok(bundleFinishedRec && bundleFinishedRec.finishedMonoMs !== null, 'bundle 必须有 loadingFinished');
    const wasmReq = supportsBrotliDS ? wasmBrReqs[0] : wasmReqs[0];
    assert.ok(wasmReq, `必须有 ${supportsBrotliDS ? 'audit_core.wasm.br' : 'plain audit_core.wasm'} 请求`);
    const wasmRelToBundleFinishMs = wasmReq.timestampMonoMs - bundleFinishedRec.finishedMonoMs;
    const bundleRelToNavMs = bundleReq.relativeMs;
    const wasmRelToNavMs = navStartMonoMs !== null ? wasmReq.timestampMonoMs - navStartMonoMs : null;

    const windowValid = false;
    console.log(JSON.stringify({
      windowValid,
      supportsBrotliDS,
      note: 'windowValid=false 开发期参考（本地延迟 bundle server 模拟慢网络）',
      bundleServerDelayMs: BUNDLE_DELAY_MS,
      bundleRequestStartMsAfterDoc: bundleRelToNavMs,
      bundleFinishedMsAfterDoc: bundleFinishedRec.finishedMonoMs - navStartMonoMs,
      wasmRequestStartMsAfterDoc: wasmRelToNavMs,
      wasmRequestMinusBundleFinishMs: wasmRelToBundleFinishMs,
      wasmRequestCountPlain: wasmReqs.length,
      wasmBrRequestCount: wasmBrReqs.length,
      bundleBrRequestCount: bundleBrReqs.length,
      bundlePlainRequestCount: bundleReqs.length,
      serverBundleStartMono,
      serverBundleEndMono,
      perfResources,
    }, null, 2));

    // (a) overlap：wasm 预取请求在导航后 500ms 内发出，且早于 bundle loadingFinished（bundle 尚在延迟期）
    assert.ok(wasmRelToNavMs !== null && wasmRelToNavMs < 500, `wasm 预取请求应在导航后 500ms 内发出，实测 ${wasmRelToNavMs}ms`);
    assert.ok(wasmReq.timestampMonoMs < bundleFinishedRec.finishedMonoMs, `wasm 请求 (${wasmReq.timestampMonoMs}) 必须早于 bundle 响应完成 (${bundleFinishedRec.finishedMonoMs})`);
    // (b) single request：服务端对 wasm 目标路径只收到恰好 1 次 GET，另一形态 0 次（无双拉）
    const serverWasmBrHits = serverEvents.filter((e) => e.path.endsWith('/crates/audit-core/dist/audit_core.wasm.br'));
    const serverWasmHits = serverEvents.filter((e) => e.path.endsWith('/crates/audit-core/dist/audit_core.wasm'));
    if (supportsBrotliDS) {
      assert.equal(serverWasmBrHits.length, 1, `服务端 wasm.br 命中次数必须为 1，实测 ${serverWasmBrHits.length}`);
      assert.equal(serverWasmHits.length, 0, `服务端 plain wasm 命中次数必须为 0，实测 ${serverWasmHits.length}`);
    } else {
      assert.equal(serverWasmBrHits.length, 0, `不支持 DS('brotli') 时服务端 wasm.br 命中次数必须为 0，实测 ${serverWasmBrHits.length}`);
      assert.equal(serverWasmHits.length, 1, `不支持 DS('brotli') 时服务端 plain wasm 命中次数必须为 1，实测 ${serverWasmHits.length}`);
    }
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    if (child && child.pid) {
      try { cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }); } catch { /* ignore */ }
    }
    if (server) {
      await new Promise((resolve) => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
    }
    try { await slot.release(); } catch { /* ignore */ }
    if (profileDir && path.basename(profileDir).startsWith('m822-wasmparallel-')) removeDirWithRetry(profileDir);
    if (ownedOutRoot && path.basename(ownedOutRoot).startsWith('m822-wasmparallel-')) removeDirWithRetry(ownedOutRoot);
  }
});
