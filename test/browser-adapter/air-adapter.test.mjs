import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { brotliCompressSync, brotliDecompressSync } from 'node:zlib';

import {
  ADAPTER_KIND,
  ADAPTER_SCHEMA,
  CORE_WASM_REL_PATH,
  MAX_ADAPTER_DPR,
  MIN_ADAPTER_DPR,
  bootAirAdapter,
  clampDpr,
  clampViewport,
  createAdapterState,
  extractRenderedText,
  fetchAdapterCoreWasmBytes,
  loadAdapterCoreWasm,
  normalizeAdapterEntry,
  protectSharedWebGLContext,
  resolveAdapterBaseUrl,
  assertNoLegacyAdapterWasm,
  resolveAdapterPrebakeBootOptions,
  resolveAdapterWasmUrls,
  wrapAdapterHost,
} from '../../tools/browser-adapter/runtime/air-adapter.mjs';
import { isRenderPlanCoreAdapter, resolveRuntimeRenderPlanCore } from '../../src/air-runtime/render-plan-core.mjs';
import { createAirGameBoot } from '../../src/air-web-boot/boot.mjs';
import { bakeFontAssetSync } from '../../tools/font-asset-bake/bake-font-asset.mjs';
import { bakeCssTextsToPrecompiledTable } from '../../tools/air-compiler/bake-rules.mjs';
import { buildTestTtf, createFake2DContext, createFakeEnv, createMockGL2 } from '../air-web-boot/helpers.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const AUDIT_ROOT = path.resolve(TEST_DIR, '..', '..');
const SOURCE_PATH = path.resolve(TEST_DIR, '../../tools/browser-adapter/runtime/air-adapter.mjs');

function attachKhrExtension(gl) {
  gl.getExtension = (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: 0x91b1 } : null);
  return gl;
}

function createKhrStubGl() {
  let id = 1;
  return {
    VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, LINK_STATUS: 0x8b82,
    createShader: (type) => ({ id: id++, type }),
    shaderSource() {}, compileShader() {},
    createProgram: () => ({ id: id++, shaders: [] }),
    attachShader(p, s) { p.shaders.push(s); }, linkProgram() {},
    getExtension: (name) => (name === 'KHR_parallel_shader_compile' ? { COMPLETION_STATUS_KHR: 0x91b1 } : null),
    getProgramParameter: () => true,
    getShaderParameter: () => true,
    getUniformLocation: () => ({}), useProgram() {}, uniform1i() {},
    deleteShader() {}, deleteProgram() {},
  };
}

test('createAdapterState 发布契约形状', () => {
  const state = createAdapterState();
  assert.deepEqual(state, {
    schema: 'audit-air1-adapter/1',
    kind: 'air1-webgl2',
    ready: false,
    renderedText: [],
    error: null,
  });
  assert.equal(ADAPTER_SCHEMA, 'audit-air1-adapter/1');
  assert.equal(ADAPTER_KIND, 'air1-webgl2');
  assert.equal(Object.keys(state).join(','), 'schema,kind,ready,renderedText,error');
  const other = createAdapterState();
  assert.notEqual(other, state);
  assert.notEqual(other.renderedText, state.renderedText);
});

test('clampDpr / clampViewport 合理钳制 dpr 与尺寸', () => {
  assert.equal(clampDpr(undefined), 1);
  assert.equal(clampDpr(0), 1);
  assert.equal(clampDpr(-2), 1);
  assert.equal(clampDpr(Number.NaN), 1);
  assert.equal(clampDpr(0.5), MIN_ADAPTER_DPR);
  assert.equal(clampDpr(1.25), 1.25);
  assert.equal(clampDpr(2), 2);
  assert.equal(clampDpr(4), MAX_ADAPTER_DPR);
  assert.deepEqual(clampViewport({ width: 1000.4, height: 900.6, dpr: 3 }), { width: 1000, height: 901, dpr: 2 });
  assert.deepEqual(clampViewport({ width: 0, height: -5, dpr: 0 }), { width: 1280, height: 720, dpr: 1 });
  assert.deepEqual(clampViewport(null), { width: 1280, height: 720, dpr: 1 });
});

test('extractRenderedText 只提取真实 text run 并映射为 webgl 契约', () => {
  const snapshot = {
    renderedRuns: [
      { kind: 'box', rect: [0, 0, 100, 50], instanceIndex: 0 },
      { kind: 'text', rect: [10, 20, 120.5, 24.25], text: '开始游戏', instanceIndex: 1 },
      { kind: 'image', rect: [1, 2, 3, 4], instanceIndex: 2 },
      { kind: 'text', rect: [5, 6, 7, 8], text: '   ', instanceIndex: 3 },
      { kind: 'text', rect: [5, 6, 7, 8], text: '', instanceIndex: 4 },
      { kind: 'text', rect: [5, 6, 7], text: '坏矩形', instanceIndex: 5 },
      { kind: 'text', rect: [5, 6, Number.NaN, 8], text: 'NaN', instanceIndex: 6 },
      { kind: 'text', rect: [30, 40, 50, 60], text: 'Best', instanceIndex: 7 },
    ],
  };
  assert.deepEqual(extractRenderedText(snapshot), [
    { text: '开始游戏', rect: [10, 20, 120.5, 24.25], source: 'webgl' },
    { text: 'Best', rect: [30, 40, 50, 60], source: 'webgl' },
  ]);
  assert.deepEqual(extractRenderedText({ renderedRuns: [] }), []);
  assert.deepEqual(extractRenderedText(null), []);
  assert.deepEqual(extractRenderedText({ kind: 'text', text: 'x', rect: [0, 0, 1, 1] }), []);
});

test('resolveAdapterBaseUrl / normalizeAdapterEntry 相对子路径解析与安全校验', () => {
  const page = 'https://example.github.io/lowpoly-game/audit/fruit-ninja/index.html';
  assert.equal(resolveAdapterBaseUrl(page, '../__engine/'), 'https://example.github.io/lowpoly-game/audit/__engine/');
  assert.equal(resolveAdapterBaseUrl(page, './game/'), 'https://example.github.io/lowpoly-game/audit/fruit-ninja/game/');
  assert.equal(resolveAdapterBaseUrl(page, './game'), 'https://example.github.io/lowpoly-game/audit/fruit-ninja/game/');
  assert.throws(() => resolveAdapterBaseUrl(page, 'http://[::1'), /无效的适配资源基址/);
  assert.equal(normalizeAdapterEntry(undefined), 'index.html');
  assert.equal(normalizeAdapterEntry('./game.html'), 'game.html');
  assert.equal(normalizeAdapterEntry('sub\\page.html'), 'sub/page.html');
  assert.throws(() => normalizeAdapterEntry('../secret.html'), /非法入口路径/);
  assert.throws(() => normalizeAdapterEntry('/abs.html'), /非法入口路径/);
  assert.throws(() => normalizeAdapterEntry('https://evil/x'), /非法入口路径/);
});

