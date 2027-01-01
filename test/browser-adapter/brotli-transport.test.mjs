import test from 'node:test';
import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { brotliCompressSync, brotliDecompressSync, constants as ZLIB_CONSTANTS } from 'node:zlib';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  ADAPTER_RUNTIME_REL,
  CORE_WASM_BR_REL_PATH,
  CORE_WASM_REL_PATH,
  buildGameAdapter,
  renderGameIndexHtml,
} from '../../tools/browser-adapter/build-game-adapter.mjs';
import { fetchAdapterCoreWasmBytes } from '../../tools/browser-adapter/runtime/air-adapter.mjs';
import {
  DEFAULT_CHROME_PATH,
  acquireBrowserSlot,
  buildChromeArgs,
  createCdpClient,
  extractDevToolsWsUrl,
  removeDirWithRetry,
  resolveChromePath,
} from '../../tools/air-demo/run-headless.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const BR_QUALITY_PARAMS = { [ZLIB_CONSTANTS.BROTLI_PARAM_QUALITY]: 11 };

function brCompress(buf) {
  return brotliCompressSync(buf, { params: BR_QUALITY_PARAMS });
}

function makeWasmBuffer(byteLength = 32, fill = 7) {
  const buf = new ArrayBuffer(byteLength);
  const view = new Uint8Array(buf);
  view.set(WASM_MAGIC, 0);
  for (let i = 4; i < byteLength; i += 1) view[i] = (fill + i) & 0xff;
  return buf;
}

function extractScripts(html) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
  let m;
  while ((m = re.exec(html)) !== null) out.push({ attrs: m[1], code: m[2] });
  return out;
}

function renderSampleHostHtml() {
  const scene = {
    schema: 'audit-air1-project/2',
    gameId: 'brick-breaker',
    title: 'Brick Breaker',
    entry: 'index.html',
    engineBase: '../__engine/',
    gameBase: './game/',
    mode: 'air1-webgl2',
  };
  return renderGameIndexHtml({ title: scene.title, scene, runtimeRel: 'air-adapter.bundle.mjs' });
}

function runClassicScriptInVm(code, {
  fetchImpl,
  href = 'http://example.test/audit/brick-breaker/index.html',
  includeDs = true,
  dsConstructor = DecompressionStream,
  includeResponse = true,
} = {}) {
  const fetchCalls = [];
  const unhandled = [];
  const onUnhandled = (reason) => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  const sandbox = {
    window: {},
    document: {
      baseURI: href,
      documentElement: { setAttribute() {}, removeAttribute() {} },
      createElement() { return { setAttribute() {}, parentNode: null }; },
      head: { appendChild() {} },
      getElementById() { return null; },
    },
    location: { href },
    URL,
    Uint8Array,
    Promise,
    setInterval() { return 1; },
    clearInterval() {},
    fetch(url, init) {
      fetchCalls.push({ url: String(url), init });
      return Promise.resolve().then(() => fetchImpl(url, init));
    },
  };
  if (includeDs) sandbox.DecompressionStream = dsConstructor;
  if (includeResponse) sandbox.Response = Response;
  try {
    vm.runInNewContext(code, sandbox);
    const pre = sandbox.window.__auditWasmPre;
    const result = pre ? pre.promise.then((value) => ({ value }), (error) => ({ rejected: error })) : Promise.resolve({ missingPre: true });
    return { sandbox, fetchCalls, result, unhandled, detach: () => process.off('unhandledRejection', onUnhandled) };
  } catch (err) {
    process.off('unhandledRejection', onUnhandled);
    throw err;
  }
}

async function runSettled(opts) {
  const run = runClassicScriptInVm(opts.code, opts);
  try {
    const out = await run.result;
    await new Promise((r) => setTimeout(r, 20));
    return { ...out, fetchCalls: run.fetchCalls, unhandled: run.unhandled, sandbox: run.sandbox };
  } finally {
    run.detach();
  }
}

