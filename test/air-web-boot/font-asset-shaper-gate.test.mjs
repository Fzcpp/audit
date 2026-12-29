// M154: boot shaper gate must mirror the assembly font-engine contract —
// a FontAsset-only boot (baked FAF1 metrics, no raw face opened in a
// shaper) needs no `shaperWasmBytes` / `options.shaper`, while a boot with
// neither shaper, core, nor FontAsset metrics still fails closed with
// `AIR_WEB_BOOT_SHAPER_REQUIRED`.
//
// The existing gates are covered by errors.test.mjs (no shaper, no
// FontAsset -> SHAPER_REQUIRED) and font-asset-boot-forwarding.test.mjs
// (stub assembly, so the real-assembly gate is bypassed); this file pins
// the real-assembly path with and without FontAsset metrics.
import test from 'node:test';
import assert from 'node:assert/strict';

import { createAirGameBoot, AIR_WEB_BOOT_ERROR as CODES } from '../../src/air-web-boot/index.mjs';
import { encodeFontAsset } from '../../src/air-font/font-asset.mjs';
import {
  createFakeEnv,
  createFetchTable,
  buildTestTtf,
} from './helpers.mjs';

const BASE = 'https://games.test/shaper-gate/index.html';
const SIMPLE_HTML = '<html><body><div class="box">Hi</div></body></html>';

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
    codePoints: [0x20, 0x48, 0x69],
    advancesUnits: [250, 620, 640],
    kernPairsUnits: [],
    coverageIntervals: [{ start: 0x20, end: 0x7e }],
  };
}

function simpleAssetBytes() {
  return encodeFontAsset(simpleAssetObject());
}

function makeRealBoot(extraOptions = {}, extraInput = {}) {
  return createAirGameBoot({
    env: createFakeEnv().env,
    baseUrl: BASE,
    ...extraInput,
    options: {
      html: SIMPLE_HTML,
      ...extraOptions,
    },
  });
}

async function assertShaperRequired(boot, label) {
  await assert.rejects(boot.init(), (err) => {
    assert.equal(err.name, 'AirWebBootError', `${label}: expected AirWebBootError, got ${err && err.name}`);
    assert.equal(err.code, CODES.SHAPER_REQUIRED, `${label}: expected ${CODES.SHAPER_REQUIRED}, got ${err && err.code}: ${err && err.message}`);
    assert.equal(boot.state, 'failed', `${label}: boot should record the failed state`);
    return true;
  });
}

test('M154 real assembly: FontAsset-only boot initializes and renders without shaperWasmBytes/options.shaper', async () => {
  const boot = makeRealBoot({ fontAsset: simpleAssetBytes() });
  try {
    await boot.init();
    assert.ok(boot.runtimeHandle, 'real assembly handle exposed for FontAsset-only boot');
    assert.equal(boot.runtimeHandle.version, 'air-assembly/1');
    const result = boot.render(16);
    assert.equal(result.rendered, true, 'FontAsset-only boot renders its first frame');
  } finally {
    boot.dispose();
  }
});

test('M154 real assembly: fontAssets-only and fontAssetUrl-only boots need no shaper', async () => {
  const fromAssets = makeRealBoot({ fontAssets: { 'Game Sans': simpleAssetBytes() } });
  try {
    await fromAssets.init();
    assert.ok(fromAssets.runtimeHandle, 'fontAssets-only boot exposes the real assembly handle');
    assert.equal(fromAssets.render(16).rendered, true);
  } finally {
    fromAssets.dispose();
  }

  const table = createFetchTable({ 'font.faf1': simpleAssetBytes() });
  const fromUrl = makeRealBoot(
    { fontAssetUrl: 'font.faf1', fontAssetFamily: 'Game Sans' },
    { fetchBytes: table.fetchBytes },
  );
  try {
    await fromUrl.init();
    assert.ok(fromUrl.runtimeHandle, 'fontAssetUrl-only boot exposes the real assembly handle');
    assert.equal(fromUrl.render(16).rendered, true);
    assert.ok(
      table.requests.some((r) => r.kind === 'bytes' && r.url === 'font.faf1'),
      'FontAsset URL asset fetched through the boot loader',
    );
  } finally {
    fromUrl.dispose();
  }
});

test('M154 real assembly: no shaper, no core and no FontAsset metrics still fails closed with SHAPER_REQUIRED', async () => {
  const boot = makeRealBoot();
  try {
    await assertShaperRequired(boot, 'no metrics source');
  } finally {
    boot.dispose();
  }
});

test('M154 real assembly: FontAsset metrics do not exempt a boot that opens raw faces (fontBytes needs a shaper)', async () => {
  const boot = makeRealBoot({
    fontAsset: simpleAssetBytes(),
    fontBytes: buildTestTtf(),
    fontFamily: 'TestSans',
  });
  try {
    await assert.rejects(boot.init(), (err) => {
      // The boot gate must not pre-empt the font-engine contract: it either
      // throws SHAPER_REQUIRED itself or the assembly surfaces the same
      // typed code (mapped from AIR_ASSEMBLY_SHAPER_REQUIRED).
      assert.equal(err.code, CODES.SHAPER_REQUIRED, `expected ${CODES.SHAPER_REQUIRED}, got ${err && err.code}: ${err && err.message}`);
      return true;
    });
  } finally {
    boot.dispose();
  }

  const multiFace = makeRealBoot({
    fontAsset: simpleAssetBytes(),
    fontFaces: [{ family: 'TestSans', bytes: buildTestTtf() }],
  });
  try {
    await assert.rejects(multiFace.init(), (err) => {
      assert.equal(err.code, CODES.SHAPER_REQUIRED, `expected ${CODES.SHAPER_REQUIRED}, got ${err && err.code}: ${err && err.message}`);
      return true;
    });
  } finally {
    multiFace.dispose();
  }
});

test('M154 real assembly: empty FontAsset slots do not exempt the shaper gate', async () => {
  const cases = [
    ['empty fontAsset bytes', { fontAsset: new Uint8Array(0) }],
    ['empty fontAssets map', { fontAssets: {} }],
    ['empty fontAssets array', { fontAssets: [] }],
    ['empty fontAssets Map', { fontAssets: new Map() }],
  ];
  for (const [label, options] of cases) {
    const boot = makeRealBoot(options);
    try {
      await assertShaperRequired(boot, label);
    } finally {
      boot.dispose();
    }
  }
});
