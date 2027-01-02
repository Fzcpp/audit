import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RenderContractError } from '../../src/air-contracts/scene-validate.mjs';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';

const BASE_SHA = '673a08edf62109bd4c80351e757a05b530392518';
const SRC_URL = srcModuleUrl('fbo-pool.mjs');
const SRC_TEXT = readFileSync(new URL(SRC_URL), 'utf8');
const { createFboPool } = await import(SRC_URL);

function isPoolFail(code) {
  return (err) => err instanceof RenderContractError
    && err.name === 'RenderContractError'
    && err.code === code
    && Array.isArray(err.errors)
    && err.errors.length === 1
    && err.errors[0].field === 'fbo-pool';
}

function assertLiveSetsEmpty(env) {
  assert.equal(env.state.framebuffersCreated.size, 0, 'no leaked live framebuffers');
  assert.equal(env.state.textures.size, 0, 'no leaked live textures');
  assert.equal(env.state.renderbuffers.size, 0, 'no leaked live renderbuffers');
}

test(`fbo-pool failclosed (${BASE_SHA.slice(0, 12)}): source has zero swallow catches and zero callIf/fallback helpers`, () => {
  assert.equal(BASE_SHA.length, 40);
  assert.match(BASE_SHA, /^[0-9a-f]{40}$/);
  assert.ok(!SRC_TEXT.includes('GL_FALLBACK'), 'GL_FALLBACK identifier removed');
  assert.ok(!SRC_TEXT.includes('callIf('), 'silent callIf dispatcher removed');
  assert.ok(!/\bcatch\s*\{/.test(SRC_TEXT), 'no catch-all swallow block');
  assert.ok(!/catch\s*\([^)]*\)\s*\{[^}]*\breturn\b/.test(SRC_TEXT), 'no catch block returning a fallback value');
  assert.ok(SRC_TEXT.includes("import { RenderContractError } from '../air-contracts/scene-validate.mjs';"));
});

test('fbo-pool failclosed: missing required GL methods and non-getParameter contexts throw typed error before allocation', () => {
  for (const method of ['getParameter', 'deleteFramebuffer', 'deleteTexture', 'bindRenderbuffer', 'checkFramebufferStatus']) {
    const env = createMockGL();
    delete env.gl[method];
    assert.throws(
      () => createFboPool({ gl: env.gl }),
      (err) => isPoolFail('FBO_POOL_GL_METHOD_MISSING')(err) && err.message.includes(`gl.${method}`),
      `missing ${method} must fail closed at pool construction`,
    );
    assertLiveSetsEmpty(env);
  }

  const env = createMockGL();
  delete env.gl.texStorage2D;
  delete env.gl.texImage2D;
  assert.throws(() => createFboPool({ gl: env.gl }), isPoolFail('FBO_POOL_GL_METHOD_MISSING'));
  assertLiveSetsEmpty(env);
});