test('落盘 .mjs.br 与 audit_core.wasm.br 解压逐字节往返一致，解压出的 bundle 源码可作为模块加载，memo 命中幂等且不破坏 plain', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm845-br-build-'));
  t.after(() => {
    if (path.basename(tmp).startsWith('m845-br-build-')) fs.rmSync(tmp, { recursive: true, force: true });
  });
  const engineRoot = AUDIT_ROOT;

  const gamesRoot = path.join(tmp, 'games');
  const gameSite = path.join(gamesRoot, 'mini-game', 'site');
  fs.mkdirSync(path.join(gameSite, 'src'), { recursive: true });
  fs.writeFileSync(path.join(gamesRoot, 'mini-game', 'lowpoly.json'), JSON.stringify({ id: 'mini-game', title: 'Mini Game', entry: 'index.html' }));
  fs.writeFileSync(path.join(gameSite, 'index.html'), '<!doctype html><html><head><title>Mini</title><style>.box{width:10px}</style></head><body><div class="box">Hi</div><script src="./src/main.js"></script></body></html>');
  fs.writeFileSync(path.join(gameSite, 'src', 'main.js'), 'console.log("hi");\n');
  const fontPath = ['C:/Windows/Fonts/msyh.ttc', 'C:/Windows/Fonts/arial.ttf', 'C:/Windows/Fonts/segoeui.ttf'].find((p) => fs.existsSync(p));
  assert.ok(fontPath, '需要本机系统字体以烘焙 FontAsset');

  const outA = path.join(tmp, 'out-a');
  const outB = path.join(tmp, 'out-b');
  const buildA = buildGameAdapter({ gameId: 'mini-game', gamesRoot, engineRoot, outRoot: outA, fontPath });
  assert.equal(buildA.ok, true);
  const buildB = buildGameAdapter({ gameId: 'mini-game', gamesRoot, engineRoot, outRoot: outB, fontPath });
  assert.equal(buildB.ok, true);

  for (const out of [outA, outB]) {
    const engineOut = path.join(out, '__engine');
    const plainMjs = fs.readFileSync(path.join(engineOut, 'air-adapter.bundle.mjs'));
    const brMjs = fs.readFileSync(path.join(engineOut, 'air-adapter.bundle.mjs.br'));
    assert.ok(plainMjs.byteLength > 1000, 'plain bundle 必须非空且完整');
    assert.ok(brMjs.byteLength < plainMjs.byteLength, 'Brotli bundle 应小于 plain bundle');
    assert.equal(Buffer.compare(brotliDecompressSync(brMjs), plainMjs), 0, 'bundle .mjs.br 解压后必须与 plain .mjs 逐字节一致');

    const plainWasm = fs.readFileSync(path.join(engineOut, ...CORE_WASM_REL_PATH.split('/')));
    const brWasm = fs.readFileSync(path.join(engineOut, ...CORE_WASM_BR_REL_PATH.split('/')));
    assert.ok(plainWasm.byteLength > 1024 && brWasm.byteLength > 1024);
    assert.equal(Buffer.compare(brotliDecompressSync(brWasm), plainWasm), 0, 'audit_core.wasm.br 解压后必须与 plain .wasm 逐字节一致');
    assert.equal(Buffer.compare(brWasm, fs.readFileSync(path.join(AUDIT_ROOT, ...CORE_WASM_BR_REL_PATH.split('/')))), 0, 'audit_core.wasm.br 应与引擎根已提交孪生逐字节一致');
  }
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(outA, '__engine', 'air-adapter.bundle.mjs.br')), fs.readFileSync(path.join(outB, '__engine', 'air-adapter.bundle.mjs.br'))),
    0,
    '内容 hash memo 命中时两次构建产出的 .mjs.br 应逐字节一致',
  );
  assert.equal(
    Buffer.compare(fs.readFileSync(path.join(outA, '__engine', 'air-adapter.bundle.mjs')), fs.readFileSync(path.join(outB, '__engine', 'air-adapter.bundle.mjs'))),
    0,
    'memo 命中时 plain bundle 也应一致',
  );

  const decodedBundleText = brotliDecompressSync(fs.readFileSync(path.join(outA, '__engine', 'air-adapter.bundle.mjs.br'))).toString('utf8');
  const decodedPath = path.join(tmp, 'decoded-bundle.mjs');
  fs.writeFileSync(decodedPath, decodedBundleText, 'utf8');
  const decodedMod = await import(pathToFileURL(decodedPath).href);
  assert.equal(typeof decodedMod.bootAirAdapter, 'function', 'Node 原生解压出的 bundle 源码必须可作为 ESM 模块加载并导出 bootAirAdapter');
});