test('resolveAdapterPrebakeBootOptions：scene.prebake → boot prebake URL / FontAsset，退役 allowCssTextCompile 直接 fail-closed', () => {
  const page = 'https://example.github.io/lowpoly-game/audit/bravo/index.html';
  const config = {
    prebake: {
      rules: 'rules.apr1',
      keyframes: 'keyframes.json',
      fontAsset: { file: 'font.faf1', family: 'Game Sans' },
    },
  };
  const out = resolveAdapterPrebakeBootOptions(config, {}, page);
  assert.equal(Object.prototype.hasOwnProperty.call(out, 'allowCssTextCompile'), false, '返回对象不得再包含 allowCssTextCompile 键');
  assert.deepEqual(out.prebake, {
    rulesUrl: 'https://example.github.io/lowpoly-game/audit/bravo/rules.apr1',
    keyframesUrl: 'https://example.github.io/lowpoly-game/audit/bravo/keyframes.json',
  });
  assert.equal(out.fontAssetUrl, 'https://example.github.io/lowpoly-game/audit/bravo/font.faf1');
  assert.equal(out.fontAssetFamily, 'Game Sans');
  assert.deepEqual(out.fallbackFontAssetUrls, [], '无 fallbackFontAssets 时回退 URL 列表为空数组');

  // 显式 allowCssTextCompile（adapter 选项或 scene 字段）：adapter 层直接 fail-closed，不再转发给 boot。
  for (const [label, cfg, opts] of [
    ['opts true', config, { allowCssTextCompile: true }],
    ['opts 非假值', config, { allowCssTextCompile: 'yes' }],
    ['scene true', { ...config, allowCssTextCompile: true }, {}],
    ['scene 非假值', { ...config, allowCssTextCompile: 'yes' }, {}],
  ]) {
    assert.throws(
      () => resolveAdapterPrebakeBootOptions(cfg, opts, page),
      (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_LEGACY_CSS_COMPILE_RETIRED',
      label,
    );
  }

  // 无 prebake 的旧产物：返回对象无 allowCssTextCompile 键。
  const legacy = resolveAdapterPrebakeBootOptions({}, {}, page);
  assert.equal(Object.prototype.hasOwnProperty.call(legacy, 'allowCssTextCompile'), false);
  assert.equal(legacy.prebake, null);
  assert.equal(legacy.fontAssetUrl, null);
  assert.equal(resolveAdapterPrebakeBootOptions(null, null, page).prebake, null);

  // 只有 rules 的 prebake（不含 fontAsset）：相对子路径解析。
  const rulesOnly = resolveAdapterPrebakeBootOptions({ prebake: { rules: './rules.apr1' } }, {}, page);
  assert.deepEqual(rulesOnly.prebake, { rulesUrl: 'https://example.github.io/lowpoly-game/audit/bravo/rules.apr1' });
  assert.equal(rulesOnly.fontAssetUrl, null);
  assert.equal(rulesOnly.fontAssetFamily, null);
  assert.deepEqual(rulesOnly.fallbackFontAssetUrls, []);

  // 非法 URL 相对引用 fail-closed。
  assert.throws(
    () => resolveAdapterPrebakeBootOptions({ prebake: { rules: 'http://[::1' } }, {}, page),
    (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_INVALID_PREBAKE',
  );
});

test('resolveAdapterPrebakeBootOptions：fallbackFontAssets 有序解析为绝对 URL，非法形状 fail-closed', () => {
  const page = 'https://example.github.io/lowpoly-game/audit/bravo/index.html';
  const base = {
    prebake: {
      rules: 'rules.apr1',
      keyframes: 'keyframes.json',
      fontAsset: { file: 'font.faf1', family: 'Game Sans' },
    },
  };
  const withFallbacks = {
    prebake: {
      ...base.prebake,
      fallbackFontAssets: [
        { file: 'font-fallback-1.faf1', format: 'FAF1', family: null },
        { file: './font-fallback-2.faf1', format: 'FAF1', family: null },
      ],
    },
  };
  const out = resolveAdapterPrebakeBootOptions(withFallbacks, {}, page);
  assert.deepEqual(out.fallbackFontAssetUrls, [
    'https://example.github.io/lowpoly-game/audit/bravo/font-fallback-1.faf1',
    'https://example.github.io/lowpoly-game/audit/bravo/font-fallback-2.faf1',
  ], '回退字体 URL 必须按 scene 顺序解析');
  assert.equal(out.fontAssetUrl, 'https://example.github.io/lowpoly-game/audit/bravo/font.faf1');
  assert.equal(out.fontAssetFamily, 'Game Sans', '回退字体不得改变主字体家族绑定');

  // 空数组：合法，解析为空 URL 列表。
  const empty = resolveAdapterPrebakeBootOptions({ prebake: { ...base.prebake, fallbackFontAssets: [] } }, {}, page);
  assert.deepEqual(empty.fallbackFontAssetUrls, []);
  // null / undefined 视为缺省。
  const nulled = resolveAdapterPrebakeBootOptions({ prebake: { ...base.prebake, fallbackFontAssets: null } }, {}, page);
  assert.deepEqual(nulled.fallbackFontAssetUrls, []);

  // 非法形状 fail-closed（ADAPTER_INVALID_PREBAKE）。
  for (const bad of [
    { fallbackFontAssets: 'font-fallback-1.faf1' },
    { fallbackFontAssets: { file: 'font-fallback-1.faf1' } },
    { fallbackFontAssets: [null] },
    { fallbackFontAssets: ['font-fallback-1.faf1'] },
    { fallbackFontAssets: [[]] },
    { fallbackFontAssets: [{}] },
    { fallbackFontAssets: [{ file: '' }] },
    { fallbackFontAssets: [{ file: '   ' }] },
    { fallbackFontAssets: [{ file: 42 }] },
  ]) {
    assert.throws(
      () => resolveAdapterPrebakeBootOptions({ prebake: { ...base.prebake, ...bad } }, {}, page),
      (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_INVALID_PREBAKE',
      JSON.stringify(bad),
    );
  }
});

test('wrapAdapterHost 委托平台契约、钳制视口并转发诊断发布', () => {
  const log = [];
  const baseHost = {
    getScreenCanvas: () => ({ id: 'air-canvas' }),
    getWebGL2Context: () => ({ kind: 'gl' }),
    getViewport: () => ({ width: 800, height: 600, dpr: 3 }),
    now: () => 123,
    requestFrame: (cb) => { log.push(['raf', typeof cb]); return 7; },
    cancelFrame: (id) => log.push(['caf', id]),
    loadFont: (family) => log.push(['loadFont', family]),
    rasterizeGlyph: (cp, font) => ({ cp, family: font.family }),
    decodeImage: (input) => ({ decoded: input }),
    fetchBytes: async () => new Uint8Array([1]),
    onInput: (cb) => { log.push(['onInput', typeof cb]); return () => {}; },
    onResize: (cb) => { log.push(['onResizeRegistered', typeof cb]); return () => {}; },
    createDocumentShim: (factory) => ({ shim: typeof factory }),
    getContextAttributes: () => ({ alpha: true }),
    getMediaState: () => ({ pointer: 'fine' }),
    onMediaChange: (cb) => cb,
    matchMedia: (q) => ({ matches: true, media: q }),
    publishDiagnostics: (snap) => { log.push(['publish', snap.ready]); return snap; },
    readDiagnostics: () => ({ ready: true }),
    dispose: () => ({ disposed: true }),
  };
  const snapshots = [];
  const host = wrapAdapterHost(baseHost, { onSnapshot: (snap) => snapshots.push(snap) });
  assert.deepEqual(host.getViewport(), { width: 800, height: 600, dpr: 2 });
  assert.equal(host.now(), 123);
  assert.equal(host.requestFrame(() => {}), 7);
  host.cancelFrame(7);
  host.loadFont('Arial', new Uint8Array([1]));
  assert.deepEqual(host.rasterizeGlyph(65, { family: 'Arial' }), { cp: 65, family: 'Arial' });
  assert.deepEqual(host.decodeImage('x'), { decoded: 'x' });
  assert.equal(host.getScreenCanvas().id, 'air-canvas');
  assert.equal(host.getContextAttributes().alpha, true);
  assert.equal(host.getMediaState().pointer, 'fine');
  assert.equal(host.matchMedia('(min-width: 1px)').matches, true);
  assert.equal(host.readDiagnostics().ready, true);
  assert.equal(host.dispose().disposed, true);

  // publishDiagnostics 先写宿主，再通知快照钩子，返回值透传；钩子抛错不影响发布。
  const snap = { ready: true, renderedRuns: [] };
  assert.equal(host.publishDiagnostics(snap), snap);
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0], snap);
  const throwing = wrapAdapterHost(baseHost, { onSnapshot: () => { throw new Error('hook boom'); } });
  assert.equal(throwing.publishDiagnostics(snap), snap);

  // onResize 回调收到的视口被钳制；缺失 pushed 时回退 getViewport。
  let resizeCb = null;
  const base2 = { ...baseHost, onResize: (cb) => { resizeCb = cb; return () => {}; } };
  const host2 = wrapAdapterHost(base2);
  const received = [];
  host2.onResize((vp) => received.push(vp));
  resizeCb({ width: 390.2, height: 844.8, dpr: 3 });
  resizeCb();
  assert.deepEqual(received, [
    { width: 390, height: 845, dpr: 2 },
    { width: 800, height: 600, dpr: 2 },
  ]);
  // getViewport 抛错时回退默认视口。
  const broken = wrapAdapterHost({ ...baseHost, getViewport: () => { throw new Error('no window'); } });
  assert.deepEqual(broken.getViewport(), { width: 1280, height: 720, dpr: 1 });
});

test('protectSharedWebGLContext 把 WEBGL_lose_context.loseContext 变为 no-op 并透传其余扩展', () => {
  let loseCalls = 0;
  let restoreCalls = 0;
  const rawExt = {
    loseContext() { loseCalls += 1; },
    restoreContext() { restoreCalls += 1; return 'restored'; },
    SAMPLE: 7,
  };
  const debugExt = { kind: 'debug' };
  const fakeGl = {
    calls: [],
    getExtension(name) {
      this.calls.push(name);
      if (name === 'WEBGL_lose_context') return rawExt;
      if (name === 'WEBGL_debug_renderer_info') return debugExt;
      return null;
    },
  };
  const protectedGl = protectSharedWebGLContext(fakeGl);
  assert.equal(protectedGl, fakeGl);
  const ext = protectedGl.getExtension('WEBGL_lose_context');
  assert.notEqual(ext, rawExt, 'lose_context 应返回受保护包装');
  assert.equal(typeof ext.loseContext, 'function');
  assert.equal(ext.loseContext(), undefined);
  assert.equal(loseCalls, 0, 'loseContext 必须为 no-op，不得丢失共享上下文');
  assert.equal(ext.restoreContext(), 'restored');
  assert.equal(restoreCalls, 1, 'restoreContext 应透传到原扩展（this 绑定原对象）');
  assert.equal(ext.SAMPLE, 7);
  assert.equal(protectedGl.getExtension('WEBGL_lose_context'), ext, '同一原扩展应复用同一包装');
  assert.equal(protectedGl.getExtension('WEBGL_debug_renderer_info'), debugExt, '其它扩展原样透传');
  assert.equal(protectSharedWebGLContext(protectedGl), protectedGl, '保护应幂等');
  assert.equal(protectSharedWebGLContext(null), null);
  assert.equal(protectSharedWebGLContext(undefined), undefined);
  const noExt = { marker: 1 };
  assert.equal(protectSharedWebGLContext(noExt), noExt);
  // 不可写对象安全降级：不抛错。
  const frozen = Object.freeze({ getExtension: () => rawExt });
  assert.equal(protectSharedWebGLContext(frozen), frozen);

  // wrapAdapterHost 的 getWebGL2Context 返回受保护上下文。
  const host = wrapAdapterHost({
    getWebGL2Context: () => fakeGl,
    getScreenCanvas: () => ({}),
  });
  const gl = host.getWebGL2Context();
  gl.getExtension('WEBGL_lose_context').loseContext();
  assert.equal(loseCalls, 0);
});

test('bootAirAdapter 启动失败：ready=false、error 形状、dataset=error 且显示极简错误文字', async () => {
  const created = [];
  const appended = [];
  const el = {
    id: '',
    textContent: '',
    style: {},
    setAttribute(name, value) { this[name] = value; },
  };
  const doc = {
    documentElement: { dataset: {} },
    body: {
      children: [],
      appendChild(node) {
        appended.push(node);
        this.children.push(node);
        return node;
      },
    },
    createElement(tag) {
      created.push(tag);
      if (tag === 'div') return el;
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext(type) { return type === '2d' ? { measureText: () => ({ width: 8 }) } : null; },
        };
      }
      throw new Error(`unexpected tag ${tag}`);
    },
    getElementById(id) { return id === 'air-adapter-error' && appended.includes(el) ? el : null; },
  };
  const win = {
    location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
    document: doc,
    performance: { now: () => 0 },
    // 无 fetch：在 FontAsset 预烘焙门之后触发可诊断的启动失败
  };
  win.window = win;
  const adapter = await bootAirAdapter({
    gameId: 'fake-game',
    entry: 'index.html',
    engineBase: '../__engine/',
    gameBase: './game/',
    prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'FakeSans' } },
  }, { window: win, document: doc });
  assert.equal(win.__auditAdapter, adapter);
  assert.equal(adapter.schema, 'audit-air1-adapter/1');
  assert.equal(adapter.kind, 'air1-webgl2');
  assert.equal(adapter.ready, false);
  assert.deepEqual(adapter.renderedText, []);
  assert.equal(adapter.error && typeof adapter.error === 'object', true);
  assert.equal(adapter.error.name, 'Error');
  assert.equal(adapter.error.message, 'WebGL2 required: no fallback', 'missing WebGL2 fails closed before fetch instead of best-effort fallback');
  assert.equal(typeof adapter.error.message, 'string');
  assert.ok(adapter.error.message.length > 0);
  assert.equal(doc.documentElement.dataset.auditAdapterState, 'error');
  assert.equal(created.includes('div'), true);
  assert.equal(el.id, 'air-adapter-error');
  assert.equal(el.role, 'alert');
  assert.ok(el.textContent.includes('AIR1 适配启动失败'));
  assert.ok(el.textContent.includes(adapter.error.message));
  assert.equal(appended.includes(el), true);
});

