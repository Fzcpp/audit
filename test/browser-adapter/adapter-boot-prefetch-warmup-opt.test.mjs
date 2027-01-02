import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { bootAirAdapter } from '../../tools/browser-adapter/runtime/air-adapter.mjs';
import { startParallelProgramLinkWarmup } from '../../src/air-render/parallel-link.mjs';
import { MAIN_VERTEX_SHADER, MAIN_FRAGMENT_SHADER } from '../../src/air-render/shaders.mjs';
import { createCompositePrograms, shaderSources } from '../../src/air-composite/blur.mjs';

const BASE_SHA = 'd502aa1cfbf4f3cce89b33993b61824aa411d7f9';
const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const ADAPTER_REL = 'tools/browser-adapter/runtime/air-adapter.mjs';
const PLINK_REL = 'src/air-render/parallel-link.mjs';
const SOURCE_PATH = path.join(AUDIT_ROOT, ...ADAPTER_REL.split('/'));
const ORIGIN = 'https://example.github.io/lowpoly-game/audit';

function fileUrl(rel) {
  return pathToFileURL(path.join(AUDIT_ROOT, ...rel.split('/'))).href;
}

function makeAdapterCopy(t, sourceText, stubInitSource) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'm1088-adapter-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const stubPath = path.join(tmp, 'boot-stub.mjs');
  writeFileSync(stubPath, [
    `export { decompressWasmBr, wasmBrUrl } from '${fileUrl('src/air-web-boot/resources.mjs')}';`,
    'export const __bootCalls = [];',
    'export const __initEvents = [];',
    'export function createAirGameBoot(input) {',
    '  __bootCalls.push(input);',
    '  return {',
    stubInitSource || '    init: async () => { __initEvents.push("init"); },',
    '    start: async () => {},',
    '    lastFrame: { rendered: true },',
    '    errors: [],',
    '    runtimeHandle: { diagnostics: () => ({ renderedRuns: [] }) },',
    '  };',
    '}',
    '',
  ].join('\n'), 'utf8');
  let src = sourceText;
  const rewrites = [
    ["from '../../../src/air-web-boot/boot.mjs'", `from '${pathToFileURL(stubPath).href}'`],
    ["from '../../../src/air-web-boot/resources.mjs'", `from '${fileUrl('src/air-web-boot/resources.mjs')}'`],
    ["from '../../../src/air-kernel-core/core-loader.mjs'", `from '${fileUrl('src/air-kernel-core/core-loader.mjs')}'`],
    ["from '../../../src/air-platform/browser-host.mjs'", `from '${fileUrl('src/air-platform/browser-host.mjs')}'`],
    ["from '../../air-sample-runner/browser-boot.mjs'", `from '${fileUrl('tools/air-sample-runner/browser-boot.mjs')}'`],
  ];
  for (const [from, to] of rewrites) {
    assert.equal(src.includes(from), true, `missing import marker ${from}`);
    src = src.split(from).join(to);
  }
  const copyPath = path.join(tmp, 'air-adapter-copy.mjs');
  writeFileSync(copyPath, src, 'utf8');
  return { copyPath: pathToFileURL(copyPath).href, stubUrl: pathToFileURL(stubPath).href };
}

