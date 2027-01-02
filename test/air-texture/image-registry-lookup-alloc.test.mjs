import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createMockGL } from './helpers.mjs';

const SRC_URL = new URL('../../src/air-texture/image-registry.mjs', import.meta.url);

function makeCapturingManager() {
  const created = [];
  const released = [];
  return {
    created,
    released,
    createTexture(opts) {
      created.push(opts);
      return { handleId: created.length };
    },
    release(texId) {
      released.push(texId);
    },
  };
}

function makeTrackedGL() {
  const gl = createMockGL();
  gl.isEnabled = () => false;
  const TEXTURE_BINDING_2D = 0x8069;
  gl.TEXTURE_BINDING_2D = TEXTURE_BINDING_2D;
  gl.getParameter = function getParameter(pname) {
    gl.calls.push({ method: 'getParameter', args: [pname], activeUnit: gl.activeUnit });
    if (pname === 0x84e0) return 0x84c0 + gl.activeUnit;
    if (pname === TEXTURE_BINDING_2D) return gl.boundByUnit.get(gl.activeUnit) || null;
    if (gl.pixelStore.has(pname)) return gl.pixelStore.get(pname);
    return null;
  };
  return gl;
}

test('upload GL state restore with tracked bindings: unit-0 and active bindings restored', async () => {
  const gl = makeTrackedGL();
  const manager = makeCapturingManager();
  manager.gl = gl;
  const registry = createImageRegistry({ textureManager: manager, gl });
  registry.registerResource('a', { source: { width: 1, height: 1 }, width: 1, height: 1 });

  // Use a non-zero active unit so the active binding is distinct from unit 0.
  gl.activeTexture(gl.TEXTURE0 + 1);
  const activeHandle = { id: 'active' };
  const unit0Handle = { id: 'unit0' };
  gl.boundByUnit.set(1, activeHandle);
  gl.boundByUnit.set(0, unit0Handle);
  gl.resetCalls();
  await registry.load('a');

  assert.equal(manager.created.length, 1);
  // restore binds: either via bindTexture or restorePrimaryBinding; both paths must see the bare handles
  const bindCalls = gl.callsTo('bindTexture').filter((c) => c.args[0] === gl.TEXTURE_2D);
  assert.ok(bindCalls.length >= 1, 'bindTexture called during restore');
  const handlesBound = bindCalls.map((c) => c.args[1]);
  assert.ok(handlesBound.includes(unit0Handle), 'unit-0 handle restored');
  assert.ok(handlesBound.includes(activeHandle), 'active handle restored');
});

test('upload GL state restore replays unpack pairs and leaves unknown bindings untouched', async () => {
  const gl = makeTrackedGL();
  const manager = makeCapturingManager();
  manager.gl = gl;
  const registry = createImageRegistry({ textureManager: manager, gl });
  registry.registerResource('b', { source: { width: 1, height: 1 }, width: 1, height: 1 });

  gl.pixelStore.set(0x9240, true);
  gl.resetCalls();
  await registry.load('b');

  const restoreCalls = gl.callsTo('pixelStorei').filter((c) => c.args[0] === 0x9240);
  assert.ok(restoreCalls.length >= 1, 'unpack flag restored');
  assert.equal(gl.pixelStore.get(0x9240), true);
});

test('tracked-read fallback: replaced mutator identity disables tracked reads without breaking load', async () => {
  const gl = makeTrackedGL();
  const manager = makeCapturingManager();
  manager.gl = gl;
  const registry = createImageRegistry({ textureManager: manager, gl });
  registry.registerResource('c', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  await registry.load('c');
  // Replace a mutator so the tracker signature mismatches on the next load.
  const original = gl.pixelStorei;
  gl.pixelStorei = function replaced(...args) { return original.apply(this, args); };
  registry.registerResource('d', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  await registry.load('d');
  assert.equal(manager.created.length, 2, 'fallback path still loads');
});

test('tracked-read on hostile accessor context degrades and never leaks into load', async () => {
  const gl = makeTrackedGL();
  const manager = makeCapturingManager();
  manager.gl = gl;
  const registry = createImageRegistry({ textureManager: manager, gl });
  registry.registerResource('e', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  await registry.load('e');

  const hostile = makeTrackedGL();
  Object.defineProperty(hostile, 'getParameter', { get() { throw new Error('boom'); } });
  manager.gl = hostile;
  registry.registerResource('f', { source: { width: 1, height: 1 }, width: 1, height: 1 });
  await assert.rejects(registry.load('f'), (err) => err && err.name === 'ImageRegistryError' && typeof err.code === 'string');
  assert.equal(registry.getState('f'), 'error', 'hostile GL context fails closed into recorded error state');
});

test('resolveBoolHintScalar: registry defaults match resolveBoolHintOf semantics', async () => {
  for (const [raw, expected] of [
    [true, true],
    ['premultiply', true],
    [' TRUE ', true],
    ['flip', true],
    [1, true],
    [false, false],
    ['false', false],
    ['maybe', false],
    [null, false],
    // Non-string, non-null values go through Boolean(raw) in both readers.
    [{ valueOf() { throw new Error('nope'); } }, true],
  ]) {
    const manager = makeCapturingManager();
    const registry = createImageRegistry({
      textureManager: manager,
      premultiplyAlpha: raw,
      decodeImageBytes: async () => ({
        data: new Uint8Array([10, 0, 0, 128]),
        width: 1,
        height: 1,
      }),
    });
    registry.registerResource('r', { mime: 'image/png', bytes: new Uint8Array([1]) });
    await registry.load('r');
    const data = manager.created[0].data;
    const applied = data[0] !== 10 || data[3] !== 128 ? true : false;
    // premultiply applied iff expected; alpha 128 halves rgb from 10 -> round(5)=5
    assert.equal(applied, expected, `default premultiply hint ${String(raw)}`);
  }
});

test('source keeps hoisted names, kind-based tracked reads and no node: imports; pure LF', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source is LF only');
  assert.equal(/\bnode:/.test(source), false, 'no node: imports in src');
  assert.equal(/TextEncoder|TextDecoder/.test(source), false, 'no TextEncoder/TextDecoder in src');
  assert.equal(source.includes('TRACKED_READ_SIG.get(gl, () =>'), false);
  assert.equal(source.includes('PREMULTIPLY_HINT_NAMES'), true);
  assert.equal(source.includes('FLIP_Y_HINT_NAMES'), true);
  assert.equal(source.includes('TRACKED_READ_ACTIVE'), true);
  assert.equal(source.includes('UNKNOWN_BINDING'), true);
  assert.equal(source.includes("resolveBoolHintOf(descriptor, ['premultiply'"), false);
  assert.equal(source.includes("resolveBoolHintOf({ premultiplyAlpha"), false);
});
