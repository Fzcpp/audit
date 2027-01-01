// Phase F F-2: Web host (air-web-boot) FontAsset option normalization,
// URL byte fetching (fail-closed) and forwarding to the AIR1 assembly.
//
// Covers the boot-side contract only (the assembly font-engine owns deep
// FAF1 validation; F-1 wires the assembly passthrough separately):
//   - byte/object/descriptor `fontAsset` and map/Map/array/single
//     `fontAssets` values forward verbatim to `createAssembly` options;
//   - `fontAssetFamily` forwards when explicitly given; the removed
//     `strictFontAsset` option fails closed at factory time;
//   - `fontAsset` vs `fontAssetUrl` and `fontAssets` vs `fontAssetsUrl` are
//     mutually exclusive (factory-time `AIR_WEB_BOOT_INVALID_OPTIONS`);
//   - invalid shapes (strings, empty URLs, non-string family) fail closed at
//     factory time;
//   - URL forms fetch FAF1 bytes through the boot loader and forward the
//     bytes; fetch failures / empty payloads reject init with
//     `AIR_WEB_BOOT_FONT_ASSET_LOAD_FAILED` and never reach the assembly;
//   - with no FontAsset option the assembly options carry none of the new
//     keys (legacy behavior unchanged).
import test from 'node:test';
import assert from 'node:assert/strict';

import { AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/errors.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createFakeEnv,
  createRecordingEvaluator,
  createFetchTable,
  createStubAssemblyFactory,
} from './helpers.mjs';
import { createAirGameBoot } from './helpers.mjs';

const BASE = 'https://games.test/font-asset/index.html';
const SIMPLE_HTML = '<html><body><p>font page</p><script>noop</script></body></html>';
const FONT_ASSET_LOAD_FAILED = 'AIR_WEB_BOOT_FONT_ASSET_LOAD_FAILED';

// FAF1 v2 units-shaped fixture (unitsPerEm 1000 / fontSizePx 1000 => units == px);
// bare encodeFontAsset uses the M159 v2 default without a version field.
function simpleAssetObject() {
  return {
    unitsPerEm: 1000,
    fontSizePx: 1000,
    ascenderUnits: 800,
    descenderUnits: 200,
    lineGapUnits: 40,
    xHeightUnits: 500,
    faceIndex: 0,
    fontHash: 0x0badf00d,
    codePoints: [0x20, 0x41, 0x42],
    advancesUnits: [250, 620, 640],
    kernPairsUnits: [[0x41, 0x42, -10]],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  };
}

function simpleAssetBytes() {
  return encodeFontAsset(simpleAssetObject());
}

function makeBoot(extraOptions = {}, extraInput = {}) {
  const createAssembly = createStubAssemblyFactory();
  const boot = createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    ...extraInput,
    options: {
      html: SIMPLE_HTML,
      evaluator: createRecordingEvaluator().evaluate,
      deps: { createAssembly },
      ...extraOptions,
    },
  });
  return { boot, createAssembly };
}

function expectInvalidOptions(fn, messagePattern) {
  let caught = null;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, 'expected createAirGameBoot to throw');
  assert.equal(caught.name, 'AirWebBootError', `expected AirWebBootError, got ${caught && caught.name}`);
  assert.equal(caught.code, CODES.INVALID_OPTIONS, `expected ${CODES.INVALID_OPTIONS}, got ${caught && caught.code}: ${caught && caught.message}`);
  if (messagePattern) assert.match(caught.message, messagePattern);
  return caught;
}

