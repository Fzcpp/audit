import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import { createAirGameBoot as createRealAirGameBoot } from '../../src/air-web-boot/index.mjs';
import {
  createFakeEnv,
  createFakeHost,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
  createStubPresenterFactory,
  readLayoutWasm,
  utf8Bytes,
} from './helpers.mjs';

const BASE = 'https://games.test/err/index.html';
const EMPTY_RULES = { version: 1, rules: [] };
// W3.2: boots are always fail-closed prebaked; error-path tests inject an
// empty baked rule table + inline keyframes so the intended phase is reached.
function createAirGameBoot(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return createRealAirGameBoot(input);
  if (input.options !== undefined && input.options !== null
    && (typeof input.options !== 'object' || Array.isArray(input.options))) {
    return createRealAirGameBoot(input);
  }
  const options = input.options && typeof input.options === 'object' ? { ...input.options } : {};
  if (options.precompiledRules === undefined && options.prebake === undefined && options.precompiledRulesUrl === undefined) {
    options.precompiledRules = EMPTY_RULES;
    if (options.keyframes === undefined && options.keyframesUrl === undefined && options.keyframesOf === undefined) {
      options.keyframes = [];
    }
  }
  return createRealAirGameBoot({ ...input, options });
}
const SIMPLE_HTML = '<html><body><p>err-page</p></body></html>';

function baseDeps(extra = {}) {
  return { createAssembly: createStubAssemblyFactory(), ...extra };
}