test('bootAirAdapter 缺预烘焙 FontAsset 时 fail-closed（ADAPTER_FONT_ASSET_REQUIRED，不回退 Canvas measureText）', async () => {
  const created = [];
  const appended = [];
  const el = {
    id: '',
    textContent: '',
    style: {},
    setAttribute(name, value) { this[name] = value; },
  };
  const doc = {
    documentElement: { dataset: {} },
    body: {
      children: [],
      appendChild(node) {
        appended.push(node);
        this.children.push(node);
        return node;
      },
    },
    createElement(tag) {
      created.push(tag);
      if (tag === 'div') return el;
      if (tag === 'canvas') return { width: 0, height: 0, getContext: () => null };
      throw new Error(`unexpected tag ${tag}`);
    },
    getElementById(id) { return id === 'air-adapter-error' && appended.includes(el) ? el : null; },
  };
  let fetchCalls = 0;
  const win = {
    location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
    document: doc,
    performance: { now: () => 0 },
    fetch: () => { fetchCalls += 1; throw new Error('fetch must not run'); },
  };
  win.window = win;
  const adapter = await bootAirAdapter({
    gameId: 'fake-game',
    entry: 'index.html',
    engineBase: '../__engine/',
    gameBase: './game/',
    prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json' },
  }, { window: win, document: doc });
  assert.equal(adapter.ready, false);
  assert.equal(adapter.error && adapter.error.name, 'AirAdapterError');
  assert.equal(adapter.error.code, 'ADAPTER_FONT_ASSET_REQUIRED');
  assert.ok(adapter.error.message.includes('FontAsset'));
  assert.equal(fetchCalls, 0, 'fail-closed 发生在任何资源抓取之前');
  assert.equal(created.includes('canvas'), false, '不再铸造 Canvas 度量 canvas 回退');
  assert.equal(doc.documentElement.dataset.auditAdapterState, 'error');
  assert.equal(el.id, 'air-adapter-error');
  assert.equal(appended.includes(el), true);
  // 无 prebake（旧产物）同样 fail-closed。
  const legacy = await bootAirAdapter({ gameId: 'fake-game', entry: 'index.html', engineBase: '../__engine/', gameBase: './game/' }, { window: win, document: doc });
  assert.equal(legacy.error && legacy.error.code, 'ADAPTER_FONT_ASSET_REQUIRED');
  assert.equal(fetchCalls, 0);
});