test('F-2 factory: byte/object/descriptor fontAsset and map/Map/array fontAssets are accepted verbatim', async () => {
  const bytes = simpleAssetBytes();
  const object = simpleAssetObject();
  const descriptor = { family: 'Game Sans', asset: bytes };

  const fromBytes = makeBoot({ fontAsset: bytes });
  await fromBytes.boot.init();
  assert.strictEqual(fromBytes.createAssembly.instances[0].record.options.fontAsset, bytes, 'FAF1 bytes forward verbatim');
  fromBytes.boot.dispose();

  const fromObject = makeBoot({ fontAsset: object });
  await fromObject.boot.init();
  assert.strictEqual(fromObject.createAssembly.instances[0].record.options.fontAsset, object, 'decoded object forwards verbatim');
  fromObject.boot.dispose();

  const fromDescriptor = makeBoot({ fontAsset: descriptor });
  await fromDescriptor.boot.init();
  assert.strictEqual(fromDescriptor.createAssembly.instances[0].record.options.fontAsset, descriptor, 'descriptor forwards verbatim');
  fromDescriptor.boot.dispose();

  const asMap = { 'Game Sans': bytes, 'Game CJK': object };
  const fromMap = makeBoot({ fontAssets: asMap });
  await fromMap.boot.init();
  assert.strictEqual(fromMap.createAssembly.instances[0].record.options.fontAssets, asMap, 'family map forwards verbatim');
  fromMap.boot.dispose();

  const asMapInstance = new Map([['Game Sans', bytes]]);
  const fromMapInstance = makeBoot({ fontAssets: asMapInstance });
  await fromMapInstance.boot.init();
  assert.strictEqual(fromMapInstance.createAssembly.instances[0].record.options.fontAssets, asMapInstance, 'Map forwards verbatim');
  fromMapInstance.boot.dispose();

  const asArray = [bytes, { family: 'Game CJK', bytes }];
  const fromArray = makeBoot({ fontAssets: asArray });
  await fromArray.boot.init();
  assert.strictEqual(fromArray.createAssembly.instances[0].record.options.fontAssets, asArray, 'ordered array forwards verbatim');
  fromArray.boot.dispose();

  const asSingle = makeBoot({ fontAssets: bytes });
  await asSingle.boot.init();
  assert.strictEqual(asSingle.createAssembly.instances[0].record.options.fontAssets, bytes, 'single asset forwards verbatim');
  asSingle.boot.dispose();

  const combined = makeBoot({ fontAsset: bytes, fontAssets: asMap, fontAssetFamily: 'Game Sans' });
  await combined.boot.init();
  const combinedOptions = combined.createAssembly.instances[0].record.options;
  assert.strictEqual(combinedOptions.fontAsset, bytes);
  assert.strictEqual(combinedOptions.fontAssets, asMap);
  assert.equal(combinedOptions.fontAssetFamily, 'Game Sans');
  assert.equal('strictFontAsset' in combinedOptions, false, 'removed strictFontAsset is never forwarded');
  combined.boot.dispose();
});

test('F-2 factory: invalid FontAsset shapes fail closed with INVALID_OPTIONS', () => {
  const env = createFakeEnv().env;
  const attempt = (options) => () => createAirGameBoot({ env, baseUrl: BASE, options });

  expectInvalidOptions(attempt({ fontAsset: 'font.faf1' }), /options\.fontAsset must be/);
  expectInvalidOptions(attempt({ fontAsset: 42 }), /options\.fontAsset must be/);
  expectInvalidOptions(attempt({ fontAsset: true }), /options\.fontAsset must be/);
  expectInvalidOptions(attempt({ fontAssets: 'font.faf1' }));
  expectInvalidOptions(attempt({ fontAssets: [simpleAssetBytes(), 'nope'] }), /options\.fontAssets\[1\]/);
  expectInvalidOptions(attempt({ fontAssets: { 'Game Sans': 7 } }), /options\.fontAssets\["Game Sans"\]/);
  expectInvalidOptions(attempt({ fontAsset: { family: 'Game Sans' } }), /options\.fontAsset must be/);
  expectInvalidOptions(attempt({ fontAsset: { asset: 'nope' } }), /descriptor must carry/);
  expectInvalidOptions(attempt({ fontAssetFamily: '' }), /options\.fontAssetFamily must be/);
  expectInvalidOptions(attempt({ fontAssetFamily: '   ' }), /options\.fontAssetFamily must be/);
  expectInvalidOptions(attempt({ fontAssetFamily: 9 }), /options\.fontAssetFamily must be/);
  for (const strictFontAsset of [true, false, 'yes']) {
    expectInvalidOptions(
      attempt({ strictFontAsset }),
      /legacy options \(strictFontAsset\) are no longer supported/,
    );
  }
  expectInvalidOptions(attempt({ fontAssetUrl: '' }), /options\.fontAssetUrl must be/);
  expectInvalidOptions(attempt({ fontAssetUrl: '   ' }), /options\.fontAssetUrl must be/);
  expectInvalidOptions(attempt({ fontAssetsUrl: 12 }), /options\.fontAssetsUrl must be/);
});

