import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createMockGL } from './helpers.mjs';
import * as passModule from '../../src/air-composite/backdrop-blur-pass.mjs';
import { createBackdropBlurPass } from '../../src/air-composite/backdrop-blur-pass.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC_PATH = path.resolve(HERE, '../../src/air-composite/backdrop-blur-pass.mjs');
const source = readFileSync(SRC_PATH, 'utf8').replace(/\r\n?/g, '\n');
const VIEWPORT = { width: 1024, height: 768 };
const TINT = [0.1, 0.2, 0.3, 0.08];

function sliceBetween(startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start);
  assert.ok(end > start, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

function makeEnv() {
  const env = createMockGL({ defaultViewportWidth: VIEWPORT.width, defaultViewportHeight: VIEWPORT.height });
  env.gl.viewport(0, 0, VIEWPORT.width, VIEWPORT.height);
  return env;
}

function makeSourceTexture(gl) {
  const texture = gl.createTexture();
  texture.storage = { levels: 1, internalformat: gl.RGBA8, width: VIEWPORT.width, height: VIEWPORT.height };
  return texture;
}

function panel(index, extra = {}) {
  return {
    nodeId: `panel-${index}`,
    bounds: { x: 40 + index * 140, y: 50 + index * 80, width: 120, height: 80 },
    radius: 12,
    opacity: 0.7,
    ...extra,
  };
}

test('M752: source keeps LF-only hygiene, public export surface and the allocation-free hot-path shapes', () => {
  assert.equal(source.includes('\r'), false, 'source must be LF-only');
  assert.equal(/from\s+['"]node:/.test(source), false, 'src must not import node: builtins');
  assert.equal(source.includes('TextEncoder'), false);
  assert.equal(source.includes('TextDecoder'), false);
  assert.deepEqual(Object.keys(passModule).sort(), [
    'BACKDROP_BLUR_ERROR_CODES',
    'BACKDROP_BLUR_PASS_ORDER',
    'BACKDROP_LIVE_CANVAS_CONTRACT',
    'BACKDROP_SUPPORTED_MASK_TYPES',
    'clampSourceTextureToEdge',
    'collectBackdropBlurItems',
    'computeBackdropBlurRegion',
    'createBackdropBlurPass',
    'createBackdropBlurPassError',
    'extractBackdropSegmentItems',
    'getSnapshotSourceMeta',
    'isBackdropBlurItem',
    'registerSnapshotSourceMeta',
    'resolveBackdropBlurUnits',
    'resolveSnapshotSegmentItems',
    'resolveSourceValidRect',
    'sanitizeSourceBounds',
    'unregisterSnapshotSourceMeta',
  ]);

  const blurCssBody = sliceBetween('function itemBlurCss(item) {', 'function itemOpacity(item) {');
  assert.equal(blurCssBody.includes('const candidates = ['), false, 'itemBlurCss must not allocate a candidates array per item');
  assert.equal(blurCssBody.includes('for (const c of'), false);

  const shareKeyBody = sliceBetween('const shareGroupKey =', 'if (sourceTexture !== undefined');
  assert.equal(shareKeyBody.includes('].join('), false, 'shareGroupKey must not allocate an array per group');
  assert.ok(shareKeyBody.includes('Math.round(blurPx * 1024)'), 'shareGroupKey keeps the same rounded-blur bucket key');
  assert.equal(shareKeyBody.includes('shareGroupKey(geo)'), false, 'shareGroupKey must take scalars, not a geo object key');

  assert.equal(source.includes("for (const key of ['sourceBounds', 'sourceWidth', 'sourceHeight'])"), false, 'source bounds forwarding must not allocate a key array per group');
  assert.equal(source.includes("[['targetOriginX', 'targetOriginX'], ['targetOriginY', 'targetOriginY']]"), false, 'target origin forwarding must not allocate pair arrays per group');
  assert.equal(source.includes('const contentRect = ['), false, 'snapshot content rect must not be built then sliced four times');
});

test('M752: blur radius precedence and non-finite errors are preserved without the candidates array', () => {
  const env = makeEnv();
  const sourceTexture = makeSourceTexture(env.gl);
  const seen = [];
  const executor = (passOpts) => {
    seen.push({ blurPx: passOpts.blurPx, blurCss: passOpts.blurCss, itemIndex: passOpts.itemIndex });
    return { passCount: 0, drawCalls: 0 };
  };
  const items = [
    panel(0, { blur: 12, blurPx: 30, backdropBlur: 40 }),
    panel(1, { blurPx: 20, backdropBlur: 40 }),
    panel(2, { backdropBlur: 24 }),
    panel(3, { role: 'backdrop-blur', backdrop: { blur: 18 } }),
    panel(4, { role: 'backdrop-blur', extra: [10] }),
    panel(5, { blur: 0 }),
    panel(6, { blur: 7 }),
    panel(7, {}),
  ];
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  const result = pass.apply({ items }, { sourceTexture, tintColor: TINT, viewport: VIEWPORT, blur: executor });
  assert.equal(result.itemCount, 7, 'item without any blur field stays filtered out by isBackdropBlurItem');
  assert.deepEqual(seen.map((entry) => entry.blurCss), [12, 20, 24, 18, 10, 0, 7]);
  for (const entry of seen) assert.equal(entry.blurPx, entry.blurCss);
  assert.equal(result.items[0].blurCss, 12);
  assert.equal(result.items[5].blurIsZero, true);
  assert.equal(result.items[6].blurIsZero, false);

  const bad = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  assert.throws(
    () => bad.apply({ items: [panel(0, { blur: Number.NaN })] }, { sourceTexture, viewport: VIEWPORT, blur: executor }),
    (err) => err && err.code === passModule.BACKDROP_BLUR_ERROR_CODES.INVALID_ITEM,
  );
});

test('M752: shared blur group cache key, source forwarding and target origins keep exact values', () => {
  const env = makeEnv();
  const sourceTexture = makeSourceTexture(env.gl);
  const captured = [];
  const executor = (passOpts) => {
    captured.push(passOpts);
    return { passCount: 1, drawCalls: 1 };
  };
  const items = [panel(0, { blur: 16 }), panel(1, { blur: 16 }), panel(2, { blur: 32 })];
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  const result = pass.apply({ items }, {
    sourceTexture,
    tintColor: TINT,
    viewport: VIEWPORT,
    blur: executor,
    sourceBounds: [0.1, 0.2, 0.5, 0.6],
    sourceWidth: 512,
    sourceHeight: 256,
    targetOriginX: 3,
    targetOriginY: -4,
  });
  assert.equal(result.itemCount, 3);
  assert.equal(captured.length, 3);
  for (const opts of captured) {
    assert.equal(opts.shareCache, undefined, 'custom executors never receive shareCache');
  }
  const defaultEnv = makeEnv();
  const defaultSource = makeSourceTexture(defaultEnv.gl);
  const defaultPass = createBackdropBlurPass({ gl: defaultEnv.gl, viewport: VIEWPORT });
  const shared = defaultPass.apply({ items }, { sourceTexture: defaultSource, tintColor: TINT, viewport: VIEWPORT });
  assert.equal(shared.itemCount, 3);
  assert.equal(shared.items[0].result.sharedBackdrop, true, 'same rounded blur bucket shares one blur chain');
  assert.equal(shared.items[1].result.sharedBackdropReused, true);
  assert.notEqual(shared.items[2].result.sharedBackdropReused, true, 'different blur bucket is not reused');
  for (const opts of captured) {
    assert.deepEqual(opts.sourceBounds, [0.1, 0.2, 0.5, 0.6]);
    assert.equal(opts.sourceWidth, 512);
    assert.equal(opts.sourceHeight, 256);
    assert.equal(opts.targetOriginX, 3);
    assert.equal(opts.targetOriginY, -4);
    assert.deepEqual(opts.sourceValidRect, [0.1 / 512, 0.2 / 256, 0.5 / 512, 0.6 / 256]);
    assert.deepEqual(opts.sourceUvRect, opts.sourceValidRect);
    assert.notEqual(opts.sourceUvRect, opts.sourceValidRect, 'valid and uv rect stay independent copies');
    assert.deepEqual(opts.region, opts.bounds);
    assert.notEqual(opts.region, opts.bounds, 'region and bounds stay independent copies');
    assert.notEqual(opts.radius, opts.radii, 'radius and radii stay independent copies');
  }

  const badOrigin = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  assert.throws(
    () => badOrigin.apply({ items: [panel(0, { blur: 16 })] }, { sourceTexture, viewport: VIEWPORT, blur: executor, targetOriginY: Number.POSITIVE_INFINITY }),
    (err) => err && err.code === passModule.BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS && /targetOriginY must be a finite number/.test(err.message),
  );
  const badOriginX = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  assert.throws(
    () => badOriginX.apply({ items: [panel(0, { blur: 16 })] }, { sourceTexture, viewport: VIEWPORT, blur: executor, targetOriginX: 'nope' }),
    (err) => err && err.code === passModule.BACKDROP_BLUR_ERROR_CODES.INVALID_OPTIONS && /targetOriginX must be a finite number/.test(err.message),
  );
});

test('M752: snapshot source meta content rect yields four independent valid/uv rect arrays', () => {
  const env = makeEnv();
  const sourceTexture = makeSourceTexture(env.gl);
  passModule.registerSnapshotSourceMeta(sourceTexture, {
    contentWidth: 300,
    contentHeight: 150,
    textureWidth: 512,
    textureHeight: 256,
  });
  const captured = [];
  const executor = (passOpts) => {
    captured.push({ sourceValidRect: passOpts.sourceValidRect, sourceUvRect: passOpts.sourceUvRect });
    return { passCount: 0, drawCalls: 0 };
  };
  const pass = createBackdropBlurPass({ gl: env.gl, viewport: VIEWPORT });
  const result = pass.apply({ items: [panel(0, { blur: 16 })] }, { sourceTexture, tintColor: TINT, viewport: VIEWPORT, blur: executor });
  passModule.unregisterSnapshotSourceMeta(sourceTexture);
  const expected = [0, 0, Math.min(1, 300 / 512), Math.min(1, 150 / 256)];
  assert.equal(captured.length, 1);
  assert.deepEqual(captured[0].sourceValidRect, expected);
  assert.deepEqual(captured[0].sourceUvRect, expected);
  assert.notEqual(captured[0].sourceValidRect, captured[0].sourceUvRect);
  assert.deepEqual(result.items[0].sourceValidRect, expected);
  assert.deepEqual(result.items[0].sourceUvRect, expected);
  assert.notEqual(result.items[0].sourceValidRect, result.items[0].sourceUvRect);
});