test('bootAirAdapter 默认抓取统一核心路径，不再抓取独立 shaper/layout wasm', async () => {
  const appended = [];
  const el = {
    id: '',
    textContent: '',
    style: {},
    setAttribute(name, value) { this[name] = value; },
  };
  const doc = {
    documentElement: { dataset: {} },
    body: {
      children: [],
      appendChild(node) { appended.push(node); this.children.push(node); return node; },
    },
    createElement(tag) {
      if (tag === 'div') return el;
      if (tag === 'canvas') return { width: 0, height: 0, getContext: (kind) => (kind === 'webgl2' ? createKhrStubGl() : null), addEventListener() {}, removeEventListener() {}, getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; } };
      throw new Error(`unexpected tag ${tag}`);
    },
    getElementById(id) { return id === 'air-adapter-error' && appended.includes(el) ? el : null; },
  };
  const fetchCalls = [];
  const win = {
    location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
    document: doc,
    performance: { now: () => 0 },
    fetch: async (url) => {
      const href = String(url);
      fetchCalls.push(href);
      if (href.endsWith('/fake-game/game/index.html')) {
        return { ok: true, status: 200, async text() { return '<!doctype html><html><body><div>x</div></body></html>'; } };
      }
      if (href.endsWith('/fake-game/font.faf1')) {
        const bytes = new Uint8Array([1, 2, 3, 4]);
        return { ok: true, status: 200, async arrayBuffer() { return bytes.buffer.slice(0); } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
    },
  };
  win.window = win;
  const adapter = await bootAirAdapter({
    gameId: 'fake-game',
    entry: 'index.html',
    engineBase: '../__engine/',
    gameBase: './game/',
    prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'FakeSans' } },
  }, { window: win, document: doc });
  assert.equal(adapter.ready, false);
  assert.equal(adapter.error && adapter.error.name, 'AirAdapterError');
  assert.equal(adapter.error.code, 'ADAPTER_CORE_WASM_FETCH_FAILED');
  const coreUrl = 'https://example.github.io/lowpoly-game/audit/__engine/crates/audit-core/dist/audit_core.wasm';
  assert.equal(fetchCalls.includes(coreUrl), true, `默认应抓取统一核心：${fetchCalls.join(' , ')}`);
  assert.equal(fetchCalls.some((u) => u.includes('audit_font_shaper')), false, '默认不再抓取独立 font shaper wasm');
  assert.equal(fetchCalls.some((u) => u.includes('audit_layout_kernel')), false, '默认不再抓取独立 layout kernel wasm');
  assert.equal(fetchCalls.includes(`${coreUrl}.br`), false, '无解压器时不探测 .wasm.br');
});

test('bootAirAdapter 显式 legacyWasm（options/scene）已退役并 fail-closed，不抓取任何独立内核 wasm', async () => {
  for (const legacyForm of [
    (cfg) => ({ config: cfg, options: { legacyWasm: true } }),
    (cfg) => ({ config: { ...cfg, legacyWasm: true }, options: {} }),
    (cfg) => ({ config: cfg, options: { legacyWasm: 'yes' } }),
  ]) {
    const el = {
      id: '',
      textContent: '',
      style: {},
      setAttribute(name, value) { this[name] = value; },
    };
    const doc = {
      documentElement: { dataset: {} },
      body: { children: [], appendChild(node) { this.children.push(node); return node; } },
      createElement(tag) { return tag === 'div' ? el : null; },
      getElementById(id) { return id === 'air-adapter-error' ? el : null; },
    };
    const fetchCalls = [];
    const config = {
      gameId: 'fake-game',
      entry: 'index.html',
      engineBase: '../__engine/',
      gameBase: './game/',
      prebake: { rules: 'rules.apr1', keyframes: 'keyframes.json', fontAsset: { file: 'font.faf1', family: 'FakeSans' } },
    };
    const win = {
      location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
      document: doc,
      performance: { now: () => 0 },
      fetch: async (url) => {
        fetchCalls.push(String(url));
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      },
    };
    win.window = win;
    const { config: cfg2, options: opts2 } = legacyForm(config);
    const adapter = await bootAirAdapter(cfg2, { window: win, document: doc, ...opts2 });
    assert.equal(adapter.ready, false);
    assert.equal(adapter.error && adapter.error.name, 'AirAdapterError');
    assert.equal(adapter.error.code, 'ADAPTER_LEGACY_WASM_RETIRED');
    assert.deepEqual(fetchCalls, [], 'legacy 请求在任何资源抓取之前 fail-closed');
  }
});