test('F-2 factory: byte and URL forms are mutually exclusive per slot', () => {
  const env = createFakeEnv().env;
  const bytes = simpleAssetBytes();

  const primary = expectInvalidOptions(
    () => createAirGameBoot({ env, baseUrl: BASE, options: { fontAsset: bytes, fontAssetUrl: 'font.faf1' } }),
    /fontAsset and options\.fontAssetUrl are mutually exclusive/,
  );
  assert.ok(primary);

  const multi = expectInvalidOptions(
    () => createAirGameBoot({ env, baseUrl: BASE, options: { fontAssets: [bytes], fontAssetsUrl: 'fonts.faf1' } }),
    /fontAssets and options\.fontAssetsUrl are mutually exclusive/,
  );
  assert.ok(multi);

  // Cross-slot combinations stay legal: primary-bytes + multi-by-URL and
  // primary-by-URL + multi-bytes.
  const crossA = makeBoot({ fontAsset: bytes, fontAssetsUrl: 'fonts.faf1' });
  crossA.boot.dispose();
  const crossB = makeBoot({ fontAssetUrl: 'font.faf1', fontAssets: [bytes] });
  crossB.boot.dispose();
});

test('F-2 URL: fontAssetUrl/fontAssetsUrl fetch FAF1 bytes and forward them to the assembly', async () => {
  const primaryBytes = simpleAssetBytes();
  const multiBytes = encodeFontAsset({ ...simpleAssetObject(), fontHash: 0x1234 });
  const table = createFetchTable({
    'font.faf1': primaryBytes,
    'fonts.faf1': multiBytes,
  });
  const { boot, createAssembly } = makeBoot(
    { fontAssetUrl: 'font.faf1', fontAssetsUrl: 'fonts.faf1', fontAssetFamily: 'Game Sans' },
    { fetchBytes: table.fetchBytes },
  );
  try {
    await boot.init();
    const options = createAssembly.instances[0].record.options;
    assert.ok(options.fontAsset instanceof Uint8Array, 'fontAssetUrl lands as bytes');
    assert.deepEqual(Array.from(options.fontAsset), Array.from(primaryBytes), 'primary bytes round-trip');
    assert.ok(options.fontAssets instanceof Uint8Array, 'fontAssetsUrl lands as a single-asset bytes value');
    assert.deepEqual(Array.from(options.fontAssets), Array.from(multiBytes), 'multi bytes round-trip');
    assert.equal(options.fontAssetFamily, 'Game Sans');
    assert.equal('strictFontAsset' in options, false, 'removed strictFontAsset is never forwarded');
    const byteRequests = table.requests.filter((r) => r.kind === 'bytes').map((r) => r.url);
    assert.ok(byteRequests.includes('font.faf1'), 'primary URL fetched through the boot loader');
    assert.ok(byteRequests.includes('fonts.faf1'), 'multi URL fetched through the boot loader');
  } finally {
    boot.dispose();
  }
});

test('F-2 URL: Response-like fetch results are unwrapped to bytes', async () => {
  const bytes = simpleAssetBytes();
  let requestedUrl = null;
  const { boot, createAssembly } = makeBoot(
    { fontAssetUrl: 'font.faf1' },
    {
      fetchBytes: (url) => {
        requestedUrl = url;
        return Promise.resolve({
          ok: true,
          status: 200,
          arrayBuffer: () => Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)),
        });
      },
    },
  );
  try {
    await boot.init();
    assert.equal(requestedUrl, 'font.faf1');
    const forwarded = createAssembly.instances[0].record.options.fontAsset;
    assert.ok(forwarded instanceof Uint8Array);
    assert.deepEqual(Array.from(forwarded), Array.from(bytes));
  } finally {
    boot.dispose();
  }
});