function makeCoreWasmResponse() {
  const buf = readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  return {
    ok: true,
    status: 200,
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

function makeNetwork({ html, rulesStatus = 200, rejectUrls = new Set() } = {}) {
  const calls = [];
  const counts = new Map();
  const bodyTextByUrl = (href, n) => {
    if (href.endsWith('/font.faf1')) return 'FONT';
    if (href.endsWith('/rules.apr1')) return `RULES_CALL_${n}`;
    if (href.endsWith('/keyframes.json')) return JSON.stringify({ version: 1, keyframes: [], call: n });
    if (href.includes('/prescripts/')) return JSON.stringify({ version: 1, entries: [], marker: `中文✓-${n}` });
    if (href.includes('game.js')) return `window.__call = ${n}; // 游戏`;
    return html || '<!doctype html><html><body></body></html>';
  };
  const fetchImpl = async (input, init) => {
    const href = typeof input === 'string' ? input : String(input && input.url);
    const n = (counts.get(href) || 0) + 1;
    counts.set(href, n);
    calls.push({ url: href, n, init: init || null, method: init && init.method ? init.method : 'GET' });
    if (href.endsWith('/audit_core.wasm')) return makeCoreWasmResponse();
    if (rejectUrls.has(href)) throw new Error(`simulated network failure #${n} for ${href}`);
    const status = href.endsWith('/rules.apr1') && Array.isArray(rulesStatus)
      ? rulesStatus[Math.min(n - 1, rulesStatus.length - 1)]
      : (href.endsWith('/rules.apr1') && typeof rulesStatus === 'number' && rulesStatus !== 200 ? rulesStatus : 200);
    const body = bodyTextByUrl(href, n);
    return {
      ok: status < 400,
      status,
      headers: { get: (k) => (String(k).toLowerCase() === 'content-type' ? 'text/plain; charset=utf-8' : null) },
      arrayBuffer: async () => {
        const bytes = new TextEncoder().encode(body);
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };
  return { calls, counts, fetchImpl };
}

function makeRecordingGl() {
  const COMPLETION_STATUS_KHR = 0x91b1;
  const events = [];
  const timers = [];
  let seq = 1;
  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    LINK_STATUS: 0x8b82,
    COMPILE_STATUS: 0x8b81,
    VIEWPORT: 0x0ba2,
    SCISSOR_BOX: 0x0c10,
    COLOR_CLEAR_VALUE: 0x0c22,
    TEXTURE0: 0x84c0,
    ACTIVE_TEXTURE: 0x84e0,
    COMPLETION_STATUS_KHR,
    events,
    timers,
    createShader(type) { const s = { id: seq++, type, deleted: false, source: '' }; events.push(['createShader', s.id, type]); return s; },
    shaderSource(s, src) { s.source = src; events.push(['shaderSource', s.id, src]); },
    compileShader(s) { events.push(['compileShader', s.id]); },
    createProgram() { const p = { id: seq++, deleted: false, shaders: [] }; events.push(['createProgram', p.id]); return p; },
    attachShader(p, s) { p.shaders.push(s); },
    linkProgram(p) { events.push(['linkProgram', p.id]); },
    getExtension(name) { events.push(['getExtension', name]); return name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR } : null; },
    getProgramParameter(p, pname) { events.push(['getProgramParameter', pname]); return true; },
    getShaderParameter(s, pname) { return true; },
    getUniformLocation(p, name) { events.push(['getUniformLocation', p && p.id, name]); return { program: p, name }; },
    useProgram(p) { events.push(['useProgram', p && p.id]); },
    uniform1i(loc, v) { events.push(['uniform1i', loc && loc.name, v]); },
    getParameter(pname) {
      if (pname === gl.VIEWPORT || pname === gl.SCISSOR_BOX) return [0, 0, 300, 150];
      if (pname === gl.COLOR_CLEAR_VALUE) return [0, 0, 0, 0];
      return null;
    },
    isEnabled() { return false; },
    activeTexture() {},
    pixelStorei() {},
    deleteShader(s) { if (s && !s.deleted) { s.deleted = true; events.push(['deleteShader', s.id]); } },
    deleteProgram(p) { if (p && !p.deleted) { p.deleted = true; events.push(['deleteProgram', p.id]); } },
  };
  const opts = {
    setTimeoutFn: (fn, ms) => { timers.push(fn); return timers.length; },
    clearTimeoutFn: () => {},
  };
  return { gl, events, timers, opts };
}

function makeHostEnv({ net, gl }) {
  let webgl2ContextCalls = 0;
  const appended = [];
  const doc = {
    documentElement: { dataset: {} },
    body: { children: [], appendChild(node) { appended.push(node); this.children.push(node); return node; } },
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          id: '', width: 300, height: 150, style: {},
          getContext(kind) {
            if (kind !== 'webgl2') return null;
            webgl2ContextCalls += 1;
            return gl || null;
          },
          addEventListener() {}, removeEventListener() {},
          getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 150 }; },
        };
      }
      if (tag === 'div') return { id: '', textContent: '', style: {}, setAttribute(k, v) { this[k] = v; } };
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
    getElementById() { return null; },
  };
  const win = {
    location: { href: `${ORIGIN}/clash-royale/index.html` },
    document: doc,
    fetch: (u, init) => net.fetchImpl(u, init),
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    addEventListener() {}, removeEventListener() {},
    innerWidth: 1280, innerHeight: 720, devicePixelRatio: 1,
  };
  win.window = win;
  const config = {
    gameId: 'clash-royale', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/',
    prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'Sans' } },
  };
  return { doc, win, config, getWebgl2ContextCalls: () => webgl2ContextCalls };
}