test('air-adapter 源码静态检查：浏览器安全、无绝对 /src、无旧 overlay', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  assert.equal(/\r/.test(src), false, '必须保持 LF 行尾');
  assert.equal(/from\s+['"]node:/.test(src), false, '不得导入 node: 模块');
  assert.equal(/import\s*\(\s*['"]node:/.test(src), false);
  assert.equal(/from\s+['"]\/src\//.test(src), false, '不得使用绝对 /src 导入');
  assert.equal(/['"]\/__engine\//.test(src), false, '不得使用绝对 /__engine 路径');
  assert.equal(/overlay\.mjs|data-au-b|data-au-t|overrides\.json/.test(src), false, '不得残留旧 overlay 代码');
  assert.equal(src.includes("dataset[ADAPTER_STATE_DATASET_KEY] = 'ready'") || src.includes("setAdapterDataset(doc, 'ready')"), true);
  assert.equal(src.includes("setAdapterDataset(doc, 'error')"), true);
  for (const rel of [
    "'../../../src/air-web-boot/boot.mjs'",
    "'../../../src/air-web-boot/resources.mjs'",
    "'../../../src/air-kernel-core/core-loader.mjs'",
    "'../../../src/air-platform/browser-host.mjs'",
    "'../../air-sample-runner/browser-boot.mjs'",
  ]) {
    assert.equal(src.includes(rel), true, `缺少相对导入 ${rel}`);
  }
  assert.equal(src.includes("'../../../src/air-runtime/index.mjs'"), false, 'adapter 通过 boot 内部解析 render-plan core adapter，不直接导入 runtime 桶文件');
  // M197/M215: unified audit_core.wasm(+.wasm.br) is the only wasm source; the
  // standalone per-kernel dist paths are gone and legacy requests fail closed.
  assert.equal(src.includes("CORE_WASM_REL_PATH = 'crates/audit-core/dist/audit_core.wasm'"), true);
  assert.equal(src.includes('fetchAdapterCoreWasmBytes'), true);
  assert.equal(src.includes('loadCoreWasmAsync'), true);
  assert.equal(src.includes('unifiedCore'), true);
  assert.equal(src.includes('ADAPTER_CORE_WASM_FETCH_FAILED'), true);
  assert.equal(src.includes('ADAPTER_CORE_WASM_LOAD_FAILED'), true);
  assert.equal(src.includes('assertNoLegacyAdapterWasm'), true, '退役 legacy 请求必须 fail-closed');
  assert.equal(src.includes('ADAPTER_LEGACY_WASM_RETIRED'), true);
  assert.equal(src.includes('crates/audit-font-shaper'), false, '不得引用独立 font shaper dist 路径');
  assert.equal(src.includes('crates/audit-layout-kernel'), false, '不得引用独立 layout kernel dist 路径');
  assert.equal(src.includes('SHAPER_WASM_REL_PATH'), false);
  assert.equal(src.includes('LAYOUT_WASM_REL_PATH'), false);
  // M189: the Canvas measureText metrics provider fallback is gone; the only
  // metrics source is the baked FontAsset, and its absence fails closed.
  assert.equal(src.includes('browser-font-metrics'), false, '不得再导入 Canvas measureText 度量提供器');
  assert.equal(src.includes('createBrowserMetricsProvider'), false, '不得再创建 Canvas measureText 度量提供器');
  assert.equal(src.includes('metricsProvider'), false, '不得向 boot 注入 Canvas metricsProvider 回退');
  assert.equal(src.includes('ADAPTER_FONT_ASSET_REQUIRED'), true, '缺 FontAsset 时必须 fail-closed 错误码');
});

test('assertNoLegacyAdapterWasm：默认/显式 false 通过，任何 legacy 请求 fail-closed', () => {
  assert.doesNotThrow(() => assertNoLegacyAdapterWasm({}, {}));
  assert.doesNotThrow(() => assertNoLegacyAdapterWasm(null, null));
  assert.doesNotThrow(() => assertNoLegacyAdapterWasm({ legacyWasm: false }, {}));
  assert.doesNotThrow(() => assertNoLegacyAdapterWasm({ legacyWasm: null }, { legacyWasm: false }));
  for (const [cfg, opts] of [
    [{ legacyWasm: true }, {}],
    [{}, { legacyWasm: true }],
    [{ legacyWasm: 'yes' }, {}],
    [{}, { legacyWasm: 1 }],
    [{ legacyWasm: true }, { legacyWasm: false }],
  ]) {
    assert.throws(
      () => assertNoLegacyAdapterWasm(cfg, opts),
      (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_LEGACY_WASM_RETIRED',
      JSON.stringify([cfg, opts]),
    );
  }
});

test('resolveAdapterWasmUrls：仅统一核心 URL 相对 __engine 基址解析', () => {
  const base = 'https://example.github.io/lowpoly-game/audit/__engine/';
  const urls = resolveAdapterWasmUrls(base);
  assert.deepEqual(Object.keys(urls).sort(), ['coreBrUrl', 'coreUrl']);
  assert.equal(urls.coreUrl, `${base}${CORE_WASM_REL_PATH}`);
  assert.equal(urls.coreBrUrl, `${base}${CORE_WASM_REL_PATH}.br`);
  assert.equal('shaperUrl' in urls, false);
  assert.equal('layoutWasmUrl' in urls, false);
  assert.equal(urls.coreUrl.includes('/crates/audit-core/dist/audit_core.wasm'), true);
});

function makeFetchEnv(handler) {
  const calls = [];
  return {
    calls,
    env: {
      async fetch(url) {
        calls.push(String(url));
        const result = handler(String(url));
        if (result instanceof Error) throw result;
        if (result === undefined || result === null) {
          return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
        }
        const bytes = result instanceof Uint8Array ? result : new Uint8Array(result);
        return {
          ok: true,
          status: 200,
          async arrayBuffer() {
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
          },
        };
      },
    },
  };
}

test('fetchAdapterCoreWasmBytes：plain 优先，plain 失败后回退 .wasm.br 并解压', async () => {
  const coreUrl = `https://example.github.io/lowpoly-game/audit/__engine/${CORE_WASM_REL_PATH}`;
  const plainPayload = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 7, 7]);
  {
    const { env, calls } = makeFetchEnv((url) => (url === coreUrl ? plainPayload : new Error(`unexpected ${url}`)));
    const out = await fetchAdapterCoreWasmBytes(env, coreUrl, {});
    assert.equal(out.source, 'plain');
    assert.equal(out.url, coreUrl);
    assert.equal(out.compressedBytes, plainPayload.byteLength);
    assert.equal(out.decompressedBytes, plainPayload.byteLength);
    assert.deepEqual(Array.from(out.bytes), Array.from(plainPayload));
    assert.deepEqual(calls, [coreUrl], 'plain 成功时不探测 .wasm.br');
  }
  {
    const brBytes = new Uint8Array(brotliCompressSync(Buffer.from(plainPayload)));
    let decompressedInput = null;
    const { env, calls } = makeFetchEnv((url) => (url === `${coreUrl}.br` ? brBytes : new Error(`404 ${url}`)));
    const out = await fetchAdapterCoreWasmBytes(env, coreUrl, {
      decompressBrotli: (bytes) => {
        decompressedInput = new Uint8Array(bytes);
        return new Uint8Array(brotliDecompressSync(Buffer.from(bytes)));
      },
    });
    assert.equal(out.source, 'br');
    assert.equal(out.url, `${coreUrl}.br`);
    assert.equal(out.compressedBytes, brBytes.byteLength);
    assert.equal(out.decompressedBytes, plainPayload.byteLength);
    assert.deepEqual(Array.from(out.bytes), Array.from(plainPayload));
    assert.deepEqual(Array.from(decompressedInput), Array.from(brBytes));
    assert.deepEqual(calls, [coreUrl, `${coreUrl}.br`], 'plain 候选先探测，再探测 .wasm.br 孪生');
  }
});

test('fetchAdapterCoreWasmBytes：无解压器/双失败/解压失败均 fail-closed 且不伪造成功', async () => {
  const coreUrl = `https://example.github.io/lowpoly-game/audit/__engine/${CORE_WASM_REL_PATH}`;
  // 无 brotli 解压器：plain 失败后不再抓 .br，直接 fail-closed。
  {
    const { env, calls } = makeFetchEnv((url) => new Error(`404 ${url}`));
    await assert.rejects(
      () => fetchAdapterCoreWasmBytes(env, coreUrl, {}),
      (err) => err && err.name === 'AirAdapterError'
        && err.code === 'ADAPTER_CORE_WASM_FETCH_FAILED'
        && /\.wasm\.br/.test(err.message),
    );
    assert.deepEqual(calls, [coreUrl]);
  }
  // 无 fetch 能力：同样 typed 失败。
  await assert.rejects(
    () => fetchAdapterCoreWasmBytes({}, coreUrl, {}),
    (err) => err && err.code === 'ADAPTER_CORE_WASM_FETCH_FAILED',
  );
  // plain 与 .br 均 404。
  {
    const { env, calls } = makeFetchEnv((url) => new Error(`404 ${url}`));
    await assert.rejects(
      () => fetchAdapterCoreWasmBytes(env, coreUrl, { decompressBrotli: () => new Uint8Array([0]) }),
      (err) => err && err.code === 'ADAPTER_CORE_WASM_FETCH_FAILED' && /plain 与 \.wasm\.br 均失败/.test(err.message),
    );
    assert.deepEqual(calls, [coreUrl, `${coreUrl}.br`]);
  }
  // .br 抓取成功但解压函数抛错 / 返回非法载荷。
  {
    const brBytes = new Uint8Array([1, 2, 3, 4]);
    const { env } = makeFetchEnv((url) => (url === `${coreUrl}.br` ? brBytes : new Error('404')));
    await assert.rejects(
      () => fetchAdapterCoreWasmBytes(env, coreUrl, { decompressBrotli: () => { throw new Error('brotli boom'); } }),
      (err) => err && err.code === 'ADAPTER_CORE_WASM_BR_DECOMPRESS_FAILED' && /解压失败/.test(err.message),
    );
    await assert.rejects(
      () => fetchAdapterCoreWasmBytes(env, coreUrl, { decompressBrotli: () => 'not-bytes' }),
      (err) => err && err.code === 'ADAPTER_CORE_WASM_BR_DECOMPRESS_FAILED',
    );
  }
});

function readCoreV5Bytes() {
  const buf = readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function uleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}
function sleb(n) {
  const out = [];
  let v = n | 0;
  for (;;) {
    let b = v & 0x7f;
    v >>= 7;
    const neg = (b & 0x40) !== 0;
    if ((v === 0 && !neg) || (v === -1 && neg)) { out.push(b); break; }
    out.push(b | 0x80);
  }
  return out;
}
function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}
// Synthetic in-memory wasm exporting memory + abi/caps probes (and nothing else),
// used to exercise ABI-version rejection without reading retired dist artifacts.
function syntheticProbeWasm(abi, caps) {
  const names = ['air_core_abi_version', 'air_core_capabilities'];
  const typeSection = section(1, [1, 0x60, 0x00, 0x01, 0x7f]);
  const funcSection = section(3, [2, 0, 0]);
  const memSection = section(5, [1, 0x00, 1]);
  const exportPayload = [3];
  for (const [name, kind, idx] of [...names.map((n, i) => [n, 0, i]), ['memory', 2, 0]]) {
    const nb = Array.from(Buffer.from(name, 'utf8'));
    exportPayload.push(...uleb(nb.length), ...nb, kind, ...uleb(idx));
  }
  const bodies = [abi, caps].map((val) => {
    const body = [0x00, 0x41, ...sleb(val), 0x0b];
    return [...uleb(body.length), ...body];
  });
  const codeSection = section(10, [...uleb(bodies.length), ...bodies.flat()]);
  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection, ...funcSection, ...memSection, ...section(7, exportPayload), ...codeSection,
  ]);
}

test('loadAdapterCoreWasm：真实 ABI v5 统一核心 (dist) 经 core-loader 校验并带 layout/font/render 能力', async () => {
  const handle = await loadAdapterCoreWasm(readCoreV5Bytes());
  assert.equal(handle.capabilities, 0x7ffffffe);
  assert.equal(handle.exports.air_core_abi_version(), 5);
  assert.equal(handle.exports.air_core_capabilities(), 0x7ffffffe);
  assert.equal(typeof handle.exports.air_layout_abi_version, 'function');
  assert.equal(typeof handle.exports.fs_advance_of, 'function');
  assert.equal(typeof handle.exports.air_render_abi_version, 'function');
  assert.equal(handle.memory, handle.exports.memory);
  // Handle shape resolves through the current render-plan core adapter factory.
  const adapter = resolveRuntimeRenderPlanCore({ unifiedCore: handle });
  assert.ok(isRenderPlanCoreAdapter(adapter));
  assert.equal(adapter.mode, 'core');
  assert.equal(adapter.coreAbiVersion, 5);
  assert.equal(adapter.capabilities, 0x7ffffffe);
  adapter.dispose();
  // 非 wasm 字节 fail-closed 为 typed adapter 错误。
  await assert.rejects(
    () => loadAdapterCoreWasm(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8])),
    (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_CORE_WASM_LOAD_FAILED',
  );
  await assert.rejects(
    () => loadAdapterCoreWasm(new Uint8Array(0)),
    (err) => err && err.code === 'ADAPTER_CORE_WASM_LOAD_FAILED',
  );
});

test('loadAdapterCoreWasm：退役 ABI 4 探针与缺失 ABI v5 导出面均 fail-closed 拒绝', async () => {
  for (const bytes of [
    syntheticProbeWasm(4, 0x7ffe),
    syntheticProbeWasm(3, 0x1ffe),
    syntheticProbeWasm(1, 0x7e),
    new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
  ]) {
    await assert.rejects(
      () => loadAdapterCoreWasm(bytes),
      (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_CORE_WASM_LOAD_FAILED',
    );
  }
});

test('unified 核心 boot 契约：adapter 的 dist unifiedCore handle + FontAsset + APR1 直接渲染一帧', async () => {
  const coreHandle = await loadAdapterCoreWasm(readCoreV5Bytes());
  const ttf = buildTestTtf();
  const baked = bakeFontAssetSync({
    fontBytes: ttf,
    codePoints: [65, 86, 0x4e00],
    kernScope: 'none',
  });
  const apr1 = bakeCssTextsToPrecompiledTable([
    '#box { width: 120px; height: 40px; font-family: TestSans; font-size: 20px; background: #ff0000; }',
  ]).bytes;
  const gl = createMockGL2({});
  const { env } = createFakeEnv({ gl });
  const fetchCalls = [];
  const boot = createAirGameBoot({
    env,
    baseUrl: 'https://games.test/m197/index.html',
    fetchBytes: (url) => {
      fetchCalls.push(String(url));
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    },
    options: {
      html: '<html><body><div id="box" style="width:120px;height:40px;font-family:TestSans;font-size:20px;background:#ff0000">A</div></body></html>',
      precompiledRules: apr1,
      keyframes: [],
      fontAsset: baked.bytes,
      fontAssetFamily: 'TestSans',
      unifiedCore: coreHandle,
    },
  });
  try {
    await boot.init();
    assert.ok(boot.core, 'prebuilt unifiedCore handle accepted by boot');
    assert.equal(boot.core.capabilities, 0x7ffffffe);
    assert.deepEqual(fetchCalls, [], '统一核心 boot 不再抓取独立 layout/shaper/core wasm');
    const handle = boot.runtimeHandle;
    assert.ok(handle, 'real assembly handle exposed');
    const adapter = handle.runtime.renderPlanCore;
    assert.ok(isRenderPlanCoreAdapter(adapter), 'RENDER capability resolves the render-plan core adapter');
    assert.equal(adapter.mode, 'core');
    assert.equal(adapter.coreAbiVersion, 5);
    const frame = boot.render(16);
    assert.equal(frame.rendered, true, `core-backed boot renders a frame: ${JSON.stringify(frame.assembly || {})}`);
    assert.ok(gl.state.draws.length >= 1);
    const box = handle.runtime.getLayoutBox(boot.doc.getElementById('box'));
    assert.ok(box && box.w === 120 && box.h === 40, `box laid out via core layout, got ${box && box.w}x${box && box.h}`);
  } finally {
    if (boot) boot.dispose();
  }
});

function makeAdapterStubBootCopy(t) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'audit-air-adapter-stub-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const fileUrl = (p) => pathToFileURL(p).href;
  const bootResourcesUrl = fileUrl(path.join(AUDIT_ROOT, 'src', 'air-web-boot', 'resources.mjs'));
  const stubPath = path.join(tmp, 'boot-stub.mjs');
  writeFileSync(
    stubPath,
    [
      `export { decompressWasmBr, wasmBrUrl } from '${bootResourcesUrl}';`,
      'export const __bootCalls = [];',
      'export function createAirGameBoot(input) {',
      '  __bootCalls.push(input);',
      '  return {',
      '    init: async () => {},',
      '    start: async () => {},',
      '    lastFrame: { rendered: true },',
      '    errors: [],',
      '    runtimeHandle: { diagnostics: () => ({ renderedRuns: [] }) },',
      '  };',
      '}',
      '',
    ].join('\n'),
  );
  let src = readFileSync(SOURCE_PATH, 'utf8');
  const rewrites = [
    ["from '../../../src/air-web-boot/boot.mjs'", `from '${fileUrl(stubPath)}'`],
    ["from '../../../src/air-web-boot/resources.mjs'", `from '${fileUrl(stubPath)}'`],
    [
      "from '../../../src/air-kernel-core/core-loader.mjs'",
      `from '${fileUrl(path.join(AUDIT_ROOT, 'src', 'air-kernel-core', 'core-loader.mjs'))}'`,
    ],
    [
      "from '../../../src/air-platform/browser-host.mjs'",
      `from '${fileUrl(path.join(AUDIT_ROOT, 'src', 'air-platform', 'browser-host.mjs'))}'`,
    ],
    [
      "from '../../air-sample-runner/browser-boot.mjs'",
      `from '${fileUrl(path.join(AUDIT_ROOT, 'tools', 'air-sample-runner', 'browser-boot.mjs'))}'`,
    ],
  ];
  for (const [from, to] of rewrites) {
    assert.equal(src.includes(from), true, `air-adapter 导入行已变更，测试替身需同步：${from}`);
    src = src.split(from).join(to);
  }
  const copyPath = path.join(tmp, 'air-adapter-copy.mjs');
  writeFileSync(copyPath, src);
  return { copyPath, stubUrl: fileUrl(stubPath), tmp };
}

function makeStubAdapterDoc() {
  const appended = [];
  const stubGl = createKhrStubGl();
  const el = { id: '', textContent: '', style: {}, setAttribute(name, value) { this[name] = value; } };
  const doc = {
    documentElement: { dataset: {} },
    body: {
      children: [],
      appendChild(node) { appended.push(node); this.children.push(node); return node; },
    },
    createElement(tag) {
      if (tag === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: (kind) => (kind === 'webgl2' ? stubGl : null),
          addEventListener() {},
          removeEventListener() {},
          getBoundingClientRect() { return { left: 0, top: 0, width: 0, height: 0 }; },
        };
      }
      if (tag === 'div') return el;
      return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {} };
    },
    getElementById(id) { return id === 'air-adapter-error' && appended.includes(el) ? el : null; },
  };
  return { doc, el, appended };
}

function makeAdapterStubWin(doc, fetchImpl) {
  const win = {
    location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
    document: doc,
    performance: { now: () => 0 },
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    fetch: fetchImpl,
  };
  win.window = win;
  return win;
}

function makeCoreWasmResponse() {
  const buf = readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  return { ok: true, status: 200, async arrayBuffer() { return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength); } };
}

