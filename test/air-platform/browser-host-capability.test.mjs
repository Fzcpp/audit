import test from 'node:test';
import assert from 'node:assert/strict';
import { createBrowserHost } from '../../src/air-platform/browser-host.mjs';
import { createFakeEnv, createMockGl } from './helpers.mjs';

test('M591 cross-realm plain options and contextAttributes are accepted', async () => {
  const vm = await import('node:vm');
  const otherOptions = vm.runInNewContext('({ contextAttributes: { depth: true, antialias: true } })');
  const host = createBrowserHost(createFakeEnv(), otherOptions);
  assert.equal(host.getContextAttributes().depth, true);
  assert.equal(host.getContextAttributes().antialias, true);
  assert.equal(host.getContextAttributes().stencil, true);
});

test('M591 class instances and arrays still fail closed as non-plain objects', () => {
  class Attrs {}
  assert.throws(() => createBrowserHost(createFakeEnv(), { contextAttributes: new Attrs() }), TypeError);
  assert.throws(() => createBrowserHost(createFakeEnv(), new Attrs()), TypeError);
  assert.throws(() => createBrowserHost(createFakeEnv(), []), TypeError);
  assert.throws(() => createBrowserHost(createFakeEnv(), { contextAttributes: [] }), TypeError);
});

test('M591 getScreenCanvas falls back to env.realDocument when env.document is absent', () => {
  const env = createFakeEnv();
  const realDoc = env.document;
  delete env.document;
  const host = createBrowserHost(env);
  const canvas = host.getScreenCanvas();
  assert.equal(canvas.id, 'air-canvas');
  assert.equal(realDoc.body.children.length, 1);
  assert.equal(realDoc.body.children[0], canvas);
});

test('M591 getScreenCanvas falls back to env.createCanvas (wx-style) without DOM', () => {
  const env = createFakeEnv();
  delete env.document;
  delete env.realDocument;
  const wxCanvas = { width: 320, height: 240, getContext: () => createMockGl() };
  let calls = 0;
  env.createCanvas = () => {
    calls += 1;
    return wxCanvas;
  };
  const host = createBrowserHost(env);
  assert.equal(host.getScreenCanvas(), wxCanvas);
  assert.equal(host.getScreenCanvas(), wxCanvas);
  assert.equal(calls, 1);
  assert.equal(host.getWebGL2Context() !== null, true);
});

test('M591 getScreenCanvas falls back to env.wx.createCanvas when env.createCanvas is absent', () => {
  const env = createFakeEnv();
  delete env.document;
  delete env.realDocument;
  const wxCanvas = { width: 100, height: 50, getContext: () => createMockGl() };
  env.wx = { createCanvas: () => wxCanvas };
  const host = createBrowserHost(env);
  assert.equal(host.getScreenCanvas(), wxCanvas);
});

test('M591 getContext throwing is cached and rethrown as the same error object', () => {
  const env = createFakeEnv();
  const canvas = {
    id: 'boom',
    getContext() {
      env.__record.getContextCalls.push({ type: 'webgl2' });
      throw new Error('context exploded');
    },
  };
  const host = createBrowserHost(env, { canvas });
  let first;
  let second;
  try {
    host.getWebGL2Context();
  } catch (err) {
    first = err;
  }
  try {
    host.getWebGL2Context();
  } catch (err) {
    second = err;
  }
  assert.equal(first.message, 'context exploded');
  assert.equal(second, first);
  assert.equal(env.__record.getContextCalls.length, 1);
});

test('M591 fetchBytes tolerates wx-style fetch without ok field', async () => {
  const env = createFakeEnv({
    fetchImpl: async () => ({ arrayBuffer: async () => new Uint8Array([9, 8]).buffer }),
  });
  const bytes = await createBrowserHost(env).fetchBytes('pkg.bin');
  assert.deepEqual([...bytes], [9, 8]);
});

test('M591 fetchBytes rejects when ok is false even with arrayBuffer (realistic 404 Response shape)', async () => {
  const env = createFakeEnv({
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      arrayBuffer: async () => new TextEncoder().encode('<html>404 Not Found</html>').buffer,
    }),
  });
  await assert.rejects(() => createBrowserHost(env).fetchBytes('pkg.bin'), /fetch failed \(404\) for pkg\.bin/);
});

test('M591 fetchBytes rejects a real WHATWG Response with status 500', async () => {
  const env = createFakeEnv({
    fetchImpl: async () => new Response('Internal Server Error', { status: 500 }),
  });
  await assert.rejects(() => createBrowserHost(env).fetchBytes('pkg.bin'), /fetch failed \(500\) for pkg\.bin/);
});

test('M591 decodeImage(url) rejects when ok is false even with blob/arrayBuffer (realistic 404 shape)', async () => {
  const env = createFakeEnv({
    fetchImpl: async () => ({
      ok: false,
      status: 404,
      blob: async () => ({ kind: 'error-blob' }),
      arrayBuffer: async () => new Uint8Array([60, 104, 116, 109, 108, 62]).buffer,
    }),
  });
  await assert.rejects(() => createBrowserHost(env).decodeImage('hero.png'), /decodeImage fetch failed \(404\) for hero\.png/);
  assert.equal(env.__record.createImageBitmapCalls.length, 0);
});

test('M591 decodeImage(url) tolerates wx-style fetch without ok field', async () => {
  const env = createFakeEnv({
    fetchImpl: async () => ({ arrayBuffer: async () => new Uint8Array([1, 2]).buffer }),
  });
  const decoded = await createBrowserHost(env).decodeImage('hero.png');
  assert.equal(decoded.width, 64);
  assert.equal(env.__record.createImageBitmapCalls.length, 1);
});

test('M591 fetchBytes still fails when ok is false and no bytes are available', async () => {
  const env = createFakeEnv({
    fetchImpl: async () => ({ ok: false, status: 404 }),
  });
  await assert.rejects(() => createBrowserHost(env).fetchBytes('missing.bin'), /fetch failed \(404\)/);
});

test('M591 fetchBytes with 1000 inputs stays linear (no quadratic scan)', async () => {
  const env = createFakeEnv({
    fetchImpl: async (url) => ({
      ok: true,
      status: 200,
      arrayBuffer: async () => new TextEncoder().encode(url).buffer,
    }),
  });
  const host = createBrowserHost(env);
  const start = Date.now();
  for (let i = 0; i < 1000; i += 1) {
    const bytes = await host.fetchBytes(`a/${i}.bin`);
    assert.equal(bytes instanceof Uint8Array, true);
  }
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 5000, `1000 fetchBytes took ${elapsed}ms`);
});