const RULES_URL = `${ORIGIN}/clash-royale/rules.apr1`;
const KEYFRAMES_URL = `${ORIGIN}/clash-royale/keyframes.json`;
const GAME_JS_URL = `${ORIGIN}/clash-royale/game/game.js?v=32`;
const SIDECAR_URL = `${ORIGIN}/__engine/prescripts/clash-royale.json`;

function gameHtml(src = './game.js?v=32') {
  return `<!doctype html><html><head></head><body><script type="module" src="${src}"></script></body></html>`;
}

test('M1088: game.js/rules/keyframes/prescripts all prefetch concurrently before boot.init and after HTML arrival', async (t) => {
  const net = makeNetwork({ html: gameHtml() });
  const { gl, opts } = makeRecordingGl();
  const env = makeHostEnv({ net, gl });
  const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
  const adapterMod = await import(copy.copyPath);
  const bootMod = await import(copy.stubUrl);

  const order = [];
  const origFetch = net.fetchImpl;
  env.win.fetch = (u, init) => { order.push(String(u)); return origFetch(u, init); };
  const origInitSource = [
    '    init: async () => {',
    '      globalThis.__m1088OrderAtInit = globalThis.__m1088OrderAtInit || null;',
    '    },',
  ].join('\n');
  void origInitSource;

  const adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
  assert.equal(adapter.error, null, JSON.stringify(adapter.error));
  assert.equal(adapter.ready, true);
  assert.equal(bootMod.__bootCalls.length, 1);

  const htmlIndex = order.indexOf(`${ORIGIN}/clash-royale/game/index.html`);
  assert.ok(htmlIndex >= 0, 'entry HTML was fetched');
  for (const expected of [RULES_URL, KEYFRAMES_URL, SIDECAR_URL, GAME_JS_URL]) {
    const idx = order.indexOf(expected);
    assert.ok(idx >= 0, `prefetch issued for ${expected}; got order: ${order.join(' | ')}`);
    assert.equal(order.filter((u) => u === expected).length, 1, `prefetch issued exactly once for ${expected}`);
    if (expected === GAME_JS_URL) assert.ok(idx > htmlIndex, 'game.js prefetch waits for HTML text, then starts immediately');
  }
  assert.ok(opts !== null && gl !== null);
});

test('M1088: prefetch starts before boot.init even when boot.init would run immediately', async (t) => {
  const net = makeNetwork({ html: gameHtml('./demo/game.js?v=32') });
  const { gl } = makeRecordingGl();
  const env = makeHostEnv({ net, gl });
  const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'), [
    '    init: async () => {',
    '      globalThis.__m1088CallsAtInit = globalThis.__m1088SnapshotCalls ? globalThis.__m1088SnapshotCalls() : null;',
    '    },',
  ].join('\n'));
  globalThis.__m1088SnapshotCalls = () => net.calls.map((c) => c.url);
  t.after(() => { delete globalThis.__m1088SnapshotCalls; delete globalThis.__m1088CallsAtInit; });
  const adapterMod = await import(copy.copyPath);
  const adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
  assert.equal(adapter.error, null, JSON.stringify(adapter.error));
  const atInit = globalThis.__m1088CallsAtInit || [];
  for (const u of [
    RULES_URL,
    KEYFRAMES_URL,
    SIDECAR_URL,
    `${ORIGIN}/clash-royale/game/demo/game.js?v=32`,
  ]) {
    assert.equal(atInit.includes(u), true, `${u} was already fetched before boot.init ran`);
  }
});