test('bootAirAdapter：fallbackFontAssets 抓取字节以 bootOptions.fontAssets 数组注入，0 回退保持 undefined', async (t) => {
  const { copyPath, stubUrl } = makeAdapterStubBootCopy(t);
  const adapterMod = await import(pathToFileURL(copyPath).href);
  const bootMod = await import(stubUrl);

  const fallbackBytes = [9, 8, 7, 6, 5];
  const fetchCalls = [];
  const fetchImpl = async (url) => {
    const href = String(url);
    fetchCalls.push(href);
    if (href.endsWith('/audit_core.wasm')) return makeCoreWasmResponse();
    if (href.endsWith('/fake-game/game/index.html')) {
      return { ok: true, status: 200, async text() { return '<!doctype html><html><body><div>x</div></body></html>'; } };
    }
    if (href.endsWith('/fake-game/font.faf1')) {
      return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer; } };
    }
    if (href.endsWith('/fake-game/font-fallback-1.faf1')) {
      return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array(fallbackBytes).buffer; } };
    }
    if (href.endsWith('/fake-game/font-fallback-2.faf1')) {
      return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([4, 4]).buffer; } };
    }
    return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
  };

  {
    const { doc } = makeStubAdapterDoc();
    const win = makeAdapterStubWin(doc, fetchImpl);
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fake-game',
      entry: 'index.html',
      engineBase: '../__engine/',
      gameBase: './game/',
      prebake: {
        rules: 'rules.apr1',
        keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'FakeSans' },
        fallbackFontAssets: [
          { file: 'font-fallback-1.faf1', format: 'FAF1', family: null },
          { file: 'font-fallback-2.faf1', format: 'FAF1', family: null },
        ],
      },
    }, { window: win, document: doc });
    assert.equal(adapter.error, null, `fallback boot should not fail: ${JSON.stringify(adapter.error)}`);
    assert.equal(adapter.ready, true);
    assert.equal(bootMod.__bootCalls.length, 1);
    const bootOptions = bootMod.__bootCalls[0].options;
    assert.equal(Array.isArray(bootOptions.fontAssets), true, 'fontAssets 必须是数组');
    assert.equal(bootOptions.fontAssets.length, 2, '两个回退字体按顺序注入');
    assert.deepEqual(Array.from(bootOptions.fontAssets[0]), fallbackBytes, '回退字节应逐字节等于抓取内容');
    assert.deepEqual(Array.from(bootOptions.fontAssets[1]), [4, 4]);
    assert.equal(bootOptions.fontAssets.every((v) => v instanceof Uint8Array), true, '每个回退条目是 Uint8Array 字节');
    assert.equal(bootOptions.fontAsset instanceof Uint8Array, true, '主字体仍是 fontAsset 单槽');
    assert.equal(bootOptions.fontAssetFamily, 'FakeSans', '主字体家族绑定不变');
    assert.equal('family' in bootOptions.fontAssets[0], false, '回退字节不得带家族绑定');
    assert.equal(fetchCalls.includes('https://example.github.io/lowpoly-game/audit/fake-game/font-fallback-1.faf1'), true);
    assert.equal(fetchCalls.includes('https://example.github.io/lowpoly-game/audit/fake-game/font-fallback-2.faf1'), true);
  }

  {
    const { doc } = makeStubAdapterDoc();
    const win = makeAdapterStubWin(doc, fetchImpl);
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fake-game',
      entry: 'index.html',
      engineBase: '../__engine/',
      gameBase: './game/',
      prebake: {
        rules: 'rules.apr1',
        keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'FakeSans' },
      },
    }, { window: win, document: doc });
    assert.equal(adapter.error, null);
    assert.equal(adapter.ready, true);
    assert.equal(bootMod.__bootCalls.length, 2);
    const bootOptions = bootMod.__bootCalls[1].options;
    assert.equal(bootOptions.fontAssets, undefined, '无回退字体时不得设置 bootOptions.fontAssets');
    assert.equal('fontAssets' in bootOptions, false);
    assert.equal(bootOptions.fontAsset instanceof Uint8Array, true);
  }
});