test('F-2 URL failures fail closed with FONT_ASSET_LOAD_FAILED and never reach the assembly', async () => {
  // Fetch rejection.
  const rejecting = makeBoot(
    { fontAssetUrl: 'font.faf1' },
    { fetchBytes: () => Promise.reject(new Error('network down')) },
  );
  await assert.rejects(rejecting.boot.init(), (err) => {
    assert.equal(err.name, 'AirWebBootError');
    assert.equal(err.code, FONT_ASSET_LOAD_FAILED, `expected ${FONT_ASSET_LOAD_FAILED}, got ${err.code}`);
    assert.match(err.message, /failed to fetch font asset/);
    assert.match(err.message, /network down/);
    assert.equal(err.details.url, 'font.faf1');
    return true;
  });
  assert.equal(rejecting.createAssembly.instances.length, 0, 'assembly must not be created after a font-asset fetch failure');
  rejecting.boot.dispose();

  // HTTP error status on a Response-like result.
  const httpFailed = makeBoot(
    { fontAssetsUrl: 'fonts.faf1' },
    {
      fetchBytes: () => Promise.resolve({
        ok: false,
        status: 404,
        arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      }),
    },
  );
  await assert.rejects(httpFailed.boot.init(), (err) => {
    assert.equal(err.code, FONT_ASSET_LOAD_FAILED);
    assert.match(err.message, /font assets/);
    assert.match(err.message, /404/);
    return true;
  });
  assert.equal(httpFailed.createAssembly.instances.length, 0);
  httpFailed.boot.dispose();

  // Empty payload is a failed load, never a silent fallback.
  const empty = makeBoot(
    { fontAssetUrl: 'font.faf1' },
    { fetchBytes: () => Promise.resolve(new Uint8Array(0)) },
  );
  await assert.rejects(empty.boot.init(), (err) => {
    assert.equal(err.code, FONT_ASSET_LOAD_FAILED);
    assert.match(err.message, /did not return non-empty bytes/);
    return true;
  });
  assert.equal(empty.createAssembly.instances.length, 0);
  empty.boot.dispose();

  // Non-bytes payload (e.g. a text body) fails closed too.
  const textPayload = makeBoot(
    { fontAssetUrl: 'font.faf1' },
    { fetchBytes: () => Promise.resolve('not bytes') },
  );
  await assert.rejects(textPayload.boot.init(), (err) => {
    assert.equal(err.code, FONT_ASSET_LOAD_FAILED);
    return true;
  });
  assert.equal(textPayload.createAssembly.instances.length, 0);
  textPayload.boot.dispose();
});

test('F-2 legacy: without FontAsset options the assembly options carry none of the new keys', async () => {
  const { boot, createAssembly } = makeBoot();
  try {
    await boot.init();
    const options = createAssembly.instances[0].record.options;
    for (const key of ['fontAsset', 'fontAssets', 'fontAssetFamily']) {
      assert.equal(key in options, false, `legacy path must not set ${key}`);
    }
  } finally {
    boot.dispose();
  }
});

test('F-2 ArrayBuffer and typed-array view fontAsset values forward verbatim', async () => {
  const bytes = simpleAssetBytes();
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const fromBuffer = makeBoot({ fontAsset: arrayBuffer });
  await fromBuffer.boot.init();
  assert.strictEqual(fromBuffer.createAssembly.instances[0].record.options.fontAsset, arrayBuffer);
  fromBuffer.boot.dispose();

  const padded = new Uint8Array(bytes.byteLength + 8);
  padded.set(bytes, 4);
  const view = new Uint8Array(padded.buffer, 4, bytes.byteLength);
  const fromView = makeBoot({ fontAsset: view });
  await fromView.boot.init();
  assert.strictEqual(fromView.createAssembly.instances[0].record.options.fontAsset, view);
  fromView.boot.dispose();
});
