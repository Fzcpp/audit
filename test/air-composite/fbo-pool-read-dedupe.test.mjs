import test from 'node:test';
import assert from 'node:assert/strict';
import { createMockGL, GL_CONSTANTS as GL, srcModuleUrl } from './helpers.mjs';

const { createFboPool } = await import(srcModuleUrl('fbo-pool.mjs'));

function readFramebufferBinds(env) {
  return env.callsTo('bindFramebuffer').filter((call) => call.args[0] === GL.READ_FRAMEBUFFER);
}

test('fbo-pool restoreFramebuffers skips an unchanged READ_FRAMEBUFFER bind on trackable contexts', () => {
  const env = createMockGL();
  const sentinelRead = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, sentinelRead);
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  env.clearCalls();

  const handle = pool.acquire({ width: 32, height: 32 });
  assert.equal(
    readFramebufferBinds(env).length,
    0,
    'createSlot/acquire must not rebind READ_FRAMEBUFFER when the tracked binding is already restored',
  );
  assert.equal(env.state.framebuffers.read, sentinelRead);

  pool.release(handle);
  pool.dispose();
  assert.deepEqual(env.errors, []);
});

test('fbo-pool restoreFramebuffers still rebinds READ_FRAMEBUFFER when the tracked binding changed', () => {
  const env = createMockGL();
  const sentinelRead = env.createFramebuffer();
  const hijackedRead = env.createFramebuffer();
  env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, sentinelRead);
  const originalFramebufferTexture2D = env.gl.framebufferTexture2D;
  env.gl.framebufferTexture2D = function wrappedFramebufferTexture2D(...args) {
    env.gl.bindFramebuffer(GL.READ_FRAMEBUFFER, hijackedRead);
    return originalFramebufferTexture2D.apply(env.gl, args);
  };
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  env.clearCalls();

  const handle = pool.acquire({ width: 32, height: 32 });
  const restored = readFramebufferBinds(env).filter((call) => call.args[1] === sentinelRead);
  assert.equal(restored.length, 1, 'a changed READ_FRAMEBUFFER binding must be restored');
  assert.equal(env.state.framebuffers.read, sentinelRead);

  pool.release(handle);
  pool.dispose();
  assert.deepEqual(env.errors, []);
});

test('fbo-pool restoreFramebuffers keeps unconditional READ_FRAMEBUFFER bind without getParameter', () => {
  const env = createMockGL();
  delete env.gl.getParameter;
  const pool = createFboPool({ gl: env.gl, maxWidth: 512, maxHeight: 512, bucketSize: 1 });
  env.clearCalls();

  const handle = pool.acquire({ width: 32, height: 32 });
  const binds = readFramebufferBinds(env);
  assert.equal(binds.length, 1, 'non-trackable contexts keep the unconditional READ_FRAMEBUFFER bind');
  assert.equal(binds[0].args[1], null);

  pool.release(handle);
  pool.dispose();
  assert.deepEqual(env.errors, []);
});