test('bootAirAdapter：回退 FontAsset 抓取失败（404 / 网络错误）fail-closed，不进入 boot', async (t) => {
  const { copyPath, stubUrl } = makeAdapterStubBootCopy(t);
  const adapterMod = await import(pathToFileURL(copyPath).href);
  const bootMod = await import(stubUrl);

  for (const mode of ['404', 'throw']) {
    const fetchCalls = [];
    const fetchImpl = async (url) => {
      const href = String(url);
      fetchCalls.push(href);
      if (href.endsWith('/audit_core.wasm')) return makeCoreWasmResponse();
      if (href.endsWith('/fake-game/game/index.html')) {
        return { ok: true, status: 200, async text() { return '<!doctype html><html><body><div>x</div></body></html>'; } };
      }
      if (href.endsWith('/fake-game/font.faf1')) {
        return { ok: true, status: 200, async arrayBuffer() { return new Uint8Array([1, 2, 3, 4]).buffer; } };
      }
      if (href.endsWith('/fake-game/font-fallback-1.faf1')) {
        if (mode === 'throw') throw new Error('network down');
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); } };
      }
      return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
    };
    const { doc } = makeStubAdapterDoc();
    const win = makeAdapterStubWin(doc, fetchImpl);
    const adapter = await adapterMod.bootAirAdapter({
      gameId: 'fake-game',
      entry: 'index.html',
      engineBase: '../__engine/',
      gameBase: './game/',
      prebake: {
        rules: 'rules.apr1',
        keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'FakeSans' },
        fallbackFontAssets: [{ file: 'font-fallback-1.faf1' }],
      },
    }, { window: win, document: doc });
    assert.equal(adapter.ready, false, `${mode}: 回退字体抓取失败必须 fail-closed`);
    assert.equal(adapter.error && adapter.error.name, 'AirAdapterError', mode);
    assert.equal(adapter.error.code, 'ADAPTER_FONT_ASSET_FETCH_FAILED', `${mode}: got ${adapter.error.code}`);
    assert.ok(adapter.error.message.includes('font-fallback-1.faf1'), `${mode}: 错误信息应含失败 URL`);
    assert.equal(doc.documentElement.dataset.auditAdapterState, 'error', mode);
  }
  assert.equal(bootMod.__bootCalls.length, 0, '回退字体抓取失败不得创建 boot');
});