test('第二个 module script 的 decodeBrotliBundle（Node 24 原生 DecompressionStream("brotli")）：只请求 .mjs.br、解压源码逐字节一致且可作为模块加载', async (t) => {
  const html = renderSampleHostHtml();
  const modCode = extractScripts(html)[1].code;
  const source = [
    '// synthetic brotli bundle source for decode test',
    'export async function bootAirAdapter(cfg){ return { cfg }; }',
    `export const FILLER = ${JSON.stringify('x'.repeat(160))};`,
    '',
  ].join('\n');
  const brBytes = brCompress(Buffer.from(source, 'utf8'));
  const brUrl = 'http://example.test/audit/__engine/air-adapter.bundle.mjs.br';
  const plainUrl = 'http://example.test/audit/__engine/air-adapter.bundle.mjs';
  const fetchUrls = [];
  const revoked = [];
  const sandbox = {
    window: { __auditAdapter: { schema: 'audit-air1-adapter/1', kind: 'air1-webgl2', ready: false, renderedText: [], error: null } },
    console,
    Response,
    Blob,
    DecompressionStream,
    URL: {
      createObjectURL() { return 'blob:http://example.test/test-module'; },
      revokeObjectURL(u) { revoked.push(u); },
    },
    fetch: async (url, init) => {
      fetchUrls.push({ url: String(url), init });
      if (String(url) === brUrl) return new Response(brBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
      if (String(url) === plainUrl) return new Response(source, { status: 200 });
      throw new Error(`unexpected url ${url}`);
    },
    setTimeout,
  };
  vm.runInNewContext(modCode, sandbox);
  // 顶层 IIFE 在 VM 中无法完成动态 import（无 callback），会安全 fail-open 到 plain 并写入 error；
  // 直接调用 decodeBrotliBundle 验证 Brotli 解码步骤（仅 .br 请求、无 plain 请求）。
  fetchUrls.length = 0;
  const decoded = await sandbox.decodeBrotliBundle(brUrl);
  assert.equal(decoded, source, 'Node 24 原生 DecompressionStream("brotli") 解压出的源码必须与原始 bundle 文本逐字节一致');
  assert.deepEqual(fetchUrls.map((c) => c.url), [brUrl], 'decodeBrotliBundle 只请求 .mjs.br，不请求 plain');
  assert.equal(fetchUrls[0].init.credentials, 'same-origin');

  const decodedPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'm845-br-mod-')), 'decoded.mjs');
  t.after(() => {
    const dir = path.dirname(decodedPath);
    if (path.basename(dir).startsWith('m845-br-mod-')) fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(decodedPath, decoded, 'utf8');
  const mod = await import(pathToFileURL(decodedPath).href);
  assert.equal(typeof mod.bootAirAdapter, 'function', '解压后的源码可作为 ESM 模块加载并导出 bootAirAdapter');
  const booted = await mod.bootAirAdapter({ gameId: 'x' });
  assert.deepEqual(booted, { cfg: { gameId: 'x' } });

  const badResp = await sandbox.decodeBrotliBundle(brUrl).then(() => null, (e) => e);
  assert.equal(badResp, null, '正常路径不应报错');
  const failSandbox = { ...sandbox, fetch: async () => new Response('no', { status: 404 }) };
  vm.runInNewContext(modCode, failSandbox);
  const err = await failSandbox.decodeBrotliBundle(brUrl).then(() => null, (e) => e);
  assert.ok(err && typeof err.message === 'string' && /http 404/.test(err.message), '.br 404 时 decodeBrotliBundle 必须抛错以触发回退');
});

test('经典 script 预取 Brotli 正常路径：原生解压出 plain ArrayBuffer、url 仍为 plain、只请求一次 .wasm.br、可被 M822 消费端零重拉消费', async () => {
  const code = extractScripts(renderSampleHostHtml())[0].code;
  const wasmBuf = makeWasmBuffer(64, 0x20);
  const brBytes = brCompress(Buffer.from(wasmBuf));
  assert.ok(brBytes.byteLength > 0);
  const plainUrl = 'http://example.test/audit/__engine/crates/audit-core/dist/audit_core.wasm';
  const brUrl = 'http://example.test/audit/__engine/crates/audit-core/dist/audit_core.wasm.br';

  const okRun = await runSettled({
    code,
    fetchImpl: async (url, init) => {
      assert.equal(init && init.credentials, 'same-origin');
      assert.equal(url, brUrl, 'Brotli 路径首请求必须命中 .wasm.br');
      return new Response(brBytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } });
    },
  });
  assert.equal(okRun.rejected, undefined);
  assert.equal(okRun.unhandled.length, 0);
  assert.equal(okRun.fetchCalls.length, 1, '同步执行后应只发起 1 次 fetch');
  assert.equal(okRun.fetchCalls[0].url, brUrl);
  const pre = okRun.sandbox.window.__auditWasmPre;
  assert.ok(pre && typeof pre === 'object');
  assert.equal(pre.url, plainUrl, '__auditWasmPre.url 必须继续是 plainUrl 绝对 href');
  assert.equal(pre.consumed, false);
  assert.equal(Object.prototype.toString.call(okRun.value), '[object ArrayBuffer]');
  assert.equal(okRun.value.byteLength, wasmBuf.byteLength);
  assert.equal(Buffer.compare(Buffer.from(okRun.value), Buffer.from(wasmBuf)), 0, '解压字节必须与原 wasm 逐字节一致');

  const holder = okRun.sandbox.window;
  const envCalls = [];
  const consumed = await fetchAdapterCoreWasmBytes({ fetch: async (u) => { envCalls.push(String(u)); throw new Error('must not fetch'); } }, plainUrl, {
    window: holder,
    baseHref: 'http://example.test/audit/brick-breaker/index.html',
  });
  assert.equal(consumed.source, 'plain');
  assert.equal(consumed.url, plainUrl);
  assert.equal(consumed.bytes.byteLength, wasmBuf.byteLength);
  assert.equal(Buffer.compare(Buffer.from(consumed.bytes), Buffer.from(wasmBuf)), 0);
  assert.equal(envCalls.length, 0, 'air-adapter 消费端对 plain wasm 应零重拉');
  assert.equal(holder.__auditWasmPre, null, '消费后 __auditWasmPre 置 null');
});

