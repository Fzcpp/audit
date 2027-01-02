import test from 'node:test';
import assert from 'node:assert/strict';

import { createAssemblyTexturePipeline } from '../../src/air-assembly/texture-pipeline.mjs';
import { AIR_ASSEMBLY_ERROR } from '../../src/air-assembly/errors.mjs';
import { IMAGE_PAGE_BASE } from '../../src/air-assembly/image-resources.mjs';
import { createMockGL2 } from './mock-gl.mjs';

const BASE_SHA = '8af3cab29f07f0321006cf95a27db8d51891a256';

function fakeManager() {
  let seq = 1;
  const live = new Map();
  return {
    live,
    createTexture(opts) {
      const texId = seq;
      seq += 1;
      live.set(texId, { texId, opts });
      return texId;
    },
    release(texId) {
      live.delete(texId);
    },
    getTextureHandle(texId) {
      return live.has(texId) ? { texId } : null;
    },
    updateSubTexture() {
      return true;
    },
  };
}

test('BASE_SHA pin is fixed and texture manager factory failure propagates with typed code and cause', () => {
  assert.equal(BASE_SHA, '8af3cab29f07f0321006cf95a27db8d51891a256');
  const cause = new Error('gl createTexture boom');
  const gl = createMockGL2({});
  gl.createTexture = () => {
    throw cause;
  };
  const pipeline = createAssemblyTexturePipeline({ gl });
  assert.throws(
    () => pipeline.createImageTexture({ page: IMAGE_PAGE_BASE + 1, width: 4, height: 4, source: { width: 4, height: 4 } }),
    (err) => {
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED);
      assert.equal(err.cause, cause);
      return true;
    },
  );
  pipeline.dispose();
});

test('mutation negative: throwing GL texSubImage2D on updateImageTexture fails closed without rebinding fallback', () => {
  const manager = fakeManager();
  const cause = new Error('texSubImage2D device lost');
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager });
  const page = IMAGE_PAGE_BASE + 50;
  const initial = pipeline.createImageTexture({
    page,
    width: 4,
    height: 4,
    src: 'mut.png',
    data: new Uint8Array(4 * 4 * 4).fill(10),
  });
  let uploadFallbackCalls = 0;
  manager.createTexture = () => {
    uploadFallbackCalls += 1;
    throw new Error('fallback upload path must never run');
  };
  manager.updateSubTexture = () => {
    throw cause;
  };
  assert.throws(
    () => pipeline.updateImageTexture(page, {
      data: new Uint8Array(4 * 4 * 4).fill(99),
      width: 4,
      height: 4,
    }),
    (err) => {
      assert.equal(err.code, AIR_ASSEMBLY_ERROR.TEXTURE_MANAGER_FAILED);
      assert.equal(err.cause, cause);
      return true;
    },
  );
  assert.equal(uploadFallbackCalls, 0, 're-upload fallback path never invoked');
  assert.equal(pipeline.getImageTextureEntry(page).texId, initial.texId, 'binding not silently replaced on failed update');
  pipeline.dispose();
});

test('host getter and decoder failures fail closed with no placeholder texture or skipped error', async () => {
  const manager = fakeManager();
  const pipeline = createAssemblyTexturePipeline({ gl: {}, manager });
  const hostileCause = new Error('host width getter exploded');
  const hostile = {
    page: IMAGE_PAGE_BASE + 60,
    get width() { throw hostileCause; },
    height: 4,
    source: { id: 'h' },
  };
  assert.throws(
    () => pipeline.createImageTexture(hostile),
    (err) => err === hostileCause,
  );

  const decodeCause = new Error('decoder kernel panic');
  let uploadFallbackCalls = 0;
  manager.createTexture = () => {
    uploadFallbackCalls += 1;
    return 999;
  };
  await assert.rejects(
    pipeline.loadImageTexture({
      page: IMAGE_PAGE_BASE + 61,
      src: 'https://cdn.test/broken.png',
      width: 4,
      height: 4,
      decodeImage: async () => { throw decodeCause; },
    }),
    (err) => {
      assert.equal(err, decodeCause);
      return true;
    },
  );
  assert.equal(uploadFallbackCalls, 0, 'no placeholder 1x1 texture uploaded after decode failure');
  assert.equal(pipeline.getImageTextureEntry(IMAGE_PAGE_BASE + 61), null);
  assert.equal(pipeline.getStats().imageInFlight, 0);

  let releaseFallbackCaught = 0;
  const releaseCause = new Error('GL deleteTexture failure');
  manager.release = () => {
    throw releaseCause;
  };
  const p2 = IMAGE_PAGE_BASE + 62;
  manager.createTexture = () => 77;
  pipeline.createImageTexture({ page: p2, width: 2, height: 2, data: new Uint8Array(16), src: 'rel.png' });
  assert.throws(() => pipeline.releaseImageTexture(p2), (err) => {
    releaseFallbackCaught += 1;
    return err === releaseCause;
  });
  assert.equal(releaseFallbackCaught, 1, 'release errors propagate instead of being swallowed');
  manager.release = () => {};
  pipeline.dispose();
});