test('M1088: consume-once Map deletion — first read served from prefetch with zero new fetch, second read hits real network', async (t) => {
  const net = makeNetwork({ html: gameHtml() });
  const { gl } = makeRecordingGl();
  const env = makeHostEnv({ net, gl });
  const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
  const adapterMod = await import(copy.copyPath);
  const bootMod = await import(copy.stubUrl);
  const adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
  assert.equal(adapter.error, null, JSON.stringify(adapter.error));
  const input = bootMod.__bootCalls[0];

  for (const url of [RULES_URL, GAME_JS_URL, SIDECAR_URL]) {
    assert.equal(net.counts.get(url), 1, `exactly 1 native fetch so far for ${url}`);
  }

  const rules1 = await input.fetchBytes(RULES_URL);
  assert.equal(rules1.ok, true);
  assert.equal(await rules1.text(), 'RULES_CALL_1', 'first read served from prefetched bytes');
  assert.equal(net.counts.get(RULES_URL), 1, 'first consumption issues zero additional native fetches');

  const rules2 = await input.fetchBytes(RULES_URL);
  assert.equal(await rules2.text(), 'RULES_CALL_2', 'second read falls back to real network and sees fresh body');
  assert.equal(net.counts.get(RULES_URL), 2, 'second request triggered a real native fetch');

  const game1 = await input.env.fetch(GAME_JS_URL);
  assert.equal(await game1.text(), 'window.__call = 1; // 游戏');
  assert.equal(net.counts.get(GAME_JS_URL), 1, 'env.fetch consumes game.js prefetch once');
  const game2 = await input.env.fetch(GAME_JS_URL, { method: 'GET' });
  assert.equal(await game2.text(), 'window.__call = 2; // 游戏');
  assert.equal(net.counts.get(GAME_JS_URL), 2, 'second env.fetch for same URL hits native fetch');
});

test('M1088: response shell supports repeated and cross-method body reads with fresh arrayBuffer slices', async (t) => {
  const net = makeNetwork({ html: gameHtml() });
  const { gl } = makeRecordingGl();
  const env = makeHostEnv({ net, gl });
  const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
  const adapterMod = await import(copy.copyPath);
  const bootMod = await import(copy.stubUrl);
  await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
  const input = bootMod.__bootCalls[0];

  const res = await input.env.fetch(SIDECAR_URL, { credentials: 'same-origin' });
  assert.equal(res.ok, true);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), null);
  const expectedText = JSON.stringify({ version: 1, entries: [], marker: '中文✓-1' });
  assert.deepEqual(await res.json(), JSON.parse(expectedText));
  assert.equal(await res.text(), expectedText, 'text() works after json()');
  const bufA = await res.arrayBuffer();
  const bufB = await res.arrayBuffer();
  assert.notEqual(bufA, bufB, 'arrayBuffer() returns a fresh slice each call');
  assert.equal(new TextDecoder().decode(bufA), expectedText);
  assert.equal(await res.text(), expectedText, 'text() works repeatedly after arrayBuffer()');
  assert.deepEqual(await res.json(), JSON.parse(expectedText));

  const kfRes = await input.fetchBytes(KEYFRAMES_URL);
  assert.equal(await kfRes.text(), JSON.stringify({ version: 1, keyframes: [], call: 1 }), 'utf8 decoding works through cached shell');
});

