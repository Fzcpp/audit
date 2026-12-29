import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ADAPTER_KIND,
  ADAPTER_SCHEMA,
  MAX_ADAPTER_DPR,
  MIN_ADAPTER_DPR,
  bootAirAdapter,
  clampDpr,
  clampViewport,
  createAdapterState,
  extractRenderedText,
  normalizeAdapterEntry,
  protectSharedWebGLContext,
  resolveAdapterBaseUrl,
  resolveAdapterPrebakeBootOptions,
  wrapAdapterHost,
} from '../../tools/browser-adapter/runtime/air-adapter.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SOURCE_PATH = path.resolve(TEST_DIR, '../../tools/browser-adapter/runtime/air-adapter.mjs');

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

test('resolveAdapterPrebakeBootOptions：scene.prebake → boot prebake URL / allowCssTextCompile / FontAsset', () => {
  const page = 'https://example.github.io/lowpoly-game/audit/bravo/index.html';
  const config = {
    prebake: {
      rules: 'rules.apr1',
      keyframes: 'keyframes.json',
      fontAsset: { file: 'font.faf1', family: 'Game Sans' },
    },
  };
  const out = resolveAdapterPrebakeBootOptions(config, {}, page);
  assert.equal(out.allowCssTextCompile, false);
  assert.deepEqual(out.prebake, {
    rulesUrl: 'https://example.github.io/lowpoly-game/audit/bravo/rules.apr1',
    keyframesUrl: 'https://example.github.io/lowpoly-game/audit/bravo/keyframes.json',
  });
  assert.equal(out.fontAssetUrl, 'https://example.github.io/lowpoly-game/audit/bravo/font.faf1');
  assert.equal(out.fontAssetFamily, 'Game Sans');

  // 显式 allowCssTextCompile 回退：adapter 选项或 scene 字段任一为 true。
  const fallback = resolveAdapterPrebakeBootOptions(config, { allowCssTextCompile: true }, page);
  assert.equal(fallback.allowCssTextCompile, true);
  assert.deepEqual(fallback.prebake, out.prebake);
  const sceneFallback = resolveAdapterPrebakeBootOptions({ ...config, allowCssTextCompile: true }, {}, page);
  assert.equal(sceneFallback.allowCssTextCompile, true);

  // 无 prebake 的旧产物保持 legacy 文本路径。
  const legacy = resolveAdapterPrebakeBootOptions({}, {}, page);
  assert.equal(legacy.allowCssTextCompile, false);
  assert.equal(legacy.prebake, null);
  assert.equal(legacy.fontAssetUrl, null);
  assert.equal(resolveAdapterPrebakeBootOptions(null, null, page).prebake, null);

  // 只有 rules 的 prebake（不含 fontAsset）：相对子路径解析。
  const rulesOnly = resolveAdapterPrebakeBootOptions({ prebake: { rules: './rules.apr1' } }, {}, page);
  assert.deepEqual(rulesOnly.prebake, { rulesUrl: 'https://example.github.io/lowpoly-game/audit/bravo/rules.apr1' });
  assert.equal(rulesOnly.fontAssetUrl, null);
  assert.equal(rulesOnly.fontAssetFamily, null);

  // 非法 URL 相对引用 fail-closed。
  assert.throws(
    () => resolveAdapterPrebakeBootOptions({ prebake: { rules: 'http://[::1' } }, {}, page),
    (err) => err && err.name === 'AirAdapterError' && err.code === 'ADAPTER_INVALID_PREBAKE',
  );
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
  assert.equal(adapter.error.name, 'AirAdapterError');
  assert.equal(typeof adapter.error.code, 'string');
  assert.ok(
    ['FONT_SHAPER_WASM_FETCH_FAILED', 'GAME_ENTRY_FETCH_FAILED', 'ADAPTER_FONT_ASSET_FETCH_FAILED'].includes(adapter.error.code),
    `got ${adapter.error.code}`,
  );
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
    "'../../../src/air-web-boot/index.mjs'",
    "'../../../src/air-platform/browser-host.mjs'",
    "'../../air-sample-runner/browser-boot.mjs'",
  ]) {
    assert.equal(src.includes(rel), true, `缺少相对导入 ${rel}`);
  }
  // M189: the Canvas measureText metrics provider fallback is gone; the only
  // metrics source is the baked FontAsset, and its absence fails closed.
  assert.equal(src.includes('browser-font-metrics'), false, '不得再导入 Canvas measureText 度量提供器');
  assert.equal(src.includes('createBrowserMetricsProvider'), false, '不得再创建 Canvas measureText 度量提供器');
  assert.equal(src.includes('metricsProvider'), false, '不得向 boot 注入 Canvas metricsProvider 回退');
  assert.equal(src.includes('ADAPTER_FONT_ASSET_REQUIRED'), true, '缺 FontAsset 时必须 fail-closed 错误码');
});