test('air-adapter 源码静态检查：回退字体栈接线（browser 安全，零 node: 导入）', () => {
  const src = readFileSync(SOURCE_PATH, 'utf8');
  assert.equal(/from\s+['"]node:/.test(src), false, '不得导入 node: 模块');
  assert.equal(/\r/.test(src), false, '必须保持 LF 行尾');
  assert.equal(src.includes('fallbackFontAssetUrls'), true, 'resolveAdapterPrebakeBootOptions 应解析 fallbackFontAssetUrls');
  assert.equal(src.includes('bootOptions.fontAssets'), true, 'adapter 应把回退字体字节以 bootOptions.fontAssets 注入 boot');
  assert.equal(src.includes('ADAPTER_INVALID_PREBAKE'), true, '非法 fallbackFontAssets 形状必须 fail-closed');
});

test('air-adapter 端到端：真实 boot + 统一核心 + 回退 FontAsset 让缺失字形可度量，无回退时文本 run 消失', async () => {
  const mkAsset = (cps) => encodeFontAsset({
    version: 2,
    unitsPerEm: 1000,
    fontSizePx: 16,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 0,
    faceIndex: 0,
    fontHash: 0x12345678,
    codePoints: cps,
    advancesUnits: cps.map(() => 500),
  });
  const primaryAsset = mkAsset([0x20, 0x41, 0x56]);
  const fallbackAsset = mkAsset([0x20, 0x41, 0x56, 0x23f8]);
  const html = '<!doctype html><html><head><style>.box{width:200px;height:60px;font-family:TestSans;font-size:20px;color:#fff;background:#123456}</style></head><body><div class="box">A \u23F8</div></body></html>';
  const apr1 = bakeCssTextsToPrecompiledTable(['.box{width:200px;height:60px;font-family:TestSans;font-size:20px;color:#fff;background:#123456}']).bytes;
  const keyframesJson = JSON.stringify({ format: 'audit-web-keyframes/1', version: 1, keyframes: [] });
  const coreBuf = readFileSync(path.join(AUDIT_ROOT, 'crates', 'audit-core', 'dist', 'audit_core.wasm'));
  const coreSlice = () => coreBuf.buffer.slice(coreBuf.byteOffset, coreBuf.byteOffset + coreBuf.byteLength);

  async function runBoot(withFallback) {
    const gl = attachKhrExtension(createMockGL2({}));
    const rafQueue = [];
    const doc = {
      documentElement: { dataset: {} },
      body: { children: [], appendChild(n) { this.children.push(n); return n; } },
      fonts: { add(f) { return f; } },
      createElement(tag) {
        if (String(tag).toLowerCase() === 'canvas') {
          return {
            width: 300,
            height: 150,
            tagName: 'CANVAS',
            _ctx: null,
            getContext(kind) {
              if (kind === 'webgl2') return gl;
              if (kind === '2d') {
                if (!this._ctx) this._ctx = createFake2DContext(this);
                return this._ctx;
              }
              return null;
            },
            addEventListener() {},
            removeEventListener() {},
            getBoundingClientRect() { return { left: 0, top: 0, width: 300, height: 150, right: 300, bottom: 150 }; },
            toDataURL() { return 'data:image/png;base64,AAAA'; },
          };
        }
        if (String(tag).toLowerCase() === 'div') {
          return { id: '', textContent: '', style: {}, setAttribute() {}, appendChild() {}, addEventListener() {}, removeEventListener() {} };
        }
        return { tagName: String(tag).toUpperCase(), addEventListener() {}, removeEventListener() {}, appendChild() {} };
      },
      getElementById() { return null; },
    };
    const win = {
      location: { href: 'https://example.github.io/lowpoly-game/audit/fake-game/index.html' },
      document: doc,
      performance: { now: () => 0 },
      requestAnimationFrame: (cb) => { rafQueue.push(cb); return rafQueue.length; },
      cancelAnimationFrame: () => {},
      innerWidth: 800,
      innerHeight: 600,
      devicePixelRatio: 1,
      addEventListener() {},
      removeEventListener() {},
      fetch: async (url) => {
        const u = String(url);
        if (u.endsWith('/audit_core.wasm')) return { ok: true, status: 200, async arrayBuffer() { return coreSlice(); } };
        if (u.endsWith('/fake-game/game/index.html')) return { ok: true, status: 200, async text() { return html; } };
        if (u.endsWith('/fake-game/rules.apr1')) {
          return { ok: true, status: 200, async arrayBuffer() { return apr1.buffer.slice(apr1.byteOffset, apr1.byteOffset + apr1.byteLength); } };
        }
        if (u.endsWith('/fake-game/keyframes.json')) return { ok: true, status: 200, async text() { return keyframesJson; } };
        if (u.endsWith('/fake-game/font.faf1')) {
          return { ok: true, status: 200, async arrayBuffer() { return primaryAsset.buffer.slice(primaryAsset.byteOffset, primaryAsset.byteOffset + primaryAsset.byteLength); } };
        }
        if (u.endsWith('/fake-game/font-fallback-1.faf1')) {
          return { ok: true, status: 200, async arrayBuffer() { return fallbackAsset.buffer.slice(fallbackAsset.byteOffset, fallbackAsset.byteOffset + fallbackAsset.byteLength); } };
        }
        return { ok: false, status: 404, async arrayBuffer() { return new ArrayBuffer(0); }, async text() { return ''; } };
      },
    };
    win.window = win;
    const prebake = withFallback
      ? {
        rules: 'rules.apr1',
        keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'TestSans' },
        fallbackFontAssets: [{ file: 'font-fallback-1.faf1', format: 'FAF1', family: null }],
      }
      : {
        rules: 'rules.apr1',
        keyframes: 'keyframes.json',
        fontAsset: { file: 'font.faf1', family: 'TestSans' },
      };
    const adapter = await bootAirAdapter({
      gameId: 'fake-game',
      entry: 'index.html',
      engineBase: '../__engine/',
      gameBase: './game/',
      prebake,
    }, { window: win, document: doc });
    for (let i = 0; i < 8 && rafQueue.length > 0; i += 1) {
      const cb = rafQueue.shift();
      try { cb(16 * (i + 1)); } catch { /* frame error surfaces via adapter state */ }
    }
    return adapter;
  }

  const withFallback = await runBoot(true);
  assert.equal(withFallback.error, null, `有回退字体应成功：${JSON.stringify(withFallback.error)}`);
  assert.equal(withFallback.ready, true);
  assert.equal(
    withFallback.renderedText.some((run) => run.text.includes('\u23F8')),
    true,
    `有回退字体时缺失字形应可度量并渲染文本 run：${JSON.stringify(withFallback.renderedText)}`,
  );

  const withoutFallback = await runBoot(false);
  assert.equal(withoutFallback.error, null, `无回退字体时不应崩溃：${JSON.stringify(withoutFallback.error)}`);
  assert.equal(
    withoutFallback.renderedText.some((run) => run.text.includes('\u23F8')),
    false,
    `无回退字体时缺失字形不可度量，文本 run 不应包含该字形：${JSON.stringify(withoutFallback.renderedText)}`,
  );
});
