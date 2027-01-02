import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { createMockGL, srcModuleUrl } from './helpers.mjs';
import * as tracker from '../../src/air-composite/gl-state-tracker.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';
const SRC_URL = srcModuleUrl('gl-state-tracker.mjs');
const SRC_TEXT = readFileSync(new URL(SRC_URL), 'utf8');

const FULL_CONSTANTS = Object.freeze({
  DEPTH_WRITEMASK: 0x0b70,
  DEPTH_FUNC: 0x0b74,
  CULL_FACE_MODE: 0x0b45,
  FRONT_FACE: 0x0b46,
  COLOR_WRITEMASK: 0x0c23,
  BLEND_COLOR: 0x8005,
  UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  UNPACK_ROW_LENGTH: 0x0cf2,
  UNPACK_SKIP_ROWS: 0x0cf6,
  UNPACK_SKIP_PIXELS: 0x0cf4,
  UNPACK_ALIGNMENT: 0x0cf5,
});

function createFullGL() {
  const env = createMockGL({ defaultViewportWidth: 640, defaultViewportHeight: 480 });
  const gl = env.gl;
  for (const [key, value] of Object.entries(FULL_CONSTANTS)) {
    Object.defineProperty(gl, key, { value, writable: false, configurable: false, enumerable: true });
  }
  const pixelStore = new Map([
    [FULL_CONSTANTS.UNPACK_FLIP_Y_WEBGL, false],
    [FULL_CONSTANTS.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false],
    [FULL_CONSTANTS.UNPACK_ROW_LENGTH, 0],
    [FULL_CONSTANTS.UNPACK_SKIP_ROWS, 0],
    [FULL_CONSTANTS.UNPACK_SKIP_PIXELS, 0],
    [FULL_CONSTANTS.UNPACK_ALIGNMENT, 4],
  ]);
  gl.pixelStorei = function pixelStorei(pname, value) {
    pixelStore.set(pname, value);
  };
  gl.depthMask = () => {};
  gl.depthFunc = () => {};
  gl.cullFace = () => {};
  gl.frontFace = () => {};
  gl.colorMask = () => {};
  gl.blendColor = () => {};
  const rawGetParameter = gl.getParameter;
  gl.getParameter = function fullGetParameter(pname) {
    if (pixelStore.has(pname)) return pixelStore.get(pname);
    switch (pname) {
      case FULL_CONSTANTS.DEPTH_WRITEMASK: return true;
      case FULL_CONSTANTS.DEPTH_FUNC: return 0x0203;
      case FULL_CONSTANTS.CULL_FACE_MODE: return 0x0405;
      case FULL_CONSTANTS.FRONT_FACE: return 0x0901;
      case FULL_CONSTANTS.COLOR_WRITEMASK: return [true, true, true, true];
      case FULL_CONSTANTS.BLEND_COLOR: return [0, 0, 0, 0];
      default: return rawGetParameter.call(this, pname);
    }
  };
  return { ...env, pixelStore };
}

function toDataModuleUrl(sourceText) {
  const rebased = sourceText.replace(
    "'../air-contracts/scene-validate.mjs'",
    JSON.stringify(new URL('../air-contracts/scene-validate.mjs', SRC_URL).href),
  );
  return `data:text/javascript;base64,${Buffer.from(rebased).toString('base64')}`;
}

function isTrackerError(code) {
  return (err) => err instanceof RenderContractError
    && err.name === 'RenderContractError'
    && err.code === code
    && err.errors.length === 1
    && err.errors[0].field === 'gl-state';
}