test('fbo-pool failclosed: incomplete framebuffer and null handle creation clean up partial GL objects and preserve cause', () => {
  const env = createMockGL({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
  const pool = createFboPool({ gl: env.gl, maxWidth: 256, maxHeight: 256 });
  assert.throws(
    () => pool.acquire({ width: 32, height: 32, needDepth: true }),
    (err) => isPoolFail('FBO_POOL_FRAMEBUFFER_INCOMPLETE')(err)
      && err.errors[0].valueSummary === 'FBO_POOL_FRAMEBUFFER_INCOMPLETE',
  );
  assertLiveSetsEmpty(env);
  assert.equal(pool.getStats().allocated, 0);
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, null);
  assert.equal(env.state.framebuffers.read, null);
  pool.dispose();

  const envNull = createMockGL();
  const boom = new Error('createTexture context lost');
  envNull.gl.createTexture = () => { throw boom; };
  const poolNull = createFboPool({ gl: envNull.gl });
  assert.throws(
    () => poolNull.acquire({ width: 16, height: 16, needDepth: true }),
    (err) => isPoolFail('FBO_POOL_ALLOC_FAILED')(err) && err.cause === boom,
  );
  assertLiveSetsEmpty(envNull);
  assert.equal(poolNull.getStats().allocated, 0);
  assert.equal(envNull.callsTo('deleteFramebuffer').length, 1, 'partial framebuffer deleted on texture failure');
  assert.equal(envNull.state.framebuffers.draw, null);
  poolNull.dispose();
});

test('fbo-pool failclosed: throwing gl.clear wraps cause, restores bindings and leaves no in-use lease leak', () => {
  const env = createMockGL();
  const pool = createFboPool({ gl: env.gl, clearOnAcquire: true, bucketSize: 1 });
  const hostFb = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.DRAW_FRAMEBUFFER, hostFb);
  const boom = new Error('driver clear failure');
  env.gl.clear = () => { throw boom; };
  assert.throws(
    () => pool.acquire({ width: 24, height: 16, needDepth: true }),
    (err) => isPoolFail('FBO_POOL_CLEAR_FAILED')(err) && err.cause === boom,
  );
  assert.equal(pool.getStats().inUse, 0);
  assert.equal(env.state.framebuffers.draw, hostFb, 'caller draw framebuffer restored after failed clear');
  env.gl.clear = () => {};
  const h = pool.acquire({ width: 24, height: 16, needDepth: true });
  pool.release(h);
  pool.dispose();
  assert.equal(env.state.framebuffersCreated.size, 1, 'only the external host framebuffer remains after pool.dispose');
  assert.equal(env.state.textures.size, 0, 'pool textures all freed');
  assert.equal(env.state.renderbuffers.size, 0, 'pool renderbuffers all freed');
});

function toDataModuleUrl(sourceText) {
  const rebased = sourceText
    .replace("'../air-contracts/scene-validate.mjs'", JSON.stringify(new URL('../air-contracts/scene-validate.mjs', SRC_URL).href))
    .replace("'./gl-state-tracker.mjs'", JSON.stringify(new URL('./gl-state-tracker.mjs', SRC_URL).href));
  return `data:text/javascript;base64,${Buffer.from(rebased).toString('base64')}`;
}

test('fbo-pool failclosed mutation negative: mutating typed error code or removing partial cleanup breaks fail-closed contract', async () => {
  const mutatedCodeSrc = SRC_TEXT.replace("err.code = code;", "err.code = 'MUTATED_SWALLOW';");
  assert.notEqual(mutatedCodeSrc, SRC_TEXT, 'mutation anchor must exist in source');
  const mutatedUrl = toDataModuleUrl(mutatedCodeSrc);
  const mutatedMod = await import(mutatedUrl);
  const envMut = createMockGL({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
  const poolMut = mutatedMod.createFboPool({ gl: envMut.gl });
  let mutantThrewTypedPin = false;
  try {
    poolMut.acquire({ width: 16, height: 16 });
  } catch (err) {
    mutantThrewTypedPin = err instanceof RenderContractError && err.code === 'FBO_POOL_FRAMEBUFFER_INCOMPLETE';
  }
  assert.equal(mutantThrewTypedPin, false, 'mutant with corrupted error code must fail the typed pin');

  const leakSrc = SRC_TEXT.replace('gl.deleteTexture(texture);', '');
  assert.notEqual(leakSrc, SRC_TEXT, 'deleteTexture cleanup anchor must exist');
  const leakMod = await import(toDataModuleUrl(leakSrc));
  const envLeak = createMockGL({ framebufferStatus: GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT });
  const poolLeak = leakMod.createFboPool({ gl: envLeak.gl });
  assert.throws(() => poolLeak.acquire({ width: 16, height: 16 }), isPoolFail('FBO_POOL_FRAMEBUFFER_INCOMPLETE'));
  assert.ok(envLeak.state.textures.size > 0, 'mutation removing deleteTexture actually leaks the partial texture');
  poolLeak.dispose();
});