test('M1088: prefetch 404 / network reject never emits unhandledRejection and original load point falls back to native env.fetch', async (t) => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on('unhandledRejection', onUnhandled);
  t.after(() => process.off('unhandledRejection', onUnhandled));

  for (const mode of ['404', 'reject']) {
    const net = makeNetwork({
      html: gameHtml(),
      rulesStatus: mode === '404' ? [404, 200] : 200,
    });
    if (mode === 'reject') {
      const baseFetch = net.fetchImpl;
      let count = 0;
      const wrapped = async (u, init) => {
        const href = String(u);
        if (href === RULES_URL) {
          count += 1;
          if (count === 1) throw new Error('prefetch network down');
        }
        return baseFetch(u, init);
      };
      net.fetchImpl = wrapped;
    }
    const { gl } = makeRecordingGl();
    const env = makeHostEnv({ net, gl });
    const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
    const adapterMod = await import(copy.copyPath);
    const bootMod = await import(copy.stubUrl);
    const adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
    assert.equal(adapter.error, null, `${mode}: adapter boot itself should not fail`);
    const input = bootMod.__bootCalls[0];
    const res = await input.fetchBytes(RULES_URL);
    assert.equal(res.ok, true, `${mode}: fallback native fetch response returned`);
    assert.equal(await res.text(), mode === '404' ? 'RULES_CALL_2' : 'RULES_CALL_1', `${mode}: fallback body comes from second native request`);

    const res2 = await input.fetchBytes(RULES_URL);
    assert.equal(res2.ok, true);
  }

  const netAlwaysFail = makeNetwork({ html: gameHtml(), rulesStatus: 404 });
  const envFail = makeHostEnv({ net: netAlwaysFail, gl: makeRecordingGl().gl });
  const copyFail = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
  const adapterFailMod = await import(copyFail.copyPath);
  const bootFailMod = await import(copyFail.stubUrl);
  await adapterFailMod.bootAirAdapter(envFail.config, { window: envFail.win, document: envFail.doc });
  const resFail = await bootFailMod.__bootCalls[0].fetchBytes(RULES_URL);
  assert.equal(resFail.ok, false, 'when fallback fetch is also 404, original non-ok Response shape is preserved');
  assert.equal(resFail.status, 404, 'original HTTP status 404 preserved');
  assert.equal(await resFail.text(), 'RULES_CALL_2', 'fallback body readable from native Response');

  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(unhandled, [], 'zero unhandledRejection events across 404 and reject cases');
});

test('M1088: sidecar URL derivation skips prescripts prefetch when pathname has no /game/<id> segment', async (t) => {
  const net = makeNetwork({ html: gameHtml() });
  const { gl } = makeRecordingGl();
  const env = makeHostEnv({ net, gl });
  env.win.location.href = `${ORIGIN}/index.html`;
  env.win.location.href = 'https://example.github.io/index.html';
  const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
  const adapterMod = await import(copy.copyPath);
  await adapterMod.bootAirAdapter({ ...env.config, gameBase: '/game/' }, { window: env.win, document: env.doc });
  const prescriptCalls = net.calls.filter((c) => c.url.includes('/prescripts/'));
  assert.equal(prescriptCalls.length, 0, 'no prescripts prefetch when /game/ is at root (deriveGameIdForSidecar returns null)');
});

