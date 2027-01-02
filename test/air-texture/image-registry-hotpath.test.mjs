import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createImageRegistry } from '../../src/air-texture/image-registry.mjs';
import { createMockGL } from './helpers.mjs';

const SRC_URL = new URL('../../src/air-texture/image-registry.mjs', import.meta.url);

const UNPACK_PNAMES = [0x0cf4, 0x0cf6, 0x9240, 0x9241, 0x0cf5];

function makeCapturingManager() {
  const created = [];
  return {
    created,
    createTexture(opts) {
      created.push(opts);
      return { handleId: created.length };
    },
    release() {},
  };
}

test('decoded string hints (premultiply/flipY) drive the pixel-data transform (HOTC11 hoisted hint names)', async () => {
  const manager = makeCapturingManager();
  const input = new Uint8Array([10, 0, 0, 255, 20, 0, 0, 255]);
  const registry = createImageRegistry({
    textureManager: manager,
    decodeImageBytes: async () => ({
      data: input,
      width: 1,
      height: 2,
      premultiplyAlpha: 'premultiply',
      flipY: 'flip',
    }),
  });
  registry.registerResource('pix', { mime: 'image/png', bytes: new Uint8Array([1]) });
  await registry.load('pix');

  assert.equal(manager.created.length, 1);
  const opts = manager.created[0];
  assert.ok(opts.data instanceof Uint8Array);
  assert.notEqual(opts.data, input, 'transform produces a fresh buffer');
  assert.equal(opts.data[0], 20, 'rows flipped: row 0 is the original bottom row');
  assert.equal(opts.data[4], 10, 'rows flipped: row 1 is the original top row');
  assert.equal(input[0], 10, 'input pixel data left untouched');
  assert.equal(opts.premultiplyAlpha, false);
  assert.equal(opts.flipY, false);
});

test('sampling nearest hints resolve through the hoisted predicate', async () => {
  const manager = makeCapturingManager();
  const registry = createImageRegistry({
    textureManager: manager,
    decodeImageBytes: async () => ({
      image: { width: 2, height: 2 },
      width: 2,
      height: 2,
      imageRendering: 'crisp-edges',
    }),
  });
  registry.registerResource('nearest', { mime: 'image/png', bytes: new Uint8Array([2]) });
  await registry.load('nearest');
  const opts = manager.created[0];
  assert.equal(opts.sampling, 'nearest');
  assert.equal(opts.imageRendering, 'crisp-edges');

  const manager2 = makeCapturingManager();
  const registry2 = createImageRegistry({ textureManager: manager2 });
  registry2.registerResource('entry-hint', {
    source: { width: 2, height: 2 },
    width: 2,
    height: 2,
    sampling: 'pixelated',
  });
  await registry2.load('entry-hint');
  assert.equal(manager2.created[0].sampling, 'nearest');
});

test('upload GL state restore replays unpack pairs in order from the flat pair list', async () => {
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
  const manager = makeCapturingManager();
  manager.gl = gl;
  const registry = createImageRegistry({ textureManager: manager, gl });
  registry.registerResource('p', {
    source: { width: 1, height: 1 },
    width: 1,
    height: 1,
  });
  gl.pixelStore.set(0x9240, true);
  gl.resetCalls();
  await registry.load('p');

  const restoreCalls = gl.callsTo('pixelStorei').filter((c) => UNPACK_PNAMES.includes(c.args[0]));
  assert.ok(restoreCalls.length >= 5, 'all five unpack pnames restored');
  const tail = restoreCalls.slice(-5);
  assert.deepEqual(
    tail.map((c) => c.args[0]),
    UNPACK_PNAMES,
    'restore order matches UNPACK_STATE_NAMES',
  );
  assert.deepEqual(
    tail.map((c) => c.args[1]),
    [0, 0, true, false, 4],
    'restore values match the pre-load unpack state',
  );
  assert.equal(gl.pixelStore.get(0x9240), true);
});

test('hot-path name tables are module constants (no per-call array literals) and source stays pure LF', () => {
  const source = readFileSync(SRC_URL, 'utf8');
  assert.equal(source.includes('\r'), false, 'source is LF only');
  for (const name of [
    'PREMULTIPLY_HINT_NAMES',
    'FLIP_Y_HINT_NAMES',
    'TRACKED_READ_METHODS',
    'UNPACK_STATE_NAMES',
    'function isNearestHint',
  ]) {
    assert.ok(source.includes(name), `expected hoisted symbol ${name}`);
  }
  assert.equal(source.includes("resolveBoolHintOf(decoded, ['premultiply'"), false);
  assert.equal(source.includes("resolveBoolHintOf(decoded, ['flipY'"), false);
  assert.equal(source.includes('wantsNearest = (value) =>'), false);
  assert.equal(source.includes("for (const name of ['getParameter'"), false);
  assert.equal(source.includes("for (const name of ['UNPACK_SKIP_PIXELS'"), false);
  assert.equal(source.includes('unpack.push([pname, value])'), false);
  assert.equal(/\bnode:/.test(source), false, 'no node: imports in src');
});
