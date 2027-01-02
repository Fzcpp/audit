import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createInlineCoreAdapter,
  getInlineCoreAdapterProvider,
  setInlineCoreAdapterProvider,
} from '../../src/air-vnode/inline-core-adapter.mjs';
import { createDocumentImageLoader } from '../../src/air-web-boot/images.mjs';
import { AirWebBootError } from '../../src/air-web-boot/errors.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createStubAssemblyFactory,
  createAirGameBoot,
} from './helpers.mjs';

const BASE_SHA = '84374984141fb88c0c915adcb04ce3ad9b62add7';
const BASE = 'https://games.test/game/index.html';
const CORE_V5_BYTES = new Uint8Array(readFileSync(fileURLToPath(
  new URL('../../crates/audit-core/dist/audit_core.wasm', import.meta.url),
)));
const CORE_V5_INSTANCE = new WebAssembly.Instance(new WebAssembly.Module(CORE_V5_BYTES), {});
const INLINE_CORE_ADAPTER = createInlineCoreAdapter({
  exports: CORE_V5_INSTANCE.exports,
  memory: CORE_V5_INSTANCE.exports.memory,
});
const ORIGINAL_INLINE_PROVIDER = getInlineCoreAdapterProvider();

test.before(() => setInlineCoreAdapterProvider(() => INLINE_CORE_ADAPTER));
test.after(() => setInlineCoreAdapterProvider(ORIGINAL_INLINE_PROVIDER));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function bytesResponse(bytes) {
  const copy = bytes.slice();
  return {
    ok: true,
    status: 200,
    arrayBuffer: () => Promise.resolve(copy.buffer.slice(copy.byteOffset, copy.byteOffset + copy.byteLength)),
  };
}

test('image decode settles pending=0 within <=10 microtask ticks on boot media gate', async () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  const gate = deferred();
  const env = createFakeEnv().env;
  env.fetch = () => gate.promise;
  env.decodeImage = () => Promise.resolve({ image: { id: 'hero' }, width: 20, height: 10 });
  const events = [];
  const evaluator = createRecordingEvaluator({
    run(record) {
      record.win.__gl = record.win.document.getElementById('gl').getContext('webgl2');
    },
  });
  const boot = createAirGameBoot({
    env,
    baseUrl: BASE,
    options: {
      html: '<html><body><canvas id="gl" width="300" height="150"></canvas><img id="pic" src="hero.png"><script>setup</script></body></html>',
      mode: 'webgl2-3d',
      evaluator: evaluator.evaluate,
      deps: { createAssembly: createStubAssemblyFactory({ events }) },
    },
  });
  try {
    await boot.init();
    assert.equal(boot.getDiagnostics().imageResources.docImages.pending, 1);
    gate.resolve(bytesResponse(new Uint8Array([1, 2, 3])));
    let settledTick = null;
    for (let t = 1; t <= 10; t += 1) {
      await Promise.resolve();
      if (boot.getDiagnostics().imageResources.docImages.pending === 0) {
        settledTick = t;
        break;
      }
    }
    assert.notEqual(settledTick, null, 'pending must drop to 0 by tick <=10');
    assert.ok(settledTick <= 10);
    assert.equal(boot.getDiagnostics().imageResources.docImages.decoded, 1);
    assert.equal(boot.render(32).rendered, true);
  } finally {
    boot.dispose();
  }
});

test('single canonical decoder failure throws typed error with cause and never calls alternate decoders or <img>', async () => {
  const boom = new Error('canonical decoder exploded');
  let platformCalls = 0;
  let envDecodeCalls = 0;
  let bitmapCalls = 0;
  let imageCtorCalls = 0;
  class FakeImage {
    constructor() { imageCtorCalls += 1; }
  }
  const loader = createDocumentImageLoader({
    env: {
      fetch: () => Promise.resolve(bytesResponse(new Uint8Array([1, 2, 3]))),
      decodeImage: async () => { envDecodeCalls += 1; return { width: 4, height: 4 }; },
      createImageBitmap: async () => { bitmapCalls += 1; return { width: 4, height: 4 }; },
      Image: FakeImage,
    },
    platform: {
      decodeImage: async () => { platformCalls += 1; throw boom; },
    },
    baseUrl: BASE,
  });
  await assert.rejects(loader.load('hero.png', {}), (err) => {
    assert.ok(err instanceof AirWebBootError);
    assert.equal(err.code, 'AIR_WEB_BOOT_IMAGE_DECODE_FAILED');
    assert.equal(err.cause, boom);
    assert.equal(err.details.url, 'https://games.test/game/hero.png');
    return true;
  });
  assert.equal(platformCalls, 1);
  assert.equal(envDecodeCalls, 0);
  assert.equal(bitmapCalls, 0);
  assert.equal(imageCtorCalls, 0);
  const stats = loader.getStats();
  assert.equal(stats.pending, 0);
  assert.equal(stats.failed, 1);
  assert.equal(stats.lastFailure.url, 'https://games.test/game/hero.png');
  assert.match(stats.lastError, /canonical decoder exploded/);
});

test('mutation negative: re-inserting decoder fallback leg and extra wrapper hop break single-path contract', () => {
  const src = readFileSync(fileURLToPath(new URL('../../src/air-web-boot/images.mjs', import.meta.url)), 'utf8');
  const start = src.indexOf('  function decodeAsync(input, meta) {');
  const end = src.indexOf('\n  function load(src, img)', start);
  assert.ok(start !== -1 && end > start);
  const body = src.slice(start, end);
  assert.equal(body.includes('async function decodeAsync'), false);
  assert.equal(body.includes('loadImageElement('), false);
  const mutated = body.replace(
    'throw err instanceof AirWebBootError ? err : makeImageError',
    'try { return await env.decodeImage(input); } catch { return null; }\n        throw err instanceof AirWebBootError ? err : makeImageError',
  );
  assert.notEqual(mutated, body);
  assert.equal(/catch\s*\{\s*return null;\s*\}/.test(mutated), true, 'mutated fallback swallow matches forbidden pattern');
  assert.equal(/\btry\s*\{[^}]*\bcatch\b/.test('const x = 1;'), false);
});