test('经典 script 预取兼容 content-encoding: br（浏览器已自动解压）直接读取 plain 字节', async () => {
  const code = extractScripts(renderSampleHostHtml())[0].code;
  const wasmBuf = makeWasmBuffer(40, 0x44);
  const out = await runSettled({
    code,
    fetchImpl: async () => new Response(wasmBuf, {
      status: 200,
      headers: { 'content-encoding': 'br', 'content-type': 'application/wasm' },
    }),
  });
  assert.equal(out.fetchCalls.length, 1);
  assert.equal(out.fetchCalls[0].url.endsWith('.wasm.br'), true);
  assert.ok(out.value);
  assert.equal(Buffer.compare(Buffer.from(out.value), Buffer.from(wasmBuf)), 0, '服务端 Content-Encoding: br 已由 HTTP 层解压，预取直接拿到 plain 字节');
});

test('经典 script 预取回退矩阵：.wasm.br 404 / 解压损坏 / 魔数不符 / 无 body 流 / 无 DecompressionStream 均安全回退或 fail-open', async (t) => {
  const code = extractScripts(renderSampleHostHtml())[0].code;
  const plainUrl = 'http://example.test/audit/__engine/crates/audit-core/dist/audit_core.wasm';
  const brUrl = `${plainUrl}.br`;
  const plainWasm = makeWasmBuffer(32, 0x71);

  await t.test('.wasm.br 404 时在预取 promise 内部回退 plain 恰好一次并 resolve plain ArrayBuffer', async () => {
    const out = await runSettled({
      code,
      fetchImpl: async (url) => {
        if (url === brUrl) return new Response('not found', { status: 404 });
        if (url === plainUrl) return new Response(plainWasm, { status: 200 });
        throw new Error(`unexpected url ${url}`);
      },
    });
    assert.equal(out.unhandled.length, 0);
    assert.deepEqual(out.fetchCalls.map((c) => c.url), [brUrl, plainUrl]);
    assert.ok(out.value);
    assert.equal(Buffer.compare(Buffer.from(out.value), Buffer.from(plainWasm)), 0);
    assert.equal(out.sandbox.window.__auditWasmPre.url, plainUrl);

    const holder = out.sandbox.window;
    const envCalls = [];
    const consumed = await fetchAdapterCoreWasmBytes({ fetch: async (u) => { envCalls.push(String(u)); return { ok: true, arrayBuffer: async () => plainWasm.slice(0) }; } }, plainUrl, {
      window: holder,
      baseHref: 'http://example.test/audit/brick-breaker/index.html',
    });
    assert.equal(envCalls.length, 0, '回退成功后消费端不再二次拉 plain wasm');
    assert.equal(consumed.bytes.byteLength, plainWasm.byteLength);
  });

  await t.test('.wasm.br 响应 body 无流（仅 arrayBuffer mock 且内容非 wasm）安全回退 plain，不抛未捕获异常', async () => {
    const out = await runSettled({
      code,
      fetchImpl: async (url) => {
        if (url === brUrl) {
          const htmlBytes = Buffer.from('<!doctype html><html>fallback</html>');
          return {
            ok: true,
            status: 200,
            headers: { get: () => null },
            arrayBuffer: async () => htmlBytes.buffer.slice(htmlBytes.byteOffset, htmlBytes.byteOffset + htmlBytes.byteLength),
          };
        }
        return { ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => plainWasm.slice(0) };
      },
    });
    assert.equal(out.unhandled.length, 0);
    assert.equal(out.rejected, undefined);
    assert.deepEqual(out.fetchCalls.map((c) => c.url), [brUrl, plainUrl]);
    assert.ok(out.value);
    assert.equal(Buffer.compare(Buffer.from(out.value), Buffer.from(plainWasm)), 0);
  });

  await t.test('.wasm.br 内容损坏（Brotli 非法字节或解压后非 wasm 魔数）回退 plain 恰好一次', async () => {
    const outCorrupt = await runSettled({
      code,
      fetchImpl: async (url) => {
        if (url === brUrl) return new Response(Buffer.from([0xff, 0x01, 0x99, 0xee, 0x12, 0x34, 0x56, 0x78]), { status: 200 });
        return new Response(plainWasm, { status: 200 });
      },
    });
    assert.equal(outCorrupt.unhandled.length, 0);
    assert.deepEqual(outCorrupt.fetchCalls.map((c) => c.url), [brUrl, plainUrl]);
    assert.ok(outCorrupt.value);
    assert.equal(Buffer.compare(Buffer.from(outCorrupt.value), Buffer.from(plainWasm)), 0);

    const htmlBr = brCompress(Buffer.from('<!doctype html><html>404 page</html>'));
    const outHtml = await runSettled({
      code,
      fetchImpl: async (url) => {
        if (url === brUrl) return new Response(htmlBr, { status: 200 });
        return new Response(plainWasm, { status: 200 });
      },
    });
    assert.equal(outHtml.unhandled.length, 0);
    assert.deepEqual(outHtml.fetchCalls.map((c) => c.url), [brUrl, plainUrl]);
    assert.ok(outHtml.value);
    assert.equal(Buffer.compare(Buffer.from(outHtml.value), Buffer.from(plainWasm)), 0);
  });

  await t.test('DecompressionStream 不支持 brotli 或构造抛错时直接走 plain（0 次 .br 请求）', async () => {
    for (const dsCtor of [
      function FakeDs() { throw new Error('unsupported format'); },
      undefined,
    ]) {
      const out = await runSettled({
        code,
        includeDs: dsCtor !== undefined,
        dsConstructor: dsCtor,
        fetchImpl: async (url) => {
          assert.equal(url, plainUrl);
          return new Response(plainWasm, { status: 200 });
        },
      });
      assert.equal(out.unhandled.length, 0);
      assert.deepEqual(out.fetchCalls.map((c) => c.url), [plainUrl]);
      assert.ok(out.value);
      assert.equal(Buffer.compare(Buffer.from(out.value), Buffer.from(plainWasm)), 0);
    }
  });

  await t.test('plain 也失败或魔数非法时 resolve null 且 promise 永不 reject', async () => {
    const bothFail = await runSettled({
      code,
      fetchImpl: async () => new Response('404', { status: 404 }),
    });
    assert.equal(bothFail.rejected, undefined);
    assert.equal(bothFail.value, null);
    assert.equal(bothFail.fetchCalls.length, 2);

    const badMagicPlain = await runSettled({
      code,
      fetchImpl: async () => new Response('<!doctype html><html></html>', { status: 200 }),
    });
    assert.equal(badMagicPlain.rejected, undefined);
    assert.equal(badMagicPlain.value, null);
    assert.equal(badMagicPlain.fetchCalls.length, 2);
  });
});