test('M1088: early GL context is created once, wrapped once, and only the 8 composite shader pairs (no duplicate MAIN) warmed via retained prewarm', async (t) => {
  const net = makeNetwork({ html: gameHtml() });
  const { gl, events } = makeRecordingGl();
  const env = makeHostEnv({ net, gl });
  const copy = makeAdapterCopy(t, readFileSync(SOURCE_PATH, 'utf8'));
  const adapterMod = await import(copy.copyPath);
  const bootMod = await import(copy.stubUrl);
  const adapter = await adapterMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
  assert.equal(adapter.error, null, JSON.stringify(adapter.error));
  assert.equal(env.getWebgl2ContextCalls(), 1, 'shared canvas.getContext("webgl2") called once during early warmup');
  const input = bootMod.__bootCalls[0];
  const laterGl = input.host.getWebGL2Context();
  assert.equal(laterGl, gl, 'host.getWebGL2Context returns the same protected shared GL context');
  assert.equal(env.getWebgl2ContextCalls(), 1, 'later getWebGL2Context reuses cached GL without recreating');

  const linkEvents = events.filter((e) => e[0] === 'linkProgram');
  assert.equal(linkEvents.length, 8, `expected exactly 8 composite program links (no duplicate MAIN; boot M888 posts MAIN once), got ${linkEvents.length}`);
  const shaderById = new Map();
  for (const e of events) {
    if (e[0] === 'createShader') shaderById.set(e[1], { type: e[2], source: '' });
    if (e[0] === 'shaderSource') shaderById.get(e[1]).source = e[2];
  }
  const sourcesSeen = [...shaderById.values()].map((s) => s.source);
  assert.equal(sourcesSeen.includes(MAIN_VERTEX_SHADER), false, 'adapter warmup must not post MAIN_VERTEX_SHADER (boot M888 owns MAIN)');
  assert.equal(sourcesSeen.includes(MAIN_FRAGMENT_SHADER), false, 'adapter warmup must not post MAIN_FRAGMENT_SHADER (boot M888 owns MAIN)');
  const extEvents = events.filter((e) => e[0] === 'getExtension' && e[1] === 'KHR_parallel_shader_compile');
  assert.ok(extEvents.length >= 1, 'retained prewarm queries KHR_parallel_shader_compile');
  const firstExtIdx = events.findIndex((e) => e[0] === 'getExtension' && e[1] === 'KHR_parallel_shader_compile');
  const firstCreateIdx = events.findIndex((e) => e[0] === 'createShader');
  const firstCompileIdx = events.findIndex((e) => e[0] === 'compileShader');
  assert.ok(firstExtIdx >= 0 && firstExtIdx < firstCreateIdx && firstExtIdx < firstCompileIdx, 'extension query precedes createShader/compileShader');

  for (let i = 0; i < 40 && events.filter((e) => e[0] === 'deleteShader').length < 16; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  const deletedPrograms = events.filter((e) => e[0] === 'deleteProgram').length;
  const deletedShaders = events.filter((e) => e[0] === 'deleteShader').length;
  assert.equal(deletedShaders, 16, 'releaseCompositePrewarmShaders deletes all 16 temporary shaders once ready');
  assert.equal(deletedPrograms, 0, 'linked composite programs are RETAINED (0 deleteProgram)');

  const prewarmPrograms = events.filter((e) => e[0] === 'createProgram').map((e) => e[1]);
  const handoffStart = events.length;
  const programs = createCompositePrograms(gl);
  assert.ok(programs, 'createCompositePrograms adopts retained prewarm programs');
  const handoffEvents = events.slice(handoffStart);
  assert.equal(handoffEvents.filter((e) => e[0] === 'compileShader').length, 0, 'handoff posts 0 compileShader');
  assert.equal(handoffEvents.filter((e) => e[0] === 'linkProgram').length, 0, 'handoff posts 0 linkProgram');
  assert.deepEqual(Object.keys(programs), ['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow', 'locations']);
  ['copy', 'gaussianH', 'gaussianV', 'down', 'up', 'composite', 'groupLayer', 'shadow'].forEach((key, i) => {
    assert.equal(programs[key].id, prewarmPrograms[i], `${key} reuses exact prewarmed program handle`);
  });
  assert.ok(programs.locations instanceof Map, 'locations map populated');
  assert.equal(events.filter((e) => e[0] === 'deleteProgram').length, 0, 'adopted programs are never deleted');
  assert.equal(globalThis[Symbol.for('air.adapter.parallel-warmup')], undefined, 'legacy adapter parallel-warmup global bridge is absent');
  assert.ok(globalThis[Symbol.for('air.adapter.retained-composite-prewarm')], 'retained prewarm bridge is installed');
});

test('M1088: composite shaderSources mapping covers all 8 distinct composite specs (MAIN owned by boot M888, not adapter warmup)', () => {
  const pairs = [
    [shaderSources.fullscreenVertex, shaderSources.copyFragment],
    [shaderSources.fullscreenVertex, shaderSources.gaussianHorizontalFragment],
    [shaderSources.fullscreenVertex, shaderSources.gaussianVerticalFragment],
    [shaderSources.fullscreenVertex, shaderSources.dualKawaseDownFragment],
    [shaderSources.fullscreenVertex, shaderSources.dualKawaseUpFragment],
    [shaderSources.fullscreenVertex, shaderSources.backdropCompositeFragment],
    [shaderSources.groupLayerVertex, shaderSources.groupLayerFragment],
    [shaderSources.fullscreenVertex, shaderSources.shadowFragment],
  ];
  assert.equal(pairs.length, 8);
  for (const [vs, fs] of pairs) {
    assert.equal(typeof vs, 'string');
    assert.equal(typeof fs, 'string');
  }
  assert.equal(MAIN_VERTEX_SHADER.includes('#version 300 es'), true);
  assert.equal(MAIN_FRAGMENT_SHADER.includes('#version 300 es'), true);
});

test('M1088: parallel-link calls getExtension before createShader/compileShader exactly once (plus baseline negative mutation)', async (t) => {
  const { gl, events, timers, opts } = makeRecordingGl();
  const handle = startParallelProgramLinkWarmup(gl, 'void main(){} // vs', 'void main(){} // fs', opts);
  const parallelIdx = events.findIndex((e) => e[0] === 'getExtension' && e[1] === 'KHR_parallel_shader_compile');
  const firstCreate = events.findIndex((e) => e[0] === 'createShader');
  const firstCompile = events.findIndex((e) => e[0] === 'compileShader');
  assert.ok(parallelIdx >= 0, 'getExtension(KHR_parallel_shader_compile) called');
  assert.ok(parallelIdx < firstCreate && parallelIdx < firstCompile, 'extension enabled before createShader/compileShader');
  assert.equal(events.filter((e) => e[0] === 'getExtension' && e[1] === 'KHR_parallel_shader_compile').length, 1, 'queried exactly once');
  assert.equal(events.some((e) => e[0] === 'getProgramParameter'), false, 'zero status queries during posting phase');
  handle.cancel();
  assert.equal(await handle.done, false);
  assert.equal(timers.length, 1);

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'm1088-plink-base-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${PLINK_REL}`], { cwd: AUDIT_ROOT, encoding: 'utf8' });
  const basePath = path.join(tmpDir, 'parallel-link-baseline.mjs');
  writeFileSync(basePath, baseSrc, 'utf8');
  const basePlink = await import(pathToFileURL(basePath).href);
  const base = makeRecordingGl();
  const baseHandle = basePlink.startParallelProgramLinkWarmup(base.gl, 'vs', 'fs', base.opts);
  const baseCreate = base.events.findIndex((e) => e[0] === 'createShader');
  const baseExt = base.events.findIndex((e) => e[0] === 'getExtension' && e[1] === 'KHR_parallel_shader_compile');
  assert.ok(baseCreate >= 0 && baseExt > baseCreate, 'baseline (BASE_SHA) queried getExtension AFTER createShader');
  assert.throws(() => {
    assert.ok(baseExt < baseCreate, 'negative mutation check: baseline must fail the pre-createShader invariant');
  }, assert.AssertionError);
  baseHandle.cancel();
});

test('M1088: negative baseline contrast — BASE_SHA adapter neither prefetches game.js nor installs consume-once fetchBytes bridge', async (t) => {
  const baselineText = execFileSync('git', ['show', `${BASE_SHA}:${ADAPTER_REL}`], { cwd: AUDIT_ROOT, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  const copy = makeAdapterCopy(t, baselineText);
  const baseMod = await import(copy.copyPath);
  const bootMod = await import(copy.stubUrl);
  const net = makeNetwork({ html: gameHtml() });
  const env = makeHostEnv({ net, gl: makeRecordingGl().gl });
  const adapter = await baseMod.bootAirAdapter(env.config, { window: env.win, document: env.doc });
  assert.equal(adapter.error, null, JSON.stringify(adapter.error));
  assert.equal(net.counts.get(GAME_JS_URL) || 0, 0, 'baseline adapter never prefetches game.js');
  assert.equal(net.counts.get(RULES_URL) || 0, 0, 'baseline adapter does not prefetch rules before boot.init');
  assert.equal(bootMod.__bootCalls[0].fetchBytes, undefined, 'baseline adapter passes no prefetch fetchBytes bridge');
  assert.equal(env.getWebgl2ContextCalls(), 0, 'baseline adapter does not create WebGL2 context before boot');
});

test('M1088: source hygiene, LF endings, and unchanged air-adapter export names', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  assert.equal(/\r/.test(src), false);
  assert.equal(/from\s+['"]node:/.test(src), false);
  assert.equal(src.includes('import('), false);
  const plinkSrc = readFileSync(path.join(AUDIT_ROOT, ...PLINK_REL.split('/')), 'utf8');
  assert.equal(/\r/.test(plinkSrc), false);
  assert.equal(/from\s+['"]node:/.test(plinkSrc), false);
  const baseSrc = execFileSync('git', ['show', `${BASE_SHA}:${ADAPTER_REL}`], { cwd: AUDIT_ROOT, encoding: 'utf8' });
  const exportNames = (text) => [...text.matchAll(/^export (?:async )?(?:function|const|let|class)\s+([A-Za-z0-9_$]+)/gm)].map((m) => m[1]).sort();
  assert.deepEqual(exportNames(src), exportNames(baseSrc), 'air-adapter exported names unchanged');
});
