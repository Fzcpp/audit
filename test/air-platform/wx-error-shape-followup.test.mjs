import test from 'node:test';
import assert from 'node:assert/strict';

import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';
import { createGlyphRasterizer } from '../../src/air-platform/browser-glyph-rasterizer.mjs';
import { createFake2dContext, createFakeEnv } from './helpers.mjs';

const FONT = { family: 'Noto Sans SC', weight: 400, sizePx: 16, style: 'normal' };

test('M648 fetchBytes keeps string errCode (wx shim fsError shape) in the wrapped message', async () => {
  const fsShape = { errMsg: 'readFileSync:fail no such file pkg.bin', errCode: 'WX_SHIM_FILE_NOT_FOUND' };
  const host = createBrowserHost({
    wx: {
      getFileSystemManager: () => ({
        readFileSync() { throw fsShape; },
      }),
    },
  });
  const err = await host.fetchBytes('pkg.bin').then(() => null, (e) => e);
  assert.match(err.message, /fetch failed for pkg\.bin: readFileSync:fail no such file pkg\.bin \(errCode WX_SHIM_FILE_NOT_FOUND\)/);
  assert.equal(err.cause, fsShape);

  // String-errCode guard: empty string and non-string/number codes add no suffix.
  const nullCode = createBrowserHost({
    wx: {
      getFileSystemManager: () => ({
        readFileSync() { throw { errMsg: 'readFileSync:fail odd', errCode: null }; },
      }),
    },
  });
  const nullErr = await nullCode.fetchBytes('a.bin').then(() => null, (e) => e);
  assert.equal(nullErr.message, 'BrowserHost: fetch failed for a.bin: readFileSync:fail odd');

  const emptyCode = createBrowserHost({
    wx: {
      getFileSystemManager: () => ({
        readFileSync() { throw { errMsg: 'readFileSync:fail odd', errCode: '' }; },
      }),
    },
  });
  const emptyErr = await emptyCode.fetchBytes('a.bin').then(() => null, (e) => e);
  assert.equal(emptyErr.message, 'BrowserHost: fetch failed for a.bin: readFileSync:fail odd');

  // The wx shim sync-throw shape: Error with errMsg text + string errCode —
  // the suffix is still appended (message does not contain the code text).
  const shimShape = Object.assign(new Error('readFileSync:fail no such file p.bin'), { errCode: 'WX_SHIM_FILE_NOT_FOUND' });
  const shimHost = createBrowserHost({
    wx: {
      getFileSystemManager: () => ({
        readFileSync() { throw shimShape; },
      }),
    },
  });
  const shimErr = await shimHost.fetchBytes('p.bin').then(() => null, (e) => e);
  assert.match(shimErr.message, /\(errCode WX_SHIM_FILE_NOT_FOUND\)$/);
  assert.equal(shimErr.cause, shimShape);
});

test('M648 fetchBytes wraps a nullish env.fetch resolution with cause', async () => {
  const env = createFakeEnv({ fetchImpl: async () => null });
  const err = await createBrowserHost(env).fetchBytes('ghost.bin').then(() => null, (e) => e);
  assert.match(err.message, /fetch failed for ghost\.bin: env\.fetch resolved without a response/);
  assert.equal(err.cause, 'env.fetch resolved without a response');
});

test('M648 decodeImage wraps env.decodeImage hook rejections and nullish fetch resolutions', async () => {
  const hookErr = new Error('hook decode broke');
  const hookEnv = createFakeEnv({
    encodeDecodeImage: async () => { throw hookErr; },
  });
  const hookCaught = await createBrowserHost(hookEnv).decodeImage('hero.png').then(() => null, (e) => e);
  assert.match(hookCaught.message, /decodeImage env\.decodeImage failed for hero\.png: hook decode broke/);
  assert.equal(hookCaught.cause, hookErr);

  const hookBinErr = { errMsg: 'decode:fail bad bytes', errCode: 7 };
  const hookBinEnv = createFakeEnv({
    encodeDecodeImage: async () => { throw hookBinErr; },
  });
  const hookBinCaught = await createBrowserHost(hookBinEnv).decodeImage(new Uint8Array([1])).then(() => null, (e) => e);
  assert.match(hookBinCaught.message, /decodeImage env\.decodeImage failed for binary input: decode:fail bad bytes/);
  assert.equal(hookBinCaught.cause, hookBinErr);

  const fetchEnv = createFakeEnv({ fetchImpl: async () => undefined });
  const fetchCaught = await createBrowserHost(fetchEnv).decodeImage('ghost.png').then(() => null, (e) => e);
  assert.match(fetchCaught.message, /decodeImage fetch failed for ghost\.png: env\.fetch resolved without a response/);
  assert.equal(fetchCaught.cause, 'env.fetch resolved without a response');
});

test('M648 createDocumentShim without a factory names both recovery paths', () => {
  const host = createBrowserHost(createFakeEnv());
  assert.throws(
    () => host.createDocumentShim(),
    /requires the injected document factory function \(pass createDocumentShim\(factory\) or set env\.createDocument\)/,
  );
});

test('M648 glyph rasterizer discards a screen-reporting env.createCanvas() canvas for wx offscreen', () => {
  const ctx = createFake2dContext({});
  const screenCanvas = {
    kind: 'screen',
    width: 300,
    height: 150,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  const offscreen = {
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  let offscreenArgs = null;
  const env = {
    createCanvas: () => screenCanvas,
    wx: {
      createOffscreenCanvas(opts) { offscreenArgs = opts; return offscreen; },
    },
  };
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.source, offscreen);
  assert.deepEqual(offscreenArgs, { width: 20, height: 20 });
  assert.equal(screenCanvas.width, 300);
  assert.equal(screenCanvas.height, 150);

  // _isScreen variant (ShimCanvas also sets this flag).
  const flagScreen = {
    _isScreen: true,
    kind: 'screen',
    width: 300,
    height: 150,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  const env2 = {
    createCanvas: () => flagScreen,
    wx: {
      createOffscreenCanvas() { return offscreen; },
    },
  };
  assert.equal(createGlyphRasterizer({ env: env2 }).rasterizeGlyph(0x41, FONT).source, offscreen);
});

test('M648 glyph rasterizer keeps an unreported env.createCanvas() canvas (browser injection unchanged)', () => {
  const ctx = createFake2dContext({});
  const plainCanvas = {
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  let offscreenMade = false;
  const env = {
    createCanvas: () => plainCanvas,
    wx: {
      createOffscreenCanvas() { offscreenMade = true; return { width: 0, height: 0, getContext: () => ctx }; },
    },
  };
  const glyph = createGlyphRasterizer({ env }).rasterizeGlyph(0x41, FONT);
  assert.equal(glyph.source, plainCanvas);
  assert.equal(offscreenMade, false);

  // Screen-reporting canvas without a wx offscreen factory: legacy leg kept.
  const screenOnly = {
    kind: 'screen',
    width: 0,
    height: 0,
    getContext(type) { return type === '2d' ? ctx : null; },
  };
  const env3 = { createCanvas: () => screenOnly, wx: {} };
  assert.equal(createGlyphRasterizer({ env: env3 }).rasterizeGlyph(0x41, FONT).source, screenOnly);
});