test(`gl-state-tracker ADR-037 (${BASE_SHA.slice(0, 12)}): export surface, arity, LF and zero swallow catches`, () => {
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.equal(SRC_TEXT.includes('\r'), false, 'pure LF line endings');
  assert.equal(/from\s+['"]node:/.test(SRC_TEXT), false, 'zero node: imports');
  assert.equal(/\bcatch\s*\{/.test(SRC_TEXT), false, 'zero bare catch blocks');
  assert.equal(/catch\s*\([^)]*\)\s*\{[^}]*\breturn\s+(null|false|true|undefined|0|\{\}|\[\])\b/.test(SRC_TEXT), false, 'no catch returns fallback');
  assert.equal(/callIf|refreshPixelStoreTracking|tryAdoptTransform/.test(SRC_TEXT), false, 'legacy fallback helpers removed');
  assert.equal(SRC_TEXT.includes('Cache bookkeeping must never turn'), false, 'mutator bookkeeping swallow removed');

  const keys = Object.keys(tracker).sort();
  assert.equal(keys.length, 20, '20 exports preserved');
  const expectedArity = {
    isFullyTrackedContext: 1,
    readCachedTrackedParameter: 2,
    readTrackedActiveTexture: 1,
    readTrackedBlend: 1,
    readTrackedCapEnabled: 2,
    readTrackedClearColor: 1,
    readTrackedConstantParameter: 2,
    readTrackedCurrentProgram: 1,
    readTrackedDrawFramebuffer: 1,
    readTrackedMaxTextureSize: 1,
    readTrackedPixelStorei: 2,
    readTrackedReadFramebuffer: 1,
    readTrackedRenderbuffer: 1,
    readTrackedScissorBox: 1,
    readTrackedTextureBinding: 2,
    readTrackedVao: 1,
    readTrackedViewport: 1,
    snapshotLayerCompositorGLState: 1,
    snapshotPipelineGLState: 1,
    snapshotTrackedGLState: 1,
  };
  for (const key of keys) {
    assert.equal(typeof tracker[key], 'function', `${key} is a function`);
    assert.equal(tracker[key].length, expectedArity[key], `${key} arity unchanged`);
  }
});

test('gl-state-tracker fail-closed: unseeded snapshot without getParameter or isEnabled throws typed error (zero fallback snapshot)', () => {
  const noGet = createFullGL();
  delete noGet.gl.getParameter;
  assert.throws(() => tracker.snapshotPipelineGLState(noGet.gl), isTrackerError('GLTRACKER_GET_PARAMETER_MISSING'));
  assert.throws(() => tracker.snapshotTrackedGLState(noGet.gl), isTrackerError('GLTRACKER_GET_PARAMETER_MISSING'));
  assert.equal(noGet.calls.filter((c) => c.method === 'viewport').length, 0, 'no fallback restore/write ran');

  const noEnabled = createFullGL();
  delete noEnabled.gl.isEnabled;
  assert.throws(() => tracker.readTrackedViewport(noEnabled.gl), isTrackerError('GLTRACKER_IS_ENABLED_MISSING'));

  for (const bad of [null, undefined, 42, 'gl']) {
    assert.throws(() => tracker.readTrackedViewport(bad), isTrackerError('GLTRACKER_CONTEXT_INVALID'));
  }
});

test('gl-state-tracker fail-closed: throwing getParameter/isEnabled on seed surfaces typed error with cause preserved', () => {
  const envGet = createFullGL();
  const getBoom = new Error('driver getParameter failure');
  let rawCalls = 0;
  envGet.gl.getParameter = function hostileGetParameter(pname) {
    rawCalls += 1;
    if (pname === envGet.gl.DRAW_FRAMEBUFFER_BINDING) throw getBoom;
    return 0;
  };
  assert.throws(
    () => tracker.snapshotTrackedGLState(envGet.gl),
    (err) => isTrackerError('GLTRACKER_GET_PARAMETER_FAILED')(err) && err.cause === getBoom,
  );
  assert.equal(rawCalls, 1, 'failing getParameter is not retried on a fallback channel');

  const envCap = createFullGL();
  const capBoom = new Error('driver isEnabled failure');
  envCap.gl.isEnabled = () => { throw capBoom; };
  assert.throws(
    () => tracker.snapshotPipelineGLState(envCap.gl),
    (err) => isTrackerError('GLTRACKER_IS_ENABLED_FAILED')(err) && err.cause === capBoom,
  );
});

test('gl-state-tracker fail-closed: throwing pixel-store or extra-param getParameter during seed is never skipped', () => {
  const envUnpack = createFullGL();
  const unpackBoom = new Error('UNPACK query failed');
  envUnpack.gl.getParameter = ((raw) => function (pname) {
    if (pname === FULL_CONSTANTS.UNPACK_ALIGNMENT) throw unpackBoom;
    return raw.call(this, pname);
  })(envUnpack.gl.getParameter);
  assert.throws(
    () => tracker.snapshotTrackedGLState(envUnpack.gl),
    (err) => isTrackerError('GLTRACKER_GET_PARAMETER_FAILED')(err) && err.cause === unpackBoom,
  );

  const envDepth = createFullGL();
  const depthBoom = new Error('DEPTH_WRITEMASK query failed');
  envDepth.gl.getParameter = ((raw) => function (pname) {
    if (pname === FULL_CONSTANTS.DEPTH_WRITEMASK) throw depthBoom;
    return raw.call(this, pname);
  })(envDepth.gl.getParameter);
  assert.throws(
    () => tracker.snapshotTrackedGLState(envDepth.gl),
    (err) => isTrackerError('GLTRACKER_GET_PARAMETER_FAILED')(err) && err.cause === depthBoom,
  );
});

test('gl-state-tracker fail-closed: unwrappable setter rolls back wrappers and never switches to per-snapshot fallback', () => {
  const env = createFullGL();
  const originalBindFramebuffer = env.gl.bindFramebuffer;
  const originalUseProgram = env.gl.useProgram;
  Object.defineProperty(env.gl, 'viewport', {
    value: env.gl.viewport,
    writable: false,
    configurable: false,
  });
  assert.throws(() => tracker.snapshotTrackedGLState(env.gl), (err) => {
    if (!isTrackerError('GLTRACKER_WRAP_FAILED')(err)) return false;
    assert.ok(err.cause instanceof TypeError, 'cause preserves the host TypeError from assigning a read-only method');
    return true;
  });
  assert.equal(env.gl.bindFramebuffer, originalBindFramebuffer, 'already-installed bindFramebuffer wrapper rolled back');
  assert.equal(env.gl.useProgram, originalUseProgram, 'already-installed useProgram wrapper rolled back');

  const callsBefore = env.calls.length;
  env.gl.useProgram(env.gl.createProgram());
  assert.equal(env.calls.length > callsBefore, true, 'raw GL call went straight through without stale tracker wrappers');
});

test('gl-state-tracker mutation negative: mutants restoring swallow catches fail the typed fail-closed assertions', async () => {
  // Mutant A: seedExtraParam swallows getParameter failures into null/undefined.
  const seedAnchor = '  state[entry.key] = entry.normalize(safeGetParameter(gl, enumOf(gl, entry.name)));';
  const seedMutantSrc = SRC_TEXT.replace(
    seedAnchor,
    '  try { state[entry.key] = entry.normalize(safeGetParameter(gl, enumOf(gl, entry.name))); } catch { state[entry.key] = entry.quad ? null : undefined; }',
  );
  assert.notEqual(seedMutantSrc, SRC_TEXT, 'seedExtraParam anchor exists');
  const seedMutant = await import(toDataModuleUrl(seedMutantSrc));
  const envSeed = createFullGL();
  envSeed.gl.getParameter = ((raw) => function (pname) {
    if (pname === FULL_CONSTANTS.DEPTH_WRITEMASK) throw new Error('mutant swallow target');
    return raw.call(this, pname);
  })(envSeed.gl.getParameter);
  assert.doesNotThrow(() => seedMutant.snapshotTrackedGLState(envSeed.gl), 'mutant A reproduces legacy swallow (negative control)');
  assert.throws(() => {
    assert.throws(
      () => seedMutant.snapshotTrackedGLState(envSeed.gl),
      isTrackerError('GLTRACKER_GET_PARAMETER_FAILED'),
    );
  }, assert.AssertionError, 'our typed-error pin rejects mutant A');

  // Mutant B: safeGetParameter falls back to undefined on gl.getParameter throw.
  const gpAnchor = '    throw stateError(err, pname);';
  const gpMutantSrc = SRC_TEXT.replace(gpAnchor, '    return undefined;');
  assert.notEqual(gpMutantSrc, SRC_TEXT, 'safeGetParameter catch anchor exists');
  const gpMutant = await import(toDataModuleUrl(gpMutantSrc));
  const envGp = createFullGL();
  envGp.gl.getParameter = () => { throw new Error('mutant getParameter throw'); };
  assert.doesNotThrow(() => gpMutant.readTrackedMaxTextureSize(envGp.gl), 'mutant B reproduces silent undefined fallback');
  assert.throws(() => {
    assert.throws(() => gpMutant.readTrackedMaxTextureSize(envGp.gl), isTrackerError('GLTRACKER_GET_PARAMETER_FAILED'));
  }, assert.AssertionError, 'our typed-error pin rejects mutant B');

  // Mutant C: pixelStorei replacement silently reseeds or returns cached value instead of failing closed.
  const psAnchor = '    throw trackerError(\'GLTRACKER_PIXEL_STORE_UNTRACKED\', \'gl.pixelStorei wrapper identity mismatch after seed\', undefined);';
  const psMutantSrc = SRC_TEXT.replace(psAnchor, '    return;');
  assert.notEqual(psMutantSrc, SRC_TEXT, 'assertPixelStoreTracking anchor exists');
  const psMutant = await import(toDataModuleUrl(psMutantSrc));
  const envPs = createFullGL();
  psMutant.snapshotTrackedGLState(envPs.gl);
  envPs.gl.pixelStorei = function replacedPixelStorei() {};
  assert.equal(typeof psMutant.readTrackedPixelStorei(envPs.gl, FULL_CONSTANTS.UNPACK_ALIGNMENT), 'number', 'mutant C returns stale cache value');
  assert.throws(() => {
    assert.throws(
      () => psMutant.readTrackedPixelStorei(envPs.gl, FULL_CONSTANTS.UNPACK_ALIGNMENT),
      isTrackerError('GLTRACKER_PIXEL_STORE_UNTRACKED'),
    );
  }, assert.AssertionError, 'our typed-error pin rejects mutant C');

  // Real module positive control for pixelStorei replacement and proxied getParameter mutation:
  const envLive = createFullGL();
  tracker.snapshotTrackedGLState(envLive.gl);
  const psBoomGetter = new Error('pixelStorei getter poisoned');
  Object.defineProperty(envLive.gl, 'pixelStorei', {
    configurable: true,
    get() { throw psBoomGetter; },
  });
  assert.throws(() => tracker.readTrackedPixelStorei(envLive.gl, FULL_CONSTANTS.UNPACK_ALIGNMENT), psBoomGetter);
});