function expectBootError(fn, code) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected ${code} to be thrown`);
  assert.equal(caught.name, 'AirWebBootError', `expected AirWebBootError, got ${caught && caught.name}: ${caught && caught.message}`);
  assert.equal(caught.code, code, `expected ${code}, got ${caught && caught.code}: ${caught && caught.message}`);
  return caught;
}

test('factory validation rejects missing env, bad options, bad mode/viewport/css/composite and non-function hooks', () => {
  expectBootError(() => createAirGameBoot(), CODES.ENV_REQUIRED);
  expectBootError(() => createAirGameBoot(null), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot([]), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot('nope'), CODES.INVALID_OPTIONS);
  const env = createFakeEnv().env;
  expectBootError(() => createAirGameBoot({}), CODES.ENV_REQUIRED);
  expectBootError(() => createAirGameBoot({ env: null }), CODES.ENV_REQUIRED);
  expectBootError(() => createAirGameBoot({ env: 'nope' }), CODES.ENV_REQUIRED);
  expectBootError(() => createAirGameBoot({ env: [], baseUrl: BASE }), CODES.ENV_REQUIRED);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: 'x' }), CODES.INVALID_OPTIONS);
  // Phase D: the three-mode machine is deleted; a legacy mode option is ignored on the single WebGL2 path.
  assert.ok(createAirGameBoot({ env, baseUrl: BASE, options: { mode: 'flash' } }).dispose());
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { viewport: { width: 0, height: 10, dpr: 1 } } }), CODES.VIEWPORT_INVALID);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { viewport: { width: 10, height: 10, dpr: -1 } } }), CODES.VIEWPORT_INVALID);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { cssTexts: '.a{}' } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { cssTexts: ['ok', 5] } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { composite: {} } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { scriptErrors: 'ignore' } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { html: 42 } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: 7 }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, fetchText: 'nope' }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, fetchBytes: 3 }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { evaluator: {} } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { present: 'nope' } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { drawGameTexture: 1 } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { findMainCanvas: true } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { getLayoutOf: 'nope' } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { clickThresholdPx: -1 } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, options: { clickIntervalMs: Number.NaN } }), CODES.INVALID_OPTIONS);
  expectBootError(() => createAirGameBoot({ env, baseUrl: BASE, shaper: {} }), CODES.INVALID_OPTIONS);
  // Terminal contract: removed standalone wasm option keys are ignored extra
  // properties; the unified core is the only wasm source.
  assert.ok(createAirGameBoot({
    env,
    baseUrl: BASE,
    shaperWasmBytes: new Uint8Array(4),
    legacyWasm: true,
    layoutWasmUrl: 'https://games.test/layout.wasm',
  }).dispose());
  const missingHost = expectBootError(
    () => createAirGameBoot({ env, host: { getViewport() {} }, baseUrl: BASE }),
    CODES.HOST_INVALID,
  );
  assert.ok(missingHost.details.missing.includes('getWebGL2Context'));
});

test('missing baseUrl/html and empty HTML fail closed with HTML_MISSING', async () => {
  const noSource = createAirGameBoot({ env: createFakeEnv().env, options: { deps: baseDeps() } });
  await assert.rejects(noSource.init(), (err) => {
    assert.equal(err.code, CODES.HTML_MISSING);
    assert.equal(noSource.state, 'failed');
    assert.equal(noSource.initError, err);
    assert.equal(noSource.getDiagnostics().state, 'failed');
    assert.ok(noSource.getDiagnostics().errors.some((e) => e.code === CODES.HTML_MISSING));
    return true;
  });
  const emptyBase = createAirGameBoot({ env: createFakeEnv().env, baseUrl: '   ', options: { deps: baseDeps() } });
  await assert.rejects(emptyBase.init(), (err) => err.code === CODES.HTML_MISSING);
  emptyBase.dispose();

  const emptyHtml = createAirGameBoot({
    env: createFakeEnv().env,
    options: { html: '   \n ', deps: baseDeps() },
  });
  await assert.rejects(emptyHtml.init(), (err) => {
    assert.equal(err.code, CODES.HTML_MISSING);
    return true;
  });
  assert.equal(emptyHtml.dispose().disposed, true);

  const emptyFetched = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    fetchText: () => Promise.resolve(''),
    options: { deps: baseDeps() },
  });
  await assert.rejects(emptyFetched.init(), (err) => err.code === CODES.HTML_MISSING);
  emptyFetched.dispose();
});

test('HTML fetch failures wrap the cause and cleanup partial resources', async () => {
  const envBundle = createFakeEnv();
  const boot = createAirGameBoot({
    env: envBundle.env,
    baseUrl: BASE,
    fetchText: () => Promise.reject(new Error('network down')),
    options: { deps: baseDeps() },
  });
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.code, CODES.HTML_FETCH_FAILED);
    assert.match(err.message, /network down/);
    assert.ok(err.cause && /network down/.test(err.cause.message));
    assert.equal(err.details.url, BASE);
    return true;
  });
  boot.dispose();

  const noFetchEnv = createFakeEnv().env;
  delete noFetchEnv.fetch;
  const noLoader = createAirGameBoot({ env: noFetchEnv, baseUrl: BASE, options: { deps: baseDeps() } });
  await assert.rejects(noLoader.init(), (err) => {
    assert.equal(err.code, CODES.HTML_FETCH_FAILED);
    assert.match(err.message, /no fetchText/);
    return true;
  });
  noLoader.dispose();

  const envBundleResponse = createFakeEnv({ fetch: () => Promise.resolve({ ok: false, status: 404, text: () => Promise.resolve('') }) });
  const viaEnvFetch = createAirGameBoot({ env: envBundleResponse.env, baseUrl: BASE, options: { deps: baseDeps() } });
  await assert.rejects(viaEnvFetch.init(), (err) => {
    assert.equal(err.code, CODES.HTML_FETCH_FAILED);
    assert.match(err.message, /404/);
    return true;
  });
  viaEnvFetch.dispose();
});

test('HTML can be fetched through env.fetch text/bytes responses and injected fetchBytes bytes', async () => {
  const envBundle = createFakeEnv({
    fetch: (url) => Promise.resolve({
      ok: true,
      status: 200,
      text: () => Promise.resolve(`<html><body><div id="fetched">${url}</div></body></html>`),
      arrayBuffer: () => Promise.resolve(utf8Bytes(`<html><body><div id="fetched">${url}</div></body></html>`).buffer),
    }),
  });
  const boot = createAirGameBoot({ env: envBundle.env, baseUrl: BASE, options: { deps: baseDeps() } });
  try {
    await boot.init();
    assert.equal(boot.doc.getElementById('fetched').textContent, BASE);
  } finally {
    boot.dispose();
  }

  const bytesBoot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    fetchBytes: (url) => {
      assert.equal(url, BASE);
      return Promise.resolve(utf8Bytes('<html><body><div id="bytes">ok</div></body></html>'));
    },
    options: { deps: baseDeps() },
  });
  try {
    await bytesBoot.init();
    assert.equal(bytesBoot.doc.getElementById('bytes').textContent, 'ok');
  } finally {
    bytesBoot.dispose();
  }
});

test('external stylesheet links are never fetched; missing rules.apr1 fails closed and disposes resources', async () => {
  const html = '<html><head><link rel="stylesheet" href="css/missing.css"></head><body><p>x</p></body></html>';
  const fetchTable = createFetchTable({ [BASE]: html });
  const { createAssembly } = baseDeps();
  const boot = createRealAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    fetchText: fetchTable.fetchText,
    fetchBytes: fetchTable.fetchBytes,
    options: { deps: { createAssembly } },
  });
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.code, CODES.PRECOMPILED_RULES_REQUIRED);
    assert.equal(err.details.url, 'https://games.test/err/rules.apr1');
    assert.equal(fetchTable.requests.some((r) => String(r.url).includes('missing.css')), false, 'stylesheet never fetched');
    return true;
  });
  assert.equal(boot.webhost, null, 'webhost is never created when the prebake rules fail');
  assert.equal(boot.canvasBackend.getStats().disposed, true);
  assert.equal(boot.state, 'failed');
  boot.dispose();
});

test('real AIR1 assembly without FontAsset metrics or unified core fails closed with SHAPER_REQUIRED', async () => {
  const boot = createRealAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      precompiledRules: EMPTY_RULES,
      keyframes: [],
      layoutWasmBytes: readLayoutWasm(),
    },
  });
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.code, CODES.SHAPER_REQUIRED);
    assert.match(err.message, /FontAsset|unified core/);
    assert.equal(boot.state, 'failed');
    return true;
  });
  assert.equal(boot.webhost.disposed, true);
  assert.equal(boot.canvasBackend.getStats().disposed, true);
  assert.equal(boot.inputBridge.getState().disposed, true);
  boot.dispose();
});

test('assembly creation failures, invalid handles and rejected font readiness fail closed as ASSEMBLY_FAILED', async () => {
  const env = createFakeEnv().env;
  const throwing = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: { createAssembly: () => { throw new Error('assembly boom'); } },
    },
  });
  await assert.rejects(throwing.init(), (err) => {
    assert.equal(err.code, CODES.ASSEMBLY_FAILED);
    assert.match(err.message, /assembly boom/);
    assert.ok(err.cause && /assembly boom/.test(err.cause.message));
    return true;
  });
  assert.equal(throwing.webhost.disposed, true);
  throwing.dispose();

  const shaperCode = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: {
        createAssembly: () => {
          const err = new Error('no shaper');
          err.code = 'AIR_ASSEMBLY_SHAPER_REQUIRED';
          throw err;
        },
      },
    },
  });
  await assert.rejects(shaperCode.init(), (err) => err.code === CODES.SHAPER_REQUIRED);
  shaperCode.dispose();

  const invalidHandle = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: { createAssembly: async () => ({ dispose() {} }) },
    },
  });
  await assert.rejects(invalidHandle.init(), (err) => {
    assert.equal(err.code, CODES.ASSEMBLY_FAILED);
    assert.match(err.message, /renderFrame/);
    return true;
  });
  invalidHandle.dispose();

  const fontFail = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: {
        createAssembly: async () => ({
          version: 'stub/1',
          ready: Promise.resolve({ ok: false, loaded: false, error: { message: 'font face failed' } }),
          renderFrame() { return { rendered: true }; },
          dispose() {},
        }),
      },
    },
  });
  await assert.rejects(fontFail.init(), (err) => {
    assert.equal(err.code, CODES.ASSEMBLY_FAILED);
    assert.match(err.message, /font face failed/);
    return true;
  });
  fontFail.dispose();
});

test('canvas2d presenter creation failures and unavailable shared WebGL2 fail closed', async () => {
  const html = '<html><body><canvas id="game" width="40" height="20"></canvas><script>ctx</script></body></html>';
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.document.getElementById('game').getContext('2d');
    },
  });
  const env = createFakeEnv().env;
  const throwingPresenter = createAirGameBoot({
    env,
    options: {
      html,
      baseUrl: undefined,
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        createPresenter: () => { throw new Error('presenter boom'); },
      },
    },
  });
  await assert.rejects(throwingPresenter.init(), (err) => {
    assert.equal(err.code, CODES.PRESENTER_FAILED);
    assert.match(err.message, /presenter boom/);
    assert.equal(throwingPresenter.webhost.disposed, true);
    assert.equal(throwingPresenter.canvasBackend.getStats().disposed, true);
    return true;
  });
  throwingPresenter.dispose();

  const invalidPresenter = createAirGameBoot({
    env,
    options: {
      html,
      baseUrl: undefined,
      evaluator: evaluator.evaluate,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        createPresenter: () => ({ draw() {} }),
      },
    },
  });
  await assert.rejects(invalidPresenter.init(), (err) => {
    assert.equal(err.code, CODES.PRESENTER_FAILED);
    assert.match(err.message, /upload/);
    return true;
  });
  invalidPresenter.dispose();

  const envBundle = createFakeEnv();
  const noGlHost = createFakeHost({ gl: envBundle.gl, webgl2: null });
  const noGl = createAirGameBoot({
    env: envBundle.env,
    host: noGlHost.host,
    options: {
      html,
      baseUrl: undefined,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  await assert.rejects(noGl.init(), (err) => {
    assert.equal(err.code, CODES.WEBGL2_UNAVAILABLE);
    assert.match(err.message, /WebGL2/);
    return true;
  });
  noGl.dispose();

  const badGlHost = createFakeHost({ gl: {}, webgl2: undefined });
  badGlHost.host.getWebGL2Context = () => ({});
  const badGl = createAirGameBoot({
    env: envBundle.env,
    host: badGlHost.host,
    options: {
      html,
      baseUrl: undefined,
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory() },
    },
  });
  await assert.rejects(badGl.init(), (err) => {
    assert.equal(err.code, CODES.PRESENTER_FAILED);
    assert.match(err.message, /presenter creation failed/);
    return true;
  });
  badGl.dispose();
});

test('webhost and input bridge construction failures fail closed with structured codes', async () => {
  const env = createFakeEnv().env;
  const webhostFail = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        createWebHost: () => { throw new Error('webhost boom'); },
      },
    },
  });
  await assert.rejects(webhostFail.init(), (err) => {
    assert.equal(err.code, CODES.WEBHOST_FAILED);
    assert.match(err.message, /webhost boom/);
    assert.equal(webhostFail.canvasBackend.getStats().disposed, true);
    return true;
  });
  webhostFail.dispose();

  const webhostShape = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: { createAssembly: createStubAssemblyFactory(), createWebHost: () => ({}) },
    },
  });
  await assert.rejects(webhostShape.init(), (err) => err.code === CODES.WEBHOST_FAILED);
  webhostShape.dispose();

  const bridgeThrow = createAirGameBoot({
    env,
    options: {
      html: SIMPLE_HTML,
      deps: {
        createAssembly: createStubAssemblyFactory(),
        createInputBridge: () => { throw new Error('bridge boom'); },
      },
    },
  });
  await assert.rejects(bridgeThrow.init(), (err) => {
    assert.equal(err.code, CODES.INPUT_BRIDGE_FAILED);
    assert.match(err.message, /bridge boom/);
    assert.equal(bridgeThrow.webhost.disposed, true);
    assert.equal(bridgeThrow.canvasBackend.getStats().disposed, true);
    return true;
  });
  bridgeThrow.dispose();

  const envBundle = createFakeEnv();
  const hostBundle = createFakeHost({ gl: envBundle.gl });
  hostBundle.host.onInput = () => { throw new Error('onInput unavailable'); };
  const connectFail = createAirGameBoot({
    env: envBundle.env,
    host: hostBundle.host,
    options: { html: SIMPLE_HTML, deps: { createAssembly: createStubAssemblyFactory() } },
  });
  await assert.rejects(connectFail.init(), (err) => {
    assert.equal(err.code, CODES.INPUT_BRIDGE_FAILED);
    assert.match(err.message, /connect\(\) failed/);
    assert.match(err.message, /onInput unavailable/);
    assert.equal(connectFail.inputBridge.getState().disposed, true);
    return true;
  });
  connectFail.dispose();
});

test('host construction failures, repeated init failure caching and JSON-safe diagnostics', async () => {
  const hostFail = createAirGameBoot({
    env: createFakeEnv().env,
    options: {
      html: SIMPLE_HTML,
      deps: {
        createBrowserHost: () => { throw new Error('host boom'); },
      },
    },
  });
  await assert.rejects(hostFail.init(), (err) => {
    assert.equal(err.code, CODES.HOST_FAILED);
    assert.match(err.message, /host boom/);
    return true;
  });
  hostFail.dispose();

  let factoryCalls = 0;
  const caching = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    fetchText: () => Promise.reject(new Error('cached failure')),
    options: {
      deps: {
        createAssembly: () => {
          factoryCalls += 1;
          throw new Error('must not be reached');
        },
      },
    },
  });
  const before = caching.getDiagnostics();
  assert.equal(before.state, 'created');
  assert.equal(JSON.parse(JSON.stringify(before)).state, 'created');
  const p1 = caching.init().catch((err) => err);
  const p2 = caching.init().catch((err) => err);
  const [e1, e2] = await Promise.all([p1, p2]);
  assert.equal(e1.code, CODES.HTML_FETCH_FAILED);
  assert.equal(e1, e2, 'failed init promise is cached');
  assert.equal(factoryCalls, 0);
  const after = caching.getDiagnostics();
  assert.equal(after.state, 'failed');
  assert.equal(after.errors[0].code, CODES.HTML_FETCH_FAILED);
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(after)));
  caching.dispose();
  const disposedDiag = caching.getDiagnostics();
  assert.equal(disposedDiag.state, 'disposed');
  assert.doesNotThrow(() => JSON.parse(JSON.stringify(disposedDiag)));
});

test('init/start/render lifecycle guards reject calls on disposed or uninitialized boots', async () => {
  const { createAssembly } = baseDeps();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    options: { html: SIMPLE_HTML, deps: { createAssembly } },
  });
  expectBootError(() => boot.render(1), CODES.NOT_INITIALIZED);
  expectBootError(() => boot.frame(1), CODES.NOT_INITIALIZED);
  assert.equal(boot.stop(), false);
  assert.equal(boot.getMainCanvas(), null);
  boot.dispose();
  await assert.rejects(boot.init(), (err) => err.code === CODES.DISPOSED);
  await assert.rejects(boot.start(), (err) => err.code === CODES.DISPOSED);
  expectBootError(() => boot.render(1), CODES.DISPOSED);
  expectBootError(() => boot.frame(1), CODES.DISPOSED);
  expectBootError(() => boot.presentGameCanvas(), CODES.DISPOSED);
});