test('第二个 module script 是动态加载器：引用 .mjs.br 与 plain .mjs 回退、保留 bootAirAdapter 调用与错误上报', () => {
  const html = renderSampleHostHtml();
  const scripts = extractScripts(html);
  assert.equal(scripts.length, 2);
  assert.equal(scripts[1].attrs.trim(), 'type="module"');
  const modCode = scripts[1].code;
  assert.equal(modCode.includes('../__engine/air-adapter.bundle.mjs.br'), true);
  assert.equal(modCode.includes('../__engine/air-adapter.bundle.mjs"'), true);
  assert.equal(modCode.includes('import('), true);
  assert.equal(/import\s*[{'"a-zA-Z_$][^;\n]*\bfrom\b/.test(modCode), false, 'module script 不得保留顶层静态 import ... from');
  assert.equal(modCode.includes('DecompressionStream("brotli")'), true);
  assert.equal(modCode.includes('decodeBrotliBundle'), true);
  assert.equal(modCode.includes('loadBrotliModule'), true);
  assert.equal(modCode.includes('new Blob('), true);
  assert.equal(modCode.includes('URL.createObjectURL('), true);
  assert.equal(modCode.includes('URL.revokeObjectURL('), true);
  assert.equal(modCode.includes('bootAirAdapter({'), true);
  assert.equal(modCode.includes('window.__auditAdapter'), true);
  assert.equal(modCode.includes('TextDecoder'), false);
  assert.equal(modCode.includes('TextEncoder'), false);
  assert.equal(modCode.includes('eval('), false);
  assert.equal(modCode.includes('new Function'), false);
  assert.equal(/<\/script|<script/i.test(modCode), false);
  assert.equal(html.includes('https://'), false);
  assert.equal(/["']\/__engine\//.test(html), false);
  assert.equal(/background:#[0-9a-fA-F]{3,8}\}/.test(scripts[0].code), false);
  assert.equal(/background:#[0-9a-fA-F]{3,8}\}/.test(modCode), false);
});

// 真实 Chrome 本地 HTTP server 端到端：默认纯 Node 运行时 skip（不启动浏览器），
// 显式 AUDIT_BROTLI_CHROME=1 开启。可用 AUDIT_BROTLI_GAMES_ROOT 与 AUDIT_BROTLI_GAME 覆盖默认构建输入。
const RUN_CHROME_E2E = process.env.AUDIT_BROTLI_CHROME === '1';

function countPathHits(serverUrls, suffix) {
  return serverUrls.filter((u) => new URL(u, 'http://127.0.0.1').pathname.endsWith(suffix)).length;
}

async function probeNativeBrotliSupport(cdp) {
  const targets = await cdp.send('Target.getTargets');
  const page = (targets.targetInfos || []).find((t) => t.type === 'page');
  assert.ok(page, '未找到初始 page target');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
  try {
    await cdp.send('Runtime.enable', {}, sessionId);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const r = await cdp.send('Runtime.evaluate', {
          expression: '(function(){if(typeof DecompressionStream!=="function")return false;try{var ds=new DecompressionStream("brotli");try{if(ds&&ds.readable&&typeof ds.readable.cancel==="function")ds.readable.cancel().catch(function(){});}catch(e){}return true;}catch(e){return false;}})()',
          returnByValue: true,
        }, sessionId);
        if (r && r.result) return r.result.value === true;
      } catch { /* retry on transient stall */ }
      await new Promise((res) => setTimeout(res, 300));
    }
    return false;
  } finally {
    try { await cdp.send('Target.detachFromTarget', { sessionId }); } catch { /* ignore */ }
  }
}

async function runChromeScenario(cdp, { pageUrl, modeLabel }) {
  const { browserContextId } = await cdp.send('Target.createBrowserContext');
  let targetId = null;
  let sessionId = null;
  try {
    const created = await cdp.send('Target.createTarget', { url: 'about:blank', browserContextId });
    targetId = created.targetId;
    const attached = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    sessionId = attached.sessionId;
    await cdp.send('Page.enable', {}, sessionId);
    await cdp.send('Network.enable', {}, sessionId);
    await cdp.send('Runtime.enable', {}, sessionId);
    await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }, sessionId);
    await cdp.send('Network.clearBrowserCache', {}, sessionId);

    await cdp.send('Page.navigate', { url: pageUrl }, sessionId);
    const tNav = performance.now();
    const deadline = Date.now() + 90000;
    let state = null;
    while (Date.now() < deadline) {
      let raw;
      try {
        const r = await cdp.send('Runtime.evaluate', {
          expression: 'JSON.stringify({ ready: !!(window.__auditAdapter && window.__auditAdapter.ready), error: (window.__auditAdapter && window.__auditAdapter.error) || null, preCleared: globalThis.__auditWasmPre === null || globalThis.__auditWasmPre === undefined })',
          returnByValue: true,
        }, sessionId);
        raw = r && r.result && typeof r.result.value === 'string' ? r.result.value : null;
      } catch { raw = null; }
      if (raw) {
        state = JSON.parse(raw);
        if (state.ready || state.error) break;
      }
      await new Promise((res) => setTimeout(res, 150));
    }
    const readyMs = Math.round(performance.now() - tNav);
    assert.ok(state && state.ready === true, `[${modeLabel}] 90s 内 __auditAdapter.ready 未变 true：${JSON.stringify(state)}`);
    assert.equal(state.error, null, `[${modeLabel}] __auditAdapter.error 必须为 null：${JSON.stringify(state.error)}`);
    assert.equal(state.preCleared, true, `[${modeLabel}] ready 后 __auditWasmPre 必须已清空`);
    return { readyMs, windowValid: false };
  } finally {
    try {
      if (sessionId) await cdp.send('Target.detachFromTarget', { sessionId });
    } catch { /* ignore */ }
    try {
      if (targetId) await cdp.send('Target.closeTarget', { targetId });
    } catch { /* ignore */ }
    try {
      await cdp.send('Target.disposeBrowserContext', { browserContextId });
    } catch { /* ignore */ }
  }
}

test('真实 Chrome：本地静态 server 原样发 .br 字节时走 Brotli 单请求无双拉，.br 404 时自动回退 plain 且无重复拉取', { timeout: 300000 }, async (t) => {
  if (!RUN_CHROME_E2E) {
    t.skip('未设置 AUDIT_BROTLI_CHROME=1（真实 Chrome 门默认 opt-in）');
    return;
  }
  const chromeResolved = resolveChromePath({ chromePath: process.env.CHROME || DEFAULT_CHROME_PATH });
  if (!chromeResolved.ok) {
    t.skip(`Chrome 不可用：${chromeResolved.reason}`);
    return;
  }
  const gameId = process.env.AUDIT_BROTLI_GAME || 'brick-breaker';
  const gamesRoot = process.env.AUDIT_BROTLI_GAMES_ROOT || 'D:/Projects2027/lowpoly-game/out/smoke-games';
  if (!fs.existsSync(path.join(gamesRoot, gameId, 'site'))) {
    t.skip(`缺少游戏 site 目录：${path.join(gamesRoot, gameId, 'site')}`);
    return;
  }

  const slot = await acquireBrowserSlot({
    mainRoot: 'D:/Projects2027/lowpoly-game',
    cwd: 'D:/Projects2027/lowpoly-game',
    maxSlots: 2,
    slotWaitMs: 45000,
    owner: 'm-brotli-trans',
  });
  assert.equal(slot.ok, true, `获取浏览器槽失败：${slot.reason}`);

  const tmpPrefix = path.join(os.tmpdir(), 'm845-br-chrome-');
  const profilePrefix = path.join(os.tmpdir(), 'm845-br-profile-');
  let ownedOutRoot = null;
  let profileDir = null;
  let child = null;
  let cdp = null;
  let server = null;

  try {
    ownedOutRoot = fs.mkdtempSync(tmpPrefix);
    const buildArgs = [
      '--max-old-space-size=3072',
      path.join(AUDIT_ROOT, 'tools/browser-adapter/build-game-adapter.mjs'),
      '--game', gameId,
      '--games-root', gamesRoot,
      '--out-root', ownedOutRoot,
      '--engine-root', AUDIT_ROOT,
      '--font', 'C:/Windows/Fonts/msyh.ttc',
      '--font-fallback', 'C:/Windows/Fonts/seguisym.ttf',
      '--font-fallback', 'C:/Windows/Fonts/arial.ttf',
    ];
    const built = cp.spawnSync(process.execPath, buildArgs, { cwd: AUDIT_ROOT, encoding: 'utf8', timeout: 180000 });
    assert.equal(built.status, 0, `构建 ${gameId} 适配产物失败：${built.stderr}`);

    let brMode = 'octet-stream';
    const serverUrls = [];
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
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.svg': 'image/svg+xml',
      '.mp3': 'audio/mpeg',
      '.ogg': 'audio/ogg',
      '.wav': 'audio/wav',
      '.ttf': 'font/ttf',
      '.woff2': 'font/woff2',
    };

    const resolveFile = (pathname) => {
      let decoded;
      try { decoded = decodeURIComponent(pathname); } catch { return null; }
      if (decoded.includes('\0') || decoded.includes('..')) return null;
      const rel = decoded.replace(/^\/+/, '');
      if (rel === 'favicon.ico' || rel === '') return null;
      const candidates = [];
      if (rel.startsWith('__engine/')) candidates.push(path.join(ownedOutRoot, rel));
      else if (rel.startsWith(`${gameId}/`)) candidates.push(path.join(ownedOutRoot, rel));
      else candidates.push(path.join(ownedOutRoot, gameId, rel), path.join(ownedOutRoot, rel));
      for (const abs of candidates) {
        const norm = path.resolve(abs);
        if (!norm.startsWith(path.resolve(ownedOutRoot) + path.sep)) continue;
        if (fs.existsSync(norm) && fs.statSync(norm).isFile()) return norm;
      }
      return null;
    };

    server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      serverUrls.push(pathname);
      if (brMode === '404br' && pathname.endsWith('.br')) {
        res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        res.end('br disabled');
        return;
      }
      const fileAbs = resolveFile(pathname);
      if (!fileAbs) {
        res.writeHead(404, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
        res.end('not found');
        return;
      }
      const ext = path.extname(fileAbs).toLowerCase();
      const headers = {
        'content-type': mimeTypes[ext] || 'application/octet-stream',
        'cache-control': 'no-store',
      };
      if (brMode === 'http-content-encoding' && ext === '.br') {
        headers['content-encoding'] = 'br';
      }
      res.writeHead(200, headers);
      res.end(fs.readFileSync(fileAbs));
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const pageUrl = `http://127.0.0.1:${server.address().port}/${gameId}/index.html`;

    profileDir = fs.mkdtempSync(profilePrefix);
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
    child.stdout.on('data', () => {});
    child.once('error', (err) => { stderrText += `\nspawn error: ${err.message}`; });

    const wsDeadline = Date.now() + 20000;
    let wsUrl = null;
    while (!wsUrl && Date.now() < wsDeadline) {
      wsUrl = extractDevToolsWsUrl(stderrText);
      if (!wsUrl && !exited) {
        try {
          const lines = fs.readFileSync(path.join(profileDir, 'DevToolsActivePort'), 'utf8').trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0]) wsUrl = `ws://127.0.0.1:${lines[0]}${lines[1]}`;
        } catch { /* not yet */ }
      }
      if (!wsUrl) await new Promise((r) => setTimeout(r, 50));
    }
    assert.ok(wsUrl, `Chrome DevTools 端点超时：${stderrText.slice(-500)}`);

    cdp = createCdpClient(wsUrl, { callTimeoutMs: 60000 });
    await cdp.connect();

    const supportsBrotliDS = await probeNativeBrotliSupport(cdp);

    // 口径说明：本地静态 server 对 .br 原样发字节（不设 Content-Encoding）。本机 Chrome 159 不支持
    // DS('brotli')，按裁决走 fail-open plain（0 次 .br 浪费请求），线传压缩由 GitHub Pages HTTP gzip 负责，
    // 不宣称在 Chrome 159 上降低线传字节。
    brMode = 'octet-stream';
    serverUrls.length = 0;
    const happy = await runChromeScenario(cdp, { pageUrl, modeLabel: 'brotli-happy' });
    const happyBundleBr = countPathHits(serverUrls, '/air-adapter.bundle.mjs.br');
    const happyBundlePlain = countPathHits(serverUrls, '/air-adapter.bundle.mjs');
    const happyWasmBr = countPathHits(serverUrls, '/crates/audit-core/dist/audit_core.wasm.br');
    const happyWasmPlain = countPathHits(serverUrls, '/crates/audit-core/dist/audit_core.wasm');
    console.log(JSON.stringify({
      scenario: 'brotli-happy',
      supportsBrotliDS,
      windowValid: false,
      readyMs: happy.readyMs,
      bundleBrRequests: happyBundleBr,
      bundlePlainRequests: happyBundlePlain,
      wasmBrRequests: happyWasmBr,
      plainWasmRequests: happyWasmPlain,
    }));
    if (supportsBrotliDS) {
      assert.equal(happyBundleBr, 1, `Brotli 正常路径 bundle.mjs.br 请求次数必须为 1，实测 ${happyBundleBr}`);
      assert.equal(happyBundlePlain, 0, `Brotli 正常路径不得回退拉 plain bundle.mjs，实测 ${happyBundlePlain}`);
      assert.equal(happyWasmBr, 1, `Brotli 正常路径 wasm.br 请求次数必须为 1，实测 ${happyWasmBr}`);
      assert.equal(happyWasmPlain, 0, `Brotli 正常路径不得拉 plain wasm，实测 ${happyWasmPlain}`);
    } else {
      assert.equal(happyBundleBr, 0, `不支持 DS('brotli') 时不得发出任何 .mjs.br 请求，实测 ${happyBundleBr}`);
      assert.equal(happyBundlePlain, 1, `不支持 DS('brotli') 时 plain bundle.mjs 必须恰好 1 次，实测 ${happyBundlePlain}`);
      assert.equal(happyWasmBr, 0, `不支持 DS('brotli') 时不得发出任何 .wasm.br 请求，实测 ${happyWasmBr}`);
      assert.equal(happyWasmPlain, 1, `不支持 DS('brotli') 时 plain wasm 必须恰好 1 次（无双拉），实测 ${happyWasmPlain}`);
    }

    // 若支持原生 DS('brotli')，额外验证 .br 404 时模块与 wasm 都在预取 promise 内部回退 plain 各恰好 1 次；
    // 若不支持原生 DS('brotli')，.br 404 结果与不请求 .br 一致（仍为 0 次 .br、plain 各 1 次）。
    brMode = '404br';
    serverUrls.length = 0;
    const fallback = await runChromeScenario(cdp, { pageUrl, modeLabel: 'br-404-fallback' });
    const fbBundleBr = countPathHits(serverUrls, '/air-adapter.bundle.mjs.br');
    const fbBundlePlain = countPathHits(serverUrls, '/air-adapter.bundle.mjs');
    const fbWasmBr = countPathHits(serverUrls, '/crates/audit-core/dist/audit_core.wasm.br');
    const fbWasmPlain = countPathHits(serverUrls, '/crates/audit-core/dist/audit_core.wasm');
    console.log(JSON.stringify({
      scenario: 'br-404-fallback',
      windowValid: false,
      readyMs: fallback.readyMs,
      bundleBrRequests: fbBundleBr,
      bundlePlainRequests: fbBundlePlain,
      wasmBrRequests: fbWasmBr,
      plainWasmRequests: fbWasmPlain,
    }));
    assert.equal(fbBundleBr, supportsBrotliDS ? 1 : 0, `404 场景 bundle.mjs.br 请求次数应为 ${supportsBrotliDS ? 1 : 0}，实测 ${fbBundleBr}`);
    assert.equal(fbBundlePlain, 1, `404 回退后 plain bundle.mjs 请求次数必须为 1，实测 ${fbBundlePlain}`);
    assert.equal(fbWasmBr, supportsBrotliDS ? 1 : 0, `404 场景 wasm.br 请求次数应为 ${supportsBrotliDS ? 1 : 0}，实测 ${fbWasmBr}`);
    assert.equal(fbWasmPlain, 1, `404 回退后 plain audit_core.wasm 总请求次数必须严格为 1（消费端零二次重拉），实测 ${fbWasmPlain}`);

    brMode = 'http-content-encoding';
    serverUrls.length = 0;
    const httpCe = await runChromeScenario(cdp, { pageUrl, modeLabel: 'http-content-encoding-br' });
    const ceBundleBr = countPathHits(serverUrls, '/air-adapter.bundle.mjs.br');
    const ceBundlePlain = countPathHits(serverUrls, '/air-adapter.bundle.mjs');
    const ceWasmBr = countPathHits(serverUrls, '/crates/audit-core/dist/audit_core.wasm.br');
    const ceWasmPlain = countPathHits(serverUrls, '/crates/audit-core/dist/audit_core.wasm');
    console.log(JSON.stringify({
      scenario: 'http-content-encoding-br',
      windowValid: false,
      readyMs: httpCe.readyMs,
      bundleBrRequests: ceBundleBr,
      bundlePlainRequests: ceBundlePlain,
      wasmBrRequests: ceWasmBr,
      plainWasmRequests: ceWasmPlain,
    }));
    assert.equal(ceBundleBr, supportsBrotliDS ? 1 : 0);
    assert.equal(ceBundlePlain, supportsBrotliDS ? 0 : 1);
    assert.equal(ceWasmBr, supportsBrotliDS ? 1 : 0);
    assert.equal(ceWasmPlain, supportsBrotliDS ? 0 : 1);
  } finally {
    try { if (cdp) cdp.close(); } catch { /* ignore */ }
    if (child && child.pid) {
      try { cp.spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }); } catch { /* ignore */ }
    }
    if (server) {
      try { if (typeof server.closeAllConnections === 'function') server.closeAllConnections(); } catch { /* ignore */ }
      await new Promise((resolve) => {
        try { server.close(() => resolve()); } catch { resolve(); }
      });
    }
    try { await slot.release(); } catch { /* ignore */ }
    if (profileDir && path.basename(profileDir).startsWith('m845-br-profile-')) removeDirWithRetry(profileDir);
    if (ownedOutRoot && path.basename(ownedOutRoot).startsWith('m845-br-chrome-')) removeDirWithRetry(ownedOutRoot);
  }
});
